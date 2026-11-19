// ============================================================================
// Cache policy — the disposable derivative of the server Document (core/sync.md).
//
// Committed entries only, one deterministic lazy-stripped projection, keyed by
// (sessionId, ord). All decisions live here; storage adapters (IndexedDB in
// web/, the in-memory store in `cache-store.ts`) consume CacheEntryRecords.
//
// The record decoder is not here: reading a stored record is a schema decision,
// and the schema machinery lives in the Protocol component (see
// `protocol/cache-record.ts`). This module produces records; that one decides a
// stored value is still one of them.
//
// Invariants (core/sync.md §Cache projection policy):
//   - only sealed entries with server-assigned `ord` are cached;
//   - live forms (`isSealed: false`) are never cached;
//   - cached entries use one deterministic projection with all lazy fields
//     null, so concurrent writers converge on identical records;
//   - the cursor is derived from the contiguous record prefix, never from
//     separate mutable metadata.
// ============================================================================

import type { Document, Entry, PersistedEntry, Status } from "../document/contract.ts";
import { deriveStatus, isEntrySealed, stripLazyFields } from "../document/index.ts";
import type { PrefixCursor } from "../protocol/contract.ts";
import type { CacheEntry, CacheEntryRecord, SessionStatusHint } from "./contract.ts";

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
