// connectionPipeline — the live-patch flush policy. Status ops are urgent:
// they flush the store synchronously, bypassing the coalescing timer.
// Everything else defers to the rAF/1s schedule. Backgrounded tabs suspend
// those timers, so a deferred status write would only land at the resume
// flush — the turn-completion notification (observed at store level by
// useStatusNotifications) depends on seeing the transition at arrival.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeClient, PatchOp, ServerPushMessage } from "../../../../src/core/index.ts";
import { initFromEntries } from "../../../../src/core/index.ts";
import { getEntryCache } from "../persist/entryCache.ts";
import { cacheScope } from "../persist/scope.ts";
import { backendOf, getStore, selectModels, selectPinnedModels, selectProjects } from "../state/store.tsx";
import { type ConnectionPipeline, createConnectionPipeline } from "./connectionPipeline.ts";

// Node test env: the pipeline touches DOM scheduling APIs at creation
// (document.addEventListener) and in scheduleFlush. Stub the minimum
// surface; rAF never fires, so deferred flushes stay pending for the
// assertions below.
const g = globalThis as unknown as {
	document?: unknown;
	requestAnimationFrame?: () => number;
	cancelAnimationFrame?: () => void;
};

function stubDom(): void {
	g.document = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };
	g.requestAnimationFrame = vi.fn(() => 1);
	g.cancelAnimationFrame = vi.fn();
}

// The pipeline publishes the committed Mirror the navigation controller names
// at flush time (the BridgeClient has already applied the frame before onPush
// fires). Document frames for another observation are dropped, so the view
// names the one these tests use.
const OBSERVATION = "obs-1";

function fakeView(
	mirror: { document: ReturnType<typeof initFromEntries> },
	endpointId = "default",
	observation = OBSERVATION,
	authorization: string | null = null,
) {
	return {
		ownsObservation: (_endpointId: string, id: string) => id === observation,
		committedMirror: () => mirror,
		committedObservationRef: () => ({
			endpointId,
			observationId: observation,
			address: { projectId: "proj", stem: "s" },
			session: { projectId: "proj", sessionId: "s", stem: "s" },
			authorization,
		}),
		commitFromFrame: () => true,
		bindingCurrent: () => true,
		currentAddress: () => null,
		releaseEndpoint: () => {},
	};
}

function fakeClient(): {
	client: BridgeClient;
	mirror: { document: ReturnType<typeof initFromEntries> };
} {
	return {
		client: { authorizationOf: () => null } as unknown as BridgeClient,
		mirror: { document: initFromEntries([]) },
	};
}

function patch(ops: PatchOp[]): ServerPushMessage {
	return { kind: "patch", observation: OBSERVATION, ops };
}

describe("connectionPipeline live-patch flush policy", () => {
	let pipeline: ConnectionPipeline | null = null;

	afterEach(() => {
		pipeline?.cleanup();
		pipeline = null;
	});

	it("keeps the status hint when a live patch records its cache delta", async () => {
		stubDom();
		const { client } = fakeClient();
		const doc = initFromEntries([
			{
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
			},
		] as never);
		doc.status.name = "renamed";
		doc.status.model = { provider: "openai", modelId: "gpt-5" };
		doc.status.thinkingLevel = "high";
		const mirror = { document: doc };
		const sessionId = "sid-cache-hint";
		const nav = {
			...fakeView(mirror, "default", OBSERVATION, "inc:2"),
			committedObservationRef: () => ({
				endpointId: "default",
				observationId: OBSERVATION,
				address: { projectId: "proj", stem: "cache-hint" },
				session: { projectId: "proj", sessionId, stem: "cache-hint" },
				authorization: "inc:2",
			}),
		};
		pipeline = createConnectionPipeline(client, "default", () => true, { nav });

		// A status op flushes synchronously, so the delta write is scheduled here.
		pipeline.onPush(patch([{ op: "replace", path: "/status/name", value: "renamed" }]));

		// The write stores the whole paint hint, not just the binding it added: a lone
		// authorization would erase name, model, thinking level, and context usage
		// from the cache every turn, and cache-first boot would paint without them.
		await vi.waitFor(async () => {
			const { hint } = await (await getEntryCache()).loadSession(cacheScope("default", "proj", sessionId));
			expect(hint).toMatchObject({
				name: "renamed",
				model: { provider: "openai", modelId: "gpt-5" },
				thinkingLevel: "high",
				authorization: "inc:2",
			});
		});
		// The records themselves still land: the hint change did not skip the delta.
		const { records } = await (await getEntryCache()).loadSession(cacheScope("default", "proj", sessionId));
		expect(records.map((r) => r.entryId)).toEqual(["e1"]);
	});

	it("flushes a status-op patch synchronously", () => {
		stubDom();
		const { client, mirror } = fakeClient();
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		const next = initFromEntries([]);
		mirror.document = next;

		pipeline.onPush(patch([{ op: "replace", path: "/status/isStreaming", value: false }]));

		// No rAF/timer yield: the store must already hold the new document.
		expect(getStore().getState().document).toBe(next);
		expect(g.requestAnimationFrame).not.toHaveBeenCalled();
	});

	it("flushes a mixed status + append batch synchronously", () => {
		stubDom();
		const { client, mirror } = fakeClient();
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		const next = initFromEntries([]);
		mirror.document = next;

		pipeline.onPush(
			patch([
				{ op: "append", path: "/entries/e1/content/0/text", value: "hi" },
				{ op: "replace", path: "/status/isStreaming", value: false },
			]),
		);

		expect(getStore().getState().document).toBe(next);
	});

	it("defers a non-status patch to the coalescing schedule", () => {
		stubDom();
		const { client, mirror } = fakeClient();
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		const next = initFromEntries([]);
		mirror.document = next;

		pipeline.onPush(patch([{ op: "append", path: "/entries/e1/content/0/text", value: "hi" }]));

		// Scheduled (rAF requested), not applied — the store still holds the
		// previous document until the coalescing flush fires.
		expect(getStore().getState().document).not.toBe(next);
		expect(g.requestAnimationFrame).toHaveBeenCalled();
	});
});

describe("connectionPipeline observation and directory routing", () => {
	let pipeline: ConnectionPipeline | null = null;

	afterEach(() => {
		pipeline?.cleanup();
		pipeline = null;
		getStore().getState().setConnectionState({ kind: "connecting" });
	});

	it("drops a Document frame from a superseded observation", () => {
		stubDom();
		const { client, mirror } = fakeClient();
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		const before = getStore().getState().document;

		// The frame belongs to a Session this tab already left. It must neither
		// repaint the store nor schedule a flush against the new observation.
		pipeline.onPush({
			kind: "patch",
			observation: "obs-old",
			ops: [{ op: "replace", path: "/status/isStreaming", value: true }],
		});

		expect(getStore().getState().document).toBe(before);
		expect(g.requestAnimationFrame).not.toHaveBeenCalled();
	});

	it("does not paint a queued flush from the observation the view left", () => {
		// Coalescing spans time: a live patch scheduled for the animation frame can
		// outlive the navigation that started. If the flush asked "which observation
		// is active", it would paint the candidate that has not established
		// authority yet — and plan its cache write with the previous Session's
		// identity. The flush belongs to the observation that produced it.
		const raf: Array<() => void> = [];
		g.document = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };
		g.requestAnimationFrame = ((callback: () => void) => {
			raf.push(callback);
			return raf.length;
		}) as unknown as () => number;
		g.cancelAnimationFrame = () => {};

		const previous = { document: initFromEntries([]) };
		previous.document.status.name = "A";
		const candidate = { document: initFromEntries([]) };
		candidate.document.status.name = "B";

		let committed = "a";
		const mirrors: Record<string, { document: ReturnType<typeof initFromEntries> }> = { a: previous, b: candidate };
		const view = {
			ownsObservation: () => true,
			committedMirror: () => mirrors[committed] ?? null,
			committedObservationRef: () => ({
				endpointId: "default",
				observationId: committed === "a" ? "obs-a" : "obs-b",
				address: { projectId: "proj", stem: committed },
				session: { projectId: "proj", stem: committed, sessionId: committed },
				authorization: null,
			}),
			commitFromFrame: () => true,
			bindingCurrent: () => true,
			currentAddress: () => null,
			releaseEndpoint: () => {},
		};

		const initial = previous.document;
		getStore().getState().applyReplace(initial);
		pipeline = createConnectionPipeline(
			{ authorizationOf: () => null } as unknown as BridgeClient,
			"default",
			() => true,
			{
				nav: view,
			},
		);

		// A streams: the write is coalesced rather than applied.
		const nextA = initFromEntries([]);
		nextA.status.name = "A2";
		previous.document = nextA;
		pipeline.onPush({
			kind: "patch",
			observation: "obs-a",
			ops: [{ op: "append", path: "/entries/e1/content/0/text", value: "hi" }],
		});
		expect(raf).toHaveLength(1);

		// The tab opens B: a candidate exists, but nothing is committed yet.
		committed = "b";
		raf[0]?.();

		// The queued write is dropped, not redirected into B's uninitialized Mirror.
		expect(getStore().getState().document).toBe(initial);
		expect(getStore().getState().document).not.toBe(candidate.document);

		// Once B is committed its own frames paint normally.
		pipeline.onPush({
			kind: "patch",
			observation: "obs-b",
			ops: [{ op: "replace", path: "/status/name", value: "B" }],
		});
		expect(getStore().getState().document).toBe(candidate.document);
	});

	it("keeps a committed batch when an unrelated observation ends", () => {
		// A terminal says one runtime stopped. Clearing the routed view's queued
		// writes here would leave it stale until some unrelated patch arrived, so
		// only the ended observation's own batch may be dropped.
		const raf: Array<() => void> = [];
		g.document = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };
		g.requestAnimationFrame = ((callback: () => void) => {
			raf.push(callback);
			return raf.length;
		}) as unknown as () => number;
		g.cancelAnimationFrame = vi.fn();

		const { client, mirror } = fakeClient();
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		const next = initFromEntries([]);
		mirror.document = next;

		pipeline.onPush(patch([{ op: "append", path: "/entries/e1/content/0/text", value: "hi" }]));
		expect(raf).toHaveLength(1);

		pipeline.onPush({ kind: "observation_ended", observation: "obs-gone", reason: "Session closed" });
		expect(g.cancelAnimationFrame).not.toHaveBeenCalled();

		raf[0]?.();
		expect(getStore().getState().document).toBe(next);
	});

	it("drops only the ended observation's coalesced batch", () => {
		const raf: Array<() => void> = [];
		g.document = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };
		g.requestAnimationFrame = ((callback: () => void) => {
			raf.push(callback);
			return raf.length;
		}) as unknown as () => number;
		g.cancelAnimationFrame = vi.fn();

		const { client, mirror } = fakeClient();
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		pipeline.onPush(patch([{ op: "append", path: "/entries/e1/content/0/text", value: "hi" }]));

		pipeline.onPush({ kind: "observation_ended", observation: OBSERVATION, reason: "Session closed" });

		// The queued ops belonged to the runtime that just ended; flushing them
		// would publish a Document the Worker no longer updates.
		expect(g.cancelAnimationFrame).toHaveBeenCalled();
	});

	it("refreshes the Project list when another Worker registers", async () => {
		stubDom();
		const mirror = { document: initFromEntries([]) };
		const client = {
			get document() {
				return mirror;
			},
			get observation() {
				return OBSERVATION;
			},
			get address() {
				return null;
			},
			authorizationOf: () => null,
			getDaemonInfo: vi.fn(async () => ({
				ok: true,
				projects: [{ id: "barx", cwd: "/w/barx", defaultModel: null, defaultThinkingLevel: null }],
				models: [],
				pinnedModels: [],
				visibleModels: [],
				thinkingLevels: ["off"],
				devMode: false,
			})),
		} as unknown as BridgeClient;
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		getStore().getState().setConnectionState({ kind: "connected" });
		getStore().getState().setProjects("default", []);

		pipeline.onPush({
			kind: "workers_changed",
			workers: [{ workerId: "w2", generation: 2, authorization: "inc:2", projects: ["barx"] }],
		});

		// A Project launched after the app opened appears without a reload.
		await vi.waitFor(() => {
			expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["barx"]);
		});
	});

	it("paints nothing while its endpoint is not the routed one", () => {
		stubDom();
		const { client, mirror } = fakeClient();
		let routed = false;
		pipeline = createConnectionPipeline(client, "default", () => routed, { nav: fakeView(mirror) });
		const before = getStore().getState().document;

		// A live but background endpoint keeps its socket and Mirrors; the store
		// belongs to the routed daemon, so its frames are dropped here.
		mirror.document = initFromEntries([]);
		pipeline.onPush(patch([{ op: "replace", path: "/status/isStreaming", value: true }]));
		expect(getStore().getState().document).toBe(before);

		routed = true;
		pipeline.onPush(patch([{ op: "replace", path: "/status/isStreaming", value: true }]));
		expect(getStore().getState().document).toBe(mirror.document);
	});

	it("reconciles a directory change that arrives while the connection initializes", async () => {
		// Initialization is not an exemption: a Worker that registers between the
		// connect snapshot and the init reply must not stay invisible until an
		// unrelated change. The read is shared with `directory.ts`, so this push
		// joins or restarts it instead of being dropped (ADR 18).
		stubDom();
		const mirror = { document: initFromEntries([]) };
		const getDaemonInfo = vi.fn(async () => ({
			ok: true,
			projects: [{ id: "late", cwd: "/w/late", defaultModel: null, defaultThinkingLevel: null }],
		}));
		const client = {
			get document() {
				return mirror;
			},
			get observation() {
				return OBSERVATION;
			},
			get address() {
				return null;
			},
			authorizationOf: () => null,
			getDaemonInfo,
		} as unknown as BridgeClient;
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		getStore().getState().setConnectionState({ kind: "connecting" });

		pipeline.onPush({ kind: "workers_changed", workers: [] });

		await vi.waitFor(() => expect(getDaemonInfo).toHaveBeenCalled());
		await vi.waitFor(() => expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["late"]));
	});

	it("re-reads the Project's catalogue when a pinned list arrives", async () => {
		stubDom();
		const mirror = { document: initFromEntries([]) };
		const getDaemonInfo = vi.fn(async () => ({
			ok: true,
			projects: [],
			models: [{ provider: "faux", id: "faux-1", name: "Faux 1", reasoning: false }],
			pinnedModels: [{ provider: "faux", id: "faux-1", name: "Faux 1" }],
			visibleModels: [],
			thinkingLevels: ["off"],
		}));
		const client = {
			get document() {
				return mirror;
			},
			get observation() {
				return OBSERVATION;
			},
			get address() {
				return null;
			},
			authorizationOf: () => null,
			getDaemonInfo,
		} as unknown as BridgeClient;
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		getStore().getState().setConnectionState({ kind: "connected" });
		getStore().getState().setCurrentSession("proj", null);

		// The push names no Project: the view re-reads the serving Worker's list.
		pipeline.onPush({ kind: "pinned_models_changed" });

		await vi.waitFor(() => expect(getDaemonInfo).toHaveBeenCalledWith("proj"));
		expect(selectPinnedModels(getStore().getState()).map((m) => m.id)).toEqual(["faux-1"]);
	});

	it("files a directory reply under the endpoint that answered, even after a switch", async () => {
		stubDom();
		const mirror = { document: initFromEntries([]) };
		let resolveReply!: (reply: unknown) => void;
		const client = {
			get document() {
				return mirror;
			},
			get observation() {
				return OBSERVATION;
			},
			get address() {
				return null;
			},
			authorizationOf: () => null,
			getDaemonInfo: () =>
				new Promise((resolve) => {
					resolveReply = resolve;
				}),
		} as unknown as BridgeClient;
		let routed = true;
		pipeline = createConnectionPipeline(client, "old", () => routed, { nav: fakeView(mirror, "old") });
		getStore().getState().setConnectionState({ kind: "connected" });

		pipeline.onPush({ kind: "workers_changed", workers: [] });
		// The tab switches endpoints while the old daemon's reply is in flight.
		routed = false;
		getStore()
			.getState()
			.setProjects("default", [{ id: "new", cwd: "/w/new", defaultModel: null, defaultThinkingLevel: null }]);
		resolveReply({
			ok: true,
			projects: [{ id: "old", cwd: "/w/old", defaultModel: null, defaultThinkingLevel: null }],
		});
		await new Promise((resolve) => setTimeout(resolve, 0));

		// The reply belongs to the endpoint that answered it: it lands in that
		// endpoint's own record and cannot repaint the routed one (ADR 18).
		expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["new"]);
		expect(backendOf(getStore().getState(), "old").projects.map((p) => p.id)).toEqual(["old"]);
	});

	it("re-reads the directory when a change arrives mid-refresh", async () => {
		stubDom();
		const mirror = { document: initFromEntries([]) };
		const replies: Array<(reply: unknown) => void> = [];
		const getDaemonInfo = vi.fn(
			() =>
				new Promise((resolve) => {
					replies.push(resolve);
				}),
		);
		const client = {
			get document() {
				return mirror;
			},
			get observation() {
				return OBSERVATION;
			},
			get address() {
				return null;
			},
			authorizationOf: () => null,
			getDaemonInfo,
		} as unknown as BridgeClient;
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		getStore().getState().setConnectionState({ kind: "connected" });

		// `barx` registers while the first refresh is still in flight: the change
		// must not be dropped, or it would stay missing until an unrelated event.
		pipeline.onPush({ kind: "workers_changed", workers: [] });
		pipeline.onPush({ kind: "workers_changed", workers: [] });
		expect(getDaemonInfo).toHaveBeenCalledTimes(1);

		replies[0]?.({ ok: true, projects: [] });
		await vi.waitFor(() => expect(getDaemonInfo).toHaveBeenCalledTimes(2));
		replies[1]?.({
			ok: true,
			projects: [{ id: "barx", cwd: "/w/barx", defaultModel: null, defaultThinkingLevel: null }],
		});
		await vi.waitFor(() => expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["barx"]));
	});

	it("keeps the Project on screen's catalogue when another Worker registers", async () => {
		stubDom();
		const mirror = { document: initFromEntries([]) };
		// The daemon answers a Project-scoped read with that Project's Worker
		// catalogue and an unscoped read with the union across Workers.
		const getDaemonInfo = vi.fn(async (projectId?: string) => ({
			ok: true,
			projects: [
				{ id: "foo", cwd: "/w/foo", defaultModel: null, defaultThinkingLevel: null },
				{ id: "barx", cwd: "/w/barx", defaultModel: null, defaultThinkingLevel: null },
			],
			models:
				projectId === "foo"
					? [{ provider: "p", id: "foo-model", name: "foo", reasoning: false }]
					: [
							{ provider: "p", id: "foo-model", name: "foo", reasoning: false },
							{ provider: "p", id: "barx-model", name: "barx", reasoning: false },
						],
			thinkingLevels: ["off"],
			pinnedModels: [],
			visibleModels: [],
		}));
		const client = {
			get document() {
				return mirror;
			},
			get observation() {
				return OBSERVATION;
			},
			get address() {
				return null;
			},
			authorizationOf: () => null,
			getDaemonInfo,
		} as unknown as BridgeClient;
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		getStore().getState().setConnectionState({ kind: "connected" });
		getStore().getState().setCurrentSession("foo", "s");
		getStore()
			.getState()
			.setCatalogue("default", "foo", {
				models: [{ provider: "p", id: "foo-model", name: "foo", reasoning: false }],
				thinkingLevels: [],
				pinnedModels: [],
				visibleModels: [],
			});

		// `barx` registers while `foo` is on screen. Project metadata refreshes,
		// but the picker must keep showing what `foo`'s Worker can run: a model the
		// serving environment cannot execute must not appear.
		pipeline.onPush({
			kind: "workers_changed",
			workers: [{ workerId: "w2", generation: 2, authorization: "inc:2", projects: ["barx"] }],
		});

		await vi.waitFor(() => expect(getDaemonInfo).toHaveBeenCalledWith("foo"));
		await vi.waitFor(() => expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["foo", "barx"]));
		expect(selectModels(getStore().getState()).map((model) => model.id)).toEqual(["foo-model"]);
	});

	it("re-opens an address whose serving registration was replaced", async () => {
		stubDom();
		const mirror = { document: initFromEntries([]) };
		// The observation was opened under `inc:1`; the directory now names `inc:2`
		// for the same Project, which is what a Worker restart looks like.
		const client = {
			get document() {
				return mirror;
			},
			get observation() {
				return OBSERVATION;
			},
			get address() {
				return { projectId: "foo", stem: "s" };
			},
			get bindingCurrent() {
				return false;
			},
			authorizationOf: () => "inc:2",
			getDaemonInfo: vi.fn(async () => ({ ok: true, projects: [] })),
		} as unknown as BridgeClient;
		const reopenAddress = vi.fn(async () => {});
		pipeline = createConnectionPipeline(client, "default", () => true, {
			reopenAddress,
			nav: {
				...fakeView(mirror),
				currentAddress: () => ({ projectId: "foo", stem: "s" }),
				bindingCurrent: () => false,
			},
		});
		getStore().getState().setConnectionState({ kind: "connected" });

		// The tab's Mirror and command binding belong to a registration that no
		// longer owns the address: it must rebind (and take a full replace) rather
		// than keep commanding a Session it cannot see.
		pipeline.onPush({
			kind: "workers_changed",
			workers: [{ workerId: "w", generation: 2, authorization: "inc:2", projects: ["foo"] }],
		});

		await vi.waitFor(() => expect(reopenAddress).toHaveBeenCalledTimes(1));
	});

	it("refreshes the directory when the Project on screen disappeared", async () => {
		stubDom();
		const mirror = { document: initFromEntries([]) };
		// A Project's scoped read fails once no Worker serves it; the unscoped read
		// still answers with the whole directory and the union catalogue.
		const getDaemonInfo = vi.fn(async (projectId?: string) =>
			projectId === "gone"
				? { ok: false, error: "Unknown project: gone" }
				: {
						ok: true,
						projects: [{ id: "barx", cwd: "/w/barx", defaultModel: null, defaultThinkingLevel: null }],
						models: [
							{ provider: "p", id: "gone-model", name: "gone", reasoning: false },
							{ provider: "p", id: "barx-model", name: "barx", reasoning: false },
						],
						pinnedModels: [],
						visibleModels: [],
						thinkingLevels: ["off"],
					},
		);
		const client = {
			get document() {
				return mirror;
			},
			get observation() {
				return OBSERVATION;
			},
			get address() {
				return { projectId: "gone", stem: "s" };
			},
			get bindingCurrent() {
				return false;
			},
			authorizationOf: () => null,
			getDaemonInfo,
		} as unknown as BridgeClient;
		pipeline = createConnectionPipeline(client, "default", () => true, { nav: fakeView(mirror) });
		getStore().getState().setConnectionState({ kind: "connected" });
		getStore().getState().setCurrentSession("gone", "s");
		getStore()
			.getState()
			.setCatalogue("default", "gone", {
				models: [{ provider: "p", id: "gone-model", name: "gone", reasoning: false }],
				thinkingLevels: [],
				pinnedModels: [],
				visibleModels: [],
			});

		// `gone`'s Worker disconnected and `barx` registered. The scoped read for
		// `gone` can never succeed again, so without the fallback the new Project
		// would stay invisible until the tab navigated away.
		pipeline.onPush({
			kind: "workers_changed",
			workers: [{ workerId: "w2", generation: 2, authorization: "inc:2", projects: ["barx"] }],
		});

		await vi.waitFor(() => expect(getDaemonInfo).toHaveBeenCalledWith("gone"));
		await vi.waitFor(() => expect(getDaemonInfo).toHaveBeenCalledWith());
		await vi.waitFor(() => expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["barx"]));
		// The unscoped fallback carries no catalogue, so the unavailable Project
		// keeps the one its own Worker reported: `selectModels` only reads the
		// catalogue of the Project on screen.
		expect(selectModels(getStore().getState()).map((model) => model.id)).toEqual(["gone-model"]);
	});

	it("keeps the last-known Mirror when the Project becomes unavailable", async () => {
		stubDom();
		const mirror = { document: initFromEntries([]) };
		const client = {
			get document() {
				return mirror;
			},
			get observation() {
				return OBSERVATION;
			},
			get address() {
				return { projectId: "foo", stem: "s" };
			},
			get bindingCurrent() {
				return false;
			},
			// The Project is no longer in the directory at all.
			authorizationOf: () => null,
			getDaemonInfo: vi.fn(async () => ({ ok: true, projects: [] })),
		} as unknown as BridgeClient;
		const reopenAddress = vi.fn(async () => {});
		pipeline = createConnectionPipeline(client, "default", () => true, {
			reopenAddress,
			nav: {
				...fakeView(mirror),
				currentAddress: () => ({ projectId: "foo", stem: "s" }),
				bindingCurrent: () => false,
			},
		});
		getStore().getState().setConnectionState({ kind: "connected" });

		// A Worker that merely disconnected must not discard the transcript: the
		// unavailable Project keeps rendering last-known state until an open.
		pipeline.onPush({ kind: "workers_changed", workers: [] });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reopenAddress).not.toHaveBeenCalled();
	});
});
