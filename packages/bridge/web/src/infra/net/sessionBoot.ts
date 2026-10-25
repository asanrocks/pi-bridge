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
//     init RPC resolves: seed the mirror (from the already-restored store
//     document when present, else from the cache), derive a prefix cursor,
//     and call openSession. A failed open falls back to the Project page.
// ============================================================================

import {
	type BridgeClient,
	type CacheEntryRecord,
	type SessionStatusHint,
	seedDocument,
} from "../../../../src/core/index.ts";
import { lookupSessionId, rememberAddress } from "../persist/addressIndex.ts";
import { getEntryCache, prepareSwitch } from "../persist/entryCache.ts";
import { cacheScope } from "../persist/scope.ts";
import { backendOf, getStore, selectedEndpointId } from "../state/store.tsx";
import { cacheBase } from "./connectionPipeline.ts";
import { resolveLatestSession } from "./latestSession.ts";
import * as navigation from "./navigation.ts";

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
 * address stays unclaimed so the Launcher's down states show while
 * connecting. Nothing here touches the mirror or `cacheBase` — the wire half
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
	// address is still unclaimed, or the claimed address is this one and
	// nothing has rendered for it yet. An authoritative Session id prevents a
	// cache restore even when the wire document has no entries.
	const s = store.getState();
	// The endpoint is part of the guard: a read started under another daemon must
	// not claim this view's address or document.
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
 * for the seed; at reconnect the store holds the in-memory document from
 * before the drop, which is richer than the cache. The cache-load branch
 * remains for opens without a prior restore (the alias path). Cold load without
 * a remembered id: plain open, full replace. A failure (unknown stem, deleted
 * file, unflushed session after restart) falls back to the Project page; the
 * navigation controller never committed the address, so no rollback is needed.
 *
 * `isSuperseded` is the stale-connection guard: every awaited step re-checks
 * it, because a newer connection may have taken over mid-open. The cache read
 * is part of the navigation transition rather than a step before it, so a view
 * change while it is in flight supersedes the open instead of being overridden
 * when the read finishes (ADR 18). Only a transition whose outcome is `failed`
 * falls back to the Project page: a superseded open has no authority over the
 * route it would rewrite.
 *
 * `endpointId` is required: the caller captured the endpoint it is opening on
 * (the route's, the connection's, or the one a user action addressed), so an
 * open can never be filed under whichever endpoint happens to be routed when a
 * later await resolves (ADR 18).
 *
 * The controller publishes the address only after initial sync, so a pending
 * or failed acquisition leaves the committed selection intact.
 */
export async function openSessionAddress(
	client: BridgeClient,
	projectId: string,
	stem: string,
	isSuperseded: () => boolean,
	options: { endpointId: string; force?: boolean },
): Promise<void> {
	const endpointId = options.endpointId;
	const sessionId = lookupSessionId(endpointId, projectId, stem);
	// The cache read runs inside the navigation transition, not before it: a
	// view change while it is in flight must supersede this open instead of
	// being overridden by it when the read finishes (ADR 18).
	const result = await navigation.openSession(endpointId, client, projectId, stem, {
		...(options.force ? { force: true } : {}),
		...(sessionId ? { prepare: () => prepareSeed(endpointId, projectId, sessionId) } : {}),
	});
	// Only a transition that still owns navigation may fall back. A superseded
	// open reports its own failure for work the user has already left, so
	// rewriting the route here would replace the newer view (ADR 18).
	if (isSuperseded() || result.outcome !== "failed") return;
	// The stem no longer resolves (deleted file, or an unflushed Session after a
	// daemon restart): drop the seeded paint and Session identity by showing the
	// Project home. The controller publishes the address and route (ADR 18).
	navigation.showProject(endpointId, client, projectId);
}

/**
 * Resolve and open an alias address (`/@latest`, ADR 13). Discovery runs inside
 * the navigation transition, so a newer view choice supersedes it before any
 * observation is acquired or any route is published (ADR 18); the caller only
 * decides what a `failed` outcome means.
 *
 * The alias target is the most recently active live Session, else the most
 * recent durable Session across the endpoint's Projects (opening it activates
 * it). A resolution that finds nothing reports `failed`.
 */
export async function openAliasAddress(
	endpointId: string,
	client: BridgeClient,
	alias: "latest",
): Promise<navigation.TransitionResult> {
	return navigation.openResolvedSession(
		endpointId,
		client,
		async () => {
			const backend = backendOf(getStore().getState(), endpointId);
			const target = await resolveLatestSession(client, backend.projects, backend.activeSessions);
			if (!target) return null;
			// The row carries the durable id the cache is scoped by; recording it
			// lets the preparation below seed that Session's prefix (ADR 09).
			rememberAddress(endpointId, target.projectId, target.stem, target.sessionId);
			return { projectId: target.projectId, stem: target.stem };
		},
		{
			alias,
			prepare: async (address) => {
				const sessionId = lookupSessionId(endpointId, address.projectId, address.stem);
				return sessionId ? prepareSeed(endpointId, address.projectId, sessionId) : null;
			},
		},
	);
}

/**
 * Load the address's cache records and turn them into the open's cursor and
 * Mirror seed. Boot and user navigation share this preparation; it never paints
 * the candidate into the visible store. Missing cache yields a full replace.
 */
export async function prepareSeed(
	endpointId: string,
	projectId: string,
	sessionId: string,
): Promise<navigation.PreparedOpen> {
	const scope = cacheScope(endpointId, projectId, sessionId);
	const prepared = await prepareSwitch(scope);
	const store = getStore();
	return {
		cursor: prepared.cursor,
		seed: (mirror) => {
			const state = store.getState();
			const sameSession =
				selectedEndpointId(state) === endpointId &&
				state.currentProjectId === projectId &&
				state.activeSessionId === sessionId;
			const seed = sameSession ? state.document : prepared.seed;
			if (!seed) return;
			mirror.applyReplace(seed);
			// The seed mirrors the cache content — it becomes the session's cache
			// base so the initial-sync delta's flush persists only new entries.
			cacheBase.value = { scope, doc: seed };
		},
	};
}
