// ============================================================================
// Session controller — one instance's composition, and the only place its
// mechanisms meet.
//
// Opening a Session, creating one, resolving the /@latest alias, showing a
// Project home, and leaving a view are *transitions*, not free-standing RPCs.
// A transition takes the intent slot when it starts; its continuations use that
// capture instead of asking "which view is active now", so an older operation
// can never publish into a newer one's view.
//
// The reactor (src/core/reactor.ts) is the mechanism: one serialized mailbox per
// controller instance, whose step is `applyMessage`. The authority rule is one
// sentence:
//
//   a step may read and write anything; an effect may only observe and
//   return a message.
//
// This file owns no decision of its own. It builds the four instance mechanisms
// beside the machine — the replica publication and its schedule, the lazy demand
// and its retry cadence, the cache write-through, and the publication gate — and
// it wires them to the step's narrow runtime surface, and it keeps the record of
// what its own publications installed: the component is the only writer of the
// published address, durable id, and document, so a decision about selection
// reads that record instead of asking the store what it rendered.
//
// Selection decisions live in `selection.ts` and `observations.ts`, the awaiting
// in `effects.ts`, the carried state in `state.ts`, and the message alphabet in
// `messages.ts`.
//
// `contract.ts` is the component's public surface and `index.ts` its entry.
// Nothing outside `session/` may import this file (enforced by
// scripts/check-bridge-boundaries.mjs).
// ============================================================================

import type { PullRequestItem } from "../../../../src/core/protocol/contract.ts";
import type { Reactor } from "../../../../src/core/reactor.ts";
import { createReactor } from "../../../../src/core/reactor.ts";
import { createCacheWriter } from "./cache.ts";
import type {
	CreateOptions,
	LocalSeed,
	SessionCommands,
	SessionController,
	SessionDeps,
	SessionObservation,
	SessionPublication,
	SessionResult,
	SessionSelection,
	SessionTarget,
	SessionViewPort,
	SessionWire,
} from "./contract.ts";
import type { ControllerMessage } from "./messages.ts";
import { CLOSED, once } from "./messages.ts";
import { createReplicaPublication } from "./publication.ts";
import { createPullDemand } from "./pulls.ts";
import { type ControllerState, initialState, selectionAfter, snapshotOf } from "./state.ts";
import { applyMessage } from "./step.ts";

/** Creation operation ids are unique for the process, not per instance: an
 * initial-sync frame attributed to a creation must never match a newer
 * controller's creation after this component is replaced (a test reset, a page
 * that rebuilds its connection). A counter is not ownership state. */
let nextOperationId = 1;

/** The publication gate and the instance's publication record. A closed instance
 * still drains its admitted work — effects settle, callers settle — but nothing
 * it decides afterwards may reach the store, the route, or the address index:
 * those belong to the successor or to a page that is going away. Reads pass
 * through; only writes are gated, and only a write that happened moves the
 * record, so the record and the store cannot diverge on a dropped publication. */
function publishingPort(
	port: SessionViewPort,
	isClosed: () => boolean,
	record: (publication: SessionPublication) => void,
): SessionViewPort {
	return {
		renderedDocumentEmpty: () => port.renderedDocumentEmpty(),
		renderedDocument: () => port.renderedDocument(),
		projectUnavailable: (projectId) => port.projectUnavailable(projectId),
		publish: (publication) => {
			if (isClosed()) return;
			record(publication);
			port.publish(publication);
		},
		publishPullActivity: () => {
			if (!isClosed()) port.publishPullActivity();
		},
	};
}

/** The reactor message one observation becomes. Displayed selection and the
 * replica's publication are this component's; lazy demand is not yet. */
function observationMessage(event: SessionObservation): ControllerMessage | null {
	if (event.kind === "initial_sync") {
		return {
			kind: "sync",
			ref: event.ref,
			ops: event.ops,
			operationId: event.operationId,
			generation: event.generation,
		};
	}
	if (event.kind === "live_patch") return null;
	if (event.kind === "session_closed") {
		return { kind: "closed", projectId: event.projectId, stem: event.stem, generation: event.generation };
	}
	return { kind: "projectsRemoved", projectIds: [...event.projectIds] };
}

/** Build one controller. All state — the reactor, the intent slot, the
 * superseded target, the cache base, the buffered live operations, the pending
 * demand, and their schedules — belongs to this instance and is discarded by
 * `close`. */
export function createSessionController(deps: SessionDeps): SessionController {
	let closed = false;
	const isClosed = (): boolean => closed;
	/** What this instance's own publications installed. Taken over from the store
	 * at construction (a page that already shows a Session), then written only by
	 * `publish` through `selectionAfter`. */
	let published: SessionSelection = deps.initialSelection();
	const stepDeps: SessionDeps = {
		...deps,
		port: publishingPort(deps.port, isClosed, (publication) => {
			published = selectionAfter(publication, published);
		}),
	};

	const cache = createCacheWriter({ deps, isClosed });
	const publication = createReplicaPublication({
		deps,
		isClosed,
		onPublished: (doc) => cache.writeThrough(published.sessionId, doc),
	});
	const pulls = createPullDemand({ deps, isClosed });

	/** Send one intent and resolve when its request settles. The step settles
	 * the caller through the reply; a refused admission (a closed controller)
	 * settles here instead. The reply itself settles once, so a superseded or
	 * cancelled intent whose completion also carries it cannot resolve twice. */
	function request(build: (reply: (result: SessionResult) => void) => ControllerMessage): Promise<SessionResult> {
		return new Promise<SessionResult>((resolve) => {
			const reply = once(resolve);
			reactor.send(build(reply)).catch(() => reply(CLOSED));
		});
	}

	const reactor: Reactor<ControllerState, ControllerMessage> = createReactor<ControllerState, ControllerMessage>({
		initial: initialState(),
		step: (state, message, context) =>
			applyMessage(state, message, context, {
				deps: stepDeps,
				publishedSelection: () => published,
				adoptCacheBase: (sessionId, doc) => cache.adopt(sessionId, doc),
				isClosed,
				onSyncCommitted: (ref, ops) => {
					const mirror = deps.wire()?.mirror;
					if (mirror === undefined) return;
					if (ops === null) cache.repair(ref.sessionId, mirror.document);
					else cache.writeThrough(ref.sessionId, mirror.document);
					stepDeps.port.publishPullActivity();
				},
			}),
		onUnhandledEffectError: (error) => {
			console.error("session controller effect failed", error);
		},
	});

	return {
		get phase() {
			return reactor.phase;
		},

		snapshot: () => snapshotOf(reactor.snapshot()),

		/** The verbs of the committed attachment. An intent in flight means the
		 * displayed Session is not settled — a cache paint at best, a detach
		 * possibly on the wire — and its commands would address an attachment the
		 * view is leaving. A null generation means no initial sync committed the
		 * observation yet, and no connection means nothing can carry a command.
		 * The returned object is the command set only: the caller never receives
		 * the wire, so its replica and wider verbs stay out of reach at runtime
		 * as well as in the type. */
		sessionCommands(): SessionCommands | null {
			if (closed) return null;
			const state = reactor.snapshot();
			if (state.intent !== null) return null;
			if (state.current.attachment === null) return null;
			const wire = deps.wire();
			if (wire === null) return null;
			return {
				prompt: (text, images, model, thinkingLevel) => wire.prompt(text, images, model, thinkingLevel),
				abort: () => wire.abort(),
				discardSteer: () => wire.discardSteer(),
				compact: (customInstructions) => wire.compact(customInstructions),
				renameSession: (name) => wire.renameSession(name),
				setLabel: (entryId, label) => wire.setLabel(entryId, label),
				navigate: (entryId) => wire.navigate(entryId),
				recoverTurn: () => wire.recoverTurn(),
			};
		},

		open(target: SessionTarget, options: { sessionId?: string } = {}) {
			return request((reply) => ({
				kind: "open",
				view: { kind: "session", projectId: target.projectId, stem: target.stem },
				sessionIdHint: options.sessionId,
				reply,
			}));
		},

		boot(target: SessionTarget) {
			return request((reply) => ({
				kind: "boot",
				view: { kind: "session", projectId: target.projectId, stem: target.stem },
				reply,
			}));
		},

		latest(aliasProjectId = null) {
			return request((reply) => ({ kind: "latest", aliasProjectId, reply }));
		},

		bootLatest(aliasProjectId = null) {
			return request((reply) => ({ kind: "bootLatest", aliasProjectId, reply }));
		},

		showProject(projectId: string, mode: "navigate" | "boot" = "navigate") {
			if (mode === "boot") {
				// Commits synchronously in the step; the send resolves once applied.
				return reactor.send({ kind: "project", projectId, mode }).then(
					() => ({ kind: "settled" as const }),
					() => ({ kind: "failed" as const, error: "navigation closed" }),
				);
			}
			return request((reply) => ({ kind: "project", projectId, mode, reply }));
		},

		showLauncher(mode: "navigate" | "boot" = "navigate") {
			if (mode === "boot") {
				// Commits synchronously in the step; the send resolves once applied.
				return reactor.send({ kind: "launcher", mode }).then(
					() => ({ kind: "settled" as const }),
					() => ({ kind: "failed" as const, error: "navigation closed" }),
				);
			}
			return request((reply) => ({ kind: "launcher", mode, reply }));
		},

		create(projectId: string, text: string, options?: CreateOptions) {
			return request((reply) => ({
				kind: "create",
				projectId,
				text,
				operationId: `create-${nextOperationId++}`,
				images: options?.images,
				model: options?.model,
				thinkingLevel: options?.thinkingLevel,
				reply,
			}));
		},

		localSeed(seed: LocalSeed) {
			// A closed controller drops the seed: the values describe a view
			// nothing owns anymore, and the caller fire-and-forgets.
			return reactor.send({ kind: "localSeed", seed }).catch(() => {});
		},

		observe(event: SessionObservation) {
			// A closed controller refuses the delivery; a frame arriving after
			// close describes a view nothing owns anymore.
			if (closed) return;
			// Live content decides nothing about selection: it is buffered and
			// published on the schedule, never applied through the reactor.
			if (event.kind === "live_patch") {
				const wire = deps.wire();
				if (wire === null) return;
				publication.ingest(wire, event.ops);
				return;
			}
			const message = observationMessage(event);
			if (message === null) return;
			// The initial-sync barrier precedes its own commit: coalesced ops belong
			// to the attachment being replaced.
			if (message.kind === "sync") publication.interrupt();
			// The accepted-sync consequence runs inside the step, so an ignored
			// frame can neither publish nor persist.
			void reactor.send(message).catch(() => {});
		},

		interruptPublication(wire?: SessionWire) {
			publication.interrupt(wire);
		},

		demandPulls(items: readonly PullRequestItem[]) {
			pulls.demand(items);
		},

		currentCacheBase() {
			return cache.base();
		},

		close() {
			// Stop publication synchronously, then drain: the drain proves the
			// lifetime ended; the gate proves it cannot publish while doing so. A
			// scheduled flush belongs to the lifetime that ended, so it is dropped
			// rather than allowed to publish through a successor's connection.
			closed = true;
			publication.close();
			pulls.close();
			return reactor.close();
		},
	};
}
