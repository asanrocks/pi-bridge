// ============================================================================
// sessionBoot — the cache-first local half of boot (core/sync.md §Convergence rules; architecture.md §2). The route's session can render from the IndexedDB
// cache before and independent of the wire, and this module reads that local
// truth — value-only (architecture.md §7): it returns the seed (the address, the durable
// session id, and the quiesced seeded document) and writes nothing. The view
// component decides whether the values become visible: `sessionLocalSeed`
// carries them to the Session controller, whose step applies the race guard
// (the wire may have claimed the view while the cache read was in flight)
// and paints.
//
// The restore is last-known-state and always renderable; the connection
// gates capabilities (sync, mutation), never rendering.
// ============================================================================

import type { CacheEntryRecord, SessionStatusHint } from "../../../../src/model/index.ts";
import { seedDocument } from "../../../../src/model/index.ts";
import { getEntryCache, lookupSessionId } from "../persist/index.ts";
import type { LocalSeed } from "../session/index.ts";

/** Injectable seams (tests): the address→id map and the cache read. */
export interface LocalRestoreDeps {
	lookupSessionId: (projectId: string, stem: string) => string | undefined;
	loadSession: (sessionId: string) => Promise<{ records: CacheEntryRecord[]; hint: SessionStatusHint | null }>;
}

const defaultLocalRestoreDeps: LocalRestoreDeps = {
	lookupSessionId,
	loadSession: (sessionId) => getEntryCache().then((cache) => cache.loadSession(sessionId)),
};

/** What a local restore produced: the values, and nothing else. The Session
 * component decides whether they become visible, so its contract owns the
 * shape; this module keeps the reading of the local truth. */
export type LocalSessionSeed = LocalSeed;

/**
 * Read the route's session from the local cache, before and independent of
 * the wire. Returns null unless the address's session id is remembered and
 * the cache holds records: with no local truth there is nothing to render,
 * and the address stays unclaimed so the Launcher's down states show while
 * connecting.
 *
 * The seeded status is quiesced: the cached hint may describe a mid-flight
 * turn (streaming, compaction, pending steer) that can never progress without
 * the daemon, which would render as an eternal spinner. The initial sync
 * restores the authoritative status — and until it lands, the unconfirmed
 * document renders the syncing tail rather than any derived failure state
 * (see the loading tri-state in web/design.md).
 */
export async function restoreLocalSession(
	projectId: string,
	stem: string,
	deps: LocalRestoreDeps = defaultLocalRestoreDeps,
): Promise<LocalSessionSeed | null> {
	const sessionId = deps.lookupSessionId(projectId, stem);
	if (!sessionId) return null;
	let records: CacheEntryRecord[] = [];
	let hint: SessionStatusHint | null = null;
	try {
		({ records, hint } = await deps.loadSession(sessionId));
	} catch {
		return null; // cache read failure: no local truth to render
	}
	if (records.length === 0) return null;

	const doc = seedDocument(records, hint ?? undefined);
	doc.status.isStreaming = false;
	doc.status.isCompacting = false;
	doc.status.pendingSteer = [];
	return { projectId, stem, sessionId, doc };
}
