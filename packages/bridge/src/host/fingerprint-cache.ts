// ============================================================================
// Fingerprint-chain cache (ADR 17) — Node-only.
//
// A cold Activation re-derives the whole prefix chain: one canonical JSON
// encoding plus one SHA-256 per sealed entry. For a large session that is the
// dominant cost of a first read, and idle collection makes a revisit pay it
// again. The chain is therefore cached per session file and adopted only when
// the file is byte-for-byte the same file we hashed:
//
//   - the durable session id, the entry count, and the last entry id match, and
//   - the file's size and modification time are unchanged.
//
// A stat match is not proof of identical content (a same-size rewrite inside
// one mtime tick would pass), so the cache is disposable metadata, like the
// client's stored records: a stale chain can only make a client re-fetch
// payloads under a new representation. `reconcile` still compares the actual
// entry objects, so nothing in memory depends on the cached values.
// ============================================================================

import { statSync } from "node:fs";
import type { SealedEntryReference } from "../core/index.ts";

/** Chains retained per daemon process. Idle collection can cycle through the
 * sessions a user revisits; more than a handful is dead weight. */
const MAX_ENTRIES = 8;

interface CachedChain {
	readonly size: number;
	readonly mtimeMs: number;
	readonly count: number;
	readonly lastId: string;
	readonly refs: readonly SealedEntryReference[];
}

const cache = new Map<string, CachedChain>();

function keyOf(sessionId: string, sessionFile: string): string {
	return `${sessionId}\u0000${sessionFile}`;
}

function statOf(sessionFile: string): { size: number; mtimeMs: number } | null {
	try {
		const stats = statSync(sessionFile);
		return { size: stats.size, mtimeMs: stats.mtimeMs };
	} catch {
		return null;
	}
}

/**
 * The chain to seed a new publisher with, or null when this session file was
 * not hashed by this process or has changed since. `entryCount`/`lastId` come
 * from the actual resumed history, so a grown or truncated file never adopts a
 * chain for a different list.
 */
export function seedFingerprintChain(
	sessionId: string,
	sessionFile: string,
	entryCount: number,
	lastId: string | null,
): readonly SealedEntryReference[] | null {
	const cached = cache.get(keyOf(sessionId, sessionFile));
	if (!cached) return null;
	if (cached.count !== entryCount || cached.lastId !== (lastId ?? "")) return null;
	const stats = statOf(sessionFile);
	if (!stats) return null;
	if (stats.size !== cached.size || stats.mtimeMs !== cached.mtimeMs) {
		cache.delete(keyOf(sessionId, sessionFile));
		return null;
	}
	// Refresh recency: Map iteration order is the eviction order.
	cache.delete(keyOf(sessionId, sessionFile));
	cache.set(keyOf(sessionId, sessionFile), cached);
	return cached.refs;
}

/** Record the chain as of this file state. A failure to stat (an unflushed
 * session, a deleted file) simply keeps nothing. */
export function rememberFingerprintChain(
	sessionId: string,
	sessionFile: string,
	refs: readonly SealedEntryReference[],
): void {
	const stats = statOf(sessionFile);
	if (!stats || refs.length === 0) return;
	const key = keyOf(sessionId, sessionFile);
	cache.delete(key);
	cache.set(key, {
		size: stats.size,
		mtimeMs: stats.mtimeMs,
		count: refs.length,
		lastId: (refs[refs.length - 1] as SealedEntryReference).id,
		refs,
	});
	while (cache.size > MAX_ENTRIES) {
		const oldest = cache.keys().next();
		if (oldest.done) break;
		cache.delete(oldest.value);
	}
}

/** Test seam: forget every cached chain. */
export function clearFingerprintChains(): void {
	cache.clear();
}
