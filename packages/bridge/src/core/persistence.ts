// ============================================================================
// Conversation persistence contracts (ADR 17) — browser-safe.
//
// These are the public seams a persistence implementation exposes to a
// client. The values separate by lifetime: the index is complete lightweight
// membership, descriptions carry kind-specific metadata, and payloads are
// requested bodies. Nothing here depends on the wire encoding, storage
// adapter, or transport; those are injected (see PersistenceTransport and
// PersistenceStorage).
//
// Behavior (fetch, observation, seal, abandonment, selection) is specified by
// ADR 17 and lands in later slices. This module is types plus pure helpers:
// no I/O, no mutable state.
// ============================================================================

import type {
	Content,
	ContextUsage,
	Entry,
	ImageContent,
	JsonValue,
	ModelRef,
	RecoverableTurnKind,
	SessionAddress,
	SessionRef,
	Stats,
	Usage,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Content revisions
// ---------------------------------------------------------------------------

declare const representationFingerprintBrand: unique symbol;
declare const prefixFingerprintBrand: unique symbol;
declare const payloadKeyBrand: unique symbol;

/** SHA-256 over deterministic JSON of one entry's complete bridge
 * representation plus the representation version, including deferred
 * payload slots. Sealed content keeps this revision; a mismatch cannot fill a
 * current record. */
export type RepresentationFingerprint = string & {
	readonly [representationFingerprintBrand]: true;
};

/** SHA-256 over a cumulative prefix chain (session id, format version,
 * ordinal, entry id, representation fingerprint) ending at one sealed entry.
 * A cursor validates a whole prefix without fetching descriptions. */
export type PrefixFingerprint = string & {
	readonly [prefixFingerprintBrand]: true;
};

/** Addresses one payload body inside an entry. Positional keys identify
 * positions, not block identity: a reordered layout requires replacement even
 * at a retained key. */
export type PayloadKey = string & { readonly [payloadKeyBrand]: true };

/** Bridge representation version whose canonical JSON a fingerprint covers.
 * Schema changes advance it; old fingerprints then cannot fill new records. */
export type RepresentationVersion = number;

/** Tool-result content array (wire lazy). */
export const TOOL_RESULT_CONTENT_PAYLOAD_KEY = "content" as PayloadKey;
/** Tool-result details object (wire lazy). */
export const TOOL_RESULT_DETAILS_PAYLOAD_KEY = "details" as PayloadKey;
/** System-prompt diff sections (wire lazy). */
export const SYSTEM_SECTIONS_PAYLOAD_KEY = "sections" as PayloadKey;

/** The positional payload key of one content block. The seal transaction
 * replaces or removes this key; it never promotes a pending value. */
export function contentPayloadKey(index: number): PayloadKey {
	return `block:${index}` as PayloadKey;
}

/** Map a lazy field path to the payload slot that carries its body. Browser
 * demand is declared in field paths (the ViewModel's pull requests); this is
 * the bridge to payload keys. An unmapped path (metadata) has no slot. */
export function payloadKeyOfFieldPath(fieldPath: string): PayloadKey | undefined {
	if (fieldPath.endsWith("/content")) return TOOL_RESULT_CONTENT_PAYLOAD_KEY;
	if (fieldPath.endsWith("/details")) return TOOL_RESULT_DETAILS_PAYLOAD_KEY;
	if (fieldPath.endsWith("/sections")) return SYSTEM_SECTIONS_PAYLOAD_KEY;
	const block = /\/content\/(\d+)\/(?:thinking|arguments|text)$/.exec(fieldPath);
	if (block) return contentPayloadKey(Number(block[1]));
	return undefined;
}

// ---------------------------------------------------------------------------
// Entry references — complete lightweight index membership
// ---------------------------------------------------------------------------

export type EntryRole = "user" | "assistant" | "system";
export type EntryKind = Entry["kind"];

export interface EntryReferenceBase {
	readonly id: string;
	readonly kind: EntryKind;
	/** Message role; null for non-message kinds. */
	readonly role: EntryRole | null;
	/** Provisional while pending (may be null or point at another pending id);
	 * authoritative when sealed. */
	readonly parentId: string | null;
	/** Provisional while pending; authoritative when sealed. */
	readonly timestamp: string | null;
}

/** A pending entry may start, update, and seal without replaying every
 * intermediate value. Its parent and timestamp are provisional; it never has
 * a file position `ord`. */
export interface PendingEntryReference extends EntryReferenceBase {
	readonly state: "pending";
	/** Monotonic revision of this pending content. Seal invalidates every
	 * pending revision and queued delta. */
	readonly revision: number;
}

/** A sealed entry is immutable. File order (`ord`) differs from branch order
 * (`parentId`); leaf selection is metadata. */
export interface SealedEntryReference extends EntryReferenceBase {
	readonly state: "sealed";
	readonly timestamp: string;
	/** Zero-based position in the complete durable entry list. */
	readonly ord: number;
	readonly representation: RepresentationFingerprint;
	/** Cumulative prefix fingerprint that includes this entry. */
	readonly prefix: PrefixFingerprint;
}

export type EntryReference = PendingEntryReference | SealedEntryReference;

export function isSealedReference(reference: EntryReference): reference is SealedEntryReference {
	return reference.state === "sealed";
}

// ---------------------------------------------------------------------------
// Descriptions — kind-specific metadata and content layout
// ---------------------------------------------------------------------------

/** One content slot in an entry's current (pending) or final (sealed) layout.
 * `key` addresses the slot's payload body. */
export interface BlockLayout {
	readonly key: PayloadKey;
	readonly type: Content["type"];
}

export interface ToolCallLinkage {
	readonly id: string;
	readonly name: string;
}

export interface ToolResultLinkage {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly isError: boolean;
}

/** Kind-specific metadata needed by projections. Recovery uses stop reasons,
 * block/tool linkage, result error flags, and whether assistant text is
 * nonempty; history and labels use previews and labels. Bodies are payloads,
 * never descriptions. */
export interface EntryDescription {
	readonly id: string;
	readonly kind: EntryKind;
	readonly role: EntryRole | null;
	readonly state: "pending" | "sealed";
	/** Revision this description describes. */
	readonly revision: number;
	/** Final representation fingerprint when sealed; null while pending. */
	readonly representation: RepresentationFingerprint | null;
	readonly layout: readonly BlockLayout[];

	// Assistant metadata.
	readonly stopReason?: string | null;
	readonly errorMessage?: string | null;
	/** True when the assistant produced streamed text (not a bare marker). */
	readonly hasText?: boolean;
	readonly usage?: Usage | null;
	readonly model?: string | null;

	// Tool linkage.
	readonly toolCalls?: readonly ToolCallLinkage[];
	readonly toolResult?: ToolResultLinkage | null;

	// User / custom / label metadata.
	readonly label?: string | null;
	readonly name?: string | null;
	/** First-line preview for history rows; the existing 80-character rule
	 * applies, so opening history never fetches bodies. */
	readonly preview?: string | null;

	// Summary / internal entries.
	readonly summary?: string | null;
	readonly sourceType?: string | null;

	/** The entry's kind-specific non-body fields (ADR 17): everything a derived,
	 * read-only entry snapshot needs besides the reference and the payload
	 * bodies. Produced by the same derivation as `layout`, and the authority
	 * for decoding — the convenience facts above serve readiness, not
	 * reconstruction. Opaque to the wire. */
	readonly fields?: JsonValue;
}

export interface EntrySnapshot {
	readonly reference: EntryReference;
	readonly description: EntryDescription;
}

/** Availability is explicit: missing data cannot become an empty assistant,
 * an absent label, or a healthy recovery result. */
export type DescriptionAvailability =
	| { readonly state: "available"; readonly description: EntryDescription }
	| { readonly state: "loading" }
	| { readonly state: "failed"; readonly error: string };

// ---------------------------------------------------------------------------
// Payloads — requested bodies
// ---------------------------------------------------------------------------

/** `unavailable` means not fetched; `loading` means a fetch/watch is in
 * flight; `available` carries the value (empty strings/arrays and JSON null
 * are loaded values); `failed` carries a retrieval error; `removed` means the
 * authoritative layout no longer contains the key. */
export type PayloadResult =
	| { readonly state: "unavailable"; readonly revision: number }
	| { readonly state: "loading"; readonly revision: number }
	| { readonly state: "available"; readonly revision: number; readonly value: JsonValue }
	| { readonly state: "failed"; readonly revision: number; readonly error: string }
	| { readonly state: "removed" };

export type AvailablePayload = Extract<PayloadResult, { state: "available" }>;

export function isPayloadAvailable(result: PayloadResult): result is AvailablePayload {
	return result.state === "available";
}

/** True once no further delivery is expected for this revision. */
export function isPayloadTerminal(result: PayloadResult): boolean {
	return result.state === "available" || result.state === "failed" || result.state === "removed";
}

/** A final payload value published by a seal transaction. Pending values are
 * never promoted: anything not explicitly replaced is discarded. */
export interface PayloadValue {
	readonly entryId: string;
	readonly key: PayloadKey;
	readonly value: JsonValue;
}

/** One requested payload slot (ADR 17 batching). */
export interface PayloadRequest {
	readonly reference: EntryReference;
	readonly key: PayloadKey;
}

/** One payload reply, identified by its slot. */
export interface PayloadReply {
	readonly entryId: string;
	readonly key: PayloadKey;
	readonly result: PayloadResult;
}

export type ReleaseWatch = () => void;

// ---------------------------------------------------------------------------
// Session metadata and observation
// ---------------------------------------------------------------------------

/** `cached` is last-known local data; `current` has an established
 * snapshot/update boundary; `disconnected` and `suspended` have no live
 * coverage; `unconfirmed` is a selection whose outcome is unknown. Observation
 * never grants permission to execute commands. */
export type Freshness = "cached" | "current" | "disconnected" | "suspended" | "unconfirmed";

export interface SessionMetadata {
	readonly ref: SessionRef;
	/** The selected leaf. Leaf selection is metadata, not index membership. */
	readonly leafId: string | null;
	readonly name: string;
	readonly model: ModelRef;
	readonly thinkingLevel: string;
	readonly isStreaming: boolean;
	readonly isCompacting: boolean;
	readonly stats: Stats;
	readonly contextUsage: ContextUsage | null;
	readonly pendingSteer: readonly string[];
	readonly recoverableTurn: RecoverableTurnKind | null;
	/** Elapsed milliseconds of in-flight tools, keyed by tool call id — the
	 * host-stamped anchor a reconnecting client rebases onto its own clock. */
	readonly inFlightTools?: Record<string, number>;
	readonly freshness: Freshness;
}

/** The coherent snapshot delivered when observation registers. */
export interface ObservationSnapshot {
	readonly metadata: SessionMetadata;
	/** Complete lightweight membership and ancestry for the selected session.
	 * Proactively fetched sealed references carry a resumable prefix. */
	readonly index: readonly EntryReference[];
}

/** One incremental step of the index. `add` places a reference in its region
 * (sealed references stay in `ord` order, pending ones follow them), `replace`
 * repositions a reference whose state changed and otherwise keeps its slot,
 * and `remove` drops one id. */
export type IndexOp =
	| { readonly type: "add"; readonly reference: EntryReference }
	| { readonly type: "replace"; readonly reference: EntryReference }
	| { readonly type: "remove"; readonly entryId: string }
	/** A pending entry's content advanced: only its revision changed, so the
	 * whole reference would be repeated for one token. */
	| { readonly type: "revision"; readonly entryId: string; readonly revision: number };

export interface IndexObservation {
	readonly type: "index";
	/** The complete index. Used when the change is not expressible
	 * incrementally: bootstrap, a history rewrite, or a pending reorder. */
	readonly index: readonly EntryReference[];
}

/** Incremental index change: ordered steps from the previous index. A pending
 * entry's revision bump or seal must not resend the whole history, so a live
 * transaction usually carries this shape instead of `index`. */
export interface IndexDeltaObservation {
	readonly type: "index_delta";
	readonly ops: readonly IndexOp[];
}

/** Apply one incremental index change. Pure; a delta and its full result are
 * interchangeable, so a client never needs the complete array to advance. */
export function applyIndexOps(index: readonly EntryReference[], ops: readonly IndexOp[]): readonly EntryReference[] {
	const next = [...index];
	for (const op of ops) {
		if (op.type === "revision") {
			const at = next.findIndex((reference) => reference.id === op.entryId);
			const current = at >= 0 ? next[at] : undefined;
			if (current?.state === "pending") next[at] = { ...current, revision: op.revision };
			continue;
		}
		if (op.type === "remove") {
			const at = next.findIndex((reference) => reference.id === op.entryId);
			if (at >= 0) next.splice(at, 1);
			continue;
		}
		const existing = next.findIndex((reference) => reference.id === op.reference.id);
		if (op.type === "replace" && existing >= 0 && next[existing]?.state === op.reference.state) {
			next[existing] = op.reference;
			continue;
		}
		if (existing >= 0) next.splice(existing, 1);
		if (op.reference.state === "sealed") {
			// Sealed references keep `ord` order; the first pending reference (or the
			// end) bounds the region.
			const ord = op.reference.ord;
			const at = next.findIndex((reference) => reference.state !== "sealed" || reference.ord > ord);
			next.splice(at < 0 ? next.length : at, 0, op.reference);
		} else {
			next.push(op.reference);
		}
	}
	return next;
}

export interface MetadataObservation {
	readonly type: "metadata";
	readonly metadata: SessionMetadata;
}

/** A pending entry's content advanced without a visible description change
 * (a streamed body grew). The reference revision, when it changed, arrives with
 * the index delta; this signal is what makes payload watches re-read. */
export interface PendingObservation {
	readonly type: "pending";
	readonly entryId: string;
}

export interface AvailabilityObservation {
	readonly type: "availability";
	readonly entryId: string;
	/** null when the description was invalidated (layout change or
	 * abandonment). */
	readonly description: DescriptionAvailability | null;
}

/** Seal is atomic and independent of turn completion. It publishes final
 * metadata, layout, authoritative payload replacements, and removals in one
 * transaction; every active watch receives its terminal value or removal. */
export interface SealObservation {
	readonly type: "seal";
	readonly reference: SealedEntryReference;
	readonly description: EntryDescription;
	readonly values: readonly PayloadValue[];
	readonly removedKeys: readonly PayloadKey[];
}

export interface AbandonedObservation {
	readonly type: "abandoned";
	/** Exposed, unappended ids that will never seal. */
	readonly entryIds: readonly string[];
}

export interface SourceFailureObservation {
	readonly type: "source_failure";
	readonly error: string;
}

export type ObservationChange =
	| IndexObservation
	| IndexDeltaObservation
	| MetadataObservation
	| PendingObservation
	| AvailabilityObservation
	| SealObservation
	| AbandonedObservation
	| SourceFailureObservation;

/** Registration delivers exactly one snapshot, then ordered changes. */
export type ObservationEvent =
	| { readonly type: "snapshot"; readonly snapshot: ObservationSnapshot }
	| ObservationChange;

export type ObservationListener = (event: ObservationEvent) => void;
export type Unsubscribe = () => void;

// ---------------------------------------------------------------------------
// Session handles and the persistence instance
// ---------------------------------------------------------------------------

/** A handle owns local reads, listeners, and demand — not attachment.
 * Releasing one handle preserves other owners; releasing the last handle does
 * not cancel a run. */
/** The storage key of one payload slot: `entryId\u0000key`, shared by the
 * local view, the browser demand loop, and the decode input. */
export function payloadSlot(entryId: string, key: PayloadKey): string {
	return `${entryId}\u0000${key}`;
}

/** Everything held locally for one session, with no network access. A cached
 * projection paints from this before the wire answers (ADR 17). */
export interface LocalSessionView {
	readonly metadata: SessionMetadata;
	readonly index: readonly EntryReference[];
	readonly descriptions: ReadonlyMap<string, DescriptionAvailability>;
	/** Keyed by `payloadSlot`. */
	readonly payloads: ReadonlyMap<string, PayloadResult>;
}

export interface SessionHandle {
	readonly address: SessionAddress;
	/** Durable identity resolved by fetchSession. */
	readonly ref: SessionRef;
	/** True once released: a released handle starts and receives no further work. */
	readonly released: boolean;

	/** The atomic current coherent local snapshot. Never mutates. */
	snapshot(): ObservationSnapshot;

	/** The local, network-free view: the current index plus whatever
	 * descriptions and payloads are stored. Used to paint before the wire. */
	localView(): Promise<LocalSessionView>;

	/** Fetch descriptions explicitly, in batches. Sealed descriptions are
	 * immutable; pending descriptions may be superseded. */
	fetchEntries(references: readonly EntryReference[]): Promise<readonly EntrySnapshot[]>;

	/** One stated revision. Never subscribes, even for a partial. */
	fetchPayload(reference: EntryReference, key?: PayloadKey): Promise<PayloadResult>;
	/** Read several slots in one request (cache-first). Replies come back in
	 * request order; a slot that cannot be validated is reported `removed`. */
	fetchPayloads(requests: readonly PayloadRequest[]): Promise<readonly PayloadReply[]>;

	/** Independently releasable demand. One owner's release leaves other
	 * owners active. Every live watch establishes a fresh boundary even with
	 * a cached partial. */
	watchPayload(
		reference: EntryReference,
		key: PayloadKey | undefined,
		listener: (result: PayloadResult) => void,
	): ReleaseWatch;

	observe(listener: ObservationListener): Unsubscribe;

	/** Re-establish live coverage after a suspension (ADR 17): observation is
	 * re-registered against a fresh snapshot and retained demand is re-acquired
	 * under a new baseline. Selection calls it when a suspended handle becomes
	 * the selected one. */
	resume(): Promise<void>;

	/** Await queued local persistence writes (tests, ordered shutdown). */
	settled(): Promise<void>;

	release(): void;
}

export interface FirstPrompt {
	readonly text: string;
	readonly images?: readonly ImageContent[];
}

export interface CreateSessionOptions {
	/** Applied before the first prompt is admitted. */
	readonly model?: ModelRef;
	/** Applied after the model (pi clamps to the model's supported levels). */
	readonly thinkingLevel?: string;
}

/**
 * Admission is pi's first-prompt admission — not first seal, selection, or
 * run completion. It is independent of any attachment, receipted before
 * selection, and never retracted by later execution failure.
 */
export type CreationAdmission =
	| {
			readonly state: "admitted";
			readonly ref: SessionRef;
			/** Initially unselected. Null when the admitted session could not be
			 * read yet (transport loss right after admission): admission is still
			 * confirmed by the receipt, and `fetchSession` can open it later. The
			 * absence of a handle must never be reported as a rejection. */
			readonly session: SessionHandle | null;
	  }
	| { readonly state: "rejected"; readonly error: string }
	| {
			readonly state: "unknown";
			readonly operationId: string;
			readonly reason: "confirmation_lost" | "receipt_missing" | "transport";
	  };

export interface CreationOperation {
	readonly operationId: string;
	/** Resolves once admission is known; unknown is a terminal outcome that
	 * `resolveCreation` may later confirm. */
	readonly admission: Promise<CreationAdmission>;
}

/** `pending` means the operation is still being resolved; a missing receipt
 * from a previous daemon lifetime is `unknown`, never `rejected`. */
export type CreationResolution = CreationAdmission | { readonly state: "pending" };

/**
 * The persistence instance's selection state (ADR 17). `active` means the
 * instance holds a confirmed attachment; `unconfirmed` means an attempt's
 * outcome was lost — attachment-bound mutations are unsafe and further
 * selections are blocked until `resolveSelection()` reconciles against
 * server evidence (or the closed transport is replaced by a new instance).
 */
export type SelectionState =
	| { readonly state: "none" }
	| {
			readonly state: "active";
			readonly session: SessionHandle;
			readonly generation: number;
			readonly selectionId: string;
	  }
	| {
			readonly state: "unconfirmed";
			readonly operationId: string;
			readonly previous: SessionHandle | null;
			/** The attempt's target, when the client still holds it. */
			readonly target: SessionHandle | null;
	  };

/**
 * Cancellation outcomes follow ADR 17's selection table. `previous` is the
 * handle that was selected before the attempt: preserved and readable for
 * `failed`/`before_commit`; stale and suspended for `after_commit`/
 * `unconfirmed` (never automatically reselected).
 */
export type SelectionResult =
	| { readonly state: "selected"; readonly session: SessionHandle; readonly generation: number }
	| { readonly state: "failed"; readonly error: string; readonly previous: SessionHandle | null }
	| {
			readonly state: "cancelled";
			readonly stage: "before_commit" | "after_commit";
			readonly previous: SessionHandle | null;
	  }
	| { readonly state: "unconfirmed"; readonly error: string; readonly previous: SessionHandle | null }
	/** `selectSession(null)` released the previous selection (ADR 17). */
	| { readonly state: "detached"; readonly previous: SessionHandle | null };

/**
 * A reserved selection-queue position (ADR 17). Create-and-select reserves
 * its position at initiation, so a selection issued while admission is still
 * in flight is ordered behind the creation's selection instead of being
 * overtaken by it. The position holds the queue until it is filled or
 * cancelled; a pre-admission rejection or unknown outcome releases it.
 */
export interface SelectionReservation {
	/** Run one selection at the reserved position. Rejects when the
	 * reservation was already filled or cancelled. */
	select(session: SessionHandle | null): Promise<SelectionResult>;
	/** Release the position without selecting. Idempotent. */
	cancel(): void;
}

/**
 * The application's conversation-data boundary: fetching, observation,
 * selection, creation, and local storage. Attachment is explicit; only
 * `selectSession` changes it.
 */
export interface ConversationPersistence {
	fetchSession(address: SessionAddress): Promise<SessionHandle>;

	/** Build a handle from local records plus the metadata hint, without
	 * touching the network. Null when the address has no remembered session id
	 * or nothing usable is stored. The handle's data is `cached` freshness
	 * until observation or selection establishes a boundary. */
	restoreSession(address: SessionAddress): Promise<SessionHandle | null>;

	createSession(projectId: string, firstPrompt: FirstPrompt, options?: CreateSessionOptions): CreationOperation;

	resolveCreation(operationId: string): Promise<CreationResolution>;

	selected(): SessionHandle | null;

	/** The current selection state. Attachment-bound mutations must consult it:
	 * only `active` with the expected `selectionId` may execute commands. */
	selection(): SelectionState;

	/** Reconcile an unconfirmed outcome against the host (ADR 17): ask what
	 * actually owns the attachment and adopt that state — the attempt's target
	 * when its operation committed, the previous selection when it did not,
	 * nothing when neither. Returns null when nothing was unconfirmed; an
	 * unconfirmed result means the transport could not answer and the fence
	 * stands until it is replaced. */
	resolveSelection(): Promise<SelectionResult | null>;

	/** Serialized, atomically committed selection. A failed preparation
	 * preserves the previous selection. */
	selectSession(session: SessionHandle | null): Promise<SelectionResult>;

	/** Reserve the next selection-queue position (ADR 17). The position holds
	 * the queue — later selections wait behind it — until `select` fills it or
	 * `cancel` releases it. */
	reserveSelection(): SelectionReservation;
}

// ---------------------------------------------------------------------------
// Injected adapters
// ---------------------------------------------------------------------------

/** A serialized transport (WebSocket or in-memory) — one attachment
 * generation per connection. Message strings are opaque frames. */
export interface PersistenceTransport {
	send(data: string): void;
	onMessage: ((data: string) => void) | null;
	/** Fires once on transport loss; the persistence instance resolves
	 * unconfirmed operations rather than silently retrying. */
	onClose: (() => void) | null;
}

/**
 * Head of a persisted sealed-index chain. `token` is an opaque, never-reused
 * storage revision; `present` distinguishes an explicit absence (a deletion
 * tombstone) from never-created storage. `prefix` is null only for an empty
 * index.
 */
export interface IndexHead {
	readonly sessionId: string;
	readonly token: string;
	readonly count: number;
	readonly prefix: PrefixFingerprint | null;
	readonly present: boolean;
}

export interface StoredSessionIndex {
	readonly head: IndexHead;
	readonly references: readonly SealedEntryReference[];
}

/** The only mutation shapes a conditional index write may publish. Live
 * seals extend the chain; a conflict invalidates the authorization rather
 * than rebasing old writes onto a fresh token. */
export type IndexMutation =
	| { readonly kind: "append"; readonly references: readonly SealedEntryReference[] }
	| { readonly kind: "truncate"; readonly count: number }
	| { readonly kind: "replace"; readonly references: readonly SealedEntryReference[] }
	| { readonly kind: "delete" };

export type IndexWriteResult =
	| { readonly state: "committed"; readonly head: IndexHead }
	| { readonly state: "conflict"; readonly winning: StoredSessionIndex | null };

/** One immutable description record, keyed by final representation. */
export interface DescriptionRecord {
	readonly sessionId: string;
	readonly entryId: string;
	readonly representation: RepresentationFingerprint;
	readonly description: EntryDescription;
}

/** One immutable payload record. Partial values are never persisted. */
export interface PayloadRecord {
	readonly sessionId: string;
	readonly entryId: string;
	readonly representation: RepresentationFingerprint;
	readonly key: PayloadKey;
	readonly value: JsonValue;
}

/**
 * Storage-level conditional writes. A write checks the expected head/token
 * and atomically publishes a fresh never-reused token across the session and
 * index stores; on conflict it changes nothing and returns the winning index.
 */
/** One local description lookup. */
export interface DescriptionQuery {
	readonly sessionId: string;
	readonly entryId: string;
	readonly representation: RepresentationFingerprint;
}

/** One local payload lookup. */
export interface PayloadQuery {
	readonly sessionId: string;
	readonly entryId: string;
	readonly representation: RepresentationFingerprint;
	readonly key: PayloadKey;
}

export interface PayloadValueRecord extends PayloadQuery {
	readonly value: JsonValue;
}

export interface PersistenceStorage {
	readIndex(sessionId: string): Promise<StoredSessionIndex | null>;
	writeIndex(expected: IndexHead, mutation: IndexMutation): Promise<IndexWriteResult>;

	/** Batch lookups: one transaction for the whole set, so a cold load does not
	 * pay one round trip per record. Absent records are simply missing from the
	 * result. */
	readDescriptions(queries: readonly DescriptionQuery[]): Promise<EntryDescription[]>;
	putDescriptions(records: readonly DescriptionRecord[]): Promise<void>;
	readPayloads(queries: readonly PayloadQuery[]): Promise<PayloadValueRecord[]>;
	putPayloads(records: readonly PayloadRecord[]): Promise<void>;

	readDescription(
		sessionId: string,
		entryId: string,
		representation: RepresentationFingerprint,
	): Promise<EntryDescription | null>;
	putDescription(record: DescriptionRecord): Promise<void>;

	/** Mutable metadata is a hint (ADR 17): the last observed current values,
	 * readable without the network and always superseded by a server snapshot. */
	readMetadata(sessionId: string): Promise<SessionMetadata | null>;
	putMetadata(metadata: SessionMetadata): Promise<void>;

	/** `undefined` means the key is absent; JSON null is a loaded value. */
	readPayload(
		sessionId: string,
		entryId: string,
		representation: RepresentationFingerprint,
		key: PayloadKey,
	): Promise<JsonValue | undefined>;
	putPayload(record: PayloadRecord): Promise<void>;
	deletePayload(
		sessionId: string,
		entryId: string,
		representation: RepresentationFingerprint,
		key: PayloadKey,
	): Promise<void>;
}

/** The expected head for creating a session's index for the first time. */
export function absentIndexHead(sessionId: string): IndexHead {
	return { sessionId, token: "", count: 0, prefix: null, present: false };
}

/**
 * Storage as it stood when a server snapshot was requested. Authorization
 * checks it after the reply lands, so a write authorized by an older read
 * cannot adopt a snapshot obtained before another writer advanced storage.
 */
export interface IndexBaseline {
	readonly head: IndexHead;
	readonly references: readonly SealedEntryReference[];
}

/**
 * `authorized` grants the next write; `conflict` changed nothing and left the
 * store suspended until a fresh server validation; `failed` is a storage
 * error, reported rather than thrown, that also authorizes nothing.
 */
export type AuthorizeOutcome = "authorized" | "conflict" | "failed";

/** Resolves a Session address to its durable id, so a client can read local
 * records before querying the server (ADR 17: the baseline precedes the
 * validation request). */
export interface PersistenceAddressIndex {
	get(address: SessionAddress): Promise<string | null>;
	set(address: SessionAddress, sessionId: string): Promise<void>;
}
