// ============================================================================
// Replication contract: the replica, its cache records, and its storage seam.
//
// Types only. The replica is the client-side Document plus the attachment it
// belongs to; the cache is a disposable record set keyed by (sessionId, ord);
// the store is the injected adapter (IndexedDB in the browser, in memory in
// tests). Nothing here names a socket, a UI module, or a storage
// implementation.
// ============================================================================

import type { Content, PersistedEntry, Status } from "../document/contract.ts";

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
