// ============================================================================
// Session listings contract — the public surface of the listings component.
//
// The component owns what a Session *is* in a listing: its durable placement,
// the rows a Project's history yields, and the Worker's materialized queue with
// its versioned publications. Execution stays in `session-runtime/`: the
// component reads live listing facts through `ListingLiveSource` and learns
// about execution changes through `refresh`, and it never holds a runtime.
//
// `catalog.ts` (durable reads) and `locations.ts` (the placement store) are
// implementation details; outside code imports `index.ts` or this module, which
// the boundary check enforces.
// ============================================================================

import type { SessionInfo, SessionListCursor, SessionLocation, SessionRef } from "../../core/index.ts";
import type { SessionMetadata } from "../session-runtime/index.ts";
import type { QueueSnapshot, SessionAddress, SessionPage } from "../worker-contract.ts";
import type { AdmissionToken } from "./locations.ts";

// ---------------------------------------------------------------------------
// Live input
// ---------------------------------------------------------------------------

/** One live Session as the listing overlay reads it: the address for the row,
 * and the runtime's typed listing facts. The component never sees a runtime. */
export interface ListingLiveSession {
	readonly ref: SessionRef;
	readonly metadata: SessionMetadata;
}

/** The live Sessions to overlay onto durable rows, read at publication time.
 * A pull source rather than a cache: the runtime derives the facts from its
 * Document, so caching them here would only add a second lifetime to expire. */
export type ListingLiveSource = () => readonly ListingLiveSession[];

// ---------------------------------------------------------------------------
// Queue rebuilds and publications
// ---------------------------------------------------------------------------

/** How much of the queue slice a rebuild re-reads. `live` rebuilds live rows
 * from the runtime's metadata and reuses the dormant rows already held, so a
 * streaming or activity callback reads no Session file; `full` re-reads
 * dormant rows too, which is how an external filesystem edit is discovered. */
export type ListingQueueRebuild = "live" | "full";

/** One rebuild request. `origin` is the urgency the Daemon publishes at: `user`
 * for a gesture a person made, `runtime` for execution state. */
export interface ListingRefreshInput {
	readonly rebuild: ListingQueueRebuild;
	readonly origin: "user" | "runtime";
}

/** The queue slice moved: complete changed rows, the addresses that left, and
 * the version the slice advanced to. A version is registration-local and
 * monotone; an empty difference publishes nothing. */
export interface ListingPublication {
	readonly kind: "queue";
	readonly version: number;
	readonly origin: "user" | "runtime";
	readonly upsert: SessionInfo[];
	readonly remove: SessionAddress[];
}

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

/** One Worker's listings: durable queries, placement, and the materialized
 * queue. Synchronous: every operation decides against in-memory state and one
 * atomic store write, so arrival order is the serialization. */
export interface SessionListings {
	/** One page of a Project's Session history, newest first. */
	listSessions(projectId: string, max: number | undefined, cursor: SessionListCursor | null): SessionPage;
	/** The materialized queue slice and the version its publication advanced
	 * to. Reading it rebuilds in full, which is also what discovers filesystem
	 * edits. */
	listQueue(): QueueSnapshot;
	/** Re-read the slice and publish what changed. A no-op rebuild publishes
	 * nothing. */
	refresh(input: ListingRefreshInput): void;

	/** The Session's durable place at its address (`archive` when no record
	 * exists). */
	locationOf(address: SessionAddress): SessionLocation;
	/** A user move (Inbox, Later, or Archive). Durable-or-fail. */
	place(address: SessionAddress, location: SessionLocation): void;
	/** A message was submitted: place the Session in Inbox under a fresh
	 * admission token, returned for `restore` when the admission is refused.
	 * Best-effort durability: the execution outranks its bookkeeping. */
	promote(address: SessionAddress): AdmissionToken;
	/** The admission was refused before the run started: restore the placement
	 * it replaced. A no-op when a newer admission or user move wrote since. */
	restore(address: SessionAddress, token: AdmissionToken): void;
	/** The Sessions left discovery: drop their records. Durable-or-fail. */
	prune(addresses: readonly SessionAddress[]): void;

	/** The durable stems a Project's storage holds (the trash subtree and the
	 * startup conflict check read this). */
	durableStems(projectId: string): ReadonlySet<string>;
	/** The name the materialized row carries, if it has one: a completion
	 * event reports the title the row shows. */
	nameOf(address: SessionAddress): string | undefined;

	/** Queue publications. Returns an unsubscribe. */
	onPublication(listener: (publication: ListingPublication) => void): () => void;
}
