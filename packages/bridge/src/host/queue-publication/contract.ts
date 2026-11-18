// ============================================================================
// Queue publication contract — the one owner of the Daemon's queue frame.
//
// A registration reports slices and deltas; the Daemon decides when browsers
// see them. That decision is state: the slice each registration last reported,
// the version its deltas count from, the queue browsers were last sent, its
// revision, and one pending timer for the whole process
// (host/runtime.md §Queue publication). It lives here so nothing else has to
// hold a copy of it.
//
// The source is structural rather than a Worker type: a registration is
// anything that can answer `listQueue()` with a versioned slice, which is
// exactly what `WorkerService` already does.
// ============================================================================

import type { ServerPushMessage, SessionAddress, SessionInfo } from "../../core/index.ts";

/** One registration's queue, as it reports it. A read seeds a slice and names
 * the version its increments count from. */
export interface QueueSliceSource {
	listQueue(): Promise<{ readonly version: number; readonly sessions: SessionInfo[] }>;
}

/** One registration's slice moved. `version` is registration-local and
 * monotone; `origin` is the urgency the change asks to publish at. */
export interface QueueSliceChange {
	readonly version: number;
	/** `user` is a gesture a person made (a placement, a Trash, an admitted
	 * message): its row must move on screen at the short floor. `runtime` is
	 * execution state and waits for the publication interval. */
	readonly origin: "user" | "runtime";
	readonly upsert: readonly SessionInfo[];
	readonly remove: readonly SessionAddress[];
}

export interface QueuePublicationOptions {
	/** Deliver one frame to every Connection. */
	readonly broadcast: (frame: ServerPushMessage) => void;
	/** The execution-state interval. A test seam: the five-second default would
	 * make every publication test a wait. */
	readonly intervalMs?: number;
}

export interface QueuePublication {
	/** Install one registration's materialized slice. A seed that resolves after
	 * a newer delta landed cannot roll it back. */
	seed(source: QueueSliceSource): Promise<void>;
	/** Fold one delta into a registration's slice and ask for a publication. */
	apply(source: QueueSliceSource, change: QueueSliceChange): void;
	/** The registration left: its rows leave the aggregate at the next
	 * publication, and nothing is announced for them. */
	forget(source: QueueSliceSource): void;
	/** Mark a Project's cached history stale for the next delta. */
	invalidateHistory(projectId: string): void;
	/** Ask for a publication with no slice change of its own (a registration
	 * joined and its rows were seeded). */
	request(): void;
	/** Publish now. Startup uses it to establish the baseline the first
	 * snapshot is seeded from, so the snapshot and the deltas that follow
	 * describe one queue. */
	publish(): void;
	/** Send one Connection the baseline it applies deltas to. */
	sendSnapshot(sink: (frame: ServerPushMessage) => void): void;
	/** Drop the pending publication and every installed slice. */
	dispose(): void;
}
