// ============================================================================
// Cache policy — pure, browser-safe (core/sync.md).
//
// The client cache is a disposable derivative of server data: committed
// entries only, one deterministic lazy-stripped projection, keyed by
// (sessionId, ord). All decisions live here; storage adapters (IndexedDB in
// web/, in-memory stores in tests) consume CacheEntryRecords.
//
// Invariants (core/sync.md §Cache projection policy):
//   - only sealed entries with server-assigned `ord` are cached;
//   - live forms (`isSealed: false`) are never cached;
//   - cached entries use one deterministic projection with all lazy fields
//     null, so concurrent writers converge on identical records;
//   - the cursor is derived from the contiguous record prefix, never from
//     separate mutable metadata.
// ============================================================================

import type { Content, Document, Entry, PersistedEntry, Status } from "./document/contract.ts";
import { deriveStatus, isEntrySealed, stripLazyFields } from "./document/index.ts";
import type { PrefixCursor } from "./types.ts";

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
 * Storage adapter interface (core/sync.md). The IndexedDB implementation lives in
 * web/src/infra/persist/entryCache.ts; this interface and the in-memory
 * implementation are browser-safe core so policy tests run without a DOM.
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

/** In-memory EntryCacheStore — test seam and fallback when IndexedDB is
 * unavailable. Mirrors the IndexedDB adapter's semantics: one map per
 * session keyed by ord, hint last-write-wins. */
export class InMemoryEntryCacheStore implements EntryCacheStore {
	private sessions = new Map<string, { records: Map<number, CacheEntryRecord>; hint: SessionStatusHint | null }>();

	async loadSession(sessionId: string): Promise<{ records: CacheEntryRecord[]; hint: SessionStatusHint | null }> {
		const session = this.sessions.get(sessionId);
		if (!session) return { records: [], hint: null };
		const records = [...session.records.values()].sort((a, b) => a.ord - b.ord);
		return { records, hint: session.hint };
	}

	async writeEntries(sessionId: string, records: CacheEntryRecord[], hint?: SessionStatusHint): Promise<void> {
		if (records.length === 0 && hint === undefined) return;
		const session = this.sessions.get(sessionId) ?? { records: new Map(), hint: null };
		for (const record of records) session.records.set(record.ord, record);
		if (hint !== undefined) session.hint = hint;
		this.sessions.set(sessionId, session);
	}

	async replaceSession(sessionId: string, records: CacheEntryRecord[], hint?: SessionStatusHint): Promise<void> {
		const next = new Map<number, CacheEntryRecord>();
		for (const record of records) next.set(record.ord, record);
		this.sessions.set(sessionId, { records: next, hint: hint ?? null });
	}
}

/**
 * Derive a prefix cursor from cached records.
 *
 * Records must cover positions exactly 0..n-1 with no gap, no duplicate, and
 * a single session id. An empty or invalid set produces no cursor — the
 * caller then falls back to a full snapshot.
 */
export function computeCursor(records: CacheEntryRecord[]): PrefixCursor | null {
	if (records.length === 0) return null;

	let sessionId: string | undefined;
	const ordToId = new Map<number, string>();
	for (const record of records) {
		if (sessionId === undefined) sessionId = record.sessionId;
		else if (record.sessionId !== sessionId) return null;
		if (!Number.isInteger(record.ord) || record.ord < 0) return null;
		if (ordToId.has(record.ord)) return null; // duplicate position
		ordToId.set(record.ord, record.entryId);
	}
	for (let i = 0; i < records.length; i++) {
		if (!ordToId.has(i)) return null; // gap
	}

	return {
		sessionId: sessionId as string,
		lastKnownId: ordToId.get(records.length - 1) as string,
		entryCount: records.length,
	};
}

/**
 * Project an entry to its deterministic cached form: all lazy fields null.
 * Cached thinking, tool arguments, tool result content, and tool result
 * details are always null; pull responses are never persisted.
 */
export function entryForCache(entry: PersistedEntry): CacheEntry {
	// A cached record is authoritative by definition: only sealed entries are
	// written, and the record says so rather than leaving the flag to the reader.
	// `stripLazyFields` owns the null forms; this is the one construction cast
	// that turns its result into the narrower cache representation.
	return { ...stripLazyFields(entry), isSealed: true, ord: entry.ord } as CacheEntry;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const isOptionalString = (value: unknown): boolean => value === undefined || typeof value === "string";
const isNullableString = (value: unknown): boolean => value === null || typeof value === "string";
const isOptionalNullableString = (value: unknown): boolean => value === undefined || isNullableString(value);
const isOptionalNullableNumber = (value: unknown): boolean =>
	value === undefined || value === null || typeof value === "number";

function isJsonValue(value: unknown): boolean {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return true;
	}
	if (Array.isArray(value)) return value.every(isJsonValue);
	const record = asRecord(value);
	return record !== null && Object.values(record).every(isJsonValue);
}

/** The usage shape consumers read (accounting and stats). */
function isUsage(value: unknown): boolean {
	const usage = asRecord(value);
	if (usage === null) return false;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
		if (typeof usage[key] !== "number") return false;
	}
	const cost = asRecord(usage.cost);
	if (cost === null) return false;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
		if (typeof cost[key] !== "number") return false;
	}
	return true;
}

const isOptionalUsage = (value: unknown): boolean => value === undefined || isUsage(value);
const isOptionalStringArray = (value: unknown): boolean =>
	value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));

/** Cache blocks are the stripped forms: thinking text and tool-call arguments
 * must be null, not merely present. Optional metadata is validated when
 * present so a malformed value cannot pass the narrowing. */
function isCacheContentBlock(value: unknown): boolean {
	const block = asRecord(value);
	if (block === null || typeof block.type !== "string") return false;
	switch (block.type) {
		case "text":
			return typeof block.text === "string" && isOptionalString(block.textSignature);
		case "image":
			return typeof block.data === "string" && typeof block.mimeType === "string";
		case "thinking":
			return (
				block.thinking === null &&
				isOptionalString(block.thinkingSignature) &&
				(block.redacted === undefined || typeof block.redacted === "boolean")
			);
		case "toolCall":
			return (
				typeof block.id === "string" &&
				typeof block.name === "string" &&
				block.arguments === null &&
				isOptionalString(block.thoughtSignature)
			);
		default:
			return false;
	}
}

function isCacheContent(value: unknown): boolean {
	return Array.isArray(value) && value.every(isCacheContentBlock);
}

/** Every field a consumer reads, per kind. Structural only — it proves shape,
 * not content, and never accepts the unfilled lazy form. */
function isCacheKindShape(entry: Record<string, unknown>): boolean {
	switch (entry.kind) {
		case "message":
			return (
				(entry.role === "user" || entry.role === "assistant" || entry.role === "system") &&
				isCacheContent(entry.content) &&
				(entry.sections === undefined || entry.sections === null) &&
				isOptionalStringArray(entry.sectionNames) &&
				isOptionalStringArray(entry.removedSectionNames) &&
				isOptionalString(entry.api) &&
				isOptionalString(entry.provider) &&
				isOptionalString(entry.model) &&
				isOptionalString(entry.stopReason) &&
				isOptionalNullableString(entry.responseModel) &&
				isOptionalNullableString(entry.responseId) &&
				isOptionalNullableString(entry.errorMessage) &&
				isOptionalUsage(entry.usage) &&
				isOptionalNullableNumber(entry.durationMs)
			);
		case "tool_result":
			return (
				typeof entry.toolCallId === "string" &&
				typeof entry.toolName === "string" &&
				entry.content === null &&
				entry.details === null &&
				typeof entry.isError === "boolean" &&
				isOptionalNullableNumber(entry.durationMs)
			);
		case "bash_execution":
			return (
				typeof entry.command === "string" &&
				typeof entry.output === "string" &&
				(entry.exitCode === null || typeof entry.exitCode === "number") &&
				typeof entry.cancelled === "boolean" &&
				typeof entry.truncated === "boolean" &&
				isNullableString(entry.fullOutputPath) &&
				typeof entry.excludeFromContext === "boolean"
			);
		case "compaction":
			return (
				typeof entry.summary === "string" &&
				typeof entry.firstKeptEntryId === "string" &&
				typeof entry.tokensBefore === "number" &&
				(entry.usage === null || isUsage(entry.usage)) &&
				isJsonValue(entry.details) &&
				typeof entry.fromHook === "boolean"
			);
		case "branch_summary":
			return (
				typeof entry.fromId === "string" &&
				typeof entry.summary === "string" &&
				isJsonValue(entry.details) &&
				typeof entry.fromHook === "boolean"
			);
		case "model_change":
			return typeof entry.provider === "string" && typeof entry.modelId === "string";
		case "thinking_level_change":
			return typeof entry.thinkingLevel === "string";
		case "label":
			return typeof entry.targetId === "string" && isOptionalString(entry.label);
		case "session_info":
			return isOptionalString(entry.name);
		case "custom":
			return typeof entry.customType === "string" && isJsonValue(entry.data);
		case "custom_message":
			return (
				typeof entry.customType === "string" &&
				(entry.content === null || isCacheContent(entry.content)) &&
				isJsonValue(entry.details) &&
				typeof entry.display === "boolean"
			);
		case "unknown":
			return typeof entry.sourceType === "string" && isJsonValue(entry.data);
		case "internal":
			return typeof entry.sourceType === "string";
		default:
			return false;
	}
}

/** Validate one entry read from persistent client storage. IndexedDB is a
 * trust boundary: an old or corrupt record is discarded, never cast into the
 * typed lifecycle. The returned narrowing covers every field its consumers
 * read, including the stripped lazy forms. */
export function isCacheEntry(value: unknown): value is CacheEntry {
	const entry = asRecord(value);
	if (entry === null) return false;
	if (typeof entry.id !== "string") return false;
	if (entry.parentId !== null && typeof entry.parentId !== "string") return false;
	if (typeof entry.timestamp !== "string") return false;
	if (entry.isSealed !== true) return false;
	if (!Number.isInteger(entry.ord) || (entry.ord as number) < 0) return false;
	return isCacheKindShape(entry);
}

/** Validate one stored record and its key invariants. */
export function decodeCacheRecord(sessionId: string, value: unknown): CacheEntryRecord | null {
	if (value === null || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	if (record.sessionId !== sessionId) return null;
	if (!Number.isInteger(record.ord) || (record.ord as number) < 0) return null;
	if (typeof record.entryId !== "string") return null;
	if (!isCacheEntry(record.entry)) return null;
	if (record.entry.id !== record.entryId) return null;
	if (record.entry.ord !== record.ord) return null;
	return {
		sessionId,
		ord: record.ord as number,
		entryId: record.entryId,
		entry: record.entry,
	};
}

/** Decode a session's records, dropping every shape that cannot be trusted. */
export function decodeCacheRecords(sessionId: string, values: readonly unknown[]): CacheEntryRecord[] {
	const records: CacheEntryRecord[] = [];
	for (const value of values) {
		const record = decodeCacheRecord(sessionId, value);
		if (record !== null) records.push(record);
	}
	return records;
}

/**
 * Plan the cache writes implied by a Document transition.
 *
 * Uses applyPatch structural sharing: unchanged entries keep their object
 * reference and produce no write. A reference change alone is not sufficient,
 * though — lazy-field pulls (pull replies filling thinking/arguments/content)
 * replace the entry object while the cached projection is identical, which
 * once rewrote hundreds of byte-identical records per pull wave. Selected
 * entries therefore also require their lazy-stripped projections to differ
 * from the base entry's. Comparison is by JSON string; key-order divergence
 * can only cause a spurious (idempotent) write, never a missed one.
 *
 * Selected entries must be sealed and carry `ord`.
 * Records are returned in ord order so storage transactions are
 * deterministic.
 */
export function planCacheWrites(sessionId: string, before: Document, after: Document): CacheEntryRecord[] {
	const writes: CacheEntryRecord[] = [];
	for (const [id, entry] of Object.entries(after.entries)) {
		if (!isEntrySealed(entry)) continue;
		const base = before.entries[id];
		if (base === entry) continue;
		const baseForCache = base !== undefined && isEntrySealed(base) ? entryForCache(base) : null;
		if (
			baseForCache !== null &&
			base.ord === entry.ord &&
			JSON.stringify(baseForCache) === JSON.stringify(entryForCache(entry))
		) {
			continue; // only lazy (stripped) fields changed — cache content identical
		}
		writes.push({ sessionId, ord: entry.ord, entryId: id, entry: entryForCache(entry) });
	}
	writes.sort((a, b) => a.ord - b.ord);
	return writes;
}

/**
 * All cacheable entries of a document, projected and ord-ordered — the
 * record set for the replace-repair path (full initial sync).
 */
export function cacheRecordsOfDocument(sessionId: string, doc: Document): CacheEntryRecord[] {
	const records: CacheEntryRecord[] = [];
	for (const [id, entry] of Object.entries(doc.entries)) {
		if (!isEntrySealed(entry)) continue;
		records.push({ sessionId, ord: entry.ord, entryId: id, entry: entryForCache(entry) });
	}
	records.sort((a, b) => a.ord - b.ord);
	return records;
}

/** The cacheable status hint of a document (core/sync.md: paint hint, never
 * authoritative). Stats are derived on seed, so they are not stored. */
export function statusHintOfDocument(doc: Document): SessionStatusHint {
	return {
		name: doc.status.name,
		model: doc.status.model,
		thinkingLevel: doc.status.thinkingLevel,
		contextUsage: doc.status.contextUsage,
	};
}

/**
 * Seed a Document from cached records for offline paint / mirror seeding.
 *
 * Entries are inserted in ord order. The status is derived from the entries
 * (leaf, name, model, thinking level, stats), then overlaid with the
 * non-undefined fields of `statusHint` — a paint hint only, never
 * authoritative; every initial sync replaces status and scoped models with
 * current server values. Scoped models are not cached.
 */
export function seedDocument(records: CacheEntryRecord[], statusHint?: Partial<Status>): Document {
	const sorted = [...records].sort((a, b) => a.ord - b.ord);
	const entries: Record<string, Entry> = {};
	for (const record of sorted) {
		entries[record.entryId] = record.entry;
	}

	const status = deriveStatus(entries);
	if (statusHint) {
		for (const [key, value] of Object.entries(statusHint)) {
			if (value !== undefined) {
				(status as unknown as Record<string, unknown>)[key] = value;
			}
		}
	}

	return { status, entries };
}
