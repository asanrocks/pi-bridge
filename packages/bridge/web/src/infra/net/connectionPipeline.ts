// ============================================================================
// connectionPipeline — per-connection push ingestion. One pipeline is created
// per WebSocket and owns:
//   - patch coalescing (store writes coalesced to one per animation frame
//     while visible, ~1s while hidden),
//   - the ADR 09 cache write-through (delta writes planned against the
//     session's cache base) and the full-replace repair path,
//   - session-candidate promotion for initial-sync deltas (ADR 09),
//   - the store/route/identity updates on initial-sync frames.
// After cleanup() the pipeline is frozen: a dead or superseded connection
// never writes into the store or the cache.
// ============================================================================

import {
	type BridgeClient,
	cacheRecordsOfDocument,
	type Document,
	type PatchOp,
	planCacheWrites,
	type ServerPushMessage,
	statusHintOfDocument,
} from "../../../../src/core/index.ts";
import { writeRoute } from "../lib/routes.ts";
import { rememberAddress } from "../persist/addressIndex.ts";
import { getEntryCache } from "../persist/entryCache.ts";
import { cacheScope } from "../persist/scope.ts";
import { backendOf, getStore } from "../state/store.tsx";
import { promoteSessionCandidate } from "./sessionCandidate.ts";

// Last cache-written base per session (ADR 09): planCacheWrites only sees
// "unchanged" when before/after share entry references, which holds only for
// same-session documents evolved via applyPatch. Using the store's previous
// document as `before` made every session switch rewrite the entire new
// session — documents of different sessions share no references. Seeded at
// attach/promotion, set by the replace repair path, advanced on every delta
// write; a stale or failed write self-heals via the repair path. Module
// scope: both the boot path (sessionBoot) and this pipeline write it, and
// the tab has at most one live connection (staleness guards protect every
// writer).
export const cacheBase: { value: { scope: string; doc: Document } | null } = { value: null };

export interface ConnectionPipeline {
	/** Push handler for BridgeClient.onPush. No-op after cleanup. */
	onPush(push: ServerPushMessage): void;
	/** Tear down coalescing state + the visibility listener; freeze writes. */
	cleanup(): void;
}

/**
 * One pipeline per socket. `endpointId` names the daemon it answers for, and
 * `isActive` gates every store and cache write: several endpoint connections
 * are live at once, but only the routed one may paint. A background
 * connection's BridgeClient still applies frames to its own Mirror — that is
 * what makes switching back cheap — while this pipeline stays silent.
 */
export function createConnectionPipeline(
	client: BridgeClient,
	endpointId: string,
	isActive: () => boolean = () => true,
): ConnectionPipeline {
	let disposed = false;

	// ── Patch coalescing ────────────────────────────────────────────────
	// The mirror is always current (BridgeClient applies patches before
	// onPush fires). Store writes are coalesced to one per animation
	// frame (visible) or ~1s (hidden), capping the urgent render rate at
	// the flush cadence rather than the token cadence. A `replace` push
	// flushes immediately (load-bearing: reconnect/session switch resets
	// state wholesale), as does any patch touching `/status` (see the
	// live-patch handler).
	let pendingOps: PatchOp[] | null = null;
	let rafId: number | null = null;
	let hideTimer: ReturnType<typeof setTimeout> | null = null;

	const cancelPending = () => {
		if (rafId !== null) {
			cancelAnimationFrame(rafId);
			rafId = null;
		}
		if (hideTimer !== null) {
			clearTimeout(hideTimer);
			hideTimer = null;
		}
	};

	const flush = (cacheMode: "delta" | "skip" = "delta") => {
		cancelPending();
		const ops = pendingOps;
		pendingOps = null;
		// Frozen pipeline: a dead or superseded connection must not write its
		// (frozen) mirror into the store. The same applies to a live but background
		// endpoint, whose state belongs to its own connection.
		if (disposed || !isActive()) return;
		const store = getStore();
		if (ops) {
			for (const op of ops) {
				if (op.op === "move" && "from" in op && "path" in op) {
					const from = (op as { from: string }).from;
					const to = (op as { path: string }).path;
					const oldId = extractEntryId(from);
					const newId = extractEntryId(to);
					if (oldId && newId && oldId !== newId) {
						store.getState().migrateExpandKeys(oldId, newId);
						store.getState().migrateFocusedTurnId(oldId, newId);
					}
				}
			}
		}
		const after = client.mirror.document;
		store.getState().applyReplace(after);
		// Write-through (ADR 09): persist committed-entry deltas under the
		// active session, planned against the session's cache base.
		if (cacheMode === "delta") {
			const sessionId = store.getState().activeSessionId;
			const projectId = store.getState().currentProjectId;
			if (sessionId && projectId) {
				const scope = cacheScope(endpointId, projectId, sessionId);
				const baseDoc: Document =
					cacheBase.value !== null && cacheBase.value.scope === scope
						? cacheBase.value.doc
						: { status: after.status, entries: {} };
				const writes = planCacheWrites(sessionId, baseDoc, after);
				cacheBase.value = { scope, doc: after };
				if (writes.length > 0) {
					void getEntryCache()
						.then((cache) => cache.writeEntries(scope, writes))
						.catch(() => {});
				}
			}
		}
	};

	const scheduleFlush = () => {
		if (document.hidden) {
			if (hideTimer === null) hideTimer = setTimeout(flush, 1000);
		} else if (rafId === null) {
			rafId = requestAnimationFrame(() => flush());
		}
	};

	const onVisibilityChange = () => {
		if (document.hidden) {
			if (rafId !== null) {
				cancelAnimationFrame(rafId);
				rafId = null;
			}
			if (pendingOps !== null && hideTimer === null) {
				hideTimer = setTimeout(flush, 1000);
			}
		} else {
			if (hideTimer !== null) {
				clearTimeout(hideTimer);
				hideTimer = null;
			}
			if (pendingOps !== null) flush();
		}
	};

	// ── Push handler ───────────────────────────────────────────────────
	const onPush = (push: ServerPushMessage) => {
		if (disposed) return;
		const store = getStore();
		// ADR 13: while viewing through an alias (`/@latest`) the URL keeps the
		// alias form — address-bearing frames commit the store address only.

		// Project-scoped session-list refresh (ADR 11). The sidebar folder
		// cache is the only consumer: refresh a page that is already cached;
		// never load one just because the push arrived (folders fetch on
		// expand). Loading pages heal via their in-flight fetch.
		// Registry data describes the daemon that sent it, so it lands in that
		// endpoint's record whether or not the endpoint is on screen (ADR 18).
		if (push.kind === "sessions_changed") {
			for (const row of push.sessions) rememberAddress(endpointId, row.projectId, row.stem, row.sessionId);
			if (backendOf(store.getState(), endpointId).sessionPages[push.projectId]?.kind === "ready") {
				store
					.getState()
					.setSessionPage(
						endpointId,
						push.projectId,
						push.sessions,
						push.hasMore === true,
						push.nextCursor ?? null,
					);
			}
			return;
		}

		// Active/streaming snapshot of one daemon.
		if (push.kind === "active_sessions_changed") {
			for (const row of push.sessions) rememberAddress(endpointId, row.projectId, row.stem, row.sessionId);
			store.getState().setActiveSessions(endpointId, push.sessions);
			return;
		}

		// This daemon's pinned list (ADR 15): one list, replaced wholesale.
		if (push.kind === "pinned_models_changed") {
			store.getState().setPinnedModels(endpointId, push.pinnedModels);
			return;
		}

		// Everything below paints the routed view. A background endpoint keeps its
		// socket and Mirror, but writes nothing the user can see.
		if (!isActive()) return;

		// replace: flush barrier + cache repair (ADR 09). The mirror already
		// holds the snapshot. A replace always carries the session ref
		// (ADR 11) — it is an initial sync.
		if (push.kind === "replace") {
			flush("skip");
			const ref = push.session;
			// Address first, then the id: setCurrentSession unbinds a stale id
			// on an address change, so the pair must land in this order.
			store.getState().setCurrentSession(ref.projectId, ref.stem);
			store.getState().setActiveSessionId(ref.sessionId);
			rememberAddress(endpointId, ref.projectId, ref.stem, ref.sessionId);
			if (!store.getState().addressViaAlias) {
				writeRoute({ kind: "session", endpointId, projectId: ref.projectId, stem: ref.stem });
			}
			const doc = client.mirror.document;
			const repairRecords = cacheRecordsOfDocument(ref.sessionId, doc);
			// The repair rewrites the whole session by design — the snapshot
			// becomes the new cache base.
			const scope = cacheScope(endpointId, ref.projectId, ref.sessionId);
			cacheBase.value = { scope, doc };
			void getEntryCache()
				.then((cache) => cache.replaceSession(scope, repairRecords, statusHintOfDocument(doc)))
				.catch(() => {});
			store.getState().bumpPullTick();
			return;
		}

		// Initial-sync delta (ADR 09): a patch frame carrying `session`. If a
		// candidate mirror is pending for that session, apply the delta to
		// the candidate and promote it atomically — the mirror's own
		// application ran against the old-session base and is discarded.
		if (push.kind === "patch" && push.session) {
			const ref = push.session;
			const promoted = promoteSessionCandidate(endpointId, ref.sessionId, push.ops);
			if (promoted) {
				client.mirror.applyReplace(promoted.doc);
				// The candidate was seeded from the cached records — its
				// pre-promotion document IS the cache base, so the flush below
				// persists only the delta's new entries.
				cacheBase.value = { scope: cacheScope(endpointId, ref.projectId, ref.sessionId), doc: promoted.before };
			}
			// Address first, then the id (see the replace handler).
			store.getState().setCurrentSession(ref.projectId, ref.stem);
			store.getState().setActiveSessionId(ref.sessionId);
			rememberAddress(endpointId, ref.projectId, ref.stem, ref.sessionId);
			if (!store.getState().addressViaAlias) {
				writeRoute({ kind: "session", endpointId, projectId: ref.projectId, stem: ref.stem });
			}
			flush(); // barrier + delta write-through under the new session id
			store.getState().bumpPullTick();
			return;
		}

		// Live patch without an address: buffer ops, then flush or schedule.
		// A patch touching /status is urgent — it flushes synchronously,
		// bypassing the coalescing timer: that timer (rAF visible, 1s hidden)
		// never fires in a backgrounded tab, so a coalesced status write
		// would defer the streaming→idle transition to the resume flush,
		// where document.hidden reads stale — losing the store-level
		// turn-completion notification (useStatusNotifications). Status
		// patches are rare (turn boundaries, status renames), so this costs
		// nothing against the token-append coalescing.
		if (push.kind === "patch") {
			if (pendingOps === null) pendingOps = [];
			for (const op of push.ops) pendingOps.push(op);
			if (push.ops.some((op) => op.path.startsWith("/status"))) flush();
			else scheduleFlush();
		}
	};

	document.addEventListener("visibilitychange", onVisibilityChange);

	return {
		onPush,
		cleanup() {
			disposed = true;
			document.removeEventListener("visibilitychange", onVisibilityChange);
			cancelPending();
			pendingOps = null;
		},
	};
}

function extractEntryId(path: string): string | null {
	const match = path.match(/^\/entries\/([^/]+)/);
	return match ? match[1] : null;
}
