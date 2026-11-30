// ============================================================================
// Queue publication — merges registration slices and rate-bounds one frame.
//
// Every registration keeps its own materialized slice and version; the browser
// store applies one aggregate delta, so this owner merges the slices with the
// shared comparator, diffs the aggregate against what it last published, and
// broadcasts at most one `queue_changed` delta per interval for execution
// state (host/runtime.md §Queue publication).
//
// One timer serves the whole Daemon. A user gesture publishes at a short floor
// instead, and a request only ever moves the pending deadline earlier, so a
// runtime change cannot delay a gesture and a gesture cannot stretch the
// interval for execution state. An empty publication sends nothing and does not
// restart the cooldown.
// ============================================================================

import { compareQueueRows, type SessionInfo } from "../../core/index.ts";
import type { QueuePublication, QueuePublicationOptions, QueueSliceChange, QueueSliceSource } from "./contract.ts";

/** The default execution-state publication interval. */
const DEFAULT_PUBLISH_INTERVAL_MS = 5_000;
/** The floor between two publications a person's own gesture asks for: the row
 * must move on screen without waiting out the interval, but a repeated click
 * still coalesces into one frame rather than a storm. */
const USER_FLOOR_MS = 150;

export function createQueuePublication(options: QueuePublicationOptions): QueuePublication {
	const intervalMs = options.intervalMs ?? DEFAULT_PUBLISH_INTERVAL_MS;
	/** Each registration's last installed slice: the base its deltas apply to. */
	const slices = new Map<QueueSliceSource, SessionInfo[]>();
	/** The version each installed slice came from, so a late seed cannot roll
	 * back a delta that already landed. */
	const versions = new Map<QueueSliceSource, number>();
	/** The last published queue, keyed by address: the base every delta is
	 * diffed against and the text every new Connection is seeded with. */
	let published = new Map<string, SessionInfo>();
	/** Published revision: one per nonempty publication, never reused. */
	let revision = 0;
	/** Projects whose cached history a pending publication must invalidate. */
	const pendingHistory = new Set<string>();
	let timer: ReturnType<typeof setTimeout> | null = null;
	/** When the pending timer fires. A gesture pulls it earlier without pushing
	 * a sooner one later. */
	let dueAt: number | null = null;
	// The first publication is eligible immediately: the cooldown describes the
	// distance between two broadcasts, not a startup delay.
	let lastPublishAt = Date.now() - intervalMs;
	let disposed = false;

	/** The aggregate rows, in the shared total order. */
	const aggregate = (): SessionInfo[] => [...slices.values()].flat().sort(compareQueueRows);

	/** Ask for a publication. `urgent` is a person's gesture: it publishes at
	 * the short floor. One timer serves both, and a request never pushes a
	 * pending publication later (`due` only moves earlier). */
	const schedule = (urgent = false): void => {
		if (disposed) return;
		const due = lastPublishAt + (urgent ? USER_FLOOR_MS : intervalMs);
		if (dueAt !== null && dueAt <= due) return;
		if (timer !== null) clearTimeout(timer);
		dueAt = due;
		timer = setTimeout(
			() => {
				timer = null;
				dueAt = null;
				publish();
			},
			Math.max(0, due - Date.now()),
		);
	};

	const publish = (): void => {
		if (disposed) return;
		const next = new Map<string, SessionInfo>();
		const upsert: SessionInfo[] = [];
		for (const row of aggregate()) {
			const key = queueKey(row);
			next.set(key, row);
			const previous = published.get(key);
			if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(row)) upsert.push(row);
		}
		const remove = [...published.values()]
			.filter((row) => !next.has(queueKey(row)))
			.map((row) => ({ projectId: row.projectId, stem: row.stem }));
		const invalidateHistory = [...pendingHistory];
		if (upsert.length === 0 && remove.length === 0 && invalidateHistory.length === 0) return;
		published = next;
		pendingHistory.clear();
		revision += 1;
		lastPublishAt = Date.now();
		options.broadcast({
			kind: "queue_changed",
			mode: "delta",
			revision,
			upsert,
			remove,
			invalidateHistory,
		});
	};

	const seed = async (source: QueueSliceSource): Promise<void> => {
		// A placeholder rather than an empty slice: a delta that lands while the
		// read is in flight replaces it, and that replacement is what tells this
		// seed its answer is already stale.
		const placeholder: SessionInfo[] = [];
		slices.set(source, placeholder);
		let answer: Awaited<ReturnType<QueueSliceSource["listQueue"]>>;
		try {
			answer = await source.listQueue();
		} catch {
			// A registration that cannot answer contributes nothing; its deltas
			// still install when they arrive.
			return;
		}
		if (slices.get(source) !== placeholder) return;
		if (answer.version < (versions.get(source) ?? 0)) return;
		versions.set(source, answer.version);
		slices.set(source, answer.sessions);
	};

	const apply = (source: QueueSliceSource, change: QueueSliceChange): void => {
		if (disposed) return;
		if (change.version <= (versions.get(source) ?? 0)) return;
		versions.set(source, change.version);
		const rows = new Map((slices.get(source) ?? []).map((row) => [queueKey(row), row] as const));
		for (const row of change.upsert) rows.set(queueKey(row), row);
		for (const address of change.remove) rows.delete(queueKey(address));
		slices.set(source, [...rows.values()]);
		schedule(change.origin === "user");
	};

	return {
		seed,
		apply,
		forget(source) {
			slices.delete(source);
			versions.delete(source);
			schedule();
		},
		invalidateHistory(projectId) {
			pendingHistory.add(projectId);
			schedule();
		},
		request: () => schedule(),
		publish,
		sendSnapshot(sink) {
			// One synchronous step: the caller enqueues this before the Connection
			// joins the broadcast set, and publication only runs in a later task.
			sink({
				kind: "queue_changed",
				mode: "snapshot",
				revision,
				sessions: [...published.values()].sort(compareQueueRows),
			});
		},
		dispose() {
			disposed = true;
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
				dueAt = null;
			}
			slices.clear();
			versions.clear();
			published = new Map();
			pendingHistory.clear();
		},
	};
}

/** A queue row's address key: the pair a delta addresses it by. */
function queueKey(row: { projectId: string; stem: string }): string {
	return `${row.projectId}\0${row.stem}`;
}
