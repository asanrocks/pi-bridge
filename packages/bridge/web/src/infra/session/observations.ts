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
import type { ControllerState } from "./state.ts";
import { sessionKey } from "./state.ts";
import type { StepOutcome, StepRuntime } from "./step.ts";

/** An address-bearing initial sync. With a transition in flight it commits only
 * for that transition's own address and only while the transition still owns
 * the newest intent; the candidate is promoted for a delta frame, and the
 * consequence (cache write or repair) runs here, inside the step, so an ignored
 * frame can neither publish nor persist. */
export function onSync(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "sync" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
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
			// base and is discarded (core/sync.md).
			const promoted =
				state.candidate !== null ? promoteCandidate(state.candidate, ref.sessionId, message.ops) : null;
			if (promoted) {
				deps.getClient()?.mirror.applyReplace(promoted.doc);
				runtime.adoptCacheBase(ref.sessionId, promoted.before);
			}
		}
		commitObservation(ref, deps);
		runtime.onSyncCommitted(ref, message.ops);
		return {
			state: {
				...state,
				current: {
					view: pending.view,
					attachment: { ref, generation: message.generation },
				},
				pending: { ...pending, synced: true },
				candidate: null,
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
		runtime.onSyncCommitted(ref, message.ops);
		return {
			state: {
				...state,
				current: {
					view: { kind: "session", projectId: ref.projectId, stem: ref.stem },
					attachment: { ref, generation: message.generation },
				},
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
	// frame the view does not hold (architecture.md §7).
	if (state.current.attachment?.generation !== message.generation) {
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
			abandoned: state.abandoned?.key === key ? null : state.abandoned,
		},
	};
}

/** The host's terminal ownership push for an address. Two paths process it, and
 * only the second is gated: a pending transition targeting the address is
 * cancelled unconditionally (the close may name the attachment that transition
 * is still acquiring — the attach and the close crossed on the wire — and the
 * runtime is gone whatever the close names), while the committed view may be
 * ended only when the close names the committed attachment
 * (architecture.md §7). */
export function onClosed(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "closed" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	const key = `${message.projectId}/${message.stem}`;
	let pending = state.pending;
	let current = state.current;
	const cancelled = state.cancelled;
	// A pending transition targeting the closed address is cancelled:
	// its caller settles here, its prepare admits no RPC (the runtime
	// it targeted is gone), and its late sync and reply commit nothing.
	let cancelledTarget = false;
	if (pending !== null && sessionKey(pending.view) === key) {
		pending.reply?.({ kind: "failed", error: "session closed" });
		cancelled.add(pending.id);
		pending = null;
		cancelledTarget = true;
	}
	const endsCommitted =
		current.attachment?.generation === message.generation &&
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
	if (pending !== null && pending.previous.view.kind === "session" && sessionKey(pending.previous.view) === key) {
		pending = {
			...pending,
			previous: { view: { kind: "project", projectId: message.projectId }, attachment: null },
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
			deps.port.publish({ kind: "clear", destination: { kind: "project", projectId: message.projectId } });
			current = { view: { kind: "project", projectId: message.projectId }, attachment: null };
		}
	}
	return { state: { ...state, pending, current, cancelled, abandoned: { key } } };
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
	let pending = state.pending;
	let cancelledTarget = false;
	if (pending !== null && gone.has(pending.view.projectId)) {
		pending.reply?.({ kind: "failed", error: "project removed" });
		state.cancelled.add(pending.id);
		pending = null;
		cancelledTarget = true;
	}
	// A rollback target that stopped existing must not be restored when
	// the in-flight transition fails.
	if (pending !== null && pending.previous.view.kind !== "launcher" && gone.has(pending.previous.view.projectId)) {
		pending = { ...pending, previous: { view: { kind: "launcher" }, attachment: null } };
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
		restoreView(current, deps.port, deps.getClient()?.mirror.document);
	}
	return {
		state: { ...state, pending, current },
	};
}

/** A cache-first restore's values arrived (core/sync.md); the controller decides
 * whether they become visible (architecture.md §7). The guard reads the port's
 * own publications on purpose: the controller maintains exactly the invariants
 * it reads — the address is staged before the RPC resolves, and the durable
 * session id lands only with an address-bearing initial sync — so a stale cache
 * read can never overwrite wire data. */
export function onLocalSeed(
	state: ControllerState,
	message: Extract<ControllerMessage, { kind: "localSeed" }>,
	runtime: StepRuntime,
): StepOutcome {
	const { deps } = runtime;
	const { projectId, stem, sessionId, doc } = message.seed;
	const rendered = deps.port.renderedAddress();
	const unclaimed = rendered.projectId === null && rendered.stem === null;
	const matchesEmpty = rendered.projectId === projectId && rendered.stem === stem && deps.port.renderedDocumentEmpty();
	// A published session id means an address-bearing frame already landed
	// — even for an empty session — so the wire is authoritative.
	if ((!unclaimed && !matchesEmpty) || deps.port.renderedSessionId() !== null) return { state };
	// One seed write installs the address, the durable id, the document,
	// and seeded authority together: the pair cannot be observed split.
	deps.port.publish({ kind: "seed", ref: { projectId, stem, sessionId }, document: doc });
	return { state };
}
