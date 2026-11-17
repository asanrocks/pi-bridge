// ============================================================================
// The carried state of one controller instance, and the snapshot consumers
// read.
//
// The state is what the reactor owns: the displayed view and the attachment
// that established it, at most one in-flight transition, the candidate that
// transition seeded, the last abandoned target whose late frame may still
// arrive, creation intents, the newest intent's epoch, and the transitions a
// terminal close cancelled. It is transition state only — the replica, the
// cache base, the pulled demand, and the publication buffer are instance
// state beside it, because they decide nothing about selection.
//
// Two things are deliberately not state: the cached prefix a prepare read
// (message-carried, so an effect cannot write the view) and the reply callbacks
// (they settle a caller, not the machine). `snapshotOf` is the only read
// surface, so the contract's three facts — requested target, displayed view,
// committed attachment — cannot be assembled differently by two callers.
// ============================================================================

import type { SessionCandidate } from "./candidate.ts";
import type { CommittedAttachment, SessionSnapshot, SessionView } from "./contract.ts";
import type { Reply } from "./messages.ts";

/** The transition in flight. Holds the capture taken when the intent was
 * admitted: its target, the mode that picks the failure fallback, the view to
 * restore when a navigate fails, and the epoch of the intent that staged it —
 * the transition may mutate the committed view only while it is still the
 * newest intent. */
export interface PendingTransition {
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
	previous: { view: SessionView; attachment: CommittedAttachment | null };
	/** Settles the caller from the step that decides this transition's
	 * outcome (a cancel that settles first wins; a later fire is a no-op). */
	reply: Reply | undefined;
	synced: boolean;
}

export interface ControllerState {
	/** The displayed view and, when an address-bearing initial sync committed
	 * it, the attachment that established it. A session view with a null
	 * attachment is a provisional paint, never a command target. */
	current: { view: SessionView; attachment: CommittedAttachment | null };
	/** At most one session-opening transition in flight. */
	pending: PendingTransition | null;
	/** The candidate document seeded for the pending transition (core/sync.md).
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

/** A fresh state per instance: the cancelled set is the one mutable value, so
 * it must not be shared between two controllers. */
export function initialState(): ControllerState {
	return {
		current: { view: { kind: "launcher" }, attachment: null },
		pending: null,
		candidate: null,
		abandoned: null,
		creation: null,
		intentEpoch: 0,
		cancelled: new Set<number>(),
	};
}

/** The address a view names, as the one string the intent checks compare. */
export function sessionKey(view: SessionView): string {
	return view.kind === "session" ? `${view.projectId}/${view.stem}` : "";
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

export function snapshotOf(state: ControllerState): SessionSnapshot {
	return {
		view: state.current.view,
		attachment: state.current.attachment,
		pending: pendingOf(state),
	};
}
