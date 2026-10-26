// Observation lifetime at the Connection (ADR 09 + ADR 18).
//
// A Connection follows any number of Document observations and each one is a
// leased resource: the record is installed before the Worker is asked to open
// it, every emitted frame names the observation, and every terminal path —
// caller release, socket close, a runtime that ended, a superseded re-open —
// releases exactly what that observation holds.
//
// The Daemon verbs are faked here so the observation machinery is exercised
// without a Manager: `open` returns a lease whose readiness and sink the test
// drives.

import { describe, expect, it } from "vitest";
import type { ObservationFrame, SessionRef } from "../../src/core/index.ts";
import { Connection } from "../../src/host/connection.ts";
import type { ObservationLease } from "../../src/host/worker-link.ts";
import { collectFrames, createWsPair, mockDaemonVerbs, waitFor, waitForFrame } from "./conn-helpers.ts";

const ref: SessionRef = { projectId: "proj", sessionId: "s1", stem: "2024-01-01_s1" };

interface FakeLease extends ObservationLease {
	released: number;
	sink: (frame: ObservationFrame) => void;
	settleReady: () => void;
	failReady: (reason: Error) => void;
}

/** A lease the test owns: readiness settles on demand, release is counted. */
function fakeLease(): FakeLease {
	let resolveReady!: (session: SessionRef) => void;
	let rejectReady!: (reason: Error) => void;
	const ready = new Promise<SessionRef>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});
	const lease: FakeLease = {
		ready,
		released: 0,
		sink: () => {},
		settleReady: () => resolveReady(ref),
		failReady: (reason) => rejectReady(reason),
		pull: async () => [],
		release: () => {
			lease.released++;
		},
	};
	// A release during acquisition leaves nobody awaiting readiness.
	void ready.catch(() => {});
	return lease;
}

async function makeConnection(): Promise<{ conn: Connection; frames: unknown[] }> {
	const pair = await createWsPair();
	const conn = new Connection(pair.serverWs, mockDaemonVerbs, null, false);
	return { conn, frames: collectFrames(pair.clientWs) };
}

describe("Connection observations", () => {
	it("stamps the observation id on every frame the Worker emits", async () => {
		const { conn, frames } = await makeConnection();
		const lease = fakeLease();
		const opening = conn.observe({
			authorization: null,
			observation: "obs-7",
			open: (_id, sink) => {
				lease.sink = sink;
				return lease;
			},
		});
		lease.sink({
			kind: "replace",
			session: ref,
			document: { status: status(), entries: {} },
		});
		lease.settleReady();
		await opening;

		const replace = (await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "replace")) as {
			observation?: string;
		};
		expect(replace.observation).toBe("obs-7");
	});

	it("releases the lease a re-used observation id replaces", async () => {
		const { conn } = await makeConnection();
		const first = fakeLease();
		const second = fakeLease();
		const opened: string[] = [];

		const openingA = conn.observe({
			authorization: null,
			observation: "obs-1",
			open: (id) => {
				opened.push(id);
				return first;
			},
		});
		first.settleReady();
		await openingA;

		const openingB = conn.observe({
			authorization: null,
			observation: "obs-1",
			open: (id) => {
				opened.push(id);
				return second;
			},
		});
		second.settleReady();
		await openingB;

		expect(opened).toEqual(["obs-1", "obs-1"]);
		expect(first.released).toBe(1);
	});

	it("preserves a reentrant replacement when the original open throws", async () => {
		const { conn } = await makeConnection();
		const replacement = fakeLease();
		let opened = 0;

		const first = conn.observe({
			authorization: null,
			observation: "obs-1",
			open: () => {
				opened++;
				throw new Error("acquire failed");
			},
		});
		await expect(first).rejects.toThrow("acquire failed");

		const second = conn.observe({
			authorization: null,
			observation: "obs-1",
			open: () => {
				opened++;
				return replacement;
			},
		});
		replacement.settleReady();
		await second;

		expect(opened).toBe(2);
		expect(replacement.released).toBe(0);
	});

	it("keeps a client-named observation when the server assigns its own id", async () => {
		const { conn } = await makeConnection();
		const clientLease = fakeLease();
		const assignedLease = fakeLease();

		const clientNamed = conn.observe({ authorization: null, observation: "obs-1", open: () => clientLease });
		clientLease.settleReady();
		await clientNamed;

		// No id: the server allocates in its own namespace.
		const assigned = conn.observe({ authorization: null, open: () => assignedLease });
		assignedLease.settleReady();
		const result = await assigned;
		expect(result?.observation).toBe("srv-1");

		conn.release("srv-1");
		expect(assignedLease.released).toBe(1);
		// A namespace collision would have released the browser's observation.
		expect(clientLease.released).toBe(0);
	});

	it("releases the lease when a terminal frame precedes the acquisition reply", async () => {
		const { conn, frames } = await makeConnection();
		const lease = fakeLease();
		const opening = conn.observe({
			authorization: null,
			observation: "obs-1",
			open: (_id, sink) => {
				lease.sink = sink;
				return lease;
			},
		});
		lease.sink({ kind: "replace", session: ref, document: { status: status(), entries: {} } });
		lease.sink({ kind: "observation_ended", reason: "Session closed" });
		lease.settleReady();

		const result = await opening;
		expect(result?.session).toEqual(ref);
		// The snapshot and the terminal frame both went out.
		await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "observation_ended");

		// The record was released, not forgotten: re-using the id must not release
		// the lease that the terminal frame already ended.
		const next = fakeLease();
		const again = conn.observe({ authorization: null, observation: "obs-1", open: () => next });
		next.settleReady();
		await again;
		expect(lease.released).toBe(1);
	});

	it("keeps a caller release decisive when it follows a terminal frame", async () => {
		const { conn } = await makeConnection();
		const lease = fakeLease();
		const opening = conn.observe({
			authorization: null,
			observation: "obs-1",
			open: (_id, sink) => {
				lease.sink = sink;
				return lease;
			},
		});
		lease.sink({ kind: "replace", session: ref, document: { status: status(), entries: {} } });
		lease.sink({ kind: "observation_ended", reason: "Session closed" });
		conn.release("obs-1");
		lease.settleReady();

		await expect(opening).rejects.toThrow("released during acquisition");
		expect(lease.released).toBe(1);
	});

	it("releases an observation disposed during its synchronous initial sync", async () => {
		const { conn } = await makeConnection();
		const lease = fakeLease();
		const opening = conn.observe({
			authorization: null,
			observation: "obs-1",
			open: (_id, sink) => {
				lease.sink = sink;
				return lease;
			},
		});
		// Disposal inside initial-sync delivery: the socket closed while the
		// snapshot was going out.
		void conn.dispose();
		lease.settleReady();

		await expect(opening).rejects.toThrow();
		await waitFor(() => lease.released === 1, 2000, "lease release");
	});

	it("waits for an asynchronous lease release before disposal reports closure", async () => {
		const { conn } = await makeConnection();
		let finished = 0;
		const slow: ObservationLease & { release: () => Promise<void> } = {
			ready: Promise.resolve(ref),
			pull: async () => [],
			release: () =>
				new Promise<void>((resolve) =>
					setTimeout(() => {
						finished++;
						resolve();
					}, 10),
				),
		};
		const opening = conn.observe({ authorization: null, observation: "obs-1", open: () => slow });
		await opening;

		await conn.dispose();
		expect(finished).toBe(1);
	});
});

function status() {
	return {
		leafId: null,
		name: "",
		model: { provider: "", modelId: "" },
		thinkingLevel: "off",
		isStreaming: false,
		isCompacting: false,
		contextUsage: null,
		pendingSteer: [],
		inFlightTools: {},
		stats: {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: { total: 0 },
			messages: 0,
		},
	};
}
