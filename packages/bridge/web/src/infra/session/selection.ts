// ============================================================================
// Selection decisions — every message handler that changes the committed view.
//
// Staging an intent, admitting its RPC, settling it (confirm, rollback, or a
// fallback landing), committing an address-bearing observation, and restoring a
// view after a failure all live here, because they are one question: which view
// does this instance show, and may this message still decide it? The admission
// test is the same everywhere — the message's captured id must still name the
// intent in the slot — so a superseded straggler settles its caller and mutates
// nothing.
//
// The two halves of a transition are deliberately apart: `stageOpen` runs on the
// intent message, `settleOpen` on its completion, and only the completion
// publishes a commit. A caller therefore never observes a view decision that the
// step has not applied, and an intent that never completes changes nothing but
// the optimistic stage.
// ============================================================================

import type { Document } from "../../../../src/core/document/contract.ts";
import type { PrefixCursor, SessionRef } from "../../../../src/core/protocol/contract.ts";
import { computeCursor, seedDocument } from "../../../../src/core/replication/index.ts";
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
import type { ControllerState, CreationIntent, SessionOpening } from "./state.ts";
import { addressOf, creationOf, openingOf, sessionKey } from "./state.ts";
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
	const mirror = deps.wire()?.mirror;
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
 * route), take the intent slot, and admit the value-only prepare effect. Shared
 * by `open`, `boot`, and a resolved `/@latest` target. The intent's id is the
 * epoch of the message that admitted it. */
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
	id: number,
	runtime: StepRuntime,
): StepOutcome {
	const port = runtime.deps.port;
	const published = runtime.publishedSelection();
	const address = addressOf(view);
	// A stage of the address already shown keeps its durable id (a re-navigate
	// must not forget which Session is committed); any other stage has none yet.
	const sessionId =
		published.projectId === address.projectId && published.stem === address.stem ? published.sessionId : null;
	// A replaced Session intent never committed; remember its target so its late
	// initial sync cannot commit over the successor.
	const replaced = state.intent?.kind === "session" ? state.intent : null;
	const superseded = replaced !== null ? sessionKey(replaced.view) : state.superseded;
	const opening: SessionOpening = {
		kind: "session",
		id,
		view,
		mode: options.mode,
		previous: state.current,
		reply: options.reply,
		synced: false,
		candidate: null,
	};
	const aliasRoute =
		options.alias === null
			? null
			: { kind: "alias" as const, alias: "latest" as const, projectId: options.alias.projectId };
	if (options.alias === null) {
		port.publish({
			kind: "stage",
			sessionId,
			view,
			alias: null,
			route: options.writesRoute ? { kind: "session", projectId: view.projectId, stem: view.stem } : null,
		});
	} else {
		port.publish({
			kind: "stage",
			sessionId,
			view,
			alias: { projectId: options.alias.projectId },
			route: aliasRoute,
		});
	}
	return {
		state: { ...state, intent: opening, superseded },
		effects: [prepareEffect(view, options.sessionIdHint, id, options.reply, runtime.deps)],
	};
}

/** Settle an opening transition: confirm (defensively committing the ref the
 * server already pushed), roll back to the previous view, or land on the
 * Project home. The caller settles first, then the slot frees — the transition
 * is over either way, and its candidate goes with it. */
export function settleOpen(
	state: ControllerState,
	opening: SessionOpening,
	result: SessionResult,
	ref: SessionRef | undefined,
	deps: SessionDeps,
): ControllerState {
	// Every settlement path (confirm, rollback, Project-home fallback, a
	// cancelled straggler) settles the caller exactly once, here.
	opening.reply?.(result);
	let current = state.current;
	let superseded = state.superseded;
	if (result.kind === "settled") {
		// The push precedes the reply, so the sync already committed and
		// installed the attachment. A defensive commit has no generation to
		// pair with the ref, so it publishes content without claiming an
		// attachment (commands stay closed until a real frame commits).
		if (!opening.synced) {
			if (ref) commitObservation(ref, deps);
			current = { view: opening.view, attachment: null };
		}
		// This address is live again: a stale superseded marker for it must not
		// swallow a later legitimate sync.
		superseded = superseded === sessionKey(opening.view) ? null : superseded;
	} else if (opening.mode === "boot") {
		current = landProjectHome(opening.view.projectId, deps.port);
	} else {
		// A navigate failure restores the last committed view: the server left the
		// previous attachment untouched, so the client must not claim the new
		// address either. The previous view's document is repainted from the
		// mirror — it holds the last committed view's root (candidates promote only
		// at commit), so the instant-switch paint's snapshot goes with the address
		// change.
		restoreView(opening.previous, deps.port, deps.wire()?.mirror.document);
		current = opening.previous;
	}
	return { ...state, current, intent: null, superseded };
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
		runtime,
	);
}

/** The cache-prepare completion: seed what the effect read, then admit the open
 * RPC — but only for the intent that still owns the slot. A superseded intent
 * settles `superseded` client-side, because no RPC was admitted and so no
 * settlement will ever arrive for it. A cancelled one already settled at cancel
 * time, so the same reply call is a no-op. */
export function onPrepared(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "prepared" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	const opening = openingOf(state, message.intent);
	if (runtime.isClosed()) {
		// The owner closed while its cache read was in flight: a closed
		// instance starts no new work, so this completion sends no RPC
		// and publishes nothing. It still settles its caller.
		if (opening !== null) return { state: settleOpen(state, opening, CLOSED, undefined, deps) };
		message.reply?.(CLOSED);
		return { state };
	}
	if (opening === null) {
		// Admission gate: a superseded intent sends nothing. The server
		// serializes attachment transitions in arrival order, so a late open
		// RPC from a replaced intent could attach the superseded session
		// after the successor's command — the connection would end up
		// attached to a session the UI no longer shows. The caller settles
		// client-side: nothing ran, nothing failed. No RPC was admitted, so
		// no settlement will arrive for it.
		message.reply?.({ kind: "superseded" });
		return { state };
	}
	// The owner's cache read seeds before the RPC leaves: the candidate
	// (navigate) or the live mirror and store (boot). A superseded
	// transition's late cache read seeds nothing — the gate above returned.
	let intent = opening;
	let cursor: PrefixCursor | undefined;
	if (message.seed !== null) {
		const seed = message.seed;
		cursor = computeCursor(seed.records) ?? undefined;
		if (opening.mode === "navigate") {
			const doc = seedDocument(seed.records, seed.hint ?? undefined);
			// Candidate seeding (core/sync.md): the delta initial sync
			// applies to the candidate, not the live mirror.
			if (cursor !== undefined) {
				intent = { ...intent, candidate: { sessionId: seed.sessionId, doc } };
			}
			// Instant switch: paint the target's cached prefix over the
			// previous view's document, so the switch reads as immediate —
			// the loading continuation marks it unconfirmed. Skipped when
			// the committed view is already this address (a re-navigate
			// must not downgrade the live authoritative document to a
			// cache snapshot) or the cache holds nothing.
			if (sessionKey(state.current.view) !== sessionKey(opening.view) && seed.records.length > 0) {
				deps.port.publish({ kind: "seed", ref: null, document: doc });
			}
		} else {
			// Boot seeding: the live mirror (and, when the cache has
			// content, the store) hold the cached prefix before the
			// initial sync applies. A reconnect reuses the richer
			// in-memory document over the cache.
			const shown = runtime.publishedSelection();
			const sameSession = shown.sessionId === seed.sessionId && !shown.documentEmpty;
			const doc = sameSession ? deps.port.renderedDocument() : seedDocument(seed.records, seed.hint ?? undefined);
			deps.wire()?.mirror.applyReplace(doc);
			runtime.adoptCacheBase(seed.sessionId, doc);
			if (!sameSession && seed.records.length > 0) {
				deps.port.publish({ kind: "seed", ref: null, document: doc });
			}
		}
	}
	const wire = deps.wire();
	if (!wire) {
		// The connection vanished mid-preparation: settle like a
		// failed RPC (the caller learns the transition never ran).
		return { state: settleOpen(state, intent, NOT_CONNECTED, undefined, deps) };
	}
	return {
		state: { ...state, intent },
		effects: [openRpcEffect(wire, message.view, cursor, message.intent, message.reply)],
	};
}

/** `latest` (a user press) and `bootLatest` (the route's alias at boot). Both
 * take the slot before the lookup leaves, so a resolution that lands after a
 * newer intent commits nothing. */
export function onLatest(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "latest" } | { kind: "bootLatest" }>,
	context: StepContext,
	runtime: StepRuntime,
): StepOutcome {
	const boot = message.kind === "bootLatest";
	return {
		state: { ...state, intent: { kind: "alias", id: context.epoch } },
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
	if (state.intent === null || state.intent.kind !== "alias" || state.intent.id !== message.intent) {
		// A resolution that lands after a newer intent commits nothing —
		// it cannot re-enter as a fresh intent over the successor's view.
		// The caller still settles: silently, like a no-target press.
		message.reply?.({ kind: "settled" });
		return { state };
	}
	if (!message.target) {
		if (message.boot) {
			// Nothing to open: land on what the alias scoped itself to —
			// its Project home, or the Launcher for the root form.
			message.reply?.({ kind: "settled" });
			if (message.aliasProjectId !== null) {
				return {
					state: { ...state, current: landProjectHome(message.aliasProjectId, deps.port), intent: null },
				};
			}
			deps.port.publish({ kind: "clear", destination: { kind: "launcher" } });
			return { state: { ...state, current: { view: { kind: "launcher" }, attachment: null }, intent: null } };
		}
		// A user press with nothing to open: a silent no-op — but the
		// caller still settles (an await that never resolves would strand
		// a gesture, and a boot that never resolves would stall
		// useConnection's connected handoff). The lookup's intent is over.
		message.reply?.({ kind: "settled" });
		return { state: { ...state, intent: null } };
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
		runtime,
	);
}

/** Show a Project home. A boot's URL already names it, so it commits in the
 * step and leaves the slot free; a navigation must release the attachment, so it
 * holds the slot (as a departure) until the detach settles. The detach is
 * decided by the staged intent, not the committed view alone: a pending open may
 * already have its RPC on the wire, so the server can be attached — or about to
 * attach — to a session the committed view does not name. */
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
			sessionId: null,
			view: { kind: "project", projectId: message.projectId },
			alias: null,
			route: null,
		});
		return {
			state: {
				...state,
				current: { view: { kind: "project", projectId: message.projectId }, attachment: null },
				intent: null,
			},
		};
	}
	const staged = state.intent?.kind === "session" ? state.intent : null;
	const wasSession = (staged?.view ?? state.current.view).kind === "session";
	const effect = wasSession
		? projectDetachEffect(context.epoch, message.projectId, message.reply, deps)
		: projectSettleEffect(context.epoch, message.projectId, { kind: "settled" }, message.reply);
	return { state: { ...state, intent: { kind: "leaving", id: context.epoch } }, effects: [effect] };
}

/** Leave to the Launcher. A boot's URL already names it and commits in the step;
 * a navigation must release the attachment first, so it holds the slot until the
 * detach settles. */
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
				intent: null,
			},
		};
	}
	return {
		state: { ...state, intent: { kind: "leaving", id: context.epoch } },
		effects: [detachEffect(context.epoch, message.reply, deps)],
	};
}

// ---------------------------------------------------------------------------
// Transition completions
// ---------------------------------------------------------------------------

/** The open RPC's completion. A superseded or cancelled transition settles
 * nothing (it settled at supersession or cancel time) and commits nothing. */
export function onOpenSettled(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "openSettled" }>,
	runtime: StepRuntime,
): StepOutcome {
	const opening = openingOf(state, message.intent);
	if (opening === null) {
		// A superseded or cancelled intent whose RPC was already admitted: it
		// commits nothing, but its caller still settles with the RPC's outcome.
		message.reply?.(message.result);
		return { state };
	}
	return { state: settleOpen(state, opening, message.result, message.ref, runtime.deps) };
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
	const intent = state.intent;
	if (intent === null || intent.kind !== "leaving" || intent.id !== message.intent) return { state };
	runtime.deps.port.publish({
		kind: "stage",
		sessionId: null,
		view: { kind: "project", projectId: message.projectId },
		alias: null,
		route: { kind: "project", projectId: message.projectId },
	});
	return {
		state: {
			...state,
			current: { view: { kind: "project", projectId: message.projectId }, attachment: null },
			intent: null,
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
	const intent = state.intent;
	if (intent === null || intent.kind !== "leaving" || intent.id !== message.intent) return { state };
	if (message.result.kind !== "settled") return { state };
	runtime.deps.port.publish({ kind: "clear", destination: { kind: "launcher" } });
	return { state: { ...state, current: { view: { kind: "launcher" }, attachment: null }, intent: null } };
}

/** A creation intent (the newSession verb). It takes the slot, so a staged open
 * is superseded: its caller settles without sending (or, its RPC already having
 * left, commits nothing on settlement). Nothing is staged optimistically — the
 * address does not exist until the server allocates the file — but the creation
 * records itself, so its attributed initial sync can commit the view later. */
export function onCreate(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "create" }>,
	context: StepContext,
	runtime: StepRuntime,
): StepOutcome {
	const wire = runtime.deps.wire();
	if (!wire) {
		message.reply?.(NOT_CONNECTED);
		return { state };
	}
	const replaced = state.intent?.kind === "session" ? state.intent : null;
	replaced?.reply?.({ kind: "superseded" });
	const creation: CreationIntent = {
		kind: "creation",
		id: context.epoch,
		projectId: message.projectId,
		operationId: message.operationId,
		reply: message.reply,
	};
	return { state: { ...state, intent: creation }, effects: [createRpcEffect(wire, message)] };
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
	const creation = creationOf(state, message.operationId);
	// A stray completion (a stale or unknown operation): the slot a newer intent
	// took is not this one's to clear.
	if (creation === null) {
		message.reply?.(message.result);
		return { state };
	}
	// The caller settles after the commit decision below, so its await
	// never resumes before the view it awaited is published.
	creation.reply?.(message.result);
	let current = state.current;
	if (message.result.kind === "settled" && message.ref) {
		// The push precedes the reply, so the attributed sync already
		// committed; commit defensively only if it somehow did not —
		// and never over an address that was closed meanwhile (the
		// superseded marker records it).
		const key = `${message.ref.projectId}/${message.ref.stem}`;
		const shown = runtime.publishedSelection();
		const rendered = shown.projectId === message.ref.projectId && shown.stem === message.ref.stem;
		if (state.superseded !== key && !rendered) commitObservation(message.ref, deps);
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
	// The creation is over either way: the slot frees for the next intent.
	return { state: { ...state, current, intent: null } };
}
