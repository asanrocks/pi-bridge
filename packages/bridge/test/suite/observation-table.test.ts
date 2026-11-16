// The Worker's observation table: one entry per Document sync, its lazy
// demand, and the release that ends it. These cases pin the ownership the
// extraction exists for — a released observation delivers nothing, a failed
// install pins nothing, and a collected Activation's observations end before
// the table is empty.

import { describe, expect, it } from "vitest";
import type {
	Document,
	InitialSyncFrame,
	Patch,
	PrefixCursor,
	PullRequestItem,
	SessionRef,
} from "../../src/core/index.ts";
import type { ActivationRecord } from "../../src/host/activation-registry.ts";
import { createObservationTable } from "../../src/host/observation-table.ts";
import type { SessionCapability } from "../../src/host/session-runtime/actor.ts";
import type { ConnectionHandle } from "../../src/host/session-runtime/manager.ts";
import type { SessionTarget, WorkerObservationFrame } from "../../src/host/worker-contract.ts";

const REF: SessionRef = { projectId: "proj", sessionId: "s1", stem: "a" };

/** A record whose runtime hands out one scripted capability. The table reads
 * only `ref` (for the terminal frame's address) and `runtime.capability()`, so
 * the rest of the record is the test's stand-in. */
function recordOf(capability: SessionCapability): ActivationRecord {
	const runtime = { capability: () => capability } as unknown as ActivationRecord["runtime"];
	return { id: "rec-1", ref: REF, runtime } as unknown as ActivationRecord;
}

function targetOf(): SessionTarget {
	return {
		...REF,
		cwd: "/work",
		worker: { id: "local-1", incarnation: "inc-1", generation: 1 },
		activation: 1,
	};
}

interface FakeCapability {
	readonly capability: SessionCapability;
	/** The handle the table registered, once it installed one. */
	observer(): ConnectionHandle;
	cursor(): PrefixCursor | null;
	capabilityReleases(): number;
	observationReleases(): number;
	pulls(): number;
	/** Make `observe` refuse: the acquisition path that must pin nothing. */
	failObserve(reason: string): void;
	/** Whether a pulled value reports as live (still streaming). */
	setLive(live: boolean): void;
}

function fakeCapability(): FakeCapability {
	let observer: ConnectionHandle | null = null;
	let seenCursor: PrefixCursor | null = null;
	let capabilityReleases = 0;
	let observationReleases = 0;
	let pulls = 0;
	let observeError: string | null = null;
	let live = true;

	const capability: SessionCapability = {
		ref: REF,
		observe(registered: ConnectionHandle, cursor: PrefixCursor | null) {
			if (observeError !== null) throw new Error(observeError);
			observer = registered;
			seenCursor = cursor;
			return {
				ref: REF,
				release: async () => {
					observationReleases++;
					observer = null;
				},
			};
		},
		pull: async (requests: readonly PullRequestItem[]) => {
			pulls++;
			return requests.map((request: PullRequestItem) => ({ ...request, value: "streamed", live }));
		},
		release: async () => {
			capabilityReleases++;
		},
	} as unknown as SessionCapability;

	return {
		capability,
		observer: () => {
			if (observer === null) throw new Error("no observation installed");
			return observer;
		},
		cursor: () => seenCursor,
		capabilityReleases: () => capabilityReleases,
		observationReleases: () => observationReleases,
		pulls: () => pulls,
		failObserve: (reason) => {
			observeError = reason;
		},
		setLive: (next) => {
			live = next;
		},
	};
}

function sinkOf(): { frames: WorkerObservationFrame[]; sink: (frame: WorkerObservationFrame) => void } {
	const frames: WorkerObservationFrame[] = [];
	return { frames, sink: (frame) => frames.push(frame) };
}

function patchOf(path: string): Patch {
	return { ops: [{ op: "replace", path, value: "x" }] };
}

const DOCUMENT = { status: {}, entries: {} } as unknown as Document;

function initialSync(): InitialSyncFrame {
	return { kind: "replace", session: REF, document: DOCUMENT };
}

describe("observation table", () => {
	it("installs one observation and forwards the initial sync", () => {
		const table = createObservationTable();
		const fake = fakeCapability();
		const { frames, sink } = sinkOf();

		const observation = table.install({ record: recordOf(fake.capability), target: targetOf(), sink, cursor: null });

		expect(observation.target.stem).toBe(REF.stem);
		fake.observer().onInitialSync(initialSync());
		expect(frames).toEqual([{ kind: "replace", session: REF, document: DOCUMENT }]);
		expect(table.size()).toBe(1);
	});

	it("withholds a lazy patch until the observation pulled that path", async () => {
		const table = createObservationTable();
		const fake = fakeCapability();
		const { frames, sink } = sinkOf();
		const observation = table.install({ record: recordOf(fake.capability), target: targetOf(), sink, cursor: null });

		fake.observer().onPatch(patchOf("/entries/e1/details"));
		expect(frames).toEqual([]);

		const [value] = await observation.pull([{ entryId: "e1", fieldPath: "/entries/e1/details" }]);
		expect(value.live).toBe(true);
		expect(fake.pulls()).toBe(1);

		fake.observer().onPatch(patchOf("/entries/e1/details"));
		expect(frames).toEqual([{ kind: "patch", ops: patchOf("/entries/e1/details").ops }]);
	});

	it("does not register demand for a value that is no longer live", async () => {
		const table = createObservationTable();
		const fake = fakeCapability();
		fake.setLive(false);
		const { frames, sink } = sinkOf();
		const observation = table.install({ record: recordOf(fake.capability), target: targetOf(), sink, cursor: null });

		await observation.pull([{ entryId: "e1", fieldPath: "/entries/e1/details" }]);
		fake.observer().onPatch(patchOf("/entries/e1/details"));
		expect(frames).toEqual([]);
	});

	it("clears demand on an initial sync: the frame is the full state", async () => {
		const table = createObservationTable();
		const fake = fakeCapability();
		const { frames, sink } = sinkOf();
		const observation = table.install({ record: recordOf(fake.capability), target: targetOf(), sink, cursor: null });

		await observation.pull([{ entryId: "e1", fieldPath: "/entries/e1/details" }]);
		const handle = fake.observer();
		handle.onInitialSync(initialSync());
		expect(frames).toHaveLength(1);

		// A later live patch for the same path is withheld again: the pull
		// belonged to the state the initial sync replaced.
		handle.onPatch(patchOf("/entries/e1/details"));
		expect(frames).toHaveLength(1);
	});

	it("delivers nothing to a released observation and releases once", async () => {
		const table = createObservationTable();
		const fake = fakeCapability();
		const { frames, sink } = sinkOf();
		const observation = table.install({ record: recordOf(fake.capability), target: targetOf(), sink, cursor: null });
		const handle = fake.observer();

		await observation.release();
		expect(table.size()).toBe(0);
		expect(fake.observationReleases()).toBe(1);
		expect(fake.capabilityReleases()).toBe(1);

		// Frames the actor still holds cannot reach a released sink.
		handle.onPatch(patchOf("/entries/e1/content/0/text"));
		expect(frames).toEqual([]);

		// A second release is a no-op: the observation's release is idempotent.
		await observation.release();
		expect(fake.observationReleases()).toBe(1);
		expect(fake.capabilityReleases()).toBe(1);
	});

	it("pins nothing when the acquisition fails", () => {
		const table = createObservationTable();
		const fake = fakeCapability();
		fake.failObserve("actor is closing");
		const { sink } = sinkOf();
		const record = recordOf(fake.capability);

		expect(() => table.install({ record, target: targetOf(), sink, cursor: null })).toThrow("actor is closing");
		// The capability is the Activation's liveness pin: a failed install must
		// release it, or the Activation could never idle out.
		expect(fake.capabilityReleases()).toBe(1);
		expect(table.size()).toBe(0);
	});

	it("ends one record's observations with a terminal frame, leaving siblings alone", () => {
		const table = createObservationTable();
		const ending = fakeCapability();
		const other = fakeCapability();
		const first = sinkOf();
		const second = sinkOf();
		const sibling = sinkOf();
		const record = recordOf(ending.capability);

		table.install({ record, target: targetOf(), sink: first.sink, cursor: null });
		table.install({ record, target: targetOf(), sink: second.sink, cursor: null });
		table.install({
			record: recordOf(other.capability),
			target: { ...targetOf(), sessionId: "s2", stem: "b" },
			sink: sibling.sink,
			cursor: null,
		});

		table.endFor(record);

		for (const { frames } of [first, second]) {
			expect(frames).toEqual([{ kind: "closed", address: { projectId: REF.projectId, stem: REF.stem } }]);
		}
		expect(ending.observationReleases()).toBe(2);
		expect(ending.capabilityReleases()).toBe(2);
		expect(sibling.frames).toEqual([]);
		expect(table.size()).toBe(1);

		table.endAll();
		expect(table.size()).toBe(0);
		expect(other.observationReleases()).toBe(1);
		expect(other.capabilityReleases()).toBe(1);
	});

	it("ends an observation whose pull is still in flight, without resurrecting it", async () => {
		const table = createObservationTable();
		const fake = fakeCapability();
		const { frames, sink } = sinkOf();
		const observation = table.install({ record: recordOf(fake.capability), target: targetOf(), sink, cursor: null });
		const pending = observation.pull([{ entryId: "e1", fieldPath: "/entries/e1/details" }]);

		// Shutdown lands while the read is running: the entry goes, and the read
		// that resolves afterwards adds demand to nothing.
		table.endAll();
		expect(table.size()).toBe(0);
		await pending;
		expect(table.size()).toBe(0);
		expect(frames).toEqual([]);
	});

	it("passes the client's cursor to the observation", () => {
		const table = createObservationTable();
		const fake = fakeCapability();
		const cursor: PrefixCursor = { sessionId: REF.sessionId, entryCount: 2, lastKnownId: "e2" };
		const { sink } = sinkOf();
		table.install({ record: recordOf(fake.capability), target: targetOf(), sink, cursor });
		expect(fake.cursor()).toBe(cursor);
	});
});
