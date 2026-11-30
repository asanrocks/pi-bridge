// ============================================================================
// Lazy demand — the pull batching, in-flight bookkeeping, and retry cadence for
// content the rendered view declared it needs.
//
// The component is the sole fetcher. Rendered actions declare the field paths
// they need, this module batches one request after the last declaration,
// deduplicates against the replica and the reads already in flight, admits a
// reply only for the read it issued, and retries through the render cadence
// rather than in a loop. There is no store-side outbox or drainer to coordinate:
// a retry invalidates the projection, and the visible actions declare their
// demand again on the next render, exactly like the reconnect path.
//
// A reply is a read of the moment it left, so three checks decide whether its
// values may land: the socket must still be the one that issued it (a reconnect
// replaces the wire and its replica), the reply's generation must still be the
// replica's (a reattach advanced it), and the entry must not have been sealed
// or filled while the read was in flight. A path left unfilled stays loaded
// until its backoff fires, so another field's progress cannot redeclare and
// re-request it.
// ============================================================================

import { getAtPath, isEntrySealed } from "../../../../src/core/document/index.ts";
import type { PullRequestItem } from "../../../../src/core/protocol/contract.ts";
import { planPull } from "../../../../src/core/replication/index.ts";
import type { SessionDeps } from "./contract.ts";

/** Pull retry backoff: a one-second base, doubling, capped. A failed or
 * not-yet-filled read retries through the render cadence, never in a loop. */
const PULL_RETRY_BASE_MS = 1_000;
const PULL_RETRY_CAP_MS = 30_000;

export interface PullDemandOptions {
	readonly deps: SessionDeps;
	/** A closed instance fetches nothing and invalidates nothing. */
	isClosed(): boolean;
}

export interface PullDemand {
	/** Declare the fields the rendered view needs; batched into one read. */
	demand(items: readonly PullRequestItem[]): void;
	/** Cancel the pending retry and forget the in-flight bookkeeping. */
	close(): void;
}

export function createPullDemand(options: PullDemandOptions): PullDemand {
	const { deps, isClosed } = options;
	let pendingDemand: PullRequestItem[] = [];
	let demandScheduled = false;
	/** Field paths with a pull in flight, or waiting out its retry backoff: a
	 * second declaration of the same path waits for the first read to settle. */
	const loadingPaths = new Set<string>();
	/** Paths whose reply was a null (not filled yet): they stay in
	 * `loadingPaths` so a progress-triggered render cannot redeclare them
	 * immediately, and are released when the backoff fires. */
	const backingOffPaths = new Set<string>();
	let pullRetryDelay = PULL_RETRY_BASE_MS;
	let pullRetryTimer: ReturnType<typeof setTimeout> | null = null;

	/** Retry by invalidating the projection after a capped delay: visible
	 * actions re-declare their demand on the next render, exactly like the
	 * reconnect path, so no request list survives in a timer. The paths waiting
	 * on this backoff are released first — until then, a render for another
	 * field's progress must not ask for them again. */
	const schedulePullRetry = (): void => {
		if (isClosed() || pullRetryTimer !== null) return;
		const delay = pullRetryDelay;
		pullRetryDelay = Math.min(pullRetryDelay * 2, PULL_RETRY_CAP_MS);
		pullRetryTimer = setTimeout(() => {
			pullRetryTimer = null;
			for (const path of backingOffPaths) loadingPaths.delete(path);
			backingOffPaths.clear();
			if (!isClosed()) deps.port.publishPullActivity();
		}, delay);
	};

	/** One batch, one microtask after the last declaration: concurrent renders
	 * accumulate instead of each sending a request. */
	const schedulePullDrain = (): void => {
		if (demandScheduled || isClosed()) return;
		demandScheduled = true;
		queueMicrotask(() => {
			demandScheduled = false;
			void drainPulls();
		});
	};

	const drainPulls = async (): Promise<void> => {
		const pending = pendingDemand;
		pendingDemand = [];
		const wire = deps.wire();
		if (isClosed() || wire === null || pending.length === 0) return;

		const needed = planPull(pending, wire.mirror, loadingPaths);
		if (needed.length === 0) return;

		// The lifecycle form each entry had when the request left. A reply is a
		// read of that moment: a seal replaces the streamed entry under the same
		// id, and a live patch may already have filled the field.
		const sealedAtIssue = new Map<string, boolean>();
		for (const item of needed) {
			const entry = wire.mirror.document.entries[item.entryId];
			if (entry !== undefined) sealedAtIssue.set(item.entryId, isEntrySealed(entry));
		}
		const paths = needed.map((item) => item.fieldPath);
		for (const path of paths) loadingPaths.add(path);
		/** Paths this reply leaves unavailable: retained in `loadingPaths` past
		 * the `finally`, released by the backoff. */
		const waiting = new Set<string>();

		try {
			const reply = await wire.pull(needed);

			// Stale-socket guard: a reconnect replaces the wire, so neither
			// this reply nor the dead replica may publish.
			if (isClosed() || deps.wire() !== wire) return;
			const mirror = wire.mirror;
			// Stale-attachment guard (architecture.md §7): a reattach advanced the mirror's
			// generation, so the values describe an observation the view no
			// longer holds. The mirror owns the comparison; this call site owns
			// only the decision to stop.
			if (!mirror.admitsGeneration(reply.generation)) return;

			const byPath = new Map(reply.values.map((value) => [value.fieldPath, value]));
			const filled: typeof reply.values = [];
			for (const item of needed) {
				const entry = mirror.document.entries[item.entryId];
				// A session switch replaced the mirror; writing the old entry would
				// fabricate it inside the successor.
				if (entry === undefined) continue;
				// A seal replaced the entry with persisted content.
				if (sealedAtIssue.get(item.entryId) !== isEntrySealed(entry)) continue;
				const held = getAtPath(mirror.document, item.fieldPath);
				// A live patch may already have delivered newer content.
				if (held !== null && held !== undefined) continue;
				const value = byPath.get(item.fieldPath);
				// The field is still unfilled on an in-flight entry: the deltas or
				// the seal will push it, and a retry waits out the backoff. Keeping
				// the path loaded until then is what stops another field's progress
				// from redeclaring it on the next render.
				if (value === undefined || value.value === null) {
					waiting.add(item.fieldPath);
					continue;
				}
				filled.push(value);
			}

			if (filled.length > 0) {
				mirror.ingestPullResponse(filled);
				deps.port.publish({ kind: "replica", document: mirror.document, revision: mirror.revision });
				// Progress resets the backoff; the fields still waiting retry at the
				// base delay.
				pullRetryDelay = PULL_RETRY_BASE_MS;
				deps.port.publishPullActivity();
			}
			if (waiting.size > 0) {
				for (const path of waiting) backingOffPaths.add(path);
				schedulePullRetry();
			}
		} catch {
			// The request failed, so its paths are not provably filled. Hold them
			// on the backoff exactly like a null reply, so a render before the
			// timer fires cannot redeclare them and re-request immediately. A
			// path whose value did land before a later publication failure is
			// simply filtered by `planPull` when the backoff releases it.
			for (const path of paths) {
				waiting.add(path);
				backingOffPaths.add(path);
			}
			schedulePullRetry();
		} finally {
			for (const path of paths) {
				if (!waiting.has(path)) loadingPaths.delete(path);
			}
		}
	};

	return {
		demand(items) {
			if (isClosed() || items.length === 0) return;
			pendingDemand.push(...items);
			schedulePullDrain();
		},

		close() {
			if (pullRetryTimer !== null) {
				clearTimeout(pullRetryTimer);
				pullRetryTimer = null;
			}
			pendingDemand = [];
			loadingPaths.clear();
			backingOffPaths.clear();
		},
	};
}
