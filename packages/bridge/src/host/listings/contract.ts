// ============================================================================
// Session listings contract — the public surface of the listings component.
//
// The component owns what a Session *is* in a listing: its durable placement,
// the rows a Project's history yields, and the Worker's materialized queue with
// its versioned publications. Execution stays in `session-runtime/`: the
// component reads live listing facts through `ListingLiveSource` and learns
// about execution changes through `note`, and it never holds a runtime.
//
// `catalog.ts` (durable reads) and `locations.ts` (the placement store) are
// implementation details; outside code imports `index.ts` or this module, which
// the boundary check enforces.
// ============================================================================

import type { SessionInfo, SessionListCursor, SessionLocation, SessionRef } from "../../core/index.ts";
import type { SessionMetadata } from "../session-runtime/index.ts";
import type { QueueSnapshot, SessionAddress, SessionPage } from "../worker/contract.ts";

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

/** The queue slice moved: complete changed rows, the addresses that left, and
 * the version the slice advanced to. A version is registration-local and
 * monotone; an empty difference publishes nothing. */
export type ListingPublication =
	| {
			readonly kind: "queue";
			readonly version: number;
			readonly origin: "user" | "runtime";
			readonly upsert: SessionInfo[];
			readonly remove: SessionAddress[];
	  }
	/** This Project's cached history may be stale. A notice, never a page: the
	 * receiver decides whether it holds that history at all. */
	| { readonly kind: "history"; readonly projectId: string };

// ---------------------------------------------------------------------------
// Change inputs
// ---------------------------------------------------------------------------

/** One fact about a Session that can move the listings. A fact, not a rebuild
 * amount: the component decides how much it has to re-read and what the fact
 * implies for the queue and for a Project's cached history.
 *
 * Execution facts (`registered`, `collected`, `settled`, `streaming`,
 * `activity`) come from the runtime's lifecycle. Content facts (`created`,
 * `renamed`, `compacted`) report a durable change the caller completed;
 * `closed` reports a runtime the caller ended. Placement changes are the
 * component's own operations (`place`, `prune`), not facts a caller reports. */
export type ListingChange =
	| { readonly kind: "registered"; readonly address: SessionAddress }
	| { readonly kind: "collected"; readonly address: SessionAddress }
	| { readonly kind: "settled"; readonly address: SessionAddress }
	| { readonly kind: "streaming"; readonly address: SessionAddress }
	| { readonly kind: "activity"; readonly address: SessionAddress }
	| { readonly kind: "created"; readonly address: SessionAddress }
	| { readonly kind: "renamed"; readonly address: SessionAddress }
	| { readonly kind: "compacted"; readonly address: SessionAddress }
	| { readonly kind: "closed"; readonly address: SessionAddress };

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

/** One Worker's listings: durable queries, placement, and the materialized
 * queue. Synchronous: every operation decides against in-memory state and one
 * atomic store write, so arrival order is the serialization. */
export interface SessionListings {
	/** One page of a Project's history, newest first, or — when `parentStem`
	 * names a spawner — that spawner's direct children, whole and unpaged. */
	listSessions(
		projectId: string,
		max: number | undefined,
		cursor: SessionListCursor | null,
		parentStem: string | null | undefined,
	): SessionPage;
	/** The materialized queue slice and the version its publication advanced
	 * to. Reading it rebuilds in full, which is also what discovers filesystem
	 * edits. */
	listQueue(): QueueSnapshot;
	/** Apply one runtime fact: the component owns the rebuild it needs and the
	 * history notice it implies. */
	note(change: ListingChange): void;

	/** The Session's durable place at its address (`archive` when no record
	 * exists). */
	locationOf(address: SessionAddress): SessionLocation;
	/** A user move (Inbox, Later, or Archive). Durable-or-fail; publishes the
	 * row's move and stales the Project's history. */
	place(address: SessionAddress, location: SessionLocation): void;
	/** Submit work that places its Session in Inbox: the placement is written
	 * and published before `run`, and restored (and republished) when `run`
	 * refuses it before admission. Best-effort durability for the placement:
	 * the execution outranks its bookkeeping. */
	admit<T>(address: SessionAddress, run: () => Promise<T>): Promise<T>;
	/** The Sessions left discovery: drop their records. Durable-or-fail;
	 * publishes the rows leaving the queue and stales the Projects' history. */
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
