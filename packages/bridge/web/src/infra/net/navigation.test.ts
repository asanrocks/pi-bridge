// navigation — one owner of browser selection (ADR 18 step 3).
//
// These tests pin the two failure modes that motivated the consolidation:
// a superseded operation must not clear or steal a newer one, and a completion
// from another endpoint must not navigate the endpoint the user switched to.
// They also pin commit-then-release and the registration binding, because the
// controller is the only place that may publish a selection.

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	BridgeClient,
	type BridgeTransport,
	type Document,
	type DocumentMirror,
	initFromEntries,
	type ServerPushMessage,
} from "../../../../src/core/index.ts";
import { parseRoute } from "../lib/routes.ts";
import { lookupSessionId } from "../persist/addressIndex.ts";
import { getStore } from "../state/store.tsx";
import { createConnectionPipeline } from "./connectionPipeline.ts";
import * as navigation from "./navigation.ts";

class MockTransport implements BridgeTransport {
	sent: Array<Record<string, unknown>> = [];
	onMessage: ((data: string) => void) | null = null;

	send(data: string): void {
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}

	/** Answer the request whose id matches, as the server would. */
	answer(predicate: (frame: Record<string, unknown>) => boolean, payload: Record<string, unknown>): void {
		const request = this.sent.find(predicate);
		if (!request) throw new Error("no matching request");
		if (this.onMessage) this.onMessage(JSON.stringify({ id: request.id, ...payload }));
	}

	/** Deliver one Document frame for an observation. */
	push(push: Record<string, unknown>): void {
		if (this.onMessage) this.onMessage(JSON.stringify(push));
	}

	requestsOf(verb: string): Array<Record<string, unknown>> {
		return this.sent.filter((frame) => frame.verb === verb);
	}
}

function connect(
	projects: string[] = ["proj"],
	authorization = "inc:1",
): {
	client: BridgeClient;
	transport: MockTransport;
} {
	const transport = new MockTransport();
	const client = new BridgeClient(transport);
	// The directory a socket receives before anything else.
	transport.push({
		kind: "workers_changed",
		workers: [{ workerId: "w", generation: 1, authorization, projects }],
	});
	return { client, transport };
}

function ref(projectId = "proj", stem = "s1") {
	return { projectId, stem, sessionId: `${projectId}-${stem}` };
}

function empty(): Document {
	return initFromEntries([]);
}

/** Deliver the initial sync a Worker sends for one observation. */
function initialSync(transport: MockTransport, observation: string, session = ref()): void {
	transport.push({ kind: "replace", observation, session, document: empty() });
}

/** The openSession request a transition sent, by address. */
function openRequest(transport: MockTransport, stem: string): Record<string, unknown> {
	const request = transport.requestsOf("openSession").find((frame) => frame.stem === stem);
	if (!request) throw new Error(`no open request for ${stem}`);
	return request;
}

const routes: string[] = [];

beforeEach(() => {
	navigation.resetNavigation();
	routes.length = 0;
	const g = globalThis as unknown as { window: unknown };
	// The controller owns route publication now, so a Project home writes one.
	g.window = {
		location: { pathname: "/" },
		history: {
			replaceState: (_state: unknown, _title: string, path: string) => {
				routes.push(path);
			},
		},
	};
});
describe("navigation", () => {
	it("commits an open only when its initial sync arrives, then releases the previous view", async () => {
		const { client, transport } = connect();
		const first = navigation.openSession("default", client, "proj", "s1");
		const firstRequest = openRequest(transport, "s1");
		initialSync(transport, String(firstRequest.observation));
		transport.answer((frame) => frame.id === firstRequest.id, { ok: true, session: ref() });
		await first;
		const firstObservation = navigation.currentSelection()?.observation;
		expect(firstObservation?.address).toEqual({ projectId: "proj", stem: "s1" });

		const second = navigation.openSession("default", client, "proj", "s2");
		// The previous view keeps its lease until the successor's authority is
		// established: nothing was released yet.
		expect(transport.requestsOf("release")).toHaveLength(0);

		const secondRequest = openRequest(transport, "s2");
		initialSync(transport, String(secondRequest.observation), ref("proj", "s2"));
		transport.answer((frame) => frame.id === secondRequest.id, { ok: true, session: ref("proj", "s2") });
		await second;

		expect(navigation.currentAddress()).toEqual({ projectId: "proj", stem: "s2" });
		const released = transport.requestsOf("release").map((frame) => frame.observation);
		expect(released).toEqual([firstObservation?.id]);
	});

	it("keeps the previous view when an open fails", async () => {
		const { client, transport } = connect();
		const first = navigation.openSession("default", client, "proj", "s1");
		const firstRequest = openRequest(transport, "s1");
		initialSync(transport, String(firstRequest.observation));
		transport.answer((frame) => frame.id === firstRequest.id, { ok: true, session: ref() });
		await first;

		const failing = navigation.openSession("default", client, "proj", "ghost");
		const failingRequest = openRequest(transport, "ghost");
		transport.answer((frame) => frame.id === failingRequest.id, { ok: false, error: "No such session" });
		await expect(failing).resolves.toMatchObject({ outcome: "failed" });

		expect(navigation.currentAddress()).toEqual({ projectId: "proj", stem: "s1" });
		expect(getStore().getState().currentStem).toBe("s1");
		expect(getStore().getState().activeSessionId).toBe("proj-s1");
		expect(navigation.currentTarget().target.stem).toBe("s1");
		expect(routes.at(-1)).toBe("/proj/s1");
		// The failed view released only its own observation.
		expect(transport.requestsOf("release").map((frame) => frame.observation)).toEqual([failingRequest.observation]);
	});

	it("lets a newer open win, and the superseded one releases only itself", async () => {
		const { client, transport } = connect();
		const older = navigation.openSession("default", client, "proj", "s1");
		const olderRequest = openRequest(transport, "s1");

		const newer = navigation.openSession("default", client, "proj", "s2");
		const newerRequest = openRequest(transport, "s2");

		// The newer open establishes authority first and commits.
		initialSync(transport, String(newerRequest.observation), ref("proj", "s2"));
		transport.answer((frame) => frame.id === newerRequest.id, { ok: true, session: ref("proj", "s2") });
		await newer;

		// The older acquisition still finishes: it must not steal the view, and its
		// grant must be freed.
		initialSync(transport, String(olderRequest.observation), ref("proj", "s1"));
		transport.answer((frame) => frame.id === olderRequest.id, { ok: true, session: ref("proj", "s1") });
		await older;

		expect(navigation.currentAddress()).toEqual({ projectId: "proj", stem: "s2" });
		expect(transport.requestsOf("release").map((frame) => frame.observation)).toEqual([olderRequest.observation]);
	});

	it("does not let an older creation clear or replace a newer one", async () => {
		const { client, transport } = connect(["proj", "bar"]);
		const first = navigation.createSession("default", client, "proj", "first");
		// The newer transition starts before the first creation answers.
		const second = navigation.createSession("default", client, "bar", "second");

		const createRequests = transport.requestsOf("newSession");
		expect(createRequests).toHaveLength(2);
		const [firstCreate, secondCreate] = createRequests;

		// The older creation answers while the newer one is still in flight: it
		// must not observe anything and must not clear the newer transition.
		transport.answer((frame) => frame.id === firstCreate?.id, {
			ok: true,
			session: ref("proj", "first"),
		});
		await first;
		expect(transport.requestsOf("openSession")).toHaveLength(0);

		// The newer creation answers and observes its own address.
		transport.answer((frame) => frame.id === secondCreate?.id, {
			ok: true,
			session: ref("bar", "second"),
		});
		await Promise.resolve();
		const observed = transport.requestsOf("openSession");
		expect(observed).toHaveLength(1);
		expect(observed[0]).toMatchObject({ projectId: "bar", stem: "second" });

		initialSync(transport, String(observed[0]?.observation), ref("bar", "second"));
		transport.answer((frame) => frame.id === observed[0]?.id, { ok: true, session: ref("bar", "second") });
		await second;

		expect(navigation.currentAddress()).toEqual({ projectId: "bar", stem: "second" });
	});

	it("does not let a creation from another endpoint navigate the current one", async () => {
		const endpointA = connect(["proj"], "inc:1");
		const endpointB = connect(["proj"], "inc:2");

		// The user starts on A, begins creating a Session, then switches to B.
		const creating = navigation.createSession("a", endpointA.client, "proj", "hello");
		const createRequest = endpointA.transport.requestsOf("newSession")[0];

		navigation.releaseEndpoint("a");
		const onB = navigation.openSession("b", endpointB.client, "proj", "s1");
		const bRequest = openRequest(endpointB.transport, "s1");
		initialSync(endpointB.transport, String(bRequest.observation));
		endpointB.transport.answer((frame) => frame.id === bRequest.id, { ok: true, session: ref() });
		await onB;

		// A's creation finishes: it was superseded by the switch, so it does not
		// observe and cannot publish into B.
		endpointA.transport.answer((frame) => frame.id === createRequest?.id, {
			ok: true,
			session: ref("proj", "allocated"),
		});
		await creating;

		expect(endpointA.transport.requestsOf("openSession")).toHaveLength(0);
		expect(navigation.currentSelection()?.endpointId).toBe("b");
		expect(navigation.currentAddress()).toEqual({ projectId: "proj", stem: "s1" });
	});

	it("does not let a superseded open commit after leaving for the launcher", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");

		// The user leaves while the acquisition is in flight. Its initial sync and
		// reply then arrive: nobody is following this address any more, so it must
		// release its own observation and must not commit.
		navigation.clear();
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;

		expect(navigation.currentSelection()).toBeNull();
		expect(navigation.currentAddress()).toBeNull();
		expect(transport.requestsOf("release").map((frame) => frame.observation)).toEqual([request.observation]);
	});

	it("does not let a superseded open commit after showing a Project home", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");

		navigation.selectProject("default", client);
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;

		// The Project home has no observation, and the open did not take it over.
		expect(navigation.currentSelection()?.observation).toBeNull();
		expect(navigation.currentAddress()).toBeNull();
	});

	it("releases the committed observation when its endpoint leaves the screen", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;
		const observation = navigation.currentSelection()?.observation?.id;

		navigation.releaseEndpoint("default");

		expect(navigation.currentSelection()).toBeNull();
		expect(transport.requestsOf("release").map((frame) => frame.observation)).toEqual([observation]);
	});

	it("reports a replaced registration as a stale binding", async () => {
		const { client, transport } = connect(["proj"], "inc:1");
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;
		expect(navigation.bindingCurrent()).toBe(true);

		// The Worker serving `proj` restarts: a new registration now owns the name.
		transport.push({
			kind: "workers_changed",
			workers: [{ workerId: "w", generation: 2, authorization: "inc:2", projects: ["proj"] }],
		});
		expect(navigation.bindingCurrent()).toBe(false);
		// The view's command target keeps the registration it was composed
		// against, so the server refuses it instead of running elsewhere.
		expect(navigation.currentTarget().target.authorization).toBe("inc:1");
	});

	it.each(["committed", "failed", "superseded"] as const)(
		"defers automatic rebinding until pending navigation is %s",
		async (outcome) => {
			const { client, transport } = connect();
			const first = navigation.openSession("default", client, "proj", "s1");
			const firstRequest = openRequest(transport, "s1");
			initialSync(transport, String(firstRequest.observation));
			transport.answer((frame) => frame.id === firstRequest.id, { ok: true, session: ref() });
			await first;

			const second = navigation.openSession("default", client, "proj", "s2");
			const secondRequest = openRequest(transport, "s2");
			transport.push({
				kind: "workers_changed",
				workers: [{ workerId: "w", generation: 2, authorization: "inc:2", projects: ["proj"] }],
			});
			const reopen = vi.fn(async (address: { projectId: string; stem: string }) => {
				await navigation.openSession("default", client, address.projectId, address.stem, { force: true });
			});
			const rebinding = navigation.rebindCurrent("default", client, reopen);
			expect(reopen).not.toHaveBeenCalled();
			if (outcome === "committed") {
				initialSync(transport, String(secondRequest.observation), ref("proj", "s2"));
				transport.answer((frame) => frame.id === secondRequest.id, { ok: true, session: ref("proj", "s2") });
			} else {
				if (outcome === "superseded") navigation.showLauncher();
				transport.answer((frame) => frame.id === secondRequest.id, { ok: false, error: "open failed" });
			}
			await second;
			if (outcome === "failed") {
				expect(reopen).toHaveBeenCalledOnce();
				const replacement = transport.requestsOf("openSession").at(-1)!;
				expect(replacement.authorization).toBe("inc:2");
				initialSync(transport, String(replacement.observation));
				transport.answer((frame) => frame.id === replacement.id, { ok: true, session: ref() });
			}
			await rebinding;
			expect(navigation.currentAddress()?.stem).toBe(
				outcome === "committed" ? "s2" : outcome === "failed" ? "s1" : undefined,
			);
			expect(reopen).toHaveBeenCalledTimes(outcome === "failed" ? 1 : 0);
		},
	);

	it("composes a close for a history row from the registration that listed it", () => {
		const { client, transport } = connect(["proj"], "inc:1");
		// The sidebar's page was listed by the registration that owned `proj` then.
		getStore().getState().setSessionPage("default", "proj", [], false, null, "inc:1");

		// The Worker serving `proj` is replaced; the page's rows are still on screen.
		transport.push({
			kind: "workers_changed",
			workers: [{ workerId: "w", generation: 2, authorization: "inc:2", projects: ["proj"] }],
		});
		// The row is not the shown Session, so the command names the registration
		// that produced it: the server refuses it instead of closing the new
		// owner's Session of the same name (ADR 18).
		expect(navigation.authorizationFor(client, "proj", "row")).toBe("inc:1");
	});

	it("falls back to the Project's current owner for a row with no listing", () => {
		const { client } = connect(["proj"], "inc:1");
		expect(navigation.authorizationFor(client, "proj", "row")).toBe("inc:1");
	});

	it("commits a re-open of the same address without a new observation", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;
		const observation = navigation.currentSelection()?.observation;

		const reopened = await navigation.openSession("default", client, "proj", "s1");
		expect(reopened.outcome).toBe("committed");
		expect(navigation.currentSelection()?.observation).toBe(observation);
		expect(transport.requestsOf("openSession")).toHaveLength(1);
	});

	it("publishes only the active observation's frames", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		const observation = String(request.observation);
		initialSync(transport, observation);
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;

		const commit = navigation.commitFromFrame("default", observation, ref());
		expect(commit).toBe(true);
		expect(navigation.ownsObservation("default", observation)).toBe(true);
		expect(navigation.ownsObservation("default", "obs-unknown")).toBe(false);
		expect(navigation.ownsObservation("other", observation)).toBe(false);
	});

	it("exposes the committed Mirror to the pipeline", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;

		const push: ServerPushMessage = {
			kind: "patch",
			observation: String(request.observation),
			ops: [{ op: "replace", path: "/status/isStreaming", value: true }],
		};
		transport.push(push as unknown as Record<string, unknown>);
		expect(navigation.committedMirror()?.document.status.isStreaming).toBe(true);
		expect(navigation.committedObservationRef()).toMatchObject({
			endpointId: "default",
			address: { projectId: "proj", stem: "s1" },
			authorization: "inc:1",
		});
	});

	it("shows a Project home without an observation", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;

		navigation.selectProject("default", client);
		expect(navigation.currentAddress()).toBeNull();
		expect(navigation.committedMirror()).toBeNull();
		expect(transport.requestsOf("release")).toHaveLength(1);
	});

	it("does not start an open whose cache preparation was superseded", async () => {
		// The cache read is the first await of a real open. If it ran before the
		// transition existed, the user's next view change could not cancel it and
		// the older open would start afterwards, overriding that newer choice.
		const { client, transport } = connect();
		let finishPrepare!: () => void;
		const preparing = new Promise<void>((resolve) => {
			finishPrepare = resolve;
		});
		const opening = navigation.openSession("default", client, "proj", "s1", {
			prepare: async () => {
				await preparing;
				return {};
			},
		});

		navigation.selectProject("default", client);
		finishPrepare();
		const result = await opening;

		// Nothing was acquired, and the caller is told the open was superseded
		// rather than failed: the user already chose a view, and that choice
		// stands.
		expect(result.outcome).toBe("superseded");
		expect(transport.requestsOf("openSession")).toHaveLength(0);
		expect(navigation.currentSelection()?.observation).toBeNull();
	});

	it("seeds the observation from the prepared cache", async () => {
		const { client, transport } = connect();
		const seed = initFromEntries([]);
		seed.status.name = "cached";
		let seeded: DocumentMirror | undefined;
		const opening = navigation.openSession("default", client, "proj", "s1", {
			prepare: async () => ({
				cursor: { sessionId: "sid", lastKnownId: "e1", entryCount: 1 },
				seed: (mirror) => {
					seeded = mirror;
					mirror.applyReplace(seed);
				},
			}),
		});
		// Preparation is awaited before acquisition, so the request is issued on
		// the next microtask.
		await Promise.resolve();
		await Promise.resolve();
		const request = openRequest(transport, "s1");
		expect(request.cursor).toEqual({ sessionId: "sid", lastKnownId: "e1", entryCount: 1 });
		expect(seeded?.document.status.name).toBe("cached");

		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;
		expect(navigation.currentAddress()).toEqual({ projectId: "proj", stem: "s1" });
		// The seed landed in the Mirror the observation now commits: there is no
		// separate candidate slot to promote (ADR 18).
		expect(navigation.currentSelection()?.observation?.mirror).toBe(seeded);
	});

	it("publishes the address, durable id, route, and address index together", async () => {
		// Committing is the one publication path for a selection: the store
		// address, the durable cache key, the remembered identity, and the route
		// all follow the accepted initial sync, so no writer can publish half of
		// it (ADR 18).
		const storage = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
		});

		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		initialSync(transport, request.observation as string);
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;

		const state = getStore().getState();
		expect(state.currentProjectId).toBe("proj");
		expect(state.currentStem).toBe("s1");
		expect(state.activeSessionId).toBe("proj-s1");
		expect(routes.at(-1)).toBe("/proj/s1");
		expect(lookupSessionId("default", "proj", "s1")).toBe("proj-s1");
		vi.unstubAllGlobals();
	});

	it("keeps the committed address and durable id until the successor commits", async () => {
		const { client, transport } = connect();
		const first = navigation.openSession("default", client, "proj", "s1");
		const firstRequest = openRequest(transport, "s1");
		initialSync(transport, firstRequest.observation as string);
		transport.answer((frame) => frame.id === firstRequest.id, { ok: true, session: ref() });
		await first;

		const second = navigation.openSession("default", client, "proj", "s2");
		const secondRequest = openRequest(transport, "s2");
		expect(getStore().getState().currentStem).toBe("s1");
		expect(getStore().getState().activeSessionId).toBe("proj-s1");
		expect(routes.at(-1)).toBe("/proj/s1");

		initialSync(transport, secondRequest.observation as string, ref("proj", "s2"));
		transport.answer((frame) => frame.id === secondRequest.id, { ok: true, session: ref("proj", "s2") });
		await second;
		expect(getStore().getState().activeSessionId).toBe("proj-s2");
		expect(routes.at(-1)).toBe("/proj/s2");
	});

	it("does not let a superseded open's failure commit over the newer view", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");

		// The user moves to another view while the acquisition is in flight, and the
		// acquisition then fails. The failure belongs to work nobody owns any more,
		// so it must be reported as superseded, never as a failure the caller may
		// act on (which would rewrite the newer view's route).
		navigation.selectProject("default", client);
		transport.answer((frame) => frame.id === request.id, { ok: false, error: "No such session" });

		const result = await opening;
		expect(result.outcome).toBe("superseded");
		expect(navigation.currentSelection()?.observation).toBeNull();
	});

	it("binds an open to the registration captured when it started", async () => {
		// The cache read is an await between "the user chose this address" and the
		// acquisition. A Worker replaced in that window must not be inherited by the
		// transition: the request carries the registration the user selected, and
		// the server refuses a replacement. Following the new owner is a separate
		// navigation (ADR 18).
		const { client, transport } = connect(["proj"], "inc:1");
		let finishPrepare!: () => void;
		const preparing = new Promise<void>((resolve) => {
			finishPrepare = resolve;
		});
		const opening = navigation.openSession("default", client, "proj", "s1", {
			prepare: async () => {
				await preparing;
				return {};
			},
		});

		transport.push({
			kind: "workers_changed",
			workers: [{ workerId: "w", generation: 2, authorization: "inc:2", projects: ["proj"] }],
		});
		finishPrepare();
		// The preparation step and the acquisition settle across a few microtasks.
		for (let i = 0; i < 10; i++) await Promise.resolve();

		const request = openRequest(transport, "s1");
		expect(request.authorization).toBe("inc:1");

		transport.answer((frame) => frame.id === request.id, {
			ok: false,
			error: "Project proj is now served by a different registration; reopen it",
		});
		const result = await opening;
		expect(result.outcome).toBe("failed");
	});

	it("does not start an alias open that a newer view choice superseded", async () => {
		// Discovery for `/@latest` can take a round trip per Project. The user may
		// choose another view meanwhile; that choice must win before any
		// observation is acquired or any route is published (ADR 18).
		const { client, transport } = connect();
		let finish!: (value: { projectId: string; stem: string } | null) => void;
		const resolving = new Promise<{ projectId: string; stem: string } | null>((resolve) => {
			finish = resolve;
		});

		const opening = navigation.openResolvedSession("default", client, () => resolving, { alias: "latest" });
		navigation.selectProject("default", client);
		finish({ projectId: "proj", stem: "s1" });
		const result = await opening;

		expect(result.outcome).toBe("superseded");
		expect(transport.requestsOf("openSession")).toHaveLength(0);
		expect(navigation.currentSelection()?.observation).toBeNull();
	});

	it("opens the alias target inside the transition once discovery resolves", async () => {
		const { client, transport } = connect();
		const opening = navigation.openResolvedSession(
			"default",
			client,
			async () => ({ projectId: "proj", stem: "fresh" }),
			{ alias: "latest" },
		);
		for (let i = 0; i < 10; i++) await Promise.resolve();

		const request = openRequest(transport, "fresh");
		initialSync(transport, String(request.observation), ref("proj", "fresh"));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref("proj", "fresh") });

		await expect(opening).resolves.toMatchObject({ outcome: "committed" });
		expect(navigation.currentAddress()).toEqual({ projectId: "proj", stem: "fresh" });
		// The alias form is kept: the address-bearing frame must not rewrite it.
		expect(routes).toEqual(["/@latest"]);
	});

	it("keeps a remote latest-session selection scoped to its endpoint", async () => {
		const { client, transport } = connect();
		const opening = navigation.openResolvedSession(
			"bar",
			client,
			async () => ({ projectId: "proj", stem: "fresh" }),
			{ alias: "latest" },
		);
		for (let i = 0; i < 10; i++) await Promise.resolve();

		const request = openRequest(transport, "fresh");
		initialSync(transport, String(request.observation), ref("proj", "fresh"));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref("proj", "fresh") });
		await opening;

		// A reload of a remote alias must not resolve against the page's daemon.
		expect(routes).toEqual(["/@bar/@latest"]);
		expect(parseRoute(routes[0] as string)).toEqual({ kind: "alias", alias: "latest", endpointId: "bar" });
	});

	it("keeps an alias view intact when an explicit open fails", async () => {
		const { client, transport } = connect();
		const first = navigation.openResolvedSession("default", client, async () => ({ projectId: "proj", stem: "s1" }), {
			alias: "latest",
		});
		await vi.waitFor(() => expect(transport.requestsOf("openSession")).toHaveLength(1));
		const request = openRequest(transport, "s1");
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await first;

		const failing = navigation.openSession("default", client, "proj", "ghost");
		const failedRequest = openRequest(transport, "ghost");
		transport.answer((frame) => frame.id === failedRequest.id, { ok: false, error: "No such session" });
		await failing;
		expect(getStore().getState().addressViaAlias).toBe(true);
		expect(routes.at(-1)).toBe("/@latest");

		await navigation.openSession("default", client, "proj", "s1");
		expect(getStore().getState().addressViaAlias).toBe(false);
		expect(routes.at(-1)).toBe("/proj/s1");
	});

	it("does not let a close completion navigate a newer view", async () => {
		// The user closes a Session on A, switches to B, and B shows the same
		// Project/stem. A's success reply must not move B's view (ADR 18).
		const a = connect(["proj"], "inc:1");
		const b = connect(["proj"], "inc:2");
		const opening = navigation.openSession("a", a.client, "proj", "s1");
		const request = openRequest(a.transport, "s1");
		initialSync(a.transport, String(request.observation));
		a.transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;
		const shown = navigation.currentSelection()?.observation ?? null;

		navigation.showProject("b", b.client, "proj");
		expect(navigation.currentSelection()?.endpointId).toBe("b");
		const before = getStore().getState().currentProjectId;

		expect(navigation.leaveClosedSession("a", a.client, "proj", "s1", shown)).toBe(false);
		expect(navigation.currentSelection()?.endpointId).toBe("b");
		expect(getStore().getState().currentProjectId).toBe(before);
	});

	it("lands on the Project home when the closed Session is still on screen", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;

		expect(
			navigation.leaveClosedSession(
				"default",
				client,
				"proj",
				"s1",
				navigation.currentSelection()?.observation ?? null,
			),
		).toBe(true);
		expect(navigation.currentAddress()).toBeNull();
		expect(navigation.currentSelection()?.observation).toBeNull();
		// The controller published both the address and the route.
		expect(getStore().getState().currentProjectId).toBe("proj");
		expect(getStore().getState().currentStem).toBeNull();
		expect(routes.at(-1)).toBe("/proj");
	});

	it("does not leave a replacement observation of the address it closed", async () => {
		// A close is composed on one observation, but its reply can land after that
		// runtime ended and the tab re-opened the same address under a fresh
		// observation. The successor was never closed, so it keeps its view.
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;
		const closed = navigation.currentSelection()?.observation ?? null;
		getStore()
			.getState()
			.setProjects("default", [{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null }]);

		// The runtime ended, then the tab re-opened the same address.
		navigation.observationEnded("default", closed?.id ?? "");
		const reopened = navigation.openSession("default", client, "proj", "s1", { force: true });
		const second = transport.requestsOf("openSession").at(-1);
		if (!second) throw new Error("the re-open sent no request");
		expect(second.observation).not.toBe(closed?.id);
		initialSync(transport, String(second.observation));
		transport.answer((frame) => frame.id === second.id, { ok: true, session: ref() });
		await reopened;
		const successor = navigation.currentSelection()?.observation;
		expect(successor).not.toBe(closed);

		expect(navigation.leaveClosedSession("default", client, "proj", "s1", closed)).toBe(false);
		expect(navigation.currentSelection()?.observation).toBe(successor);
		expect(navigation.currentAddress()).toEqual({ projectId: "proj", stem: "s1" });
	});

	it("publishes the launcher through the controller", () => {
		getStore().getState().setCurrentSession("proj", "s1");
		navigation.showLauncher();
		expect(getStore().getState().currentProjectId).toBeNull();
		expect(getStore().getState().currentStem).toBeNull();
		expect(navigation.currentSelection()).toBeNull();
	});

	it("invalidates a committed view when its runtime ends", async () => {
		const { client, transport } = connect();
		const opening = navigation.openSession("default", client, "proj", "s1");
		const request = openRequest(transport, "s1");
		initialSync(transport, String(request.observation));
		transport.answer((frame) => frame.id === request.id, { ok: true, session: ref() });
		await opening;
		getStore()
			.getState()
			.setProjects("default", [{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null }]);

		expect(navigation.observationEnded("default", String(request.observation))).toBe(true);
		expect(navigation.currentAddress()).toBeNull();
		expect(navigation.currentSelection()).toBeNull();
		expect(getStore().getState().currentProjectId).toBe("proj");
		expect(routes.at(-1)).toBe("/proj");
		expect(navigation.observationEnded("default", String(request.observation))).toBe(false);
	});

	it("keeps painting the committed view while a successor acquires", async () => {
		// The previous view stays visible until the successor's initial sync, so
		// its frames must still reach the store. Dropping them freezes the visible
		// transcript, and a failed open would leave it stale indefinitely.
		const g = globalThis as unknown as {
			document?: unknown;
			requestAnimationFrame?: () => number;
			cancelAnimationFrame?: () => void;
		};
		g.document = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };
		g.requestAnimationFrame = () => 1;
		g.cancelAnimationFrame = () => {};

		const { client, transport } = connect();
		const pipeline = createConnectionPipeline(client, "default");
		client.onPush = pipeline.onPush;

		const first = navigation.openSession("default", client, "proj", "s1");
		const firstRequest = openRequest(transport, "s1");
		initialSync(transport, String(firstRequest.observation));
		transport.answer((frame) => frame.id === firstRequest.id, { ok: true, session: ref() });
		await first;

		const second = navigation.openSession("default", client, "proj", "ghost");
		const secondRequest = openRequest(transport, "ghost");

		// The committed Session streams on while the successor is still acquiring.
		transport.push({
			kind: "patch",
			observation: String(firstRequest.observation),
			ops: [{ op: "replace", path: "/status/isStreaming", value: true }],
		});
		expect(getStore().getState().document.status.isStreaming).toBe(true);

		// The successor fails; the committed view is retained with its live state.
		transport.answer((frame) => frame.id === secondRequest.id, { ok: false, error: "No such session" });
		await second;
		pipeline.cleanup();

		expect(navigation.currentAddress()).toEqual({ projectId: "proj", stem: "s1" });
		expect(getStore().getState().document.status.isStreaming).toBe(true);
	});
});
