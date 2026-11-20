// ============================================================================
// Replication contract: the Mirror, its cache records, and its storage seam.
//
// Types only. The Mirror is the client-side Document plus the attachment it
// belongs to; the cache is a disposable record set keyed by (sessionId, ord);
// the store is the injected adapter (IndexedDB in the browser, in memory in
// tests). Nothing here names a socket, a UI module, or a storage
// implementation.
// ============================================================================

import type { Content, Document, PersistedEntry, Status } from "../document/contract.ts";
import type { PatchMessage, PulledValue, PullRequestItem, ReplaceMessage } from "../protocol/contract.ts";

// ---------------------------------------------------------------------------
// The Mirror: its state, the frames it replicates, and its port
// ---------------------------------------------------------------------------

/** The Mirror's whole state: the replicated Document, the revision a consumer
 * gates re-projection on, and the attachment generation its frames belong to.
 * The three are one value because a consumer that reads one without the others
 * cannot tell a stale publication from a current one. */
export interface MirrorState {
	readonly document: Document;
	/** Monotonic revision of the document. Advanced by a wholesale replace and
	 * by any patch that replaces an entry root an earlier revision had already
	 * installed. Structural identity (paths, block counts, text lengths) cannot
	 * see a same-id replacement that differs only in content those never read,
	 * so consumers gate re-projection on the revision instead. */
	readonly revision: number;
	/** The attachment generation of the last address-bearing frame applied, or
	 * null before one arrives (a seeded mirror replicates no observation yet).
	 * Live frames are admitted only while they match it. */
	readonly generation: number | null;
}

/** What a placement publishes about a Mirror: the document and the revision
 * that gate re-projection. The attachment generation stays with the mirror — a
 * publication does not claim an observation. */
export type PublishedMirror = Omit<MirrorState, "generation">;

/** The two server frames that carry Document state (the push table in
 * core/protocol.md §Push frames). A `replace` is always an initial sync; a
 * `patch` is one when it carries `session`. */
export type MirrorFrame = ReplaceMessage | PatchMessage;

/** What one frame did to the Mirror. `dropped` means it names another
 * attachment — or this mirror holds none yet — and the document is unchanged. */
export type FrameOutcome = "applied" | "dropped";

/** A Mirror as another placement reaches it: the state it publishes, the one
 * decision that admits a frame, the pull reply's admission check, and the two
 * applications a non-transport placement performs for its own decisions. */
export interface Mirror extends MirrorState {
	/** Install a whole document the transport did not deliver (a promoted
	 * candidate, a cache seed). The attachment is unchanged: such a document
	 * replicates the stream this mirror already holds. */
	applyReplace(document: Document): void;
	/** Offer one observation frame. The admission rule lives here and nowhere
	 * else, so the transport that received the frame decides nothing. */
	applyFrame(frame: MirrorFrame): FrameOutcome;
	/** True when `generation` is the attachment this mirror replicates. A pull
	 * reply names the generation current when its request was admitted, so a
	 * reply that lands after a reattach is dropped here. */
	admitsGeneration(generation: number): boolean;
	/** The subset of `pending` whose fields this mirror still lacks (already
	 * filled paths are dropped here, not re-requested). */
	needsPull(pending: PullRequestItem[]): PullRequestItem[];
	/** Merge the values one pull reply filled. */
	ingestPullResponse(values: readonly PulledValue[]): void;
}

/** A cached content block: text and images are eager; thinking and tool-call
 * arguments are the stripped null forms. */
type CacheContentBlock =
	| Extract<Content, { type: "text" | "image" }>
	| (Omit<Extract<Content, { type: "thinking" }>, "thinking"> & { thinking: null })
	| (Omit<Extract<Content, { type: "toolCall" }>, "arguments"> & { arguments: null });

type CacheMessageEntry = Omit<Extract<PersistedEntry, { kind: "message" }>, "content" | "sections"> & {
	content: CacheContentBlock[];
	sections?: null;
};
type CacheToolResultEntry = Omit<Extract<PersistedEntry, { kind: "tool_result" }>, "content" | "details"> & {
	content: null;
	details: null;
};
type CacheCustomMessageEntry = Omit<Extract<PersistedEntry, { kind: "custom_message" }>, "content"> & {
	content: CacheContentBlock[] | null;
};
type CacheOtherEntry = Exclude<PersistedEntry, { kind: "message" | "tool_result" | "custom_message" }>;

/** The cache's one representation of an entry: persisted lifecycle (sealed,
 * `ord`) with every lazy field stripped. Unlike `PersistedEntry`, its types
 * carry the stripped null forms, so a filled thinking/arguments/result value
 * is not assignable. A record is trusted only after `decodeCacheRecord`. */
export type CacheEntry = CacheMessageEntry | CacheToolResultEntry | CacheCustomMessageEntry | CacheOtherEntry;

/** One cached entry. The storage key is `[sessionId, ord]`. */
export interface CacheEntryRecord {
	sessionId: string;
	/** File position of the entry (Entry.ord). Key part 1. */
	ord: number;
	/** Entry id. Key part 2 — also stored inside `entry` for direct reads. */
	entryId: string;
	/** Deterministic lazy-stripped projection. Immutable once written. */
	entry: CacheEntry;
}

/** Cached status hint — a paint hint only, never authoritative. Every
 * initial sync replaces status with current server values. */
export type SessionStatusHint = Partial<Status>;

/**
 * Storage adapter interface (core/sync.md). The IndexedDB implementation lives
 * in web/src/infra/persist/entryCache.ts; this interface and the in-memory
 * implementation are browser-safe replication policy, so policy tests run
 * without a DOM.
 */
export interface EntryCacheStore {
	/** Load one session's cached records (ord order) and its status hint. */
	loadSession(sessionId: string): Promise<{ records: CacheEntryRecord[]; hint: SessionStatusHint | null }>;
	/** All-or-nothing delta write in one transaction. A failed write leaves
	 * the previous prefix unchanged. */
	writeEntries(sessionId: string, records: CacheEntryRecord[], hint?: SessionStatusHint): Promise<void>;
	/** Delete the session's existing records and insert replacements in one
	 * transaction (cache repair path). */
	replaceSession(sessionId: string, records: CacheEntryRecord[], hint?: SessionStatusHint): Promise<void>;
}
