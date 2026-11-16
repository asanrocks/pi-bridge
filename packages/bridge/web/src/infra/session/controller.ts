// ============================================================================
// Session controller — the browser's one owner of Session selection.
//
// Opening a Session, creating one, resolving the /@latest alias, showing a
// Project home, and leaving a view are *transitions*, not free-standing RPCs.
// A transition captures its target when it starts; its continuations use that
// capture instead of asking "which view is active now", so an older operation
// can never publish into a newer one's view.
//
// The reactor (src/core/reactor.ts) is the mechanism: one serialized mailbox
// per controller instance. The authority rule is one sentence:
//
//   a step may read and write anything; an effect may only observe and
//   return a message.
//
// Effects fetch — the target's cached prefix, the alias target, the open RPC,
// the detach RPC — and return their outcome as a completion message that
// settles the caller. Every mutation of the committed view, the candidate,
// the route, the address, or the cache base happens in a step, where the
// message's epoch is available.
//
// The controller owns *selection and the replica*: the committed view, the
// pending transition and its candidate, creation intents, the committed
// attachment, the cache base, and the document the transport's frames move.
// It buffers live operations, flushes them on its own schedule (a status
// operation is urgent), publishes the document and its revision as one write,
// and plans the cache writes that publication implies. `SessionViewPort` is
// the complete surface it publishes through, so the store, the route, and the
// address index stay one adapter's mechanics.
//
// This module is the component's implementation; `contract.ts` is its public
// surface and `index.ts` its entry. Nothing outside `session/` may import
// this file (enforced by scripts/check-bridge-boundaries.mjs).
// ============================================================================

import type {
	BridgeClient,
	Document,
	ImageContent,
	ModelRef,
	PatchOp,
	PrefixCursor,
	PullRequestItem,
	SessionInfo,
	SessionRef,
} from "../../../../src/core/index.ts";
import {
	cacheRecordsOfDocument,
	computeCursor,
	createReactor,
	getAtPath,
	isEntrySealed,
	planCacheWrites,
	planPull,
	type Reactor,
	type ReactorEffect,
	seedDocument,
	statusHintOfDocument,
} from "../../../../src/core/index.ts";
import { promoteCandidate, type SessionCandidate } from "./candidate.ts";
import type {
	CachedPrefix,
	LocalSeed,
	SessionCommands,
	SessionController,
	SessionDeps,
	SessionObservation,
	SessionResult,
	SessionSnapshot,
	SessionView,
	SessionViewPort,
} from "./contract.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The durable prefix a prepare effect read, before it becomes a candidate or
 * a mirror seed. Message-carried: the seeding step (not the effect) decides. */
type SessionSeed = CachedPrefix;

interface PendingTransition {
	/** Identity for completion matching (`prepared`/`openSettled` name it). */
	id: number;
	/** Epoch of the intent message that staged this transition. The
	 * transition may mutate the committed view only while it is still the
	 * newest intent (`state.intentEpoch === intentEpoch`). */
	intentEpoch: number;
	/** Epoch of the `prepared` message that admitted the open RPC; null
	 * while the prepare effect is still in flight. */
	openEpoch: number | null;
	view: SessionView & { kind: "session" };
	mode: "navigate" | "boot";
	viaAlias: boolean;
	/** The last committed view, restored when a navigate-mode open fails. */
	previous: { view: SessionView; sessionId: string | null };
	/** Settles the caller from the step that decides this transition's
	 * outcome (a cancel that settles first wins; a later fire is a no-op). */
	reply: Reply | undefined;
	synced: boolean;
}

interface ControllerState {
	/** The committed view and its durable session id (null until the
	 * initial sync establishes it). */
	current: { view: SessionView; sessionId: string | null };
	/** At most one session-opening transition in flight. */
	pending: PendingTransition | null;
	/** The candidate document seeded for the pending transition (ADR 09).
	 * Transition state, written only by steps — seeded by `prepared`,
	 * consumed by the promoting `sync`, discarded at settlement. */
	candidate: SessionCandidate | null;
	/** The most recently superseded or closed target whose late initial sync
	 * may still arrive; it must not commit over the successor. Server
	 * ordering means only the latest abandoned target can still deliver. */
	abandoned: { key: string } | null;
	/** The current creation intent, if any: the operation id of the newest
	 * `newSession` transition and the epoch it was admitted under. A
	 * creation's initial sync carries its operation id, so the sync commits
	 * only while this intent is still the newest one. */
	creation: {
		projectId: string;
		operationId: string;
		intentEpoch: number;
		/** Settles the creation's caller from the completion step. */
		reply: Reply | undefined;
	} | null;
	/** The attachment generation of the committed observation (ADR 19): the
	 * generation of the initial-sync frame that committed the current view.
	 * A frame from another generation — an older attachment on this socket —
	 * never re-asserts the view and a stale close never ends it, even when
	 * the address is unchanged. Null before the first committed sync (a
	 * seeded or restored view). */
	committedGeneration: number | null;
	/** The epoch of the last applied navigation intent (open, boot, latest,
	 * bootLatest, project, launcher). The newest intent owns view mutations:
	 * every commit point compares against it. */
	intentEpoch: number;
	/** Transitions cancelled by a terminal close: the caller settled at
	 * cancel time, and the transition's prepare must not admit an RPC (the
	 * server runtime it targeted is gone). Pruned when the transition's own
	 * completion arrives. */
	cancelled: Set<number>;
}

type Reply = (result: SessionResult) => void;

const NOT_CONNECTED: SessionResult = { ok: false, error: "not connected" };

/** An RPC reply's error field is JsonValue on the wire; keep a result's error
 * a string so callers can toast it directly. */
function errorMessage(value: unknown, fallback: string): string {
	return typeof value === "string" && value !== "" ? value : fallback;
}

function errorText(error: unknown, fallback: string): string {
	return error instanceof Error && error.message !== "" ? error.message : fallback;
}

type ControllerMessage =
	// User navigation: sidebar, history, alias button. `mode` distinguishes
	// the navigate staging (candidate switch, rollback) from the boot
	// staging (mirror seeding, Project-home fallback); the `@latest` flow
	// stages with boot semantics after its resolution.
	| {
			kind: "open";
			view: SessionView & { kind: "session" };
			sessionIdHint?: string;
			mode?: "navigate" | "boot";
			reply?: Reply;
	  }
	// Route/reconnect-driven open (the URL already names the target).
	| { kind: "boot"; view: SessionView & { kind: "session" }; reply?: Reply }
	// Alias resolution (user press / boot-reconnect). The completion of the
	// lookup effect: it carries the epoch of the intent that started it, so
	// a resolution that lands after a newer intent commits nothing. The alias's
	// scope is part of the intent: the root form spans Projects, a Project's
	// `@latest` resolves inside it.
	| { kind: "latest"; aliasProjectId: string | null; reply?: Reply }
	| { kind: "bootLatest"; aliasProjectId: string | null; reply?: Reply }
	| {
			kind: "latestResolved";
			epoch: number;
			boot: boolean;
			aliasProjectId: string | null;
			target: SessionInfo | null;
			reply?: Reply;
	  }
	// Cache-prepare completion: carries the transition it belongs to, the
	// target it captured at staging, and the cached prefix it read. The step
	// seeds (or, when superseded, settles the caller and admits nothing —
	// see the admission gate) and admits the open RPC for the owning
	// transition only.
	| {
			kind: "prepared";
			transition: number;
			view: SessionView & { kind: "session" };
			reply: Reply | undefined;
			seed: SessionSeed | null;
	  }
	// The open RPC's completion.
	| {
			kind: "openSettled";
			transition: number;
			result: SessionResult;
			ref?: SessionRef;
			/** Settles a superseded straggler's caller (its pending slot is gone). */
			reply?: Reply;
	  }
	| { kind: "project"; projectId: string; mode: "navigate" | "boot"; reply?: Reply }
	| { kind: "projectSettled"; epoch: number; projectId: string; result: SessionResult; reply?: Reply }
	| { kind: "launcher"; mode: "navigate" | "boot"; reply?: Reply }
	| { kind: "launcherSettled"; epoch: number; result: SessionResult; reply?: Reply }
	// A creation intent (the newSession verb): the operation id is minted
	// here, recorded as the current creation, and carried by the RPC effect.
	// The server's reply and the transition's initial-sync frame both carry
	// it back, so both can be attributed to the intent that admitted them.
	| {
			kind: "create";
			projectId: string;
			text: string;
			operationId: string;
			images?: ImageContent[];
			model?: ModelRef;
			thinkingLevel?: string;
			reply?: Reply;
	  }
	// The creation RPC's completion.
	| {
			kind: "createSettled";
			operationId: string;
			result: SessionResult;
			ref?: SessionRef;
			reply?: Reply;
	  }
	// The host's terminal ownership push for an address, carrying the
	// attachment generation it severed (ADR 19) — required on every
	// observation frame.
	| { kind: "closed"; projectId: string; stem: string; generation: number }
	// The daemon's routing table lost Projects: a registration withdrew or died.
	// Their homes and Sessions have nowhere to be, and no attachment describes
	// the loss (the Daemon severed each attachment through `closed`).
	| { kind: "projectsRemoved"; projectIds: string[] }
	// An address-bearing initial-sync frame (replace: ops null; cursor-aware
	// delta: ops set), delivered by the connection pipeline as a typed
	// observation event. `operationId` is present when the frame was emitted
	// by a newSession transition; `generation` names the attachment whose
	// stream the frame belongs to (ADR 19) and is required on every
	// observation frame.
	| {
			kind: "sync";
			ref: SessionRef;
			ops: PatchOp[] | null;
			operationId?: string;
			generation: number;
	  }
	// A cache-first local restore completed (ADR 09, value-only per ADR 19):
	// the values the cache read produced. The controller decides whether they
	// become visible — the restore itself writes nothing.
	| { kind: "localSeed"; seed: LocalSeed };

// ---------------------------------------------------------------------------
// Effects — value-only. Each observes and returns a completion message; the
// step that receives it decides the outcome and settles the caller, so a
// caller's await resumes only after the decision it awaited was applied. No
// effect writes the view, the candidate, the route, the address, or the cache
// base.
// ---------------------------------------------------------------------------

/**
 * The cache-prepare effect for an opening transition: read the target's
 * cached prefix (records + status hint). Value-only — the seeding that uses
 * this data happens in the `prepared` step, where the epoch is available.
 */
function prepareEffect(
	view: SessionView & { kind: "session" },
	sessionIdHint: string | undefined,
	transition: number,
	reply: Reply | undefined,
	deps: SessionDeps,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			try {
				const sessionId = sessionIdHint ?? deps.lookupSessionId(view.projectId, view.stem);
				let seed: SessionSeed | null = null;
				if (sessionId) {
					try {
						const { records, hint } = await (await deps.entryCache()).loadSession(sessionId);
						seed = { sessionId, records, hint };
					} catch {
						seed = null; // cache read failure: plain open, full replace
					}
				}
				return { kind: "prepared", transition, view, reply, seed };
			} catch (error) {
				// Effect bug: fail the transition — the step rolls back (or lands
				// on the Project home) and settles the caller there.
				return {
					kind: "openSettled",
					transition,
					result: { ok: false, error: errorText(error, "navigation failed") },
				};
			}
		},
	};
}

/** The open RPC effect. Value-only: sends the RPC and returns its outcome.
 * The commit, the rollback, the fallback, and the caller's settlement are all
 * the step's — a caller therefore never reads published state before the
 * decision it awaited has been applied. */
function openRpcEffect(
	client: BridgeClient,
	view: SessionView & { kind: "session" },
	cursor: PrefixCursor | undefined,
	transition: number,
	reply: Reply | undefined,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			try {
				const rpc = await client.openSession(view.projectId, view.stem, cursor);
				if (rpc?.ok) {
					return { kind: "openSettled", transition, result: { ok: true }, ref: rpc.session, reply };
				}
				return {
					kind: "openSettled",
					transition,
					result: { ok: false, error: errorMessage(rpc?.error, "open session failed") },
					reply,
				};
			} catch (error) {
				return {
					kind: "openSettled",
					transition,
					result: { ok: false, error: errorText(error, "open session failed") },
					reply,
				};
			}
		},
	};
}

/** The creation RPC effect (the newSession verb). Value-only: sends the
 * RPC carrying the creation's operation id and returns its outcome — the
 * server stamps the same id onto the transition's initial-sync frame, so
 * the commit decision in the step can attribute both. */
function createRpcEffect(
	client: BridgeClient,
	message: ControllerMessage & { kind: "create" },
): ReactorEffect<ControllerMessage> {
	const { projectId, text, operationId, images, model, thinkingLevel, reply } = message;
	return {
		run: async () => {
			try {
				const rpc = await client.newSession(projectId, text, { operationId, images, model, thinkingLevel });
				if (rpc?.ok) {
					return { kind: "createSettled", operationId, result: { ok: true }, ref: rpc.session, reply };
				}
				return {
					kind: "createSettled",
					operationId,
					result: { ok: false, error: errorMessage(rpc?.error, "new session failed") },
					reply,
				};
			} catch (error) {
				return {
					kind: "createSettled",
					operationId,
					result: { ok: false, error: errorText(error, "new session failed") },
					reply,
				};
			}
		},
	};
}

/** Resolve the `@latest` alias target (ADR 13) inside its scope: the most
 * recently active live Session in scope, else the most recent durable Session
 * there. Value-only: the resolution returns as a completion carrying the epoch
 * of the intent that started it, so a lookup that lands after a newer intent is
 * ignored by one comparison — it cannot re-enter as a fresh intent. */
function latestEffect(
	boot: boolean,
	aliasProjectId: string | null,
	epoch: number,
	reply: Reply | undefined,
	deps: SessionDeps,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			// The resolution is a value: the `latestResolved` step decides what
			// it means (stage the target, land on the alias's scope, or settle a
			// silent no-op) and settles the caller there.
			const client = deps.getClient();
			if (!client) return { kind: "latestResolved", epoch, boot, aliasProjectId, target: null, reply };
			try {
				const row = await deps.resolveLatest(client, aliasProjectId);
				return { kind: "latestResolved", epoch, boot, aliasProjectId, target: row, reply };
			} catch {
				return { kind: "latestResolved", epoch, boot, aliasProjectId, target: null, reply };
			}
		},
	};
}

/** Release the server-side attachment (the Project-home / Launcher
 * transitions). Value-only: the outcome settles the caller; the commit
 * decision is the step's. */
function detachEffect(epoch: number, reply: Reply | undefined, deps: SessionDeps): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			const client = deps.getClient();
			if (!client) return { kind: "launcherSettled", epoch, result: NOT_CONNECTED, reply };
			try {
				const rpc = await client.detach();
				const result: SessionResult = rpc?.ok
					? { ok: true }
					: { ok: false, error: errorMessage(rpc?.error, "detach failed") };
				return { kind: "launcherSettled", epoch, result, reply };
			} catch (error) {
				return {
					kind: "launcherSettled",
					epoch,
					result: { ok: false, error: errorText(error, "detach failed") },
					reply,
				};
			}
		},
	};
}

// ---------------------------------------------------------------------------
// Step helpers
// ---------------------------------------------------------------------------

function sessionKey(view: SessionView): string {
	return view.kind === "session" ? `${view.projectId}/${view.stem}` : "";
}

/** Commit an address-bearing initial sync as one store write: the address,
 * the durable session id, the document, and its revision all become visible
 * together (no subscriber observes a new document under an old address, or
 * the reverse), the address is remembered, and the route is written unless
 * the alias view holds it (ADR 13). The document is the mirror's — it holds
 * the frame the pipeline just applied (promoted, for a delta). */
function commitObservation(ref: SessionRef, deps: SessionDeps): void {
	const mirror = deps.getClient()?.mirror;
	if (mirror !== undefined) {
		deps.port.commitObservation(ref, mirror.document, mirror.revision);
	} else {
		// No client (tests without a mirror): the address pair alone — the
		// document will be published with the next frame.
		deps.port.commitAddress(ref.projectId, ref.stem, ref.sessionId);
	}
}

/** Restore a committed view after a failed navigate-mode open: the address,
 * the session id, and the route all describe the view the client actually
 * holds server-side. `doc` republishes the view's document — the mirror
 * holds the last committed view's root, so the instant-switch paint's
 * snapshot must not survive the rollback. */
function restoreView(
	previous: { view: SessionView; sessionId: string | null },
	port: SessionViewPort,
	doc?: Document,
): void {
	port.restoreView(previous.view, previous.sessionId, doc);
}

/** Land a boot-mode failure on the Project home (ADR 11): the stem no longer
 * resolves (deleted file, or an unflushed session after a daemon restart),
 * so the staged address, the identity, and the alias flag all go. */
function landProjectHome(projectId: string, port: SessionViewPort): { view: SessionView; sessionId: string | null } {
	port.setAddressViaAlias(false);
	port.clearSession(projectId);
	port.writeRoute({ kind: "project", projectId });
	return { view: { kind: "project", projectId }, sessionId: null };
}

/** Land on the global Launcher: the address, the session identity, and the
 * alias flag all go, because no Project is left to retain — the Project home is
 * exactly the address that stopped existing. */
function landLauncher(port: SessionViewPort): { view: SessionView; sessionId: string | null } {
	port.setAddressViaAlias(false);
	port.clearSession();
	port.writeRoute({ kind: "launcher" });
	return { view: { kind: "launcher" }, sessionId: null };
}

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

/** Stage an opening transition: optimistic address (and, for user actions,
 * route), supersede the previous pending transition, and admit the
 * value-only prepare effect. Shared by `open`, `boot`, and a resolved
 * `/@latest` target. */
function stageOpen(
	state: ControllerState,
	view: SessionView & { kind: "session" },
	options: {
		mode: "navigate" | "boot";
		/** Non-null when the view is reached through an alias: the route keeps
		 * the alias form and initial-sync frames do not rewrite it (ADR 13).
		 * Its `projectId` is the scope the URL should carry. */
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
): { state: ControllerState; effects: ReactorEffect<ControllerMessage>[] } {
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
	port.setAddressViaAlias(options.alias !== null);
	port.stageAddress(view.projectId, view.stem);
	if (options.writesRoute) {
		if (options.alias !== null) {
			port.writeRoute({ kind: "alias", alias: "latest", projectId: options.alias.projectId });
		} else {
			port.writeRoute({ kind: "session", projectId: view.projectId, stem: view.stem });
		}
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
function settleOpen(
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
		if (result.ok) {
			// The push precedes the reply, so the sync already committed;
			// commit defensively only if it somehow did not.
			if (!pending.synced && ref) commitObservation(ref, deps);
			current = { view: pending.view, sessionId: ref?.sessionId ?? state.current.sessionId };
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

/** What one instance's step may reach: the injected world, the instance's
 * transition counter and cache base, and whether the instance has closed. */
interface StepRuntime {
	readonly deps: SessionDeps;
	nextTransitionId(): number;
	/** Install the pre-promotion document as the cache write base. */
	adoptCacheBase(sessionId: string, doc: Document): void;
	/** A closed instance admits no new externally visible work. */
	isClosed(): boolean;
}

const CLOSED: SessionResult = { ok: false, error: "navigation closed" };

function applyMessage(
	state: ControllerState,
	message: ControllerMessage,
	context: { epoch: number; send(message: ControllerMessage): void },
	runtime: StepRuntime,
): { state: ControllerState; effects?: ReactorEffect<ControllerMessage>[] } {
	const { deps } = runtime;
	switch (message.kind) {
		case "open":
		case "boot": {
			// `mode` picks the failure fallback and the seeding style:
			// navigate restores the last committed view and seeds a
			// candidate; boot seeds the live mirror and lands on the
			// Project home. Neither is alias-addressed: a resolved alias
			// target arrives as `latestResolved`, which stages with boot
			// semantics.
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

		case "prepared": {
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
				const result: SessionResult = { ok: false, error: "superseded", superseded: true };
				message.reply?.(result);
				if (pending !== null && pending.id === message.transition) {
					return { state: { ...state, pending: null, candidate: null } };
				}
				return { state };
			}
			// The owner's cache read seeds before the RPC leaves: the candidate
			// (navigate) or the live mirror and store (boot). A superseded
			// transition's late cache read seeds nothing — the gate above returned.
			let cursor: PrefixCursor | undefined;
			if (message.seed !== null) {
				const seed = message.seed;
				cursor = computeCursor(seed.records) ?? undefined;
				if (pending.mode === "navigate") {
					const doc = seedDocument(seed.records, seed.hint ?? undefined);
					// Candidate seeding (ADR 09): the delta initial sync
					// applies to the candidate, not the live mirror.
					if (cursor !== undefined) {
						state = {
							...state,
							candidate: { sessionId: seed.sessionId, doc },
						};
					}
					// Instant switch: paint the target's cached prefix over the
					// previous view's document, so the switch reads as immediate —
					// the loading continuation marks it unconfirmed. Skipped when
					// the committed view is already this address (a re-navigate
					// must not downgrade the live authoritative document to a
					// cache snapshot) or the cache holds nothing.
					if (sessionKey(state.current.view) !== sessionKey(pending.view) && seed.records.length > 0) {
						deps.port.paintLocalDocument(doc);
					}
				} else {
					// Boot seeding: the live mirror (and, when the cache has
					// content, the store) hold the cached prefix before the
					// initial sync applies. A reconnect reuses the richer
					// in-memory document over the cache.
					const sameSession =
						deps.port.renderedSessionId() === seed.sessionId && !deps.port.renderedDocumentEmpty();
					const doc = sameSession
						? deps.port.renderedDocument()
						: seedDocument(seed.records, seed.hint ?? undefined);
					deps.getClient()?.mirror.applyReplace(doc);
					runtime.adoptCacheBase(seed.sessionId, doc);
					if (!sameSession && seed.records.length > 0) {
						deps.port.paintLocalDocument(doc);
					}
				}
			}
			const client = deps.getClient();
			if (!client) {
				// The connection vanished mid-preparation: settle like a
				// failed RPC (the caller learns the transition never ran).
				return { state: settleOpen(state, pending, NOT_CONNECTED, undefined, deps) };
			}
			const cursorHint = cursor ?? (message.seed ? (computeCursor(message.seed.records) ?? undefined) : undefined);
			return {
				state: { ...state, pending: { ...pending, openEpoch: context.epoch } },
				effects: [openRpcEffect(client, message.view, cursorHint, message.transition, message.reply)],
			};
		}

		case "latest":
		case "bootLatest": {
			const boot = message.kind === "bootLatest";
			return {
				state: { ...state, intentEpoch: context.epoch },
				effects: [latestEffect(boot, message.aliasProjectId, context.epoch, message.reply, deps)],
			};
		}

		case "latestResolved": {
			if (runtime.isClosed()) {
				// A closed instance admits no transition the lookup would start.
				message.reply?.(CLOSED);
				return { state };
			}
			// A resolution that lands after a newer intent commits nothing —
			// it cannot re-enter as a fresh intent over the successor's view.
			// The caller still settles: silently, like the old no-target press.
			if (state.intentEpoch !== message.epoch) {
				message.reply?.({ ok: true });
				return { state };
			}
			if (!message.target) {
				if (message.boot) {
					// Nothing to open: land on what the alias scoped itself to —
					// its Project home, or the Launcher for the root form.
					message.reply?.({ ok: true });
					if (message.aliasProjectId !== null) {
						return { state: { ...state, current: landProjectHome(message.aliasProjectId, deps.port) } };
					}
					deps.port.clearSession();
					deps.port.writeRoute({ kind: "launcher" });
					return { state: { ...state, current: { view: { kind: "launcher" }, sessionId: null } } };
				}
				// A user press with nothing to open: a silent no-op — but the
				// caller still settles (an await that never resolves would strand
				// a gesture, and a boot that never resolves would stall
				// useConnection's connected handoff).
				message.reply?.({ ok: true });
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

		case "project": {
			if (message.mode === "boot") {
				// The URL already names the Project home; nothing to detach.
				deps.port.stageAddress(message.projectId, null);
				return {
					state: {
						...state,
						current: { view: { kind: "project", projectId: message.projectId }, sessionId: null },
						intentEpoch: context.epoch,
					},
				};
			}
			// A pending open may already have its RPC on the wire (admitted while
			// it owned the view), so the server can be attached — or about to
			// attach — to a session the committed view does not name. The staged
			// intent decides the detach, not the committed view alone: reading
			// only `current` left the server attached to the pending open's
			// session while the UI showed the Project home.
			const wasSession = (state.pending ?? state.current).view.kind === "session";
			const epoch = context.epoch;
			const reply = message.reply;
			const projectId = message.projectId;
			const effect: ReactorEffect<ControllerMessage> = {
				run: async () => {
					const client = deps.getClient();
					if (!client || !wasSession) {
						return { kind: "projectSettled", epoch, projectId, result: { ok: true }, reply };
					}
					try {
						const rpc = await client.detach();
						const result: SessionResult = rpc?.ok
							? { ok: true }
							: { ok: false, error: errorMessage(rpc?.error, "detach failed") };
						return { kind: "projectSettled", epoch, projectId, result, reply };
					} catch (error) {
						// A failed detach reports to the caller, but the Project home
						// commits regardless (the address change is not conditional
						// on it).
						return {
							kind: "projectSettled",
							epoch,
							projectId,
							result: { ok: false, error: errorText(error, "detach failed") },
							reply,
						};
					}
				},
			};
			return { state: { ...state, intentEpoch: context.epoch }, effects: [effect] };
		}

		case "launcher": {
			if (message.mode === "boot") {
				deps.port.clearSession();
				deps.port.writeRoute({ kind: "launcher" });
				return {
					state: {
						...state,
						current: { view: { kind: "launcher" }, sessionId: null },
						intentEpoch: context.epoch,
					},
				};
			}
			return {
				state: { ...state, intentEpoch: context.epoch },
				effects: [detachEffect(context.epoch, message.reply, deps)],
			};
		}

		case "openSettled": {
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

		case "projectSettled": {
			// The caller settles from the step: its await resumes only after the
			// view decision (or its supersession) is applied.
			message.reply?.(message.result);
			if (state.intentEpoch !== message.epoch) return { state };
			deps.port.setAddressViaAlias(false);
			deps.port.stageAddress(message.projectId, null);
			deps.port.writeRoute({ kind: "project", projectId: message.projectId });
			return {
				state: { ...state, current: { view: { kind: "project", projectId: message.projectId }, sessionId: null } },
			};
		}

		case "launcherSettled": {
			message.reply?.(message.result);
			if (state.intentEpoch !== message.epoch) return { state };
			if (!message.result.ok) return { state };
			deps.port.setAddressViaAlias(false);
			deps.port.clearSession();
			deps.port.writeRoute({ kind: "launcher" });
			return { state: { ...state, current: { view: { kind: "launcher" }, sessionId: null } } };
		}

		case "create": {
			const client = deps.getClient();
			if (!client) {
				message.reply?.(NOT_CONNECTED);
				return { state };
			}
			// A creation is the newest intent: it supersedes a pending open,
			// which settles without sending (or, its RPC already having left,
			// commits nothing on settlement). Nothing is staged optimistically
			// — the address does not exist until the server allocates the
			// file — but the creation records itself, so its attributed
			// initial sync can commit the view later.
			const pending = state.pending;
			if (pending !== null) {
				pending.reply?.({ ok: false, error: "superseded", superseded: true });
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

		case "createSettled": {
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
			if (state.intentEpoch === creation.intentEpoch && message.result.ok && message.ref) {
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
				current = {
					view: { kind: "session", projectId: message.ref.projectId, stem: message.ref.stem },
					sessionId: message.ref.sessionId,
				};
			}
			// The creation operation is over either way: its slot frees for
			// the next creation intent.
			return { state: { ...state, current, creation: null } };
		}

		case "closed": {
			// The host's terminal ownership push: the runtime behind an address
			// ended, so nothing for that address can commit or roll back a view
			// anymore. Two paths process it, and only the second is gated:
			//
			//   - A pending transition targeting the address is cancelled
			//     unconditionally. The close may name the attachment that
			//     transition is still acquiring — the server-side attach and the
			//     close crossed on the wire — so its generation is one the controller
			//     has not committed (and may never commit). The runtime is gone;
			//     the open must not attach to a corpse whatever the close names.
			//   - The committed view may be ended only when the close names the
			//     committed attachment (ADR 19): a close from any other
			//     attachment — same address or not — describes an observation the
			//     view does not hold. A null committed generation means no
			//     observation is committed, so nothing is ended.
			const key = `${message.projectId}/${message.stem}`;
			let pending = state.pending;
			let current = state.current;
			const cancelled = state.cancelled;
			// A pending transition targeting the closed address is cancelled:
			// its caller settles here, its prepare admits no RPC (the runtime
			// it targeted is gone), and its late sync and reply commit nothing.
			let cancelledTarget = false;
			if (pending !== null && sessionKey(pending.view) === key) {
				pending.reply?.({ ok: false, error: "session closed" });
				cancelled.add(pending.id);
				pending = null;
				cancelledTarget = true;
			}
			const endsCommitted =
				state.committedGeneration === message.generation &&
				current.view.kind === "session" &&
				sessionKey(current.view) === key;
			if (!cancelledTarget && !endsCommitted) {
				// A stale close (or one for an address nothing here holds): it
				// describes an observation the view does not hold.
				return { state };
			}
			// The closed address must not survive as a rollback target either:
			// a transition in flight to another address would otherwise
			// "restore" the dead session on failure.
			if (
				pending !== null &&
				pending.previous.view.kind === "session" &&
				sessionKey(pending.previous.view) === key
			) {
				pending = {
					...pending,
					previous: { view: { kind: "project", projectId: message.projectId }, sessionId: null },
				};
			}
			const rendered = deps.port.renderedAddress();
			if (rendered.projectId === message.projectId && rendered.stem === message.stem) {
				// The rendered Session's runtime ended: the document can never
				// progress again, so the address, the session id, and the route all
				// go. The Project home is the fallback only while the Project is still
				// routed: a withdrawn Worker took its homes with it, and landing there
				// would show one whose history no longer exists until the aggregate
				// removes it a frame later.
				if (deps.port.projectUnavailable(message.projectId)) {
					current = landLauncher(deps.port);
				} else {
					deps.port.clearSession(message.projectId);
					deps.port.writeRoute({ kind: "project", projectId: message.projectId });
					current = { view: { kind: "project", projectId: message.projectId }, sessionId: null };
				}
			}
			return { state: { ...state, pending, current, cancelled, abandoned: { key } } };
		}

		case "projectsRemoved": {
			// A Worker withdrew, so the Daemon routes none of its Projects: their
			// homes and Sessions stopped existing. Unlike a terminal close — which
			// retains the Project to land on its home — there is no address to land
			// on, so the committed view falls back to the launcher. A pending
			// transition to one of those Projects is cancelled the way a closed
			// target cancels one: its runtime went with the Worker, so its prepare
			// must admit no RPC, and its late sync and reply commit nothing.
			const gone = new Set(message.projectIds);
			let pending = state.pending;
			let cancelledTarget = false;
			if (pending !== null && gone.has(pending.view.projectId)) {
				pending.reply?.({ ok: false, error: "project removed" });
				state.cancelled.add(pending.id);
				pending = null;
				cancelledTarget = true;
			}
			// A rollback target that stopped existing must not be restored when
			// the in-flight transition fails.
			if (
				pending !== null &&
				pending.previous.view.kind !== "launcher" &&
				gone.has(pending.previous.view.projectId)
			) {
				pending = { ...pending, previous: { view: { kind: "launcher" }, sessionId: null } };
			}
			const endsCommitted = state.current.view.kind !== "launcher" && gone.has(state.current.view.projectId);
			if (!cancelledTarget && !endsCommitted) {
				return pending === state.pending ? { state } : { state: { ...state, pending } };
			}
			// A cancelled transition had staged its target's address and route, so
			// the store names an address no view holds. Republish the committed one
			// — a cancelled prepare never promoted a candidate, so the mirror still
			// holds its root — or the launcher when the committed view is the one
			// that went away.
			let current = state.current;
			if (endsCommitted) {
				current = landLauncher(deps.port);
			} else if (cancelledTarget) {
				deps.port.restoreView(current.view, current.sessionId, deps.getClient()?.mirror.document);
			}
			return {
				state: {
					...state,
					pending,
					current,
					committedGeneration: endsCommitted ? null : state.committedGeneration,
				},
			};
		}

		case "sync": {
			const ref = message.ref;
			const pending = state.pending;
			if (pending !== null) {
				const matches = pending.view.projectId === ref.projectId && pending.view.stem === ref.stem;
				if (!matches) {
					// A superseded transition's initial sync: the server
					// serialized both opens, and this one lost. It commits
					// nothing; the successor's sync follows on the wire.
					return { state };
				}
				if (state.intentEpoch !== pending.intentEpoch) {
					// A newer intent owns the view; the pending transition's
					// sync commits nothing.
					return { state };
				}
				if (message.ops !== null) {
					// Promote the candidate the prepare seeded: the mirror's own
					// application of this delta ran against the old-session
					// base and is discarded (ADR 09).
					const promoted =
						state.candidate !== null ? promoteCandidate(state.candidate, ref.sessionId, message.ops) : null;
					if (promoted) {
						deps.getClient()?.mirror.applyReplace(promoted.doc);
						runtime.adoptCacheBase(ref.sessionId, promoted.before);
					}
				}
				commitObservation(ref, deps);
				return {
					state: {
						...state,
						current: { view: pending.view, sessionId: ref.sessionId },
						pending: { ...pending, synced: true },
						candidate: null,
						committedGeneration: message.generation,
					},
				};
			}
			// No pending transition: a creation's initial sync (attributed), or a
			// re-assert of the already-rendered address. Both are admission-gated,
			// not exclusion-guarded: an unattributed frame may only re-assert (a
			// new address has no identity to prove its intent, so it commits
			// nothing), and an attributed frame commits only while its creation
			// is still the newest intent. A superseded or closed target's late
			// sync therefore cannot commit over the successor — unless it
			// re-asserts the already-rendered address, which is idempotent by
			// definition and never a takeover.
			const key = `${ref.projectId}/${ref.stem}`;
			const reasserts = state.current.view.kind === "session" && sessionKey(state.current.view) === key;
			if (message.operationId !== undefined) {
				const creation = state.creation;
				if (
					creation === null ||
					creation.operationId !== message.operationId ||
					state.intentEpoch !== creation.intentEpoch ||
					state.abandoned?.key === key
				) {
					// A superseded or cancelled creation (or one whose address was
					// closed while it was in flight): its sync selects nothing.
					return { state };
				}
				commitObservation(ref, deps);
				return {
					state: {
						...state,
						current: {
							view: { kind: "session", projectId: ref.projectId, stem: ref.stem },
							sessionId: ref.sessionId,
						},
						committedGeneration: message.generation,
						abandoned: state.abandoned?.key === key ? null : state.abandoned,
					},
				};
			}
			if (!reasserts) {
				// Unattributed and not a re-assert: it names a view nothing
				// admitted. (The abandoned marker's check is subsumed — a
				// non-reasserting frame never commits.)
				return { state };
			}
			// A re-assert must come from the committed attachment: the generation
			// names the attachment the frame belongs to, so a mismatch — or a null
			// committed generation, meaning no observation is committed — is a
			// frame the view does not hold (ADR 19).
			if (state.committedGeneration !== message.generation) {
				return { state };
			}
			commitObservation(ref, deps);
			return {
				state: {
					...state,
					current: {
						view: { kind: "session", projectId: ref.projectId, stem: ref.stem },
						sessionId: ref.sessionId,
					},
					committedGeneration: message.generation,
					abandoned: state.abandoned?.key === key ? null : state.abandoned,
				},
			};
		}

		case "localSeed": {
			// A cache-first restore's values arrived (ADR 09); the controller decides
			// whether they become visible (ADR 19). The guard reads the port's
			// own publications on purpose: the controller maintains exactly the
			// invariants it reads — the address is staged before the RPC
			// resolves, and the durable session id lands only with an
			// address-bearing initial sync — so a stale cache read can never
			// overwrite wire data.
			const { projectId, stem, sessionId, doc } = message.seed;
			const rendered = deps.port.renderedAddress();
			const unclaimed = rendered.projectId === null && rendered.stem === null;
			const matchesEmpty =
				rendered.projectId === projectId && rendered.stem === stem && deps.port.renderedDocumentEmpty();
			// A published session id means an address-bearing frame already landed
			// — even for an empty session — so the wire is authoritative.
			if ((!unclaimed && !matchesEmpty) || deps.port.renderedSessionId() !== null) return { state };
			// Address first, then the id (the pipeline's ordering rule):
			// staging unbinds a stale id on an address change, so the pair must
			// land in this order.
			deps.port.stageAddress(projectId, stem);
			deps.port.publishSessionId(sessionId);
			// A local paint is a publication outside the mirror: the store's own
			// revision counter advances, exactly like the restore path it replaces.
			deps.port.paintLocalDocument(doc);
			return { state };
		}
	}
}

// ---------------------------------------------------------------------------
// The controller
// ---------------------------------------------------------------------------

/** The hidden-tab publication interval: backgrounded tabs suspend animation
 * frames, so a scheduled frame flush would never run while hidden. */
const HIDDEN_FLUSH_MS = 1_000;

/** Pull retry backoff: a one-second base, doubling, capped. A failed or
 * not-yet-filled read retries through the render cadence, never in a loop. */
const PULL_RETRY_BASE_MS = 1_000;
const PULL_RETRY_CAP_MS = 30_000;

/** Creation operation ids are unique for the process, not per instance: an
 * initial-sync frame attributed to a creation must never match a newer
 * controller's creation after this component is replaced (a test reset, a page
 * that rebuilds its connection). A counter is not ownership state. */
let nextOperationId = 1;

/** A fresh state per instance: the cancelled set is the one mutable value, so
 * it must not be shared between two controllers. */
function initialState(): ControllerState {
	return {
		current: { view: { kind: "launcher" }, sessionId: null },
		pending: null,
		candidate: null,
		abandoned: null,
		creation: null,
		committedGeneration: null,
		intentEpoch: 0,
		cancelled: new Set<number>(),
	};
}

/** The requested target, when one is in flight. A superseded creation keeps
 * its slot until its own completion; the newer open wins the snapshot, which
 * is the same rule the step applies to commits. */
function pendingOf(state: ControllerState): SessionSnapshot["pending"] {
	if (state.pending !== null) {
		return {
			kind: "open",
			target: { projectId: state.pending.view.projectId, stem: state.pending.view.stem },
			mode: state.pending.mode,
			committed: state.pending.synced,
		};
	}
	if (state.creation !== null) {
		return {
			kind: "create",
			projectId: state.creation.projectId,
			operationId: state.creation.operationId,
		};
	}
	return null;
}

function snapshotOf(state: ControllerState): SessionSnapshot {
	return {
		view: state.current.view,
		sessionId: state.current.sessionId,
		generation: state.committedGeneration,
		pending: pendingOf(state),
	};
}

/** The publication gate. A closed instance still drains its admitted work —
 * effects settle, callers settle — but nothing it decides afterwards may reach
 * the store, the route, or the address index: those belong to the successor
 * or to a page that is going away. Reads pass through; only writes are gated. */
function publishingPort(port: SessionViewPort, isClosed: () => boolean): SessionViewPort {
	return {
		renderedAddress: () => port.renderedAddress(),
		renderedSessionId: () => port.renderedSessionId(),
		renderedDocumentEmpty: () => port.renderedDocumentEmpty(),
		renderedDocument: () => port.renderedDocument(),
		projectUnavailable: (projectId) => port.projectUnavailable(projectId),
		setAddressViaAlias: (viaAlias) => {
			if (!isClosed()) port.setAddressViaAlias(viaAlias);
		},
		stageAddress: (projectId, stem) => {
			if (!isClosed()) port.stageAddress(projectId, stem);
		},
		commitObservation: (ref, doc, revision) => {
			if (!isClosed()) port.commitObservation(ref, doc, revision);
		},
		commitAddress: (projectId, stem, sessionId) => {
			if (!isClosed()) port.commitAddress(projectId, stem, sessionId);
		},
		publishSessionId: (sessionId) => {
			if (!isClosed()) port.publishSessionId(sessionId);
		},
		publishDocument: (doc, revision) => {
			if (!isClosed()) port.publishDocument(doc, revision);
		},
		publishPullActivity: () => {
			if (!isClosed()) port.publishPullActivity();
		},
		paintLocalDocument: (doc) => {
			if (!isClosed()) port.paintLocalDocument(doc);
		},
		restoreView: (view, sessionId, doc) => {
			if (!isClosed()) port.restoreView(view, sessionId, doc);
		},
		clearSession: (retainProjectId) => {
			if (!isClosed()) port.clearSession(retainProjectId);
		},
		writeRoute: (route) => {
			if (!isClosed()) port.writeRoute(route);
		},
	};
}

/** Build one controller. All state — the reactor, transition ids, the
 * candidate, creation slots, the committed generation, the cache base, the
 * pending live operations, and their schedule — belongs to this instance and
 * is discarded by `close`. */
export function createSessionController(deps: SessionDeps): SessionController {
	let nextTransitionId = 1;
	let closed = false;
	const stepDeps: SessionDeps = { ...deps, port: publishingPort(deps.port, () => closed) };
	// The last cache-written document per session (ADR 09). Both halves of
	// selection seed it (boot seeding and candidate promotion), and publication
	// advances it after every write-through.
	const cacheBase: { value: { sessionId: string; doc: Document } | null } = { value: null };

	// ── Replica publication ──────────────────────────────────────────────
	//
	// A streamed turn is a run of live ops; publishing each one would put a
	// store write on the token cadence. The buffer is instance state outside the
	// reactor because it decides nothing about selection: it holds content the
	// replica already applied, and a flush publishes the replica's CURRENT
	// document and revision (so coalescing can never publish an older root).
	let pendingOps: PatchOp[] | null = null;
	/** The socket the buffered operations came from. The buffer belongs to one
	 * connection: a flush after a reconnect must not publish the successor's
	 * replica as if the old attachment's ops produced it. */
	let pendingOwner: BridgeClient | null = null;
	let frameCancel: (() => void) | null = null;
	let hideTimer: ReturnType<typeof setTimeout> | null = null;

	const cancelScheduled = (): void => {
		if (frameCancel !== null) {
			frameCancel();
			frameCancel = null;
		}
		if (hideTimer !== null) {
			clearTimeout(hideTimer);
			hideTimer = null;
		}
	};

	/** Write the replica's document and revision as one publication, then plan
	 * the cache writes it implies. A closed instance publishes neither. */
	const publishReplica = (): void => {
		if (closed) return;
		const mirror = deps.getClient()?.mirror;
		if (mirror === undefined) return;
		const doc = mirror.document;
		deps.port.publishDocument(doc, mirror.revision);
		writeThrough(deps.port.renderedSessionId(), doc);
	};

	const flush = (): void => {
		const owner = pendingOwner;
		cancelScheduled();
		pendingOps = null;
		pendingOwner = null;
		// The socket that buffered the ops ended or was replaced: the successor's
		// replica is not this buffer's to publish.
		if (owner !== null && owner !== deps.getClient()) return;
		publishReplica();
	};

	const scheduleFlush = (): void => {
		ensureVisibilityListener();
		if (deps.scheduler.hidden()) {
			if (hideTimer === null) hideTimer = setTimeout(flush, HIDDEN_FLUSH_MS);
		} else if (frameCancel === null) {
			frameCancel = deps.scheduler.scheduleFrame(flush);
		}
	};

	/** Registered on the first live publication, not at construction: a boot
	 * with no streaming Session never touches the browser's visibility API, and
	 * a Node test can construct the production wiring without a DOM. */
	let offVisibilityChange: (() => void) | null = null;
	const ensureVisibilityListener = (): void => {
		if (offVisibilityChange !== null) return;
		offVisibilityChange = deps.scheduler.onVisibilityChange(() => {
			if (deps.scheduler.hidden()) {
				if (frameCancel !== null) {
					frameCancel();
					frameCancel = null;
				}
				if (pendingOps !== null && hideTimer === null) hideTimer = setTimeout(flush, HIDDEN_FLUSH_MS);
			} else {
				if (hideTimer !== null) {
					clearTimeout(hideTimer);
					hideTimer = null;
				}
				if (pendingOps !== null) flush();
			}
		});
	};

	/** The initial-sync barrier and socket teardown: the buffered ops describe
	 * the attachment that just ended, so they are dropped, never published. A
	 * teardown names its socket; it must not clear a successor's buffer. */
	const interruptPublication = (client?: BridgeClient): void => {
		if (client !== undefined && pendingOwner !== null && pendingOwner !== client) return;
		cancelScheduled();
		pendingOps = null;
		pendingOwner = null;
	};

	/** Live content: buffer it and publish on the schedule. A status op is
	 * urgent (see the contract): it flushes synchronously, because a hidden
	 * tab's timer would defer the streaming→idle transition to the resume
	 * flush and the completion notification would read stale visibility. */
	const ingestLivePatch = (client: BridgeClient, ops: PatchOp[]): void => {
		if (pendingOwner !== client) {
			// A new socket starts a new buffer; the previous one belonged to an
			// attachment that ended.
			interruptPublication();
			pendingOwner = client;
			pendingOps = [];
		}
		for (const op of ops) pendingOps?.push(op);
		if (ops.some((op) => op.path.startsWith("/status"))) flush();
		else scheduleFlush();
	};

	// ── Cache write-through (a publication consequence) ──────────────────

	/** Persist the committed-entry delta between the session's cache base and
	 * the document just published. Runs only under the committed session id, so
	 * a frame the controller did not commit (superseded, abandoned, cancelled)
	 * persists nothing. */
	const writeThrough = (sessionId: string | null, doc: Document): void => {
		if (closed || sessionId === null) return;
		const base: Document =
			cacheBase.value !== null && cacheBase.value.sessionId === sessionId
				? cacheBase.value.doc
				: { status: doc.status, entries: {} };
		const writes = planCacheWrites(sessionId, base, doc);
		cacheBase.value = { sessionId, doc };
		if (writes.length === 0) return;
		void deps
			.entryCache()
			.then((cache) => {
				if (!closed) return cache.writeEntries(sessionId, writes);
			})
			.catch(() => {});
	};

	/** A replace is authoritative for the whole session: rewrite its cache and
	 * drop stale suffixes, whether or not the frame committed this view. */
	const repairCache = (sessionId: string, doc: Document): void => {
		const records = cacheRecordsOfDocument(sessionId, doc);
		cacheBase.value = { sessionId, doc };
		if (closed) return;
		void deps
			.entryCache()
			.then((cache) => {
				if (!closed) return cache.replaceSession(sessionId, records, statusHintOfDocument(doc));
			})
			.catch(() => {});
	};

	/** The publication consequences of one applied observation. The step has
	 * committed (or ignored) the frame; this persists what the replica now
	 * holds and re-registers visible pulls. */
	const afterObservation = (message: ControllerMessage): void => {
		if (message.kind !== "sync") return;
		const mirror = deps.getClient()?.mirror;
		if (mirror === undefined) return;
		if (message.ops === null) repairCache(message.ref.sessionId, mirror.document);
		else writeThrough(message.ref.sessionId, mirror.document);
		deps.port.publishPullActivity();
	};

	// ── Lazy demand ──────────────────────────────────────────────────────
	//
	// The component is the sole fetcher: rendered actions declare the fields
	// they need, and the component batches one pull, tracks what is in flight,
	// admits a reply only for the read it issued, and retries through the
	// render cadence. There is no store-side outbox or drainer to coordinate.

	let pendingDemand: PullRequestItem[] = [];
	let demandScheduled = false;
	/** Field paths with a pull in flight, or waiting out its retry backoff: a
	 * second declaration of the same path waits for the first read to settle. */
	const loadingPaths = new Set<string>();
	/** Paths whose reply was a null (not filled yet): they stay in
	 * `loadingPaths` so a progress-triggered render cannot redeclare them
	 * immediately, and are released when the backoff fires. */
	const backingOffPaths = new Set<string>();
	let pullRetryDelay = PULL_RETRY_BASE_MS;
	let pullRetryTimer: ReturnType<typeof setTimeout> | null = null;

	/** Retry by invalidating the projection after a capped delay: visible
	 * actions re-declare their demand on the next render, exactly like the
	 * reconnect path, so no request list survives in a timer. The paths waiting
	 * on this backoff are released first — until then, a render for another
	 * field's progress must not ask for them again. */
	const schedulePullRetry = (): void => {
		if (closed || pullRetryTimer !== null) return;
		const delay = pullRetryDelay;
		pullRetryDelay = Math.min(pullRetryDelay * 2, PULL_RETRY_CAP_MS);
		pullRetryTimer = setTimeout(() => {
			pullRetryTimer = null;
			for (const path of backingOffPaths) loadingPaths.delete(path);
			backingOffPaths.clear();
			if (!closed) deps.port.publishPullActivity();
		}, delay);
	};

	/** One batch, one microtask after the last declaration: concurrent renders
	 * accumulate instead of each sending a request. */
	const schedulePullDrain = (): void => {
		if (demandScheduled || closed) return;
		demandScheduled = true;
		queueMicrotask(() => {
			demandScheduled = false;
			void drainPulls();
		});
	};

	const drainPulls = async (): Promise<void> => {
		const pending = pendingDemand;
		pendingDemand = [];
		const client = deps.getClient();
		if (closed || client === null || pending.length === 0) return;

		const needed = planPull(pending, client.mirror, loadingPaths);
		if (needed.length === 0) return;

		// The lifecycle form each entry had when the request left. A reply is a
		// read of that moment: a seal replaces the streamed entry under the same
		// id, and a live patch may already have filled the field.
		const sealedAtIssue = new Map<string, boolean>();
		for (const item of needed) {
			const entry = client.mirror.document.entries[item.entryId];
			if (entry !== undefined) sealedAtIssue.set(item.entryId, isEntrySealed(entry));
		}
		const paths = needed.map((item) => item.fieldPath);
		for (const path of paths) loadingPaths.add(path);
		/** Paths this reply leaves unavailable: retained in `loadingPaths` past
		 * the `finally`, released by the backoff. */
		const waiting = new Set<string>();

		try {
			const reply = await client.pull(needed);

			// Stale-client guard: a reconnect replaces the client, so neither
			// this reply nor the dead mirror may publish.
			if (closed || deps.getClient() !== client) return;
			const mirror = client.mirror;
			// Stale-attachment guard (ADR 19): a reattach advanced the mirror's
			// generation, so the values describe an observation the view no
			// longer holds.
			if (mirror.generation === null || reply.generation !== mirror.generation) return;

			const byPath = new Map(reply.values.map((value) => [value.fieldPath, value]));
			const filled: typeof reply.values = [];
			for (const item of needed) {
				const entry = mirror.document.entries[item.entryId];
				// A session switch replaced the mirror; writing the old entry would
				// fabricate it inside the successor.
				if (entry === undefined) continue;
				// A seal replaced the entry with persisted content.
				if (sealedAtIssue.get(item.entryId) !== isEntrySealed(entry)) continue;
				const held = getAtPath(mirror.document, item.fieldPath);
				// A live patch may already have delivered newer content.
				if (held !== null && held !== undefined) continue;
				const value = byPath.get(item.fieldPath);
				// The field is still unfilled on an in-flight entry: the deltas or
				// the seal will push it, and a retry waits out the backoff. Keeping
				// the path loaded until then is what stops another field's progress
				// from redeclaring it on the next render.
				if (value === undefined || value.value === null) {
					waiting.add(item.fieldPath);
					continue;
				}
				filled.push(value);
			}

			if (filled.length > 0) {
				mirror.ingestPullResponse(filled);
				deps.port.publishDocument(mirror.document, mirror.revision);
				// Progress resets the backoff; the fields still waiting retry at the
				// base delay.
				pullRetryDelay = PULL_RETRY_BASE_MS;
				deps.port.publishPullActivity();
			}
			if (waiting.size > 0) {
				for (const path of waiting) backingOffPaths.add(path);
				schedulePullRetry();
			}
		} catch {
			// The request failed, so its paths are not provably filled. Hold them
			// on the backoff exactly like a null reply, so a render before the
			// timer fires cannot redeclare them and re-request immediately. A
			// path whose value did land before a later publication failure is
			// simply filtered by `planPull` when the backoff releases it.
			for (const path of paths) {
				waiting.add(path);
				backingOffPaths.add(path);
			}
			schedulePullRetry();
		} finally {
			for (const path of paths) {
				if (!waiting.has(path)) loadingPaths.delete(path);
			}
		}
	};

	/** Send one intent and resolve when its request settles. The step settles
	 * the caller through the reply; a refused admission (a closed controller)
	 * settles here instead, so every operation resolves exactly once and a
	 * caller never observes an unhandled rejection. */
	function request(build: (reply: Reply) => ControllerMessage): Promise<SessionResult> {
		return new Promise<SessionResult>((resolve) => {
			reactor.send(build(resolve)).catch(() => resolve(CLOSED));
		});
	}

	const reactor: Reactor<ControllerState, ControllerMessage> = createReactor<ControllerState, ControllerMessage>({
		initial: initialState(),
		step: (state, message, context) =>
			applyMessage(state, message, context, {
				deps: stepDeps,
				nextTransitionId: () => nextTransitionId++,
				adoptCacheBase: (sessionId, doc) => {
					cacheBase.value = { sessionId, doc };
				},
				isClosed: () => closed,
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

		/** The verbs of the committed attachment. A pending transition means the
		 * displayed target is provisional — a cache paint at best — and its
		 * commands would address the attachment this view is leaving. A null
		 * generation means no initial sync committed the observation yet. */
		sessionCommands(): SessionCommands | null {
			if (closed) return null;
			const state = reactor.snapshot();
			if (state.pending !== null) return null;
			if (state.current.view.kind !== "session") return null;
			if (state.committedGeneration === null) return null;
			const client = deps.getClient();
			if (client === null) return null;
			return {
				prompt: (text, images, model, thinkingLevel) => client.prompt(text, images, model, thinkingLevel),
				abort: () => client.abort(),
				discardSteer: () => client.discardSteer(),
				compact: (customInstructions) => client.compact(customInstructions),
				renameSession: (name) => client.renameSession(name),
				setLabel: (entryId, label) => client.setLabel(entryId, label),
				navigate: (entryId) => client.navigate(entryId),
				recoverTurn: () => client.recoverTurn(),
			};
		},
		open(target, options = {}) {
			return request((reply) => ({
				kind: "open",
				view: { kind: "session", projectId: target.projectId, stem: target.stem },
				sessionIdHint: options.sessionId,
				reply,
			}));
		},

		boot(target) {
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

		showProject(projectId, mode = "navigate") {
			if (mode === "boot") {
				// Commits synchronously in the step; the send resolves once applied.
				return reactor.send({ kind: "project", projectId, mode }).then(
					() => ({ ok: true }) as SessionResult,
					() => ({ ok: false, error: "navigation closed" }),
				);
			}
			return request((reply) => ({ kind: "project", projectId, mode, reply }));
		},

		showLauncher(mode = "navigate") {
			if (mode === "boot") {
				// Commits synchronously in the step; the send resolves once applied.
				return reactor.send({ kind: "launcher", mode }).then(
					() => ({ ok: true }) as SessionResult,
					() => ({ ok: false, error: "navigation closed" }),
				);
			}
			return request((reply) => ({ kind: "launcher", mode, reply }));
		},

		create(projectId, text, options) {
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

		localSeed(seed) {
			// A closed controller drops the seed: the values describe a view
			// nothing owns anymore, and the caller fire-and-forgets.
			return reactor.send({ kind: "localSeed", seed }).catch(() => {});
		},

		observe(event) {
			// A closed controller refuses the delivery; a frame arriving after
			// close describes a view nothing owns anymore.
			if (closed) return;
			// Live content decides nothing about selection: it is buffered and
			// published on the schedule, never applied through the reactor.
			if (event.kind === "live_patch") {
				const client = deps.getClient();
				if (client === null) return;
				ingestLivePatch(client, event.ops);
				return;
			}
			const message = observationMessage(event);
			if (message === null) return;
			// The initial-sync barrier precedes its own commit: coalesced ops belong
			// to the attachment being replaced.
			if (message.kind === "sync") interruptPublication();
			// The transport's call path is never inside a step, so `send` applies
			// synchronously; `afterObservation` therefore reads the decision the
			// step just made (the committed id and the cache base it adopted).
			void reactor.send(message).catch(() => {});
			afterObservation(message);
		},

		interruptPublication,

		demandPulls(items) {
			if (closed || items.length === 0) return;
			pendingDemand.push(...items);
			schedulePullDrain();
		},

		cacheBaseFor(sessionId, fallbackStatus) {
			// The fallback is status-only: a session with no base yet has nothing
			// committed to plan a delta against.
			return cacheBase.value !== null && cacheBase.value.sessionId === sessionId
				? cacheBase.value.doc
				: { status: fallbackStatus, entries: {} };
		},

		advanceCacheBase(sessionId, doc) {
			cacheBase.value = { sessionId, doc };
		},

		currentCacheBase() {
			return cacheBase.value;
		},

		close() {
			// Stop publication synchronously, then drain: the drain proves the
			// lifetime ended; the gate proves it cannot publish while doing so. A
			// scheduled flush belongs to the lifetime that ended, so it is dropped
			// rather than allowed to publish through a successor's connection.
			closed = true;
			offVisibilityChange?.();
			offVisibilityChange = null;
			interruptPublication();
			if (pullRetryTimer !== null) {
				clearTimeout(pullRetryTimer);
				pullRetryTimer = null;
			}
			pendingDemand = [];
			loadingPaths.clear();
			backingOffPaths.clear();
			return reactor.close();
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
