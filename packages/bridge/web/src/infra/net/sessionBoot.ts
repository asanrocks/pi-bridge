// ============================================================================
// sessionBoot — cache-first boot (ADR 09 §Client Restore Flow + ADR 11
// §URLs). Two halves of one boot:
//   - restoreLocalSession — the local half, run at mount before the wire:
//     render the route's session from the IndexedDB cache when the address's
//     session id is remembered. The document is always last-known-state and
//     always renderable; the connection gates capabilities (sync, mutation),
//     never rendering — so a cold boot is the same shape as a reconnect that
//     still holds its document in memory.
//   - openSessionAddress — the wire half, run at boot and reconnect once the
//     init RPC resolves: seed the new observation's Mirror (from the
//     already-restored store document when present, else from the cache),
//     derive a prefix cursor, and begin the observation. A failed open falls
//     back to the Project page.
//
// Every entry point takes the endpoint it acts for. The caller captured it (the
// route's, the connection's, or the one a user action addressed), so an open
// can never be filed under whichever endpoint happens to be routed when a later
// await resolves (ADR 18).
// ============================================================================

import {
	type BridgeClient,
	type CacheEntryRecord,
	type Document,
	type PrefixCursor,
	type SessionStatusHint,
	seedDocument,
} from "../../../../src/core/index.ts";
import { writeRoute } from "../lib/routes.ts";
import { lookupSessionId, rememberAddress } from "../persist/addressIndex.ts";
import { getEntryCache, prepareSwitch } from "../persist/entryCache.ts";
import { cacheScope } from "../persist/scope.ts";
import { backendOf, getStore, selectedEndpointId } from "../state/store.tsx";
import { cacheBase } from "./connectionPipeline.ts";
import { resolveLatestSession } from "./latestSession.ts";

/** A failed open falls back to the Project page (ADR 11): the stem no longer
 *  resolves (deleted file, or an unflushed session after a daemon restart),
 *  so the seeded cache/paint and any session identity must be dropped. */
function fallbackToProjectPage(endpointId: string, projectId: string): void {
	getStore().getState().clearCurrentSession(projectId);
	writeRoute({ kind: "project", endpointId, projectId });
}

/** Show the launcher: no Project, no Session, no observation (ADR 11). */
export function showLauncherAddress(): void {
	getStore().getState().clearCurrentSession();
	writeRoute({ kind: "launcher" });
}

/** Show a Project's home: the address is the Project, the stem is null. */
export function showProjectAddress(endpointId: string, projectId: string): void {
	getStore().getState().setCurrentSession(projectId, null);
	writeRoute({ kind: "project", endpointId, projectId });
}

// ---------------------------------------------------------------------------
// Local restore — the cache-first half of boot
// ---------------------------------------------------------------------------

/** Injectable seams (tests): the address→id map and the cache read. */
export interface LocalRestoreDeps {
	lookupSessionId: (endpointId: string, projectId: string, stem: string) => string | undefined;
	loadSession: (scope: string) => Promise<{ records: CacheEntryRecord[]; hint: SessionStatusHint | null }>;
}

const defaultLocalRestoreDeps: LocalRestoreDeps = {
	lookupSessionId,
	loadSession: (scope) => getEntryCache().then((cache) => cache.loadSession(scope)),
};

/**
 * Restore the route's session from the local cache, before and independent of
 * the wire. No-op unless the address's session id is remembered and the cache
 * holds records: with no local truth there is nothing to render, and the
 * address stays unclaimed so the Launcher's down states show while connecting.
 * Nothing here touches the mirror or `cacheBase` — the wire half
 * (`openSessionAddress`) owns those once a connection exists.
 *
 * The seeded status is quiesced: the cached hint may describe a mid-flight
 * turn (streaming, compaction, pending steer) that can never progress without
 * the daemon, which would render as an eternal spinner. The initial sync
 * restores the authoritative status.
 */
export async function restoreLocalSession(
	endpointId: string,
	projectId: string,
	stem: string,
	deps: LocalRestoreDeps = defaultLocalRestoreDeps,
): Promise<void> {
	const sessionId = deps.lookupSessionId(endpointId, projectId, stem);
	if (!sessionId) return;
	const store = getStore();
	// A cache read is asynchronous local work, not a navigation. It may publish
	// only while the selection it started under still stands; otherwise a slow
	// restore could overwrite a newer endpoint or launcher choice.
	const revision = store.getState().selectionRevision;
	let records: CacheEntryRecord[] = [];
	let hint: SessionStatusHint | null = null;
	try {
		({ records, hint } = await deps.loadSession(cacheScope(endpointId, projectId, sessionId)));
	} catch {
		return; // cache read failure: no local truth to render
	}
	if (records.length === 0) return;

	// Race guard: the wire may have advanced while the cache read was in
	// flight — never let stale cache overwrite wire data. Apply only when the
	// address is still unclaimed, or the claimed address is this one and nothing
	// has rendered for it yet. An authoritative Session id prevents a cache
	// restore even when the wire document has no entries.
	const s = store.getState();
	if (s.selectionRevision !== revision || selectedEndpointId(s) !== endpointId) return;
	const unclaimed = s.currentProjectId === null && s.currentStem === null;
	const matchesEmpty =
		s.currentProjectId === projectId && s.currentStem === stem && Object.keys(s.document.entries).length === 0;
	if ((!unclaimed && !matchesEmpty) || s.activeSessionId !== null) return;

	const doc = seedDocument(records, hint ?? undefined);
	doc.status.isStreaming = false;
	doc.status.isCompacting = false;
	doc.status.pendingSteer = [];

	// Address first, then the id (the pipeline's ordering rule):
	// setCurrentSession unbinds a stale id on an address change, so the pair
	// must land in this order.
	store.getState().setCurrentSession(projectId, stem);
	store.getState().setActiveSessionId(sessionId);
	store.getState().applyReplace(doc);
}

/**
 * Open a session address — the wire half of boot (ADR 09 §Client Restore
 * Flow). At boot the store is typically already seeded by
 * `restoreLocalSession`, so the sameSession branch reuses the store document
 * for the mirror and cache base; at reconnect the store holds the in-memory
 * document from before the drop, which is richer than the cache. The
 * cache-load branch remains for opens without a prior restore (the alias
 * path). Cold load without a remembered id: plain open, full replace. A
 * failure (unknown stem, deleted file, unflushed session after restart) falls
 * back to the Project page — the server left any previous attachment
 * untouched, so the client must not claim the new address either.
 *
 * `isSuperseded` is the stale-connection guard: every awaited step re-checks
 * it, because a newer connection may have taken over mid-open.
 *
 * `viaAlias` (ADR 13): the address was reached through `/@<alias>`, so the
 * alias flag is already set and the pipeline suppresses route writes; a failed
 * open still lands on the resolved Project's home (an explicit URL, leaving the
 * alias form).
 */
export async function openSessionAddress(
	client: BridgeClient,
	projectId: string,
	stem: string,
	isSuperseded: () => boolean,
	options: { endpointId: string; viaAlias?: boolean },
): Promise<void> {
	const endpointId = options.endpointId;
	const store = getStore();
	if (options.viaAlias) store.getState().setAddressViaAlias(true);
	store.getState().setCurrentSession(projectId, stem);
	const sessionId = lookupSessionId(endpointId, projectId, stem);
	let cursor: PrefixCursor | undefined;
	let seed: Document | null = null;
	if (sessionId) {
		// The cache read is data, not a decision: a failure costs the cursor and the
		// seed, never the open.
		({ cursor, seed } = await prepareSwitch(cacheScope(endpointId, projectId, sessionId)));
		if (isSuperseded()) return; // superseded mid-load
		const state = store.getState();
		const sameSession = state.activeSessionId === sessionId && Object.keys(state.document.entries).length > 0;
		if (sameSession) seed = state.document;
		if (seed !== null) {
			// The seed mirrors the cache content — it becomes the session's cache base
			// so the initial-sync delta's flush persists only new entries.
			cacheBase.value = { scope: cacheScope(endpointId, projectId, sessionId), doc: seed };
			if (!sameSession) store.getState().applyReplace(seed);
		}
	}
	// The seed lands in the new observation's Mirror; the previous observation keeps
	// painting until this one's initial sync commits.
	const observation = client.beginObservation({ projectId, stem }, { cursor, seed: seed ?? undefined });
	const reply = await observation.reply;
	if (isSuperseded()) {
		client.abandonObservation(observation);
		return;
	}
	if (!reply.ok) {
		client.abandonObservation(observation);
		fallbackToProjectPage(endpointId, projectId);
	}
}

/**
 * Resolve and open an alias address (`/@latest`, ADR 13): the most recently
 * active live Session of this endpoint, else the most recent durable Session
 * across its Projects (opening it activates it). Returns false when nothing
 * resolves, so the caller can land on the launcher.
 */
export async function openAliasAddress(endpointId: string, client: BridgeClient, _alias: "latest"): Promise<boolean> {
	const backend = backendOf(getStore().getState(), endpointId);
	const target = await resolveLatestSession(client, backend.projects, backend.activeSessions);
	if (!target) return false;
	// The row carries the durable id the cache is scoped by; recording it lets
	// the open seed that Session's prefix (ADR 09).
	rememberAddress(endpointId, target.projectId, target.stem, target.sessionId);
	await openSessionAddress(client, target.projectId, target.stem, () => false, { endpointId, viaAlias: true });
	return true;
}
