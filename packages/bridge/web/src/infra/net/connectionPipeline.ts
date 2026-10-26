// ============================================================================
// connectionPipeline — per-connection push ingestion. One pipeline is created
// per WebSocket and owns:
//   - patch coalescing (store writes coalesced to one per animation frame
//     while visible, ~1s while hidden),
//   - the ADR 09 cache write-through (delta writes planned against the
//     session's cache base) and the full-replace repair path.
// After cleanup() the pipeline is frozen: a dead or superseded connection
// never writes into the store or the cache.
//
// Selection itself belongs to the navigation controller (ADR 18). This module
// is a *writer*, not a second navigator: it paints the Mirror the controller
// names and keeps its cache records, and it publishes no address, route, or
// catalogue. Every write is gated on the endpoint still being routed.
// ============================================================================

import {
	type BridgeClient,
	cacheRecordsOfDocument,
	type Document,
	type PatchOp,
	planCacheWrites,
	type ServerPushMessage,
	type SessionAddress,
	type SessionRef,
	statusHintOfDocument,
} from "../../../../src/core/index.ts";
import { rememberAddress } from "../persist/addressIndex.ts";
import { getEntryCache } from "../persist/entryCache.ts";
import { cacheScope } from "../persist/scope.ts";
import { getStore } from "../state/store.tsx";
import { refreshDirectory } from "./directory.ts";
import * as navigation from "./navigation.ts";
import { beginRequest, finishRequest, requestKey } from "./requests.ts";
import { resetStalePageBindings } from "./sessionPages.ts";

// Last cache-written base per session (ADR 09): planCacheWrites only sees
// "unchanged" when before/after share entry references, which holds only for
// same-session documents evolved via applyPatch. Using the store's previous
// document as `before` made every session switch rewrite the entire new
// session — documents of different sessions share no references. Seeded at
// open (the cached seed), set by the replace repair path, advanced on every
// delta write; a stale or failed write self-heals via the repair path. Module
// scope: both the boot path (sessionBoot) and this pipeline write it, and the
// tab has at most one live connection (staleness guards protect every writer).
export const cacheBase: { value: { scope: string; doc: Document } | null } = { value: null };

/**
 * The selection facts the pipeline writes from. The navigation controller
 * implements this; tests supply a fake so the flush policy can be exercised
 * without a socket or global selection state.
 */
export interface NavigationView {
	ownsObservation(endpointId: string, observationId: string): boolean;
	/** The committed Mirror — never a candidate's. Publishing reads this so a
	 * queued write cannot paint an observation that has not established
	 * authority. */
	committedMirror(): { document: Document } | null;
	/** The committed observation's identity and facts. */
	committedObservationRef(): {
		endpointId: string;
		observationId: string;
		address: SessionAddress;
		session: SessionRef | null;
		authorization: string | null;
	} | null;
	commitFromFrame(endpointId: string, observationId: string, session: SessionRef): boolean;
	bindingCurrent(): boolean;
	currentAddress(): SessionAddress | null;
	releaseEndpoint(endpointId: string): void;
}

export interface ConnectionPipeline {
	/** Push handler for BridgeClient.onPush. No-op after cleanup. */
	onPush(push: ServerPushMessage): void;
	/** Drop coalesced state without detaching: called when this endpoint stops
	 * being the routed one, so a stale flush cannot repaint a successor. */
	reset(): void;
	/** Tear down coalescing state + the visibility listener; freeze writes. */
	cleanup(): void;
}

/** Optional wiring the pipeline cannot own itself: re-opening the routed address
 * needs the boot path that seeds a Mirror from cache (ADR 09/18). */
export interface ConnectionPipelineDeps {
	/** Re-open the current observation's address. Called when the registration
	 * that authorized it has been replaced, so the tab rebinds and receives a
	 * full replace instead of commanding an address it no longer owns. */
	reopenAddress?: () => Promise<void>;
	/** Selection facts. Default: the navigation controller. */
	nav?: NavigationView;
}

/** `isActive` gates every store and cache write: several endpoint connections
 * are live at once (ADR 18), but only the routed one may paint. A background
 * connection's BridgeClient still applies frames to its own Mirrors — that is
 * what makes switching back cheap — while this pipeline stays silent. */
export function createConnectionPipeline(
	client: BridgeClient,
	endpointId: string,
	isActive: () => boolean = () => true,
	deps: ConnectionPipelineDeps = {},
): ConnectionPipeline {
	let disposed = false;
	const nav: NavigationView = deps.nav ?? navigation;

	// ── Patch coalescing ────────────────────────────────────────────────
	// The mirror is always current (BridgeClient applies patches before
	// onPush fires). Store writes are coalesced to one per animation
	// frame (visible) or ~1s (hidden), capping the urgent render rate at
	// the flush cadence rather than the token cadence. A `replace` push
	// flushes immediately (load-bearing: reconnect/session switch resets
	// state wholesale), as does any patch touching `/status` (see the
	// live-patch handler).
	let pendingOps: PatchOp[] | null = null;
	/** The observation that produced `pendingOps`. Coalescing spans time, and
	 * navigation can change the committed view in between, so a flush must write
	 * only while its own owner is still the committed one. */
	let pendingOwner: { endpointId: string; observationId: string } | null = null;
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

	const dropPending = () => {
		cancelPending();
		pendingOps = null;
		pendingOwner = null;
	};

	/** Drop coalesced writes only when they belong to the observation that just
	 * ended. A terminal for another observation says nothing about this view's
	 * queued batch, and clearing it would leave the store stale until the next
	 * incoming patch. */
	const dropPendingFor = (endpointId: string, observationId: string) => {
		const owner = pendingOwner;
		if (owner === null || owner.endpointId !== endpointId || owner.observationId !== observationId) return;
		dropPending();
	};

	/**
	 * Publish the committed Mirror: store root, then optional cache write-through.
	 * The scope and the binding come from the committed observation, not from the
	 * store's current address: a write that outlives a navigation must describe
	 * the Session it was produced for.
	 */
	const paintCommitted = (cacheMode: "delta" | "skip"): void => {
		// Frozen pipeline: a dead or superseded connection must not write its
		// (frozen) mirror into the store. The same applies to a live but background
		// endpoint, whose state belongs to its own connection.
		if (disposed || !isActive()) return;
		const active = nav.committedObservationRef();
		const mirror = nav.committedMirror();
		if (!active || !mirror || active.endpointId !== endpointId) return;
		const store = getStore();
		const after = mirror.document;
		store.getState().applyReplace(after);
		// Write-through (ADR 09): persist committed-entry deltas under the addressed
		// session, planned against that session's cache base.
		if (cacheMode !== "delta") return;
		const sessionId = active.session?.sessionId;
		if (!sessionId) return;
		const scope = cacheScope(endpointId, active.address.projectId, sessionId);
		const baseDoc: Document =
			cacheBase.value !== null && cacheBase.value.scope === scope
				? cacheBase.value.doc
				: { status: after.status, entries: {} };
		const writes = planCacheWrites(sessionId, baseDoc, after);
		cacheBase.value = { scope, doc: after };
		if (writes.length === 0) return;
		void getEntryCache()
			.then((cache) =>
				cache.writeEntries(scope, writes, {
					// The current paint hint travels with the delta: the store replaces the
					// whole hint on a write, so sending only the binding would erase the
					// cached name, model, thinking level, and context usage.
					...statusHintOfDocument(after),
					// The observation's binding, not the directory's current owner: these
					// records describe the Document that registration produced.
					authorization: active.authorization ?? undefined,
				}),
			)
			.catch(() => {});
	};

	/** Flush coalesced live ops. They belong to the observation that produced
	 * them, so a flush that outlived a navigation drops them instead of painting
	 * the successor's candidate — a queued frame from Session A must never show
	 * B before B's initial sync, or write B's seed under A's cache identity. */
	const flush = (cacheMode: "delta" | "skip" = "delta") => {
		const ops = pendingOps;
		const owner = pendingOwner;
		dropPending();
		if (disposed || !isActive()) return;
		const active = nav.committedObservationRef();
		if (!active || active.endpointId !== endpointId) return;
		if (owner !== null && (owner.endpointId !== active.endpointId || owner.observationId !== active.observationId))
			return;
		if (ops && ops.length > 0) {
			const store = getStore();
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
		paintCommitted(cacheMode);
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

	// ── Project directory refresh ──────────────────────────────────────
	/** Re-read Projects and models after a registration change. The directory
	 * push names Workers and their Projects but carries no cwd or defaults, so
	 * the metadata still comes from `getDaemonInfo`; the push is the trigger, not
	 * a second source of truth. `directory.ts` owns the read: one at a time per
	 * endpoint, repeated while changes keep arriving, so a registration that
	 * lands during the read is reconciled instead of dropped (ADR 18).
	 *
	 * A change is read whatever the connection state: during initialization the
	 * same read is running, and dropping the event there would leave the tab on
	 * the directory it started from. */
	const refresh = (): void => {
		if (disposed || !isActive()) return;
		void refreshDirectory(endpointId, client, getStore().getState().currentProjectId ?? undefined).catch(() => {
			// A failed refresh is recoverable: the next change or reconnect re-reads.
		});
	};

	/**
	 * Cache repair and the pull tick for a committed address-bearing frame. The
	 * address itself — store address, durable id, route, index, catalogue — is
	 * published by the navigation controller's `commitFromFrame`; this pipeline
	 * writes only Document content and cache records (ADR 18).
	 */
	const repairCache = (ref: SessionRef, authorization: string | null, doc: Document): void => {
		const repairRecords = cacheRecordsOfDocument(ref.sessionId, doc);
		const scope = cacheScope(endpointId, ref.projectId, ref.sessionId);
		cacheBase.value = { scope, doc };
		void getEntryCache()
			.then((cache) =>
				cache.replaceSession(scope, repairRecords, {
					...statusHintOfDocument(doc),
					// Stamp the registration that produced these records: a later
					// generation must not resume this prefix (ADR 18).
					authorization: authorization ?? undefined,
				}),
			)
			.catch(() => {});
	};

	// ── Push handler ───────────────────────────────────────────────────
	const onPush = (push: ServerPushMessage) => {
		if (disposed) return;
		const store = getStore();
		const backend = store.getState().backends[endpointId];

		// Registry data describes the daemon that sent it, so it lands in that
		// endpoint's record whether or not the endpoint is on screen (ADR 18). A
		// delayed reply can then only refresh its own backend, never the view.
		if (push.kind === "sessions_changed") {
			// Project-scoped session-list refresh (ADR 11). The sidebar folder
			// cache is the only consumer: refresh a page that is already cached;
			// never load one just because the push arrived (folders fetch on
			// expand). Loading pages heal via their in-flight fetch.
			for (const row of push.sessions) rememberAddress(endpointId, row.projectId, row.stem, row.sessionId);
			if (backend?.sessionPages[push.projectId]?.kind === "ready") {
				// The push is newer than any read still in flight: taking the page's
				// request ownership makes that read's reply drop instead of appending
				// stale rows over this one (ADR 18).
				const token = beginRequest(requestKey(endpointId, "folder", push.projectId));
				store.getState().setSessionPage(
					endpointId,
					push.projectId,
					push.sessions,
					push.hasMore === true,
					push.nextCursor ?? null,
					// The push came from the Worker that owns the Project now: these rows
					// are its listing, so they record its binding.
					client.authorizationOf(push.projectId),
				);
				finishRequest(token);
			}
			return;
		}

		// Global active/streaming snapshot.
		if (push.kind === "active_sessions_changed") {
			for (const row of push.sessions) rememberAddress(endpointId, row.projectId, row.stem, row.sessionId);
			// Same rule as the page push: an in-flight snapshot read must not land
			// after this newer statement of the snapshot.
			const token = beginRequest(requestKey(endpointId, "active"));
			store.getState().setActiveSessions(endpointId, push.sessions);
			finishRequest(token);
			return;
		}

		// Everything below concerns the routed view. A background endpoint keeps
		// its socket and Mirrors, but paints nothing.
		if (!isActive()) return;

		// The Worker ended a runtime and therefore this observation. Invalidate the
		// view before any later state can be painted through the dead Mirror.
		if (push.kind === "observation_ended") {
			dropPendingFor(endpointId, push.observation);
			navigation.observationEnded(endpointId, push.observation);
			return;
		}

		// The Project directory changed: another Worker registered or withdrew its
		// Projects (ADR 18). This is what makes a newly launched Project appear in
		// an already-open app. Before the connection is marked connected, init's
		// own `getDaemonInfo` covers it, so a refresh here would duplicate work.
		if (push.kind === "workers_changed") {
			refresh();
			// Rows listed by a replaced registration are still addressable but no
			// longer attributable: drop those pages so a close composed from one
			// cannot command the Project's new owner (ADR 18).
			resetStalePageBindings(endpointId, client);
			// A Worker replaced under the same Project name leaves this tab on a Mirror
			// and a command binding from a registration that no longer owns the
			// address. Re-open it so the tab rebinds and receives a full replace. An
			// unavailable Project (no owner in the new directory) keeps its last-known
			// Mirror for offline rendering instead (ADR 18).
			const address = nav.currentAddress();
			if (address !== null && client.authorizationOf(address.projectId) !== null && !nav.bindingCurrent()) {
				void deps.reopenAddress?.();
			}
			return;
		}

		// A Document frame belongs to exactly one observation. A superseded
		// observation's late frame must neither repaint nor re-route the current
		// one, so it is dropped here (the Mirror routing already ignored it).
		if ((push.kind === "replace" || push.kind === "patch") && !nav.ownsObservation(endpointId, push.observation))
			return;
		// ADR 13: while viewing through an alias (`/@latest`) the URL keeps the
		// alias form — address-bearing frames commit the store address only.

		// Pinned-model list (ADR 15). The push names no Project, so a view with a
		// Project re-reads that Worker's catalogue; the launcher renders none.
		if (push.kind === "pinned_models_changed") {
			const projectId = store.getState().currentProjectId;
			if (projectId !== null) {
				void refreshDirectory(endpointId, client, projectId).catch(() => {});
			}
			return;
		}

		// replace: flush barrier + cache repair (ADR 09). The mirror already
		// holds the snapshot. A replace always carries the session ref (ADR 11)
		// — it is an initial sync, so the controller is the one that decides
		// whether this observation may become the view.
		if (push.kind === "replace") {
			const ref = push.session;
			if (!nav.commitFromFrame(endpointId, push.observation, ref)) return;
			// A barrier: the new observation's snapshot replaces whatever was queued
			// for the previous view, so the queued ops are dropped, not painted.
			dropPending();
			paintCommitted("skip");
			const active = nav.committedObservationRef();
			const mirror = nav.committedMirror();
			if (!active || !mirror) return;
			repairCache(ref, active.authorization, mirror.document);
			store.getState().bumpPullTick();
			return;
		}

		// Initial-sync delta (ADR 09): a patch frame carrying `session`. The seed
		// lives in this observation's Mirror, so the delta has already been applied
		// there — no candidate promotion is needed.
		if (push.kind === "patch" && push.session) {
			const ref = push.session;
			if (!nav.commitFromFrame(endpointId, push.observation, ref)) return;
			// Same barrier rule as a replace: the delta supersedes anything queued
			// for the view it replaces. The base stays the pre-delta seed so
			// planCacheWrites persists only the new suffix, then it advances.
			dropPending();
			paintCommitted("delta");
			const mirror = nav.committedMirror();
			if (mirror) {
				cacheBase.value = { scope: cacheScope(endpointId, ref.projectId, ref.sessionId), doc: mirror.document };
			}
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
			const owner = { endpointId, observationId: push.observation };
			// A different observation's ops must flush under their own owner before
			// this one's are buffered, or one frame would carry another view's ops.
			if (
				pendingOwner !== null &&
				(pendingOwner.endpointId !== owner.endpointId || pendingOwner.observationId !== owner.observationId)
			) {
				flush();
			}
			if (pendingOps === null) pendingOps = [];
			pendingOwner = owner;
			for (const op of push.ops) pendingOps.push(op);
			if (push.ops.some((op) => op.path.startsWith("/status"))) flush();
			else scheduleFlush();
		}
	};

	document.addEventListener("visibilitychange", onVisibilityChange);

	return {
		onPush,
		reset() {
			dropPending();
		},
		cleanup() {
			disposed = true;
			document.removeEventListener("visibilitychange", onVisibilityChange);
			dropPending();
		},
	};
}

function extractEntryId(path: string): string | null {
	const match = path.match(/^\/entries\/([^/]+)/);
	return match ? match[1] : null;
}
