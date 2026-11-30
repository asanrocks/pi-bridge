// The queue publication owner's own invariants: the two a daemon-level test
// cannot see cheaply, because they are about what happens while a read is in
// flight. The publication itself (ordering, the interval, the user floor) is
// exercised through a real Daemon in test/suite/worker-routing.test.ts and
// test/suite/session-locations-wiring.test.ts.

import { describe, expect, it } from "vitest";
import type { ServerPushMessage, SessionInfo } from "../../src/core/index.ts";
import { createQueuePublication } from "../../src/host/queue-publication/index.ts";

function row(stem: string, placedAt = "2026-01-01T00:00:00Z"): SessionInfo {
	return {
		projectId: "p",
		sessionId: `id-${stem}`,
		stem,
		location: "inbox",
		timestamp: placedAt,
		placedAt,
	};
}

/** One registration's answer, released by the test. */
function deferredSlice() {
	let release!: (value: { version: number; sessions: SessionInfo[] }) => void;
	const promise = new Promise<{ version: number; sessions: SessionInfo[] }>((resolve) => {
		release = resolve;
	});
	return { source: { listQueue: () => promise }, release };
}

function deltaStems(frames: readonly ServerPushMessage[]): string[] {
	const delta = frames.find((frame) => frame.kind === "queue_changed" && frame.mode === "delta");
	if (delta === undefined || delta.kind !== "queue_changed" || delta.mode !== "delta") return [];
	return delta.upsert.map((entry) => entry.stem);
}

describe("queue publication", () => {
	it("a seed that resolves after a newer delta cannot roll back its slice", async () => {
		const frames: ServerPushMessage[] = [];
		const publication = createQueuePublication({ broadcast: (frame) => frames.push(frame), intervalMs: 60_000 });
		const { source, release } = deferredSlice();

		const seeding = publication.seed(source);
		publication.apply(source, { version: 5, origin: "runtime", upsert: [row("from-delta")], remove: [] });
		release({ version: 2, sessions: [row("from-seed")] });
		await seeding;
		publication.publish();

		expect(deltaStems(frames)).toEqual(["from-delta"]);
		publication.dispose();
	});

	it("a delta at or below the installed version is ignored", () => {
		const frames: ServerPushMessage[] = [];
		const publication = createQueuePublication({ broadcast: (frame) => frames.push(frame), intervalMs: 60_000 });
		const source = { listQueue: () => Promise.resolve({ version: 0, sessions: [] }) };

		publication.apply(source, { version: 5, origin: "runtime", upsert: [row("newer")], remove: [] });
		publication.apply(source, { version: 3, origin: "runtime", upsert: [row("stale")], remove: [] });
		publication.publish();

		expect(deltaStems(frames)).toEqual(["newer"]);
		publication.dispose();
	});

	it("the snapshot is the published queue at the revision that describes it", () => {
		const frames: ServerPushMessage[] = [];
		const publication = createQueuePublication({ broadcast: (frame) => frames.push(frame), intervalMs: 60_000 });
		const source = { listQueue: () => Promise.resolve({ version: 0, sessions: [] }) };

		publication.apply(source, { version: 1, origin: "runtime", upsert: [row("a")], remove: [] });
		publication.publish();
		publication.apply(source, { version: 2, origin: "runtime", upsert: [row("b")], remove: [] });
		publication.publish();

		const snapshots: ServerPushMessage[] = [];
		publication.sendSnapshot((frame) => snapshots.push(frame));
		const snapshot = snapshots[0];
		expect(snapshot?.kind).toBe("queue_changed");
		if (snapshot?.kind !== "queue_changed" || snapshot.mode !== "snapshot") throw new Error("expected a snapshot");
		expect(snapshot.revision).toBe(2);
		expect(snapshot.sessions.map((entry) => entry.stem).sort()).toEqual(["a", "b"]);
		publication.dispose();
	});
});
