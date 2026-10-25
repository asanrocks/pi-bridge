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
import { getStore } from "../state/store.tsx";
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
) {
	return {
		ownsObservation: (_endpointId: string, id: string) => id === observation,
		committedMirror: () => mirror,
		committedObservationRef: () => ({
			endpointId,
			observationId: observation,
			address: { projectId: "proj", stem: "s" },
			session: { projectId: "proj", sessionId: "s", stem: "s" },
		}),
		commitFromFrame: () => true,
		releaseEndpoint: () => {},
	};
}

function fakeClient(): {
	client: BridgeClient;
	mirror: { document: ReturnType<typeof initFromEntries> };
} {
	return {
		client: {} as unknown as BridgeClient,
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
			...fakeView(mirror),
			committedObservationRef: () => ({
				endpointId: "default",
				observationId: OBSERVATION,
				address: { projectId: "proj", stem: "cache-hint" },
				session: { projectId: "proj", sessionId, stem: "cache-hint" },
			}),
		};
		pipeline = createConnectionPipeline(client, "default", () => true, { nav });

		// A status op flushes synchronously, so the delta write is scheduled here.
		pipeline.onPush(patch([{ op: "replace", path: "/status/name", value: "renamed" }]));

		// The write stores the whole paint hint: an empty hint would erase name, model,
		// thinking level, and context usage from the cache every turn, and cache-first
		// boot would paint without them.
		await vi.waitFor(async () => {
			const { hint } = await (await getEntryCache()).loadSession(cacheScope("default", "proj", sessionId));
			expect(hint).toMatchObject({
				name: "renamed",
				model: { provider: "openai", modelId: "gpt-5" },
				thinkingLevel: "high",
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
});
