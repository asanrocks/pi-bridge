// ============================================================================
// The carried state of one controller instance, and the snapshot consumers
// read.
//
// One navigation intent at a time owns view mutation: an opening transition, a
// creation, an alias lookup, or a departure. The slot is the single answer to
// "which intent is current", so every completion is admitted by one identity
// comparison — its own `id` against the slot's — rather than by comparing
// epochs, pending slots, and cancellation marks that can disagree.
//
// The intent's `id` is the reactor epoch of the message that admitted it: the
// reactor never reuses one, so it needs no counter beside it. A replaced intent
// is not remembered and needs no marker: a completion carries the identity of
// the intent that admitted it, and an observation frame is admitted by the
// address and attachment generation it names.
//
// The commitment is one value, `attachment`, and one comparison,
// `holdsAttachment`. The host mints an attachment generation per attach and
// names it on every frame and on the transition's reply
// (`core/protocol.md §Attachment generations`), so "is this the attachment this
// instance holds" is a numeric identity test. No second marker records a
// generation the instance gave up on: a frame the view does not hold fails the
// same comparison.
//
// Not state: the cached prefix a prepare read (message-carried, so an effect
// cannot write the view) and the reply callbacks (they settle a caller, not the
// machine). `snapshotOf` is the only read surface, so the contract's three
// facts — requested target, displayed view, committed attachment — cannot be
// assembled differently by two callers.
//
// Selection also lives outside this state, in the instance's publication record
// (`selectionAfter`): a live flush publishes content without entering the
// reactor, so the record cannot be reactor state. It is the decision's own
// output, not a mirror of the store.
// ============================================================================

import type { Document } from "../../../../src/core/document/contract.ts";
import type { SessionCandidate } from "./candidate.ts";
import type {
	CommittedAttachment,
	SessionPublication,
	SessionSelection,
	SessionSnapshot,
	SessionView,
} from "./contract.ts";
import type { Reply } from "./messages.ts";

/** A Session being opened. Two phases: staged (the prepare effect is reading the
 * cache), then admitted (the open RPC is on the wire, no address-bearing frame
 * yet), then committed (an address-bearing initial sync installed the
 * attachment). */
export interface SessionOpening {
	readonly kind: "session";
	/** Identity: the epoch of the message that admitted this intent. A
	 * completion carries it back, so supersession is one comparison. */
	readonly id: number;
	readonly view: SessionView & { kind: "session" };
	/** Picks the failure fallback: navigate restores `previous`, boot lands on
	 * the Project home. */
	readonly mode: "navigate" | "boot";
	/** The committed view this intent replaced; restored when its open fails. */
	readonly previous: { readonly view: SessionView; readonly attachment: CommittedAttachment | null };
	/** Settles the caller from the step that decides this intent's outcome. */
	readonly reply: Reply | undefined;
	/** The document the prepare seeded (`core/sync.md`), promoted by the delta
	 * commit that follows and discarded with the intent. */
	readonly candidate: SessionCandidate | null;
}

/** A Session being created: its address does not exist until the server
 * allocates the file, so nothing is staged optimistically. The operation id is
 * the wire-visible identity — the server stamps it onto the reply and onto the
 * transition's initial-sync frame, so both can be attributed to this intent. */
export interface CreationIntent {
	readonly kind: "creation";
	readonly id: number;
	readonly projectId: string;
	readonly operationId: string;
	readonly reply: Reply | undefined;
}

/** An `@latest` lookup in flight: it owns the view until its resolution lands,
 * and stages the target as a new opening when it does. */
export interface AliasIntent {
	readonly kind: "alias";
	readonly id: number;
}

/** A departure in flight (the detach RPC): it owns the view until it settles,
 * so a resolution or completion that lands behind it changes nothing. */
export interface LeavingIntent {
	readonly kind: "leaving";
	readonly id: number;
}

export type Intent = SessionOpening | CreationIntent | AliasIntent | LeavingIntent;

export interface ControllerState {
	/** The displayed view and, when an address-bearing initial sync committed
	 * it, the attachment that established it. A session view with a null
	 * attachment is a provisional paint, never a command target. */
	readonly current: { readonly view: SessionView; readonly attachment: CommittedAttachment | null };
	/** The one intent that may still decide the view. */
	readonly intent: Intent | null;
}

/** A fresh state per instance: nothing here is shared between two controllers. */
export function initialState(): ControllerState {
	return {
		current: { view: { kind: "launcher" }, attachment: null },
		intent: null,
	};
}

/** The one attachment-identity test: the generation this instance holds, and no
 * other, is the one a frame may re-assert or a terminal close may end. A null
 * attachment holds no generation, so a frame the view never installed fails
 * here — as does a frame from an attachment this instance already replaced. */
export function holdsAttachment(state: ControllerState, generation: number): boolean {
	return state.current.attachment !== null && state.current.attachment.generation === generation;
}

/** The address a view names. The store adapter uses the same projection, so a
 * decision and its store write cannot disagree about an address. */
export function addressOf(view: SessionView): { projectId: string | null; stem: string | null } {
	if (view.kind === "session") return { projectId: view.projectId, stem: view.stem };
	if (view.kind === "project") return { projectId: view.projectId, stem: null };
	return { projectId: null, stem: null };
}

/** The address a view names as one string, for the comparisons that ask whether
 * two views are the same address. */
export function sessionKey(view: SessionView): string {
	return view.kind === "session" ? `${view.projectId}/${view.stem}` : "";
}

/** The opening intent `id` names, or null when a newer intent holds the slot. */
export function openingOf(state: ControllerState, id: number): SessionOpening | null {
	const intent = state.intent;
	return intent !== null && intent.kind === "session" && intent.id === id ? intent : null;
}

/** The creation intent `operationId` names, or null when a newer intent holds
 * the slot (or another creation does). */
export function creationOf(state: ControllerState, operationId: string): CreationIntent | null {
	const intent = state.intent;
	return intent !== null && intent.kind === "creation" && intent.operationId === operationId ? intent : null;
}

/** The requested target, when one is in flight. A creation is its own kind: its
 * address does not exist yet, so it is never mistaken for a staged view. */
function pendingOf(state: ControllerState): SessionSnapshot["pending"] {
	const intent = state.intent;
	if (intent === null) return null;
	if (intent.kind === "session") {
		return {
			kind: "open",
			target: { projectId: intent.view.projectId, stem: intent.view.stem },
			mode: intent.mode,
			// The commit names the intent's own view, so an attachment held on the
			// intent's address is this intent's commit.
			committed: state.current.attachment !== null && sessionKey(state.current.view) === sessionKey(intent.view),
		};
	}
	if (intent.kind === "creation") {
		return { kind: "create", projectId: intent.projectId, operationId: intent.operationId };
	}
	// A lookup or a departure requests no Session, so it reports no pending
	// target; it still owns the view, which is what `sessionCommands` reads.
	return null;
}

/** The selection a publication installs: a projection of the decision's own
 * fields, never a re-derivation of the store's rules. Every kind that changes
 * selection carries it in full. */
export function selectionAfter(publication: SessionPublication, previous: SessionSelection): SessionSelection {
	const empty = (document: Document): boolean => Object.keys(document.entries).length === 0;
	switch (publication.kind) {
		case "stage":
			return {
				...addressOf(publication.view),
				sessionId: publication.sessionId,
				// A stage paints no document: the view keeps the one it shows.
				documentEmpty: previous.documentEmpty,
			};
		case "seed":
			if (publication.ref === null) {
				// Boot seeding paints the already-staged address; there is no
				// second identity to install.
				return { ...previous, documentEmpty: empty(publication.document) };
			}
			return {
				projectId: publication.ref.projectId,
				stem: publication.ref.stem,
				sessionId: publication.ref.sessionId,
				documentEmpty: empty(publication.document),
			};
		case "commit":
			return {
				projectId: publication.ref.projectId,
				stem: publication.ref.stem,
				sessionId: publication.ref.sessionId,
				documentEmpty: empty(publication.document),
			};
		case "rollback":
			return {
				...addressOf(publication.view),
				sessionId: publication.attachment?.sessionId ?? null,
				documentEmpty: publication.document === undefined ? previous.documentEmpty : empty(publication.document),
			};
		case "clear":
			return {
				projectId: publication.destination.kind === "project" ? publication.destination.projectId : null,
				stem: null,
				sessionId: null,
				documentEmpty: true,
			};
		case "replica":
			// A live flush extends the committed document: content moves, the
			// address and its identity do not.
			return { ...previous, documentEmpty: empty(publication.document) };
		default: {
			// Every kind is handled above; a new publication kind fails here.
			const unhandled: never = publication;
			return unhandled;
		}
	}
}

export function snapshotOf(state: ControllerState): SessionSnapshot {
	return {
		view: state.current.view,
		attachment: state.current.attachment,
		pending: pendingOf(state),
	};
}
