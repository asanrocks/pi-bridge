// ============================================================================
// Pull loop (ADR 09) — drains the pull queue, issues one batched pull.
// The sole fetcher: no component calls `pull` directly. Components declare
// pending pulls during render (enqueuePulls); this layer drains them (microtask-scheduled
// via setDrainer) and ingests the reply into the DocumentMirror.
// ============================================================================

import type { ClientObservation, JsonValue } from "../../../../src/core/index.ts";
import { getStore } from "../state/store.tsx";
import * as navigation from "./navigation.ts";
import { drainPullQueue } from "./pullQueue.ts";

/** Consecutive-failure backoff for pull retries: 1s doubling, capped at 30s. */
let pullRetryDelay = 1000;
const PULL_RETRY_CAP = 30_000;
let pullRetryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * The observation each in-flight pull belongs to, by field path. A path names a
 * field of one Mirror, so two observations asking for the same path are two
 * demands: a successor's pull must not be suppressed by a predecessor's marker,
 * and a completion may clear only the markers it set (ADR 18).
 */
const pullOwners = new Map<string, ClientObservation>();

/** The paths this observation currently has in flight. */
function inFlightFor(observation: ClientObservation): Set<string> {
	const paths = new Set<string>();
	for (const [path, owner] of pullOwners) {
		if (owner === observation) paths.add(path);
	}
	return paths;
}

function scheduleRetryBump(): void {
	if (pullRetryTimer) return;
	const delay = pullRetryDelay;
	pullRetryDelay = Math.min(pullRetryDelay * 2, PULL_RETRY_CAP);
	pullRetryTimer = setTimeout(() => {
		pullRetryTimer = null;
		getStore().getState().bumpPullTick();
	}, delay);
}

export async function flushPullQueue(): Promise<void> {
	const pending = drainPullQueue();
	// Disconnected: drop the pending pulls. On reconnect the replace push bumps
	// pullTick, components re-render and re-register.
	if (pending.length === 0) return;

	const store = getStore();
	// Pull demand belongs to the committed observation (which also carries the
	// client): a pull racing a navigation must not fetch into a Mirror nobody
	// shows.
	const active = navigation.pullRequestsReady();
	if (!active) return;
	// Dedupe against *this* observation's in-flight pulls. The store's
	// `loadingPaths` is a view hint that spans a navigation (and is rewritten by
	// provisional-key migration), so it cannot decide whether this Mirror already
	// asked for a path.
	const needed = navigation.planCurrentPull(pending, inFlightFor(active.observation));
	if (needed.length === 0) return;

	// Mark in-flight
	const pathStrings = new Set(needed.map((n) => n.fieldPath));
	for (const path of pathStrings) pullOwners.set(path, active.observation);
	store.getState().setLoadingPaths(new Set([...store.getState().loadingPaths, ...pathStrings]));

	try {
		const reply = await active.client.pull(active.observation, needed);
		if (!reply.ok) throw new Error(String(reply.error ?? "pull failed"));

		const values = (reply as Record<string, unknown>).values as
			| Array<{ entryId: string; fieldPath: string; value: unknown }>
			| undefined;
		if (values && values.length > 0) {
			active.observation.mirror.ingestPullResponse(
				values.map((v) => ({ entryId: v.entryId, fieldPath: v.fieldPath, value: v.value as JsonValue })),
			);
			// Only repaint while this observation is still the one on screen.
			if (navigation.pullRequestsReady()?.observation === active.observation) {
				store.getState().applyReplace(active.observation.mirror.document);
			}
		}

		// Progress-gated bump (ADR 09 convergence): bump immediately only
		// when a non-null value was ingested. A null reply means the field
		// is not filled yet on an in-flight entry (deltas/seal will push
		// it) — retry rides the capped backoff, not the render cadence.
		// Committed entries never answer null (invariant 7; reconcile
		// backfills at seal) — if one does, that is a server bug and the
		// backoff merely degrades it instead of flickering.
		const gotValue = (values ?? []).some((v) => v.value !== null);
		if (gotValue) {
			pullRetryDelay = 1000;
			// Bump so the VM recomputes with the ingested values — identical
			// VMs skip re-render via memo.
			store.getState().bumpPullTick();
		} else {
			scheduleRetryBump();
		}
	} catch {
		// ADR 09 failure policy: evict from loadingPaths (below, finally) and
		// bump pullTick after a capped-backoff delay so pull-requesting
		// components re-render and re-register. No tight loop: the retry rides
		// the render cadence.
		scheduleRetryBump();
	} finally {
		// Release only what this request still owns. A successor observation may
		// have claimed the same path while it was in flight, and its marker is the
		// only thing keeping its dedupe and retry bookkeeping coherent.
		for (const path of pathStrings) {
			if (pullOwners.get(path) === active.observation) pullOwners.delete(path);
		}
		const remaining = new Set(store.getState().loadingPaths);
		for (const path of pathStrings) {
			// Still owned by another observation: keep its marker.
			if (!pullOwners.has(path)) remaining.delete(path);
		}
		store.getState().setLoadingPaths(remaining);
	}
}
