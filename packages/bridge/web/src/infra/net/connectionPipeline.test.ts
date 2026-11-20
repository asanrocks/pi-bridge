// connectionPipeline — push routing. The pipeline owns no Session content:
// initial syncs, live patches, terminal closes, and routing removal go to the
// Session component, which applies the replica, coalesces live operations,
// publishes the document, and plans cache writes. Listing and daemon frames
// stay here. These tests pin the routing (the pipeline's only job) and the
// non-document handlers; the component's publication policy is tested through
// its own contract in web/src/infra/session/controller.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BridgeClient,
	DaemonInfoChangedMessage,
	PatchOp,
	ProjectInfo,
	ServerPushMessage,
} from "../../../../src/model/index.ts";
import { initFromEntries } from "../../../../src/model/index.ts";
import type { FlushScheduler } from "../session/index.ts";
import { getStore } from "../state/index.ts";
import { type ConnectionPipeline, createConnectionPipeline } from "./connectionPipeline.ts";
import { resetSessionAppForTests, sessionInterruptPublication, sessionObserve, sessionOpen } from "./sessionApp.ts";

/** The Session component seam, as `useConnection` wires it. */
const sessionSink = {
	observe: sessionObserve,
	interruptPublication: sessionInterruptPublication,
};

/** The component's schedule, driven by hand: a live patch is buffered until
 * the test fires the requested frame. */
function manualScheduler(): { scheduler: FlushScheduler; flushFrame(): void } {
	let frame: (() => void) | null = null;
	const scheduler: FlushScheduler = {
		hidden: () => false,
		onVisibilityChange: () => () => {},
		scheduleFrame(flush: () => void) {
			frame = flush;
			return () => {
				frame = null;
			};
		},
	};
	return {
		scheduler,
		flushFrame: () => {
			const f = frame;
			frame = null;
			f?.();
		},
	};
}

/** The client stand-in the wire would be: the mirror already holds the applied
 * frame when onPush fires, and the selection RPCs resolve. */
function fakeClient(): {
	client: BridgeClient;
	mirror: { document: ReturnType<typeof initFromEntries>; revision: number };
} {
	const mirror = { document: initFromEntries([]), revision: 0 };
	const client = {
		mirror,
		openSession: async (projectId: string, stem: string) => ({
			ok: true,
			session: { projectId, sessionId: `id-${stem}`, stem },
			generation: 1,
		}),
	} as unknown as BridgeClient;
	return { client, mirror };
}

function patch(ops: PatchOp[]): ServerPushMessage {
	return { kind: "patch", ops, generation: 1 };
}

describe("connectionPipeline routing", () => {
	let pipeline: ConnectionPipeline | null = null;
	const g = globalThis as unknown as { window?: unknown };

	beforeEach(() => {
		g.window = { location: { pathname: "/" }, history: { replaceState: vi.fn() } };
	});

	afterEach(() => {
		pipeline?.cleanup();
		pipeline = null;
		delete g.window;
	});

	it("forwards an address-bearing replace: the address, the id, the document, and the revision land in one store write", async () => {
		const { client, mirror } = fakeClient();
		resetSessionAppForTests({ wire: () => client });
		pipeline = createConnectionPipeline(client, sessionSink);

		const observed: Array<{ stem: string | null; sessionId: string | null; doc: unknown }> = [];
		const unsubscribe = getStore().subscribe((s) => {
			observed.push({ stem: s.currentStem, sessionId: s.activeSessionId, doc: s.document });
		});
		try {
			const next = initFromEntries([]);
			mirror.document = next;
			mirror.revision += 1;

			// The frame arrives while an open transition for the target is
			// pending — the wire order (the initial sync precedes the reply).
			const opened = sessionOpen({ projectId: "proj", stem: "next" });
			pipeline.onPush({
				kind: "replace",
				generation: 1,
				session: { projectId: "proj", sessionId: "s2", stem: "next" },
				document: next,
			});
			await opened;

			const s = getStore().getState();
			expect(s.currentStem).toBe("next");
			expect(s.activeSessionId).toBe("s2");
			expect(s.document).toBe(next);
			// The optimistic stage may publish the new address while the old
			// document still shows (the id is null until the initial sync), so
			// the untorn-pairing invariant is about the frame's publication:
			// the new document never appears under another address, and the
			// durable id never appears without its document.
			expect(observed.length).toBeGreaterThan(0);
			for (const o of observed) {
				if (o.doc === next) expect(o.stem).toBe("next");
				else expect(o.sessionId).not.toBe("s2");
			}
		} finally {
			unsubscribe();
		}
	});

	it("routes a live patch to the component, which publishes on its schedule", () => {
		const { client, mirror } = fakeClient();
		const sched = manualScheduler();
		resetSessionAppForTests({ wire: () => client, scheduler: sched.scheduler });
		pipeline = createConnectionPipeline(client, sessionSink);
		const before = getStore().getState().document;
		const next = initFromEntries([]);
		mirror.document = next;
		mirror.revision += 1;

		pipeline.onPush(patch([{ op: "append", path: "/entries/e1/content/0/text", value: "hi" }]));
		// Buffered, not published: the component's schedule owns the write.
		expect(getStore().getState().document).toBe(before);
		sched.flushFrame();
		expect(getStore().getState().document).toBe(next);
		expect(getStore().getState().docRevision).toBe(mirror.revision);
	});

	it("cleanup drops the component's pending publication", () => {
		const { client, mirror } = fakeClient();
		const sched = manualScheduler();
		resetSessionAppForTests({ wire: () => client, scheduler: sched.scheduler });
		pipeline = createConnectionPipeline(client, sessionSink);
		const before = getStore().getState().document;
		mirror.document = initFromEntries([]);
		mirror.revision += 1;

		pipeline.onPush(patch([{ op: "append", path: "/entries/e1/content/0/text", value: "hi" }]));
		pipeline.cleanup();
		pipeline = null;
		sched.flushFrame();
		// The buffer belonged to the socket that ended.
		expect(getStore().getState().document).toBe(before);
	});
});

// ---------------------------------------------------------------------------
// session_closed — terminal ownership from the host. The live runtime behind
// an address ended; the server already severed the attachment.
// ---------------------------------------------------------------------------

describe("connectionPipeline session_closed handling", () => {
	const g = globalThis as unknown as { window?: unknown };
	let pipeline: ConnectionPipeline | null = null;
	let replaceState: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		// writeRoute reads window.location and writes history — stub both, as
		// no other test in this file routes.
		replaceState = vi.fn();
		g.window = { location: { pathname: "/proj/stem" }, history: { replaceState } };
		getStore().setState({
			currentProjectId: "proj",
			currentStem: "stem",
			activeSessionId: "s1",
			renderLeafId: null,
		});
	});

	afterEach(() => {
		pipeline?.cleanup();
		pipeline = null;
		delete g.window;
		getStore().setState({ currentProjectId: null, currentStem: null, activeSessionId: null });
	});

	it("lands on the Project home when the closed Session is the rendered one", async () => {
		const { client, mirror } = fakeClient();
		resetSessionAppForTests({ wire: () => client });
		pipeline = createConnectionPipeline(client, sessionSink);
		// Commit the rendered view through a real attach (generation 1), as
		// the wire would: a close may end only the committed observation.
		const opened = sessionOpen({ projectId: "proj", stem: "stem" });
		const committed = initFromEntries([]);
		mirror.document = committed;
		pipeline.onPush({
			kind: "replace",
			session: { projectId: "proj", sessionId: "s1", stem: "stem" },
			document: committed,
			generation: 1,
		});
		await opened;
		expect(getStore().getState().currentStem).toBe("stem");

		pipeline.onPush({ kind: "session_closed", projectId: "proj", stem: "stem", generation: 1 });

		// The document can never progress again: the address, the durable
		// session id, and the route all go, retaining the Project to land on
		// its home (the same boundary a failed open uses).
		const s = getStore().getState();
		expect(s.currentProjectId).toBe("proj");
		expect(s.currentStem).toBeNull();
		expect(s.activeSessionId).toBeNull();
		expect(replaceState).toHaveBeenCalledWith(null, "", "/proj");
	});

	it("ignores a close of some other Session", async () => {
		const { client, mirror } = fakeClient();
		resetSessionAppForTests({ wire: () => client });
		pipeline = createConnectionPipeline(client, sessionSink);
		const opened = sessionOpen({ projectId: "proj", stem: "stem" });
		const committed = initFromEntries([]);
		mirror.document = committed;
		pipeline.onPush({
			kind: "replace",
			session: { projectId: "proj", sessionId: "s1", stem: "stem" },
			document: committed,
			generation: 1,
		});
		await opened;

		pipeline.onPush({ kind: "session_closed", projectId: "proj", stem: "other", generation: 1 });
		pipeline.onPush({ kind: "session_closed", projectId: "other", stem: "stem", generation: 2 });

		const s = getStore().getState();
		expect(s.currentStem).toBe("stem");
		expect(s.activeSessionId).toBe("s1");
		expect(replaceState).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// daemon_info_changed — the daemon's aggregate (registrations, catalogue,
// pinned scope). One absolute frame ordered by its revision; a Project that
// left the aggregate strands no view, because nothing routes it any more.
// ---------------------------------------------------------------------------

function daemonInfo(revision: number, projects: ProjectInfo[]): DaemonInfoChangedMessage {
	return {
		kind: "daemon_info_changed",
		revision,
		build: { version: "1.5.0", commit: "test", date: "2026-01-01" },
		projects,
		models: [],
		pinnedModels: [],
		visibleModels: [],
		thinkingLevels: [],
	};
}

describe("connectionPipeline daemon_info_changed handling", () => {
	const g = globalThis as unknown as { window?: unknown };
	let pipeline: ConnectionPipeline | null = null;
	let replaceState: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		replaceState = vi.fn();
		g.window = { location: { pathname: "/proj/stem" }, history: { replaceState } };
		getStore().setState({
			projects: [{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null }],
			daemonInfoRevision: 0,
			unavailableProjects: [],
			models: [],
			pinnedModels: [],
			visibleModels: [],
			thinkingLevels: [],
			notifications: [],
		});
	});

	afterEach(() => {
		pipeline?.cleanup();
		pipeline = null;
		delete g.window;
		getStore().setState({
			projects: [],
			daemonInfoRevision: 0,
			unavailableProjects: [],
			currentProjectId: null,
			currentStem: null,
			activeSessionId: null,
		});
	});

	/** Commit the rendered session through a real attach, so the component holds
	 * it as the committed view the aggregate change then has to end. */
	async function commitRenderedSession(projectId: string, stem: string): Promise<void> {
		const { client, mirror } = fakeClient();
		resetSessionAppForTests({ wire: () => client });
		pipeline = createConnectionPipeline(client, sessionSink);
		const opened = sessionOpen({ projectId, stem });
		const committed = initFromEntries([]);
		mirror.document = committed;
		pipeline.onPush({
			kind: "replace",
			session: { projectId, sessionId: "s1", stem },
			document: committed,
			generation: 1,
		});
		await opened;
	}

	it("applies the aggregate and lands the stranded view on the launcher", async () => {
		await commitRenderedSession("proj", "stem");
		if (pipeline === null) throw new Error("pipeline missing");

		pipeline.onPush(daemonInfo(1, []));

		// No Worker serves the Project any more: the address, the durable id,
		// and the route all go — the launcher, because the Project home is
		// exactly the address that stopped existing.
		const s = getStore().getState();
		expect(s.projects).toEqual([]);
		expect(s.currentProjectId).toBeNull();
		expect(s.currentStem).toBeNull();
		expect(s.activeSessionId).toBeNull();
		expect(replaceState).toHaveBeenCalledWith(null, "", "/");
	});

	it("keeps the view when the rendered Project survived", async () => {
		await commitRenderedSession("proj", "stem");
		if (pipeline === null) throw new Error("pipeline missing");

		pipeline.onPush(daemonInfo(1, [{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null }]));

		expect(getStore().getState().currentStem).toBe("stem");
		expect(replaceState).not.toHaveBeenCalled();
	});

	it("drops a frame older than the revision it holds", async () => {
		await commitRenderedSession("proj", "stem");
		if (pipeline === null) throw new Error("pipeline missing");
		getStore().setState({ daemonInfoRevision: 2 });

		pipeline.onPush(daemonInfo(1, []));

		// The newer read already landed; a frame that crossed it changes nothing.
		expect(getStore().getState().projects).toHaveLength(1);
		expect(getStore().getState().currentStem).toBe("stem");
		expect(replaceState).not.toHaveBeenCalled();
	});

	it("carries the pinned scope on the same frame", () => {
		const { client } = fakeClient();
		resetSessionAppForTests({ wire: () => client });
		pipeline = createConnectionPipeline(client, sessionSink);
		const pinnedModels = [{ provider: "faux", id: "faux-1", name: "Faux 1" }];

		pipeline.onPush({ ...daemonInfo(1, []), pinnedModels });

		expect(getStore().getState().pinnedModels).toEqual(pinnedModels);
	});

	it("records a withdrawn Worker's Projects and clears them when they are served again", () => {
		const { client } = fakeClient();
		resetSessionAppForTests({ wire: () => client });
		pipeline = createConnectionPipeline(client, sessionSink);

		pipeline.onPush({
			kind: "worker_unavailable",
			projectIds: ["proj"],
			failure: { kind: "unavailable", message: "worker link closed" },
		});

		// The Launcher's row and the view actor's skip-hop both read this; the
		// toast is the ephemeral half of the same news.
		expect(getStore().getState().unavailableProjects).toEqual([
			{ projectId: "proj", failure: { kind: "unavailable", message: "worker link closed" } },
		]);
		expect(
			getStore()
				.getState()
				.notifications.map((toast) => toast.message),
		).toEqual(['Project "proj" is unavailable: worker link closed']);

		// A second withdrawal while the first is still unresolved restates the
		// reason instead of stacking a second row or a second toast.
		pipeline.onPush({
			kind: "worker_unavailable",
			projectIds: ["proj"],
			failure: { kind: "unavailable", message: "worker link lost: heartbeat timeout" },
		});
		expect(getStore().getState().unavailableProjects).toEqual([
			{ projectId: "proj", failure: { kind: "unavailable", message: "worker link lost: heartbeat timeout" } },
		]);
		expect(getStore().getState().notifications).toHaveLength(1);

		pipeline.onPush(daemonInfo(1, [{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null }]));

		// A registration serves the id again: there is no loss left to name.
		expect(getStore().getState().unavailableProjects).toEqual([]);
	});

	it("lands on the launcher when the close follows the loss", async () => {
		await commitRenderedSession("proj", "stem");
		if (pipeline === null) throw new Error("pipeline missing");

		// The wire order the Daemon guarantees: the loss, then the closes.
		pipeline.onPush({
			kind: "worker_unavailable",
			projectIds: ["proj"],
			failure: { kind: "unavailable", message: "worker link lost: heartbeat timeout" },
		});
		pipeline.onPush({ kind: "session_closed", projectId: "proj", stem: "stem", generation: 1 });

		// One hop, not two: the Project home the close would fall back to is
		// exactly the address the aggregate is about to remove.
		const s = getStore().getState();
		expect(s.currentProjectId).toBeNull();
		expect(s.currentStem).toBeNull();
		expect(replaceState).toHaveBeenCalledTimes(1);
		expect(replaceState).toHaveBeenCalledWith(null, "", "/");
	});
});
