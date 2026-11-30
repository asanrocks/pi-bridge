// ============================================================================
// Cache write-through — the persistence consequence of a publication.
//
// The entry cache is a performance device, not a second authority: the component
// plans what to persist from the document it just published and the base it
// owns, and a failed or late write changes performance, never correctness. Two
// consequences exist, and they differ in what they may delete:
//
//   - a delta write advances the base by the entries the document added
//     (`core/sync.md`), so only new entries are written;
//   - a replace is authoritative for the whole session, so it rewrites the
//     records and drops stale suffixes.
//
// Both run only under a committed session id. A frame the controller ignored —
// superseded or cancelled — never reaches these calls, because the step invokes
// them from the branch that accepted the frame.
// ============================================================================

import type { Document } from "../../../../src/core/document/contract.ts";
import {
	cacheRecordsOfDocument,
	planCacheWrites,
	statusHintOfDocument,
} from "../../../../src/core/replication/index.ts";
import type { SessionDeps } from "./contract.ts";

export interface CacheWriterOptions {
	readonly deps: SessionDeps;
	/** A closed instance persists nothing: the cache belongs to the successor. */
	isClosed(): boolean;
}

export interface CacheWriter {
	/** Install a document as the write base without persisting it (boot seeding
	 * and candidate promotion both seed it). */
	adopt(sessionId: string, doc: Document): void;
	/** Persist the committed-entry delta between the base and `doc`. */
	writeThrough(sessionId: string | null, doc: Document): void;
	/** Rewrite a whole session's records and drop stale suffixes. */
	repair(sessionId: string, doc: Document): void;
	/** The base as it stands (diagnostics and tests). */
	base(): { sessionId: string; doc: Document } | null;
}

export function createCacheWriter(options: CacheWriterOptions): CacheWriter {
	const { deps, isClosed } = options;
	// The last cache-written document per session (core/sync.md). Both halves of
	// selection seed it (boot seeding and candidate promotion), and publication
	// advances it after every write-through.
	let cacheBase: { sessionId: string; doc: Document } | null = null;

	return {
		adopt(sessionId, doc) {
			cacheBase = { sessionId, doc };
		},

		writeThrough(sessionId, doc) {
			if (isClosed() || sessionId === null) return;
			const base: Document =
				cacheBase !== null && cacheBase.sessionId === sessionId
					? cacheBase.doc
					: { status: doc.status, entries: {} };
			const writes = planCacheWrites(sessionId, base, doc);
			cacheBase = { sessionId, doc };
			if (writes.length === 0) return;
			void deps
				.entryCache()
				.then((cache) => {
					if (!isClosed()) return cache.writeEntries(sessionId, writes);
				})
				.catch(() => {});
		},

		repair(sessionId, doc) {
			const records = cacheRecordsOfDocument(sessionId, doc);
			cacheBase = { sessionId, doc };
			if (isClosed()) return;
			void deps
				.entryCache()
				.then((cache) => {
					if (!isClosed()) return cache.replaceSession(sessionId, records, statusHintOfDocument(doc));
				})
				.catch(() => {});
		},

		base() {
			return cacheBase;
		},
	};
}
