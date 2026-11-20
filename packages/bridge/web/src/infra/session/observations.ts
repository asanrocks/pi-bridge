// ============================================================================
// Admitted observation frames — what a frame from the transport may still
// decide, and what it may not.
//
// An initial sync is the only frame that can install an attachment; a terminal
// close and a routing removal are the only frames that can end one. All three
// are admission-gated rather than exclusion-guarded: a frame names what it
// belongs to (its address, its attachment generation, its creation's operation
// id), and the step commits only while that identity is the one this instance
// holds. A late frame therefore commits nothing without any handler having to
// compare "which view is active now".
//
// The replica's content is not decided here: a live patch is buffered and
// published by the publication schedule, never applied through the reactor.
// ============================================================================

import { promoteCandidate } from "./candidate.ts";
import type { ControllerMessage } from "./messages.ts";
import { commitObservation, landLauncher, restoreView } from "./selection.ts";
import { type ControllerState, holdsAttachment, sessionKey } from "./state.ts";
import type { StepOutcome, StepRuntime } from "./step.ts";

/** An address-bearing initial sync. With an opening intent it commits only for
 * that intent's own address — the slot always holds the newest intent, so a
 * match is the whole admission test — and the candidate is promoted for a delta
 * frame. Without one, only a creation's attributed frame or the frame that
 * installs the displayed address may commit. The consequence (cache write or
 * repair) runs here, inside the step, so an ignored frame can neither publish
 * nor persist. */
export function onSync(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "sync" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	const ref = message.ref;
	const key = `${ref.projectId}/${ref.stem}`;
	const intent = state.intent;
	if (intent !== null && intent.kind === "session") {
		if (sessionKey(intent.view) !== key) {
			// A superseded transition's initial sync: the server
			// serialized both opens, and this one lost. It commits
			// nothing; the successor's sync follows on the wire.
			return { state };
		}
		if (message.ops !== null) {
			// Promote the candidate the prepare seeded: the mirror's own
			// application of this delta ran against the old-session
			// base and is discarded (core/sync.md).
			const promoted =
				intent.candidate !== null ? promoteCandidate(intent.candidate, ref.sessionId, message.ops) : null;
			if (promoted) {
				deps.wire()?.mirror.applyReplace(promoted.doc);
				runtime.adoptCacheBase(ref.sessionId, promoted.before);
			}
		}
		commitObservation(ref, deps);
		runtime.onSyncCommitted(ref, message.ops);
		return {
			state: {
				...state,
				current: {
					view: intent.view,
					attachment: { ref, generation: message.generation },
				},
				intent: { ...intent, candidate: null },
			},
		};
	}
	if (intent !== null && intent.kind === "creation" && intent.operationId === message.operationId) {
		commitObservation(ref, deps);
		runtime.onSyncCommitted(ref, message.ops);
		return {
			state: {
				...state,
				current: {
					view: { kind: "session", projectId: ref.projectId, stem: ref.stem },
					attachment: { ref, generation: message.generation },
				},
			},
		};
	}
	if (message.operationId !== undefined) {
		// An attributed frame no intent here owns: a superseded or closed
		// creation's sync selects nothing.
		return { state };
	}
	// No opening or creation intent: only the displayed address can be installed,
	// and only by the generation this instance holds or by the one that arrives
	// for an address it holds none of. The two orderings therefore converge: a
	// frame that precedes the reply installs the attachment the reply then
	// confirms, and a frame that follows a reply the reply could not confirm
	// installs the attachment it names.
	if (!reassertsDisplayedAttachment(state, key, message.generation)) {
		// It names a view nothing admitted, or an attachment this instance holds
		// and is not the frame's.
		return { state };
	}
	commitObservation(ref, deps);
	runtime.onSyncCommitted(ref, message.ops);
	return {
		state: {
			...state,
			current: {
				view: { kind: "session", projectId: ref.projectId, stem: ref.stem },
				attachment: { ref, generation: message.generation },
			},
		},
	};
}

/** The one rule for a frame no intent owns: it may install the attachment of
 * the displayed address, and nothing else. A committed generation is re-asserted
 * only by itself (a frame from a replaced attachment cannot touch the successor);
 * an address displayed without one — a settled reply whose frame had not arrived
 * yet — takes the frame that installs it, because nothing else can. */
function reassertsDisplayedAttachment(state: ControllerState, key: string, generation: number): boolean {
	if (state.current.view.kind !== "session" || sessionKey(state.current.view) !== key) return false;
	return state.current.attachment === null || holdsAttachment(state, generation);
}

/** The host's terminal ownership push for an address. Two paths process it, and
 * only the second is gated: an opening intent targeting the address is cancelled
 * unconditionally (the close may name the attachment that transition is still
 * acquiring — the attach and the close crossed on the wire — and the runtime is
 * gone whatever the close names), while the committed view may be ended only
 * when the close names the committed attachment (architecture.md §7). */
export function onClosed(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "closed" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	const key = `${message.projectId}/${message.stem}`;
	let intent = state.intent;
	let current = state.current;
	// An opening intent targeting the closed address is cancelled: its caller
	// settles here, its prepare admits no RPC (the runtime it targeted is gone),
	// and its late sync and reply commit nothing.
	let cancelledTarget = false;
	if (intent !== null && intent.kind === "session" && sessionKey(intent.view) === key) {
		intent.reply?.({
			kind: "failed",
			failure: { kind: "unknown_session", message: "session closed" },
		});
		intent = null;
		cancelledTarget = true;
	}
	const endsCommitted =
		current.view.kind === "session" && sessionKey(current.view) === key && holdsAttachment(state, message.generation);
	if (!cancelledTarget && !endsCommitted) {
		// A stale close (or one for an address nothing here holds): it
		// describes an observation the view does not hold.
		return { state };
	}
	// The closed address must not survive as a rollback target either:
	// a transition in flight to another address would otherwise
	// "restore" the dead session on failure.
	if (intent !== null && intent.kind === "session" && intent.previous.view.kind === "session") {
		if (sessionKey(intent.previous.view) === key) {
			intent = {
				...intent,
				previous: { view: { kind: "project", projectId: message.projectId }, attachment: null },
			};
		}
	}
	const shown = runtime.publishedSelection();
	if (shown.projectId === message.projectId && shown.stem === message.stem) {
		// The rendered Session's runtime ended: the document can never
		// progress again, so the address, the session id, and the route all
		// go. The Project home is the fallback only while the Project is still
		// routed: a withdrawn Worker took its homes with it, and landing there
		// would show one whose history no longer exists until the aggregate
		// removes it a frame later.
		if (deps.port.projectUnavailable(message.projectId)) {
			current = landLauncher(deps.port);
		} else {
			deps.port.publish({ kind: "clear", destination: { kind: "project", projectId: message.projectId } });
			current = { view: { kind: "project", projectId: message.projectId }, attachment: null };
		}
	}
	return { state: { ...state, intent, current } };
}

/** A Worker withdrew, so the Daemon routes none of its Projects: their homes and
 * Sessions stopped existing. Unlike a terminal close — which retains the
 * Project to land on its home — there is no address to land on, so the
 * committed view falls back to the launcher. */
export function onProjectsRemoved(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "projectsRemoved" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	const gone = new Set(message.projectIds);
	let intent = state.intent;
	let cancelledTarget = false;
	if (intent !== null && intent.kind === "session" && gone.has(intent.view.projectId)) {
		intent.reply?.({
			kind: "failed",
			failure: { kind: "unknown_project", message: "project removed" },
		});
		intent = null;
		cancelledTarget = true;
	}
	// A rollback target that stopped existing must not be restored when
	// the in-flight transition fails.
	if (intent !== null && intent.kind === "session" && intent.previous.view.kind !== "launcher") {
		if (gone.has(intent.previous.view.projectId)) {
			intent = { ...intent, previous: { view: { kind: "launcher" }, attachment: null } };
		}
	}
	const endsCommitted = state.current.view.kind !== "launcher" && gone.has(state.current.view.projectId);
	if (!cancelledTarget && !endsCommitted) {
		return intent === state.intent ? { state } : { state: { ...state, intent } };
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
		restoreView(current, deps.port, deps.wire()?.mirror.document);
	}
	return { state: { ...state, intent, current } };
}

/** A cache-first restore's values arrived (core/sync.md); the controller decides
 * whether they become visible (architecture.md §7). The guard reads the record of
 * the instance's own publications: the address is staged before the RPC resolves
 * and the durable session id lands only with an address-bearing frame, so a
 * stale cache read can never overwrite wire data. */
export function onLocalSeed(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "localSeed" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	const { projectId, stem, sessionId, doc } = message.seed;
	const shown = runtime.publishedSelection();
	const unclaimed = shown.projectId === null && shown.stem === null;
	const matchesEmpty = shown.projectId === projectId && shown.stem === stem && shown.documentEmpty;
	// A published session id means an address-bearing frame already landed
	// — even for an empty session — so the wire is authoritative.
	if ((!unclaimed && !matchesEmpty) || shown.sessionId !== null) return { state };
	// One seed write installs the address, the durable id, the document,
	// and seeded authority together: the pair cannot be observed split.
	deps.port.publish({ kind: "seed", ref: { projectId, stem, sessionId }, document: doc });
	return { state };
}
