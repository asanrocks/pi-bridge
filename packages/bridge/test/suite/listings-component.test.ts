// The listings component's change inputs: which rebuild a fact needs, and what
// it implies for the queue and for a Project's cached history. Built through
// the public entry only, so the test doubles as the component's API check.

import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ListingLiveSession, ListingPublication, SessionListings } from "../../src/host/listings/index.ts";
import { createSessionListings } from "../../src/host/listings/index.ts";
import type { ProjectConfig } from "../../src/host/storage/contract.ts";

const roots: string[] = [];

afterEach(() => {
	while (roots.length) {
		const root = roots.pop();
		if (root) rmSync(root, { recursive: true, force: true });
	}
});

interface Fixture {
	readonly listings: SessionListings;
	readonly events: ListingPublication[];
	readonly sessionDir: string;
	/** Replace the live Sessions the listing overlays. */
	setLive(sessions: ListingLiveSession[]): void;
}

function makeFixture(): Fixture {
	const root = join(tmpdir(), `pi-bridge-listings-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	roots.push(root);
	const sessionDir = join(root, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	const project: ProjectConfig = { id: "proj", cwd: root, sessionDir };
	let live: ListingLiveSession[] = [];
	const listings = createSessionListings({
		projects: new Map([[project.id, project]]),
		live: () => live,
		onWarning: () => {},
	});
	const events: ListingPublication[] = [];
	listings.onPublication((publication) => events.push(publication));
	return {
		listings,
		events,
		sessionDir,
		setLive(sessions) {
			live = sessions;
		},
	};
}

/** Monotone write clock: every rewrite lands strictly later than the previous
 * one, so the catalog's mtime cache cannot serve the previous content. */
let writeClock = Date.now();

/** Write a durable Session file: the header id, plus an optional recorded
 * name. */
function writeSession(sessionDir: string, stem: string, sessionId: string, name?: string): void {
	const lines = [JSON.stringify({ type: "session", id: sessionId })];
	if (name !== undefined) {
		lines.push(JSON.stringify({ type: "session_info", id: "info-1", parentId: null, name }));
	}
	const file = join(sessionDir, `${stem}.jsonl`);
	writeFileSync(file, `${lines.join("\n")}\n`);
	writeClock += 60_000;
	const later = new Date(writeClock);
	utimesSync(file, later, later);
}

function liveSession(sessionDir: string, stem: string, sessionId: string, activity: boolean): ListingLiveSession {
	return {
		ref: { projectId: "proj", sessionId, stem },
		metadata: {
			sessionFile: join(sessionDir, `${stem}.jsonl`),
			createdAt: "2026-01-01T00:00:00.000Z",
			...(activity ? { activity: { kind: "responding" as const } } : {}),
		},
	};
}

/** A placed Inbox Session with its baseline seeded: the state most facts are
 * applied to. */
function placed(fx: Fixture, stem: string, sessionId: string): void {
	writeSession(fx.sessionDir, stem, sessionId);
	fx.listings.place({ projectId: "proj", stem }, "inbox");
	fx.listings.listQueue();
	fx.events.length = 0;
}

describe("listings: rebuild scope", () => {
	it("an activity change reuses dormant rows instead of re-reading them", () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		// An external edit after the baseline: only a full rebuild may see it.
		writeSession(fx.sessionDir, "a", "id-a", "Renamed on disk");
		fx.listings.note({ kind: "activity", address: { projectId: "proj", stem: "a" } });
		expect(fx.events).toEqual([]);

		// A query is the full rebuild that discovers it.
		expect(fx.listings.listQueue().sessions[0]?.name).toBe("Renamed on disk");
	});

	it("a registration rebuilds in full, so a dormant row cannot go stale", () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		writeSession(fx.sessionDir, "a", "id-a", "Renamed on disk");
		fx.listings.note({ kind: "registered", address: { projectId: "proj", stem: "a" } });
		const queue = fx.events.find((event) => event.kind === "queue");
		expect(queue?.kind === "queue" ? queue.upsert[0]?.name : undefined).toBe("Renamed on disk");
	});

	it("publishes nothing when a rebuild finds no difference", () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		fx.listings.listQueue();
		fx.listings.note({ kind: "streaming", address: { projectId: "proj", stem: "a" } });
		expect(fx.events).toEqual([]);
	});
});

describe("listings: history consequences", () => {
	it("a settle rebuilds the live row and stales the Project's history", () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		fx.setLive([liveSession(fx.sessionDir, "a", "id-a", true)]);
		fx.listings.note({ kind: "settled", address: { projectId: "proj", stem: "a" } });

		expect(fx.events.map((event) => event.kind)).toEqual(["queue", "history"]);
		const queue = fx.events[0];
		expect(queue?.kind === "queue" ? queue.upsert[0]?.activity?.kind : undefined).toBe("responding");
	});

	it("execution facts other than a settle stale no history", () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		fx.listings.note({ kind: "streaming", address: { projectId: "proj", stem: "a" } });
		fx.listings.note({ kind: "activity", address: { projectId: "proj", stem: "a" } });
		fx.listings.note({ kind: "collected", address: { projectId: "proj", stem: "a" } });
		fx.listings.note({ kind: "registered", address: { projectId: "proj", stem: "a" } });
		expect(fx.events.some((event) => event.kind === "history")).toBe(false);
	});
});

describe("listings: placement operations publish their consequences", () => {
	it("a move publishes the row's new place and stales the history", () => {
		const fx = makeFixture();
		writeSession(fx.sessionDir, "a", "id-a");
		fx.listings.place({ projectId: "proj", stem: "a" }, "inbox");
		expect(fx.events.map((event) => event.kind)).toEqual(["queue", "history"]);
		const queue = fx.events[0];
		expect(queue?.kind === "queue" ? queue.upsert[0]?.location : undefined).toBe("inbox");
	});

	it("a prune publishes the removal and stales the history", () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		fx.listings.prune([{ projectId: "proj", stem: "a" }]);
		expect(fx.events.map((event) => event.kind)).toEqual(["queue", "history"]);
		const queue = fx.events[0];
		expect(queue?.kind === "queue" ? queue.remove : undefined).toEqual([{ projectId: "proj", stem: "a" }]);
	});
});

describe("listings: mutation consequences", () => {
	it("a rename rebuilds the durable row and stales the history", () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		writeSession(fx.sessionDir, "a", "id-a", "Renamed");
		fx.listings.note({ kind: "renamed", address: { projectId: "proj", stem: "a" } });
		expect(fx.events.map((event) => event.kind)).toEqual(["queue", "history"]);
		const queue = fx.events[0];
		expect(queue?.kind === "queue" ? queue.upsert[0]?.name : undefined).toBe("Renamed");
	});

	it("a close moves the row to dormant and stales nothing", () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		// A running row, so ending the execution is a visible change.
		fx.setLive([liveSession(fx.sessionDir, "a", "id-a", true)]);
		fx.listings.note({ kind: "activity", address: { projectId: "proj", stem: "a" } });
		fx.events.length = 0;

		fx.setLive([]);
		fx.listings.note({ kind: "closed", address: { projectId: "proj", stem: "a" } });
		expect(fx.events.map((event) => event.kind)).toEqual(["queue"]);
		const queue = fx.events[0];
		expect(queue?.kind === "queue" ? queue.upsert[0]?.activity : undefined).toBeUndefined();
	});

	it("a creation stales the history: its admission already published the row", () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		fx.listings.note({ kind: "created", address: { projectId: "proj", stem: "a" } });
		expect(fx.events.map((event) => event.kind)).toEqual(["history"]);
	});
});

describe("listings: admission", () => {
	it("places the Session in Inbox and keeps it when the run is admitted", async () => {
		const fx = makeFixture();
		writeSession(fx.sessionDir, "a", "id-a");
		await fx.listings.admit({ projectId: "proj", stem: "a" }, async () => {});
		expect(fx.listings.locationOf({ projectId: "proj", stem: "a" })).toBe("inbox");
		expect(fx.events.map((event) => event.kind)).toEqual(["queue"]);
	});

	it("restores the placement it replaced when the run refuses", async () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		fx.listings.place({ projectId: "proj", stem: "a" }, "later");
		fx.events.length = 0;

		await expect(
			fx.listings.admit({ projectId: "proj", stem: "a" }, async () => {
				throw new Error("refused");
			}),
		).rejects.toThrow("refused");
		expect(fx.listings.locationOf({ projectId: "proj", stem: "a" })).toBe("later");
		// The promotion and the restore each published the row that existed then.
		expect(fx.events.map((event) => event.kind)).toEqual(["queue", "queue"]);
	});

	it("keeps a user move that landed while the admission was unwinding", async () => {
		const fx = makeFixture();
		placed(fx, "a", "id-a");
		const address = { projectId: "proj", stem: "a" };

		await expect(
			fx.listings.admit(address, async () => {
				fx.listings.place(address, "archive");
				throw new Error("refused");
			}),
		).rejects.toThrow("refused");
		expect(fx.listings.locationOf(address)).toBe("archive");
	});
});
