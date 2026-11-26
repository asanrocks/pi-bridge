// ============================================================================
// Session listings — durable queries, placement, and the materialized queue.
//
// One owner for the three things a listing needs: the rows a Project's storage
// yields (`catalog.ts`), the durable placement of every Session
// (`locations.ts`), and the Worker's published queue slice. The queue is
// rebuilt from those two sources and diffed against what was published, so
// callers never compute a delta, keep a version, or remember which rebuild a
// change needs once they name the change.
//
// Membership is the placement store's key set, never a directory scan: a
// dormant Inbox Session is a row with no runtime, and a browsed archived
// Session is not a row at all.
// ============================================================================

import { compareQueueRows, FailureError, type SessionInfo, unknownProject } from "../../core/index.ts";
import type { ProjectConfig } from "../storage/contract.ts";
import type { QueueSnapshot, SessionAddress, SessionPage } from "../worker/contract.ts";
import { assertNoSessionIdConflicts, createSessionCatalog, scanDurableSessionIds } from "./catalog.ts";
import type { ListingLiveSession, ListingLiveSource, ListingPublication, SessionListings } from "./contract.ts";
import { createSessionLocations, type SessionLocations, type SessionLocationsOptions } from "./locations.ts";

export interface ListingsOptions {
	/** The Projects this Worker serves; their Session directories are the
	 * storage the rows are read from. */
	readonly projects: Map<string, ProjectConfig>;
	/** The live Sessions to overlay, read at publication time. */
	readonly live: ListingLiveSource;
	/** Placement-store warnings (quarantine, failed migration). */
	readonly onWarning?: SessionLocationsOptions["onWarning"];
	/** The placement clock (a test seam: stamps are the queue's order). */
	readonly now?: SessionLocationsOptions["now"];
}

/** How much of the slice a rebuild re-reads: `live` reuses the dormant rows
 * already held, `full` re-reads them (which is how an external filesystem edit
 * is discovered). */
type ListingQueueRebuild = "live" | "full";

/** One rebuild request; `origin` is the urgency the Daemon publishes at. */
interface ListingRefreshInput {
	readonly rebuild: ListingQueueRebuild;
	readonly origin: "user" | "runtime";
}

/** The queue slice's address key. */
function queueKey(address: SessionAddress): string {
	return `${address.projectId}\0${address.stem}`;
}

export function createSessionListings(options: ListingsOptions): SessionListings {
	const { projects } = options;
	const catalog = createSessionCatalog(projects);
	const locations: SessionLocations = createSessionLocations(projects, {
		onWarning: options.onWarning,
		now: options.now,
	});
	// A durable session id claimed by two addresses is unsupported input: the
	// cache key would be ambiguous. Startup is the one place to refuse it.
	assertNoSessionIdConflicts(projects);

	/** The materialized slice: the base every delta is diffed against, and the
	 * rows a dormant-only rebuild reuses. */
	let published = new Map<string, SessionInfo>();
	/** Registration-local publication version, bumped once per delta. */
	let version = 0;
	const listeners = new Set<(publication: ListingPublication) => void>();

	const requireProject = (projectId: string): ProjectConfig => {
		const project = projects.get(projectId);
		if (project === undefined) throw new FailureError(unknownProject(projectId));
		return project;
	};

	const live = (): readonly ListingLiveSession[] => options.live();

	const rebuild = ({ rebuild: scope, origin }: ListingRefreshInput): void => {
		const rows = catalog.listQueue(live(), locations, scope === "live" ? published : undefined);
		const next = new Map<string, SessionInfo>();
		const upsert: SessionInfo[] = [];
		for (const row of rows) {
			const key = queueKey(row);
			next.set(key, row);
			const previous = published.get(key);
			// Repeated callbacks observing one transition produce identical rows:
			// nothing to publish, which is what removes the duplicate traffic.
			if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(row)) upsert.push(row);
		}
		const remove = [...published.values()]
			.filter((row) => !next.has(queueKey(row)))
			.map((row) => ({ projectId: row.projectId, stem: row.stem }));
		published = next;
		if (upsert.length === 0 && remove.length === 0) return;
		version += 1;
		publish({ kind: "queue", version, origin, upsert, remove });
	};

	const publish = (publication: ListingPublication): void => {
		for (const listener of [...listeners]) listener(publication);
	};

	/** A Project's cached history is stale: a settle, a placement, a mutation.
	 * A notice, never a page. */
	const publishHistory = (projectId: string): void => {
		publish({ kind: "history", projectId });
	};

	// Seed the slice before anything can observe it: `listQueue` reports it as
	// the baseline and the first delta is a difference from it. Nothing is
	// emitted — a registration's seed is the query, not a push.
	published = new Map(catalog.listQueue(live(), locations).map((row) => [queueKey(row), row] as const));

	return {
		listSessions(projectId, max, cursor, parentStem): SessionPage {
			return catalog.listSessions(projectId, max, cursor, parentStem, live(), locations);
		},

		listQueue(): QueueSnapshot {
			// A query is a full rebuild: it is where an external filesystem edit
			// is discovered, and it publishes as an ordinary delta.
			rebuild({ rebuild: "full", origin: "runtime" });
			return { sessions: [...published.values()].sort(compareQueueRows), version };
		},

		note(change) {
			switch (change.kind) {
				case "registered":
				case "collected":
					// Registration and collection move the address between live and
					// dormant, which changes what a row can be read from.
					rebuild({ rebuild: "full", origin: "runtime" });
					return;
				case "settled":
					// The runtime's metadata advanced (a flush): the live row is rebuilt
					// from memory, and the Project's cached history is now stale.
					rebuild({ rebuild: "live", origin: "runtime" });
					publishHistory(change.address.projectId);
					return;
				case "streaming":
				case "activity":
					// The row's live metadata moved; dormant rows cannot have changed.
					rebuild({ rebuild: "live", origin: "runtime" });
					return;
				case "created":
					// The admission that created the Session already published its row.
					publishHistory(change.address.projectId);
					return;
				case "renamed":
				case "compacted":
					// The name is row content, and both append an entry: the durable row
					// and the Project's history both moved.
					rebuild({ rebuild: "full", origin: "user" });
					publishHistory(change.address.projectId);
					return;
				case "closed":
					// The runtime ended: the address is dormant, and a person made the
					// gesture, so the row moves on screen now.
					rebuild({ rebuild: "full", origin: "user" });
					return;
			}
		},

		locationOf(address) {
			return locations.locationOf(address.projectId, address.stem);
		},

		place(address, location) {
			requireProject(address.projectId);
			locations.place(address.projectId, address.stem, location);
			// The row changes place, and the Project's cached history groups it
			// differently.
			rebuild({ rebuild: "full", origin: "user" });
			publishHistory(address.projectId);
		},

		async admit(address, run) {
			requireProject(address.projectId);
			const token = locations.promote(address.projectId, address.stem);
			// The submitted message places the Session in Inbox before the turn
			// starts, so the queue shows what the user is waiting on.
			rebuild({ rebuild: "full", origin: "user" });
			try {
				return await run();
			} catch (error) {
				// A refused preflight restores the placement it replaced. The store
				// refuses the restore when a newer admission or user move wrote since.
				locations.restore(address.projectId, address.stem, token);
				rebuild({ rebuild: "full", origin: "user" });
				throw error;
			}
		},

		prune(addresses) {
			const projects = new Set<string>();
			for (const address of addresses) {
				requireProject(address.projectId);
				locations.prune(address.projectId, address.stem);
				projects.add(address.projectId);
			}
			if (addresses.length === 0) return;
			// The rows left discovery together: one publication, and one history
			// notice per Project whose history contained them.
			rebuild({ rebuild: "full", origin: "user" });
			for (const projectId of projects) publishHistory(projectId);
		},

		durableStems(projectId) {
			return new Set(scanDurableSessionIds(requireProject(projectId)).keys());
		},

		nameOf(address) {
			return published.get(queueKey(address))?.name;
		},

		onPublication(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
