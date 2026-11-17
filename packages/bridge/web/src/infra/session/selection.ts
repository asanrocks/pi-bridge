// ============================================================================
// Selection decisions — every message handler that changes the committed view.
//
// Staging an intent, admitting its RPC, settling it (confirm, rollback, or a
// fallback landing), committing an address-bearing observation, and restoring a
// view after a failure all live here, because they are one question: which view
// does this instance show, and may this message still decide it? The admission
// test is the same everywhere — the message's captured identity must still be
// the newest intent — so a superseded straggler settles its caller and mutates
// nothing.
//
// The two halves of a transition are deliberately apart: `stageOpen` runs on the
// intent message, `settleOpen` on its completion, and only the completion
// publishes a commit. A caller therefore never observes a view decision that the
// step has not applied, and an intent that never completes changes nothing but
// the optimistic stage.
// ============================================================================

import type { Document, PrefixCursor, SessionRef } from "../../../../src/core/index.ts";
import { computeCursor, seedDocument } from "../../../../src/core/index.ts";
import type {
	CommittedAttachment,
	RestoredAttachment,
	SessionDeps,
	SessionResult,
	SessionView,
	SessionViewPort,
} from "./contract.ts";
import {
	createRpcEffect,
	detachEffect,
	latestEffect,
	openRpcEffect,
	prepareEffect,
	projectDetachEffect,
	projectSettleEffect,
} from "./effects.ts";
import type { ControllerMessage, Reply } from "./messages.ts";
import { CLOSED, NOT_CONNECTED } from "./messages.ts";
import type { ControllerState, PendingTransition } from "./state.ts";
import { sessionKey } from "./state.ts";
import type { StepContext, StepOutcome, StepRuntime } from "./step.ts";

// ---------------------------------------------------------------------------
// Publication of a committed observation, and the fallback landings
// ---------------------------------------------------------------------------

/** Commit an address-bearing initial sync as one store write: the address,
 * the durable session id, the document, and its revision all become visible
 * together (no subscriber observes a new document under an old address, or
 * the reverse), the address is remembered, and the route is written unless
 * the alias view holds it (web/architecture.md §Session selection). The document
 * is the mirror's — it holds the frame the pipeline just applied (promoted,
 * for a delta). */
export function commitObservation(ref: SessionRef, deps: SessionDeps): void {
	const mirror = deps.getClient()?.mirror;
	// Without a replica there is no document to pair with the ref; publishing
	// the identity alone would be the split state this port exists to forbid.
	if (mirror === undefined) return;
	deps.port.publish({ kind: "commit", ref, document: mirror.document, revision: mirror.revision });
}

/** The attachment a rollback republishes: the durable id and the generation of
 * the frame that established it, never an address. */
function restoredAttachment(attachment: CommittedAttachment | null): RestoredAttachment | null {
	if (attachment === null) return null;
	return { sessionId: attachment.ref.sessionId, generation: attachment.generation };
}

/** Restore a committed view after a failed navigate-mode open: the address,
 * the durable id, and the document the view held. The mirror's root is
 * unchanged by the failed open, so a replaced document is repainted only when
 * the caller has one to restore. */
export function restoreView(
	previous: { view: SessionView; attachment: CommittedAttachment | null },
	port: SessionViewPort,
	doc?: Document,
): void {
	port.publish({
		kind: "rollback",
		view: previous.view,
		attachment: restoredAttachment(previous.attachment),
		document: doc,
	});
}

/** Land a boot-mode failure on the Project home (architecture.md §2): the stem no longer
 * resolves (deleted file, or an unflushed session after a daemon restart),
 * so the staged address, the identity, and the alias flag all go. */
export function landProjectHome(
	projectId: string,
	port: SessionViewPort,
): { view: SessionView; attachment: CommittedAttachment | null } {
	port.publish({ kind: "clear", destination: { kind: "project", projectId } });
	return { view: { kind: "project", projectId }, attachment: null };
}

/** Land on the global Launcher: the address, the session identity, and the
 * alias flag all go, because no Project is left to retain — the Project home is
 * exactly the address that stopped existing. */
export function landLauncher(port: SessionViewPort): {
	view: SessionView;
	attachment: CommittedAttachment | null;
} {
	port.publish({ kind: "clear", destination: { kind: "launcher" } });
	return { view: { kind: "launcher" }, attachment: null };
}

// ---------------------------------------------------------------------------
// Stage and settle an opening transition
// ---------------------------------------------------------------------------

/** Stage an opening transition: optimistic address (and, for user actions,
 * route), supersede the previous pending transition, and admit the
 * value-only prepare effect. Shared by `open`, `boot`, and a resolved
 * `/@latest` target. */
export function stageOpen(
	state: ControllerState,
	view: SessionView & { kind: "session" },
	options: {
		mode: "navigate" | "boot";
		/** Non-null when the view is reached through an alias: the route keeps
		 * the alias form and initial-sync frames do not rewrite it
		 * (web/architecture.md §Session selection). Its `projectId` is the scope
		 * the URL should carry. */
		alias: { projectId: string | null } | null;
		/** User actions publish the URL at staging; a boot's URL already
		 * names the target. */
		writesRoute: boolean;
		sessionIdHint?: string;
		reply?: Reply;
	},
	epoch: number,
	transitionId: number,
	runtime: StepRuntime,
): StepOutcome {
	const port = runtime.deps.port;
	// A superseded transition never committed; remember its target so its
	// late initial sync cannot commit over the successor.
	const abandoned = state.pending ? { key: sessionKey(state.pending.view) } : state.abandoned;
	const pending: PendingTransition = {
		id: transitionId,
		intentEpoch: epoch,
		openEpoch: null,
		view,
		mode: options.mode,
		viaAlias: options.alias !== null,
		previous: state.current,
		reply: options.reply,
		synced: false,
	};
	const aliasRoute =
		options.alias === null
			? null
			: { kind: "alias" as const, alias: "latest" as const, projectId: options.alias.projectId };
	if (options.alias === null) {
		port.publish({
			kind: "stage",
			view,
			alias: null,
			route: options.writesRoute ? { kind: "session", projectId: view.projectId, stem: view.stem } : null,
		});
	} else {
		port.publish({
			kind: "stage",
			view,
			alias: { projectId: options.alias.projectId },
			route: aliasRoute,
		});
	}
	return {
		state: { ...state, pending, abandoned, intentEpoch: epoch },
		effects: [prepareEffect(view, options.sessionIdHint, transitionId, options.reply, runtime.deps)],
	};
}

/** Settle an opening transition: confirm (defensively committing the ref the
 * server already pushed), roll back to the previous view, or land on the
 * Project home — but only while the transition is still the newest intent;
 * a superseded transition settles its caller and commits nothing. Clears the
 * pending slot and the candidate either way: the transition is over. */
export function settleOpen(
	state: ControllerState,
	pending: PendingTransition,
	result: SessionResult,
	ref: SessionRef | undefined,
	deps: SessionDeps,
): ControllerState {
	// Every settlement path (confirm, rollback, Project-home fallback, a
	// cancelled straggler) settles the caller exactly once, here.
	pending.reply?.(result);
	let current = state.current;
	let abandoned = state.abandoned;
	if (state.intentEpoch === pending.intentEpoch) {
		if (result.kind === "settled") {
			// The push precedes the reply, so the sync already committed and
			// installed the attachment. A defensive commit has no generation to
			// pair with the ref, so it publishes content without claiming an
			// attachment (commands stay closed until a real frame commits).
			if (!pending.synced) {
				if (ref) commitObservation(ref, deps);
				current = { view: pending.view, attachment: null };
			}
			// This address is live again: a stale abandoned marker for it
			// must not swallow a later legitimate sync.
			abandoned = abandoned?.key === sessionKey(pending.view) ? null : abandoned;
		} else if (pending.mode === "boot") {
			current = landProjectHome(pending.view.projectId, deps.port);
		} else {
			// A navigate failure restores the last committed view: the server
			// left the previous attachment untouched, so the client must not
			// claim the new address either. The previous view's document is
			// repainted from the mirror — it holds the last committed view's
			// root (candidates promote only at commit), so the instant-switch
			// paint's snapshot goes with the address change.
			restoreView(pending.previous, deps.port, deps.getClient()?.mirror.document);
			current = pending.previous;
		}
	}
	return { ...state, current, pending: null, candidate: null };
}

// ---------------------------------------------------------------------------
// Navigation intents
// ---------------------------------------------------------------------------

/** `open` (a user action) and `boot` (the route's target, on boot and every
 * reconnect). `mode` picks the failure fallback and the seeding style:
 * navigate restores the last committed view and seeds a candidate; boot seeds
 * the live mirror and lands on the Project home. Neither is alias-addressed: a
 * resolved alias target arrives as `latestResolved`, which stages with boot
 * semantics. */
export function onOpen(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "open" } | { kind: "boot" }>,
	context: StepContext,
	runtime: StepRuntime,
): StepOutcome {
	const mode: "navigate" | "boot" = message.kind === "open" ? (message.mode ?? "navigate") : "boot";
	return stageOpen(
		state,
		message.view,
		{
			mode,
			alias: null,
			writesRoute: message.kind === "open",
			sessionIdHint: message.kind === "open" ? message.sessionIdHint : undefined,
			reply: message.reply,
		},
		context.epoch,
		runtime.nextTransitionId(),
		runtime,
	);
}

/** The cache-prepare completion: seed what the effect read, then admit the open
 * RPC — but only for the transition that still owns the intent. A cancelled
 * transition prunes its marker and admits nothing (its runtime is gone); a
 * superseded one settles `superseded` client-side, because no RPC was admitted
 * and so no settlement will ever arrive for it. */
export function onPrepared(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "prepared" }>,
	context: StepContext,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	// Cancelled by a terminal close: the caller settled at cancel time,
	// and the runtime it targeted is gone — no RPC, no seeding. Prune.
	if (state.cancelled.delete(message.transition)) return { state };
	if (runtime.isClosed()) {
		// The owner closed while its cache read was in flight: a closed
		// instance starts no new work, so this completion sends no RPC
		// and publishes nothing. It still settles its caller.
		if (state.pending !== null && state.pending.id === message.transition) {
			return { state: settleOpen(state, state.pending, CLOSED, undefined, deps) };
		}
		message.reply?.(CLOSED);
		return { state };
	}
	const pending = state.pending;
	if (pending === null || pending.id !== message.transition || state.intentEpoch !== pending.intentEpoch) {
		// Admission gate: a superseded transition sends nothing. The server
		// serializes attachment transitions in arrival order, so a late open
		// RPC from an abandoned intent could attach the abandoned session
		// after the successor's command — the connection would end up
		// attached to a session the UI no longer shows. The caller settles
		// client-side: nothing ran, nothing failed. No RPC was admitted, so
		// no settlement will arrive for it — the slot it still holds is
		// cleared here.
		const result: SessionResult = { kind: "superseded" };
		message.reply?.(result);
		if (pending !== null && pending.id === message.transition) {
			return { state: { ...state, pending: null, candidate: null } };
		}
		return { state };
	}
	// The owner's cache read seeds before the RPC leaves: the candidate
	// (navigate) or the live mirror and store (boot). A superseded
	// transition's late cache read seeds nothing — the gate above returned.
	let working = state;
	let cursor: PrefixCursor | undefined;
	if (message.seed !== null) {
		const seed = message.seed;
		cursor = computeCursor(seed.records) ?? undefined;
		if (pending.mode === "navigate") {
			const doc = seedDocument(seed.records, seed.hint ?? undefined);
			// Candidate seeding (core/sync.md): the delta initial sync
			// applies to the candidate, not the live mirror.
			if (cursor !== undefined) {
				working = {
					...working,
					candidate: { sessionId: seed.sessionId, doc },
				};
			}
			// Instant switch: paint the target's cached prefix over the
			// previous view's document, so the switch reads as immediate —
			// the loading continuation marks it unconfirmed. Skipped when
			// the committed view is already this address (a re-navigate
			// must not downgrade the live authoritative document to a
			// cache snapshot) or the cache holds nothing.
			if (sessionKey(working.current.view) !== sessionKey(pending.view) && seed.records.length > 0) {
				deps.port.publish({ kind: "seed", ref: null, document: doc });
			}
		} else {
			// Boot seeding: the live mirror (and, when the cache has
			// content, the store) hold the cached prefix before the
			// initial sync applies. A reconnect reuses the richer
			// in-memory document over the cache.
			const sameSession = deps.port.renderedSessionId() === seed.sessionId && !deps.port.renderedDocumentEmpty();
			const doc = sameSession ? deps.port.renderedDocument() : seedDocument(seed.records, seed.hint ?? undefined);
			deps.getClient()?.mirror.applyReplace(doc);
			runtime.adoptCacheBase(seed.sessionId, doc);
			if (!sameSession && seed.records.length > 0) {
				deps.port.publish({ kind: "seed", ref: null, document: doc });
			}
		}
	}
	const client = deps.getClient();
	if (!client) {
		// The connection vanished mid-preparation: settle like a
		// failed RPC (the caller learns the transition never ran).
		return { state: settleOpen(working, pending, NOT_CONNECTED, undefined, deps) };
	}
	return {
		state: { ...working, pending: { ...pending, openEpoch: context.epoch } },
		effects: [openRpcEffect(client, message.view, cursor, message.transition, message.reply)],
	};
}

/** `latest` (a user press) and `bootLatest` (the route's alias at boot). Both
 * record the intent's epoch before the lookup leaves, so a resolution that
 * lands after a newer intent commits nothing. */
export function onLatest(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "latest" } | { kind: "bootLatest" }>,
	context: StepContext,
	runtime: StepRuntime,
): StepOutcome {
	const boot = message.kind === "bootLatest";
	return {
		state: { ...state, intentEpoch: context.epoch },
		effects: [latestEffect(boot, message.aliasProjectId, context.epoch, message.reply, runtime.deps)],
	};
}

/** The alias lookup's completion: stage the target under boot semantics, land
 * on what the alias scoped itself to, or settle a silent no-op. A resolution
 * that lands after a newer intent settles its caller and commits nothing. */
export function onLatestResolved(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "latestResolved" }>,
	context: StepContext,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	if (runtime.isClosed()) {
		// A closed instance admits no transition the lookup would start.
		message.reply?.(CLOSED);
		return { state };
	}
	// A resolution that lands after a newer intent commits nothing —
	// it cannot re-enter as a fresh intent over the successor's view.
	// The caller still settles: silently, like the old no-target press.
	if (state.intentEpoch !== message.epoch) {
		message.reply?.({ kind: "settled" });
		return { state };
	}
	if (!message.target) {
		if (message.boot) {
			// Nothing to open: land on what the alias scoped itself to —
			// its Project home, or the Launcher for the root form.
			message.reply?.({ kind: "settled" });
			if (message.aliasProjectId !== null) {
				return { state: { ...state, current: landProjectHome(message.aliasProjectId, deps.port) } };
			}
			deps.port.publish({ kind: "clear", destination: { kind: "launcher" } });
			return { state: { ...state, current: { view: { kind: "launcher" }, attachment: null } } };
		}
		// A user press with nothing to open: a silent no-op — but the
		// caller still settles (an await that never resolves would strand
		// a gesture, and a boot that never resolves would stall
		// useConnection's connected handoff).
		message.reply?.({ kind: "settled" });
		return { state };
	}
	const view = { kind: "session", projectId: message.target.projectId, stem: message.target.stem } as const;
	return stageOpen(
		state,
		view,
		{
			mode: "boot",
			alias: { projectId: message.aliasProjectId },
			writesRoute: !message.boot,
			reply: message.reply,
		},
		context.epoch,
		runtime.nextTransitionId(),
		runtime,
	);
}

/** Show a Project home. A boot's URL already names it, so it commits in the
 * step; a navigation must release the attachment. The detach is decided by the
 * staged intent, not the committed view alone: a pending open may already have
 * its RPC on the wire, so the server can be attached — or about to attach — to
 * a session the committed view does not name. */
export function onProject(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "project" }>,
	context: StepContext,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	if (message.mode === "boot") {
		// The URL already names the Project home; nothing to detach.
		deps.port.publish({
			kind: "stage",
			view: { kind: "project", projectId: message.projectId },
			alias: null,
			route: null,
		});
		return {
			state: {
				...state,
				current: { view: { kind: "project", projectId: message.projectId }, attachment: null },
				intentEpoch: context.epoch,
			},
		};
	}
	const wasSession = (state.pending ?? state.current).view.kind === "session";
	const effect = wasSession
		? projectDetachEffect(context.epoch, message.projectId, message.reply, deps)
		: projectSettleEffect(context.epoch, message.projectId, { kind: "settled" }, message.reply);
	return { state: { ...state, intentEpoch: context.epoch }, effects: [effect] };
}

/** Leave to the Launcher. A boot's URL already names it; a navigation must
 * release the attachment first. */
export function onLauncher(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "launcher" }>,
	context: StepContext,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	if (message.mode === "boot") {
		deps.port.publish({ kind: "clear", destination: { kind: "launcher" } });
		return {
			state: {
				...state,
				current: { view: { kind: "launcher" }, attachment: null },
				intentEpoch: context.epoch,
			},
		};
	}
	return {
		state: { ...state, intentEpoch: context.epoch },
		effects: [detachEffect(context.epoch, message.reply, deps)],
	};
}

// ---------------------------------------------------------------------------
// Transition completions
// ---------------------------------------------------------------------------

/** The open RPC's completion. A cancelled transition's stray completion settles
 * nothing (its caller settled at cancel time) and commits nothing; a superseded
 * one settles its caller with the RPC's own outcome and commits nothing. */
export function onOpenSettled(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "openSettled" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	const pending = state.pending;
	// A cancelled transition's stray RPC completion: the caller settled
	// at cancel time; prune and commit nothing.
	const cancelled = state.cancelled.delete(message.transition);
	if (pending === null || pending.id !== message.transition) {
		// A superseded transition whose RPC was already admitted: it commits
		// nothing, but its caller still settles with the RPC's outcome.
		if (!cancelled) message.reply?.(message.result);
		return { state };
	}
	return { state: settleOpen(state, pending, message.result, message.ref, deps) };
}

/** The Project-home completion: the caller settles from the step, so its await
 * resumes only after the view decision (or its supersession) is applied. The
 * home commits regardless of the detach's own outcome. */
export function onProjectSettled(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "projectSettled" }>,
	runtime: StepRuntime,
): StepOutcome {
	message.reply?.(message.result);
	if (state.intentEpoch !== message.epoch) return { state };
	runtime.deps.port.publish({
		kind: "stage",
		view: { kind: "project", projectId: message.projectId },
		alias: null,
		route: { kind: "project", projectId: message.projectId },
	});
	return {
		state: {
			...state,
			current: { view: { kind: "project", projectId: message.projectId }, attachment: null },
		},
	};
}

/** The Launcher completion: a failed detach leaves the view where it was, so
 * only a settled request publishes the clear. */
export function onLauncherSettled(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "launcherSettled" }>,
	runtime: StepRuntime,
): StepOutcome {
	message.reply?.(message.result);
	if (state.intentEpoch !== message.epoch) return { state };
	if (message.result.kind !== "settled") return { state };
	runtime.deps.port.publish({ kind: "clear", destination: { kind: "launcher" } });
	return { state: { ...state, current: { view: { kind: "launcher" }, attachment: null } } };
}

/** A creation intent (the newSession verb). It supersedes a pending open, which
 * settles without sending (or, its RPC already having left, commits nothing on
 * settlement). Nothing is staged optimistically — the address does not exist
 * until the server allocates the file — but the creation records itself, so its
 * attributed initial sync can commit the view later. */
export function onCreate(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "create" }>,
	context: StepContext,
	runtime: StepRuntime,
): StepOutcome {
	const client = runtime.deps.getClient();
	if (!client) {
		message.reply?.(NOT_CONNECTED);
		return { state };
	}
	const pending = state.pending;
	if (pending !== null) {
		pending.reply?.({ kind: "superseded" });
	}
	return {
		state: {
			...state,
			pending: null,
			candidate: null,
			creation: {
				projectId: message.projectId,
				operationId: message.operationId,
				intentEpoch: context.epoch,
				reply: message.reply,
			},
			intentEpoch: context.epoch,
		},
		effects: [createRpcEffect(client, message)],
	};
}

/** The creation RPC's completion. The push precedes the reply, so the
 * attributed sync has already committed; commit defensively only if it somehow
 * did not, and never over an address that was closed meanwhile. */
export function onCreateSettled(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "createSettled" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	const creation = state.creation;
	// A stray completion (a stale or unknown operation): the slot a
	// newer creation overwrote is not this one's to clear.
	if (creation === null || creation.operationId !== message.operationId) {
		message.reply?.(message.result);
		return { state };
	}
	// The caller settles after the commit decision below, so its await
	// never resumes before the view it awaited is published.
	creation.reply?.(message.result);
	let current = state.current;
	if (state.intentEpoch === creation.intentEpoch && message.result.kind === "settled" && message.ref) {
		// The push precedes the reply, so the attributed sync already
		// committed; commit defensively only if it somehow did not —
		// and never over an address that was closed meanwhile (the
		// abandoned marker records it).
		const key = `${message.ref.projectId}/${message.ref.stem}`;
		const rendered = deps.port.renderedAddress();
		if (
			state.abandoned?.key !== key &&
			(rendered.projectId !== message.ref.projectId || rendered.stem !== message.ref.stem)
		) {
			commitObservation(message.ref, deps);
		}
		// A committed sync already installed the attachment; otherwise
		// the defensive commit publishes content without one.
		const attached = state.current.attachment;
		const sameAttachment =
			attached !== null &&
			attached.ref.projectId === message.ref.projectId &&
			attached.ref.stem === message.ref.stem &&
			attached.ref.sessionId === message.ref.sessionId;
		if (!sameAttachment) {
			current = {
				view: { kind: "session", projectId: message.ref.projectId, stem: message.ref.stem },
				attachment: null,
			};
		}
	}
	// The creation operation is over either way: its slot frees for
	// the next creation intent.
	return { state: { ...state, current, creation: null } };
}
