// ============================================================================
// Replication component — the public entry point.
//
// Outside code imports this module (or `contract.ts` for types) and nothing
// else under `src/core/replication/`. The component owns the client replica
// (DocumentMirror), initial-sync planning and cursor validation, lazy demand
// (planPull and the mirror's needs/ingest pair), and cache projection policy
// with its injected store seam. It composes the public Document and projection
// models and the wire envelopes; it names no socket, UI module, storage
// implementation, or concrete client.
// ============================================================================

export {
	cacheRecordsOfDocument,
	computeCursor,
	decodeCacheRecord,
	decodeCacheRecords,
	entryForCache,
	isCacheEntry,
	planCacheWrites,
	seedDocument,
	statusHintOfDocument,
} from "./cache.ts";
export { InMemoryEntryCacheStore } from "./cache-store.ts";
export type { CacheEntry, CacheEntryRecord, EntryCacheStore, SessionStatusHint } from "./contract.ts";
export { DocumentMirror } from "./mirror.ts";
export { type PullDemand, planPull } from "./pull.ts";
export { buildInitialSync, validateCursor } from "./sync.ts";
