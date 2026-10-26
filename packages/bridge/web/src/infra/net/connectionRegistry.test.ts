// connectionRegistry — several Daemon connections live at once (ADR 18).
//
// These run against fake sockets and an injected route, so the assertions are
// about connection ownership, not about WebSocket or React behaviour: switching
// endpoints must not close the socket it leaves, a background endpoint must not
// paint the store, and a drop must stay local to its own endpoint.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, type BridgeTransport, initFromEntries } from "../../../../src/core/index.ts";
import type { Route } from "../lib/routes.ts";
import { getStore, selectedEndpointId, selectProjects } from "../state/store.tsx";
import { type ConnectionManager, createConnectionManager } from "./connectionRegistry.ts";
import * as navigation from "./navigation.ts";

/** One fake socket per endpoint; frames are answered like a minimal daemon. */
class FakeSocket {
	readyState = 0;
	onopen: (() => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	readonly sent: Array<Record<string, unknown>> = [];
	closed = false;

	readonly url: string;

	constructor(url: string) {
		this.url = url;
	}

	send(data: string): void {
		const frame = JSON.parse(data) as Record<string, unknown>;
		this.sent.push(frame);
		this.answer(frame);
	}

	/** A minimal daemon: directory, active snapshot, and an open reply. */
	private answer(frame: Record<string, unknown>): void {
		const id = frame.id as string;
		switch (frame.verb) {
			case "getDaemonInfo":
				this.deliver({
					id,
					ok: true,
					projects: [{ id: this.url, cwd: `/w/${this.url}`, defaultModel: null, defaultThinkingLevel: null }],
					models: [],
					pinnedModels: [],
					visibleModels: [],
					thinkingLevels: ["off"],
					devMode: false,
				});
				break;
			case "listActiveSessions":
				this.deliver({ id, ok: true, sessions: [] });
				break;
			case "release":
				this.deliver({ id, ok: true });
				break;
			default:
				this.deliver({ id, ok: true });
		}
	}

	deliver(frame: Record<string, unknown>): void {
		queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(frame) }));
	}

	open(): void {
		this.readyState = 1;
		this.onopen?.();
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.readyState = 3;
		this.onclose?.();
	}

	verbs(): string[] {
		return this.sent.map((frame) => String(frame.verb));
	}
}

/** Every route the controller wrote, as URL paths. */
const navigations: string[] = [];

describe("connectionRegistry", () => {
	let manager: ConnectionManager | null = null;

	beforeEach(() => {
		// The pipeline touches DOM scheduling APIs at creation. Node has none, so
		// stub the minimum surface (rAF never fires; no flush is scheduled here).
		const g = globalThis as unknown as {
			document?: unknown;
			requestAnimationFrame?: () => number;
			cancelAnimationFrame?: () => void;
			window?: unknown;
		};
		g.document = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };
		g.requestAnimationFrame = () => 1;
		g.cancelAnimationFrame = () => {};
		// The navigation controller publishes routes itself (ADR 18), so the tab
		// needs the DOM history APIs a browser would provide.
		navigations.length = 0;
		g.window = {
			// Start away from the launcher so a launcher write is observable.
			location: { pathname: "/start" },
			history: {
				replaceState: (_state: unknown, _title: string, path: string) => {
					navigations.push(path);
					(g.window as { location: { pathname: string } }).location.pathname = path;
				},
			},
		};
	});

	afterEach(() => {
		manager?.stop();
		manager = null;
		getStore().getState().setConnectionState({ kind: "connecting" });
	});

	function setup(
		route: Route = { kind: "launcher" },
		overrides: Partial<Parameters<typeof createConnectionManager>[0]> = {},
	): {
		manager: ConnectionManager;
		sockets: FakeSocket[];
	} {
		const sockets: FakeSocket[] = [];
		manager = createConnectionManager({
			openSocket: (url) => {
				const socket = new FakeSocket(url);
				sockets.push(socket);
				return socket as unknown as WebSocket;
			},
			socketUrl: (endpointId) => endpointId,
			createClient: (transport: BridgeTransport) => new BridgeClient(transport),
			currentRoute: () => route,
			backoff: () => 60_000,
			findEndpoint: () => null,
			listEndpointIds: () => ["default", "other"],
			...overrides,
		});
		return { manager, sockets };
	}

	async function settle(): Promise<void> {
		for (let i = 0; i < 5; i++) await Promise.resolve();
	}

	it("keeps the previous endpoint's socket open across a switch", async () => {
		const { manager, sockets } = setup();
		await manager.activate("default");
		sockets[0]?.open();
		await settle();
		expect(getStore().getState().connection).toEqual({ kind: "connected" });
		expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["default"]);

		await manager.switchEndpoint("other");
		// The launcher is endpoint-agnostic; the switch lands there.
		expect(navigations.at(-1)).toBe("/");
		const second = sockets[1];
		if (!second) throw new Error("second socket not opened");
		expect(second.url).toBe("other");
		second.open();
		await settle();

		// The first daemon is still connected: switching does not tear it down.
		expect(sockets[0]?.closed).toBe(false);
		expect(getStore().getState().currentEndpointId).toBe("other");
		expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["other"]);
		expect(manager.openEndpointIds()).toEqual(["default", "other"]);
	});

	it("re-activates an existing socket instead of opening another one", async () => {
		const { manager, sockets } = setup();
		await manager.activate("default");
		sockets[0]?.open();
		await settle();
		await manager.switchEndpoint("other");
		sockets[1]?.open();
		await settle();

		await manager.switchEndpoint("default");
		await settle();

		// Two sockets for two endpoints; switching back re-initialized the first
		// one over its live socket.
		expect(sockets).toHaveLength(2);
		expect(sockets[0]?.closed).toBe(false);
		expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["default"]);
		expect(sockets[0]?.verbs().filter((verb) => verb === "getDaemonInfo")).toHaveLength(2);
	});

	it("keeps a background endpoint's frames out of the store", async () => {
		const { manager, sockets } = setup();
		await manager.activate("default");
		sockets[0]?.open();
		await settle();
		await manager.switchEndpoint("other");
		sockets[1]?.open();
		await settle();

		const projects = selectProjects(getStore().getState());
		const document = getStore().getState().document;
		// A background daemon pushing a Document frame or a directory change must
		// not repaint the routed endpoint's state.
		sockets[0]?.deliver({ kind: "replace", observation: "obs-gone", session: {}, document: initFromEntries([]) });
		sockets[0]?.deliver({ kind: "active_sessions_changed", sessions: [] });
		sockets[0]?.deliver({ kind: "workers_changed", workers: [] });
		await settle();

		expect(selectProjects(getStore().getState())).toBe(projects);
		expect(getStore().getState().document).toBe(document);
		// The background push refreshed that endpoint's own record, which is what
		// makes a switch back cheap and keeps the two daemons independent.
		expect(selectedEndpointId(getStore().getState())).toBe("other");
	});

	it("releases the routed observation when an endpoint leaves the screen", async () => {
		const { manager, sockets } = setup({ kind: "launcher" });
		await manager.activate("default");
		sockets[0]?.open();
		await settle();

		// Stand in for a routed observation: openSession registers one and the
		// controller commits it when its initial sync arrives.
		const client = manager.activeClient();
		if (!client) throw new Error("no client");
		const opening = navigation.openSession("default", client, "default", "s");
		const request = sockets[0]?.sent.find((frame) => frame.verb === "openSession");
		if (!request) throw new Error("no open request");
		const session = { projectId: "default", stem: "s", sessionId: "s" };
		sockets[0]?.deliver({
			kind: "replace",
			observation: request.observation,
			session,
			document: initFromEntries([]),
		});
		sockets[0]?.deliver({ id: request.id, ok: true, session });
		await opening;
		await manager.switchEndpoint("other");
		await settle();

		expect(sockets[0]?.closed).toBe(false);
		expect(sockets[0]?.verbs()).toContain("release");
	});

	it("reconciles a registration that lands while initialization is still running", async () => {
		// The init reply describes the directory as it was when the request was
		// made. A Worker that registers afterwards must appear without a reload or
		// an unrelated change, so the shared directory read repeats while changes
		// keep arriving (ADR 18).
		const sent: Array<Record<string, unknown>> = [];
		const transport: BridgeTransport & { onMessage: ((data: string) => void) | null } = {
			onMessage: null,
			send: (data: string) => {
				sent.push(JSON.parse(data) as Record<string, unknown>);
			},
		};
		const client = new BridgeClient(transport);
		const socket = {
			onopen: null as (() => void) | null,
			onclose: null as (() => void) | null,
			close: () => {},
		};
		manager = createConnectionManager({
			openSocket: () => socket as unknown as WebSocket,
			socketUrl: () => "default",
			createClient: () => client,
			currentRoute: () => ({ kind: "launcher" }),
			backoff: () => 60_000,
			findEndpoint: () => null,
			listEndpointIds: () => ["default"],
		});

		const project = (id: string) => ({ id, cwd: `/w/${id}`, defaultModel: null, defaultThinkingLevel: null });
		const infoRequests = () => sent.filter((frame) => frame.verb === "getDaemonInfo");
		const answer = (frame: Record<string, unknown>, payload: Record<string, unknown>) => {
			transport.onMessage?.(JSON.stringify({ id: frame.id, ...payload }));
		};

		await manager.activate("default");
		socket.onopen?.();
		await settle();
		expect(infoRequests()).toHaveLength(1);

		// A Worker registers before the directory reply lands, and that reply
		// describes the directory from before the registration.
		transport.onMessage?.(
			JSON.stringify({
				kind: "workers_changed",
				workers: [{ workerId: "w", generation: 1, authorization: "inc:1", projects: ["old", "new"] }],
			}),
		);
		answer(infoRequests()[0] as Record<string, unknown>, { ok: true, projects: [project("old")] });

		// The change made the read stale: it reconciles before init continues.
		await vi.waitFor(() => expect(infoRequests()).toHaveLength(2));
		answer(infoRequests()[1] as Record<string, unknown>, { ok: true, projects: [project("old"), project("new")] });

		const active = sent.find((frame) => frame.verb === "listActiveSessions");
		answer(active as Record<string, unknown>, { ok: true, sessions: [] });
		await settle();

		expect(getStore().getState().connection).toEqual({ kind: "connected" });
		expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["old", "new"]);
	});

	it("converges when several changes land during one directory read", async () => {
		const sent: Array<Record<string, unknown>> = [];
		const transport: BridgeTransport & { onMessage: ((data: string) => void) | null } = {
			onMessage: null,
			send: (data: string) => {
				sent.push(JSON.parse(data) as Record<string, unknown>);
			},
		};
		const client = new BridgeClient(transport);
		const socket = {
			onopen: null as (() => void) | null,
			onclose: null as (() => void) | null,
			close: () => {},
		};
		manager = createConnectionManager({
			openSocket: () => socket as unknown as WebSocket,
			socketUrl: () => "default",
			createClient: () => client,
			currentRoute: () => ({ kind: "launcher" }),
			backoff: () => 60_000,
			findEndpoint: () => null,
			listEndpointIds: () => ["default"],
		});

		await manager.activate("default");
		socket.onopen?.();
		await settle();
		const first = sent.find((frame) => frame.verb === "getDaemonInfo");
		if (!first) throw new Error("no directory read");

		// Three registrations during one read: the last state must win.
		for (const name of ["one", "two", "three"]) {
			transport.onMessage?.(
				JSON.stringify({
					kind: "workers_changed",
					workers: [{ workerId: name, generation: 1, authorization: `inc:${name}`, projects: [name] }],
				}),
			);
		}
		transport.onMessage?.(JSON.stringify({ id: first.id, ok: true, projects: [] }));

		await vi.waitFor(() => expect(sent.filter((frame) => frame.verb === "getDaemonInfo").length).toBeGreaterThan(1));
		const second = sent.filter((frame) => frame.verb === "getDaemonInfo").at(-1);
		transport.onMessage?.(
			JSON.stringify({
				id: second?.id,
				ok: true,
				projects: [{ id: "three", cwd: "/w/three", defaultModel: null, defaultThinkingLevel: null }],
			}),
		);
		const active = sent.find((frame) => frame.verb === "listActiveSessions");
		transport.onMessage?.(JSON.stringify({ id: active?.id, ok: true, sessions: [] }));
		await settle();

		expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["three"]);
	});

	it("keeps endpoints independent when one drops", async () => {
		const { manager, sockets } = setup();
		await manager.activate("default");
		sockets[0]?.open();
		await settle();
		await manager.switchEndpoint("other");
		sockets[1]?.open();
		await settle();

		sockets[1]?.close();
		await settle();

		// The routed endpoint reports the drop; the other connection is untouched.
		expect(getStore().getState().connection.kind).toBe("reconnecting");
		expect(sockets[0]?.closed).toBe(false);

		// Switching back to the healthy daemon needs no new socket.
		await manager.switchEndpoint("default");
		await settle();
		expect(sockets).toHaveLength(2);
		expect(getStore().getState().connection).toEqual({ kind: "connected" });
	});

	it("closes the socket of an endpoint removed from the saved list", async () => {
		let saved = ["default", "other"];
		const { manager, sockets } = setup({ kind: "launcher" }, { listEndpointIds: () => saved });
		await manager.activate("default");
		sockets[0]?.open();
		await settle();
		await manager.switchEndpoint("other");
		sockets[1]?.open();
		await settle();
		expect(sockets[1]?.closed).toBe(false);

		// The daemon is forgotten while its connection is still live: the next
		// activation prunes the socket and its retry loop instead of keeping a
		// configuration that no longer exists.
		saved = ["default"];
		await manager.switchEndpoint("default");
		await settle();

		expect(sockets[1]?.closed).toBe(true);
		expect(sockets[0]?.closed).toBe(false);
		expect(manager.openEndpointIds()).toEqual(["default"]);
	});

	it("does not connect an unknown endpoint to the page's daemon", async () => {
		// A route names a saved daemon by id. If that configuration is missing,
		// falling back to the page origin would serve another daemon's Project
		// under the missing endpoint's scope. The endpoint must stay unresolved
		// until its configuration exists.
		const opened: string[] = [];
		manager = createConnectionManager({
			openSocket: (url) => {
				opened.push(url);
				throw new Error("must not open a socket");
			},
			socketUrl: (endpointId) => (endpointId === "default" ? "default" : null),
			currentRoute: () => ({ kind: "launcher" }),
			backoff: () => 60_000,
			findEndpoint: () => null,
			listEndpointIds: () => ["default", "missing"],
		});

		await manager.activate("missing");

		expect(opened).toEqual([]);
		expect(getStore().getState().connection).toEqual({
			kind: "init_failed",
			error: "Unknown daemon endpoint: missing",
		});
	});

	it("does not strand a connection whose route names another endpoint", async () => {
		// The route is not this connection's to satisfy — it belongs to a switch
		// that has not happened — but the daemon answered and the store holds
		// its directory. The mismatch branch must leave a terminal state, not
		// sit in "connecting" with no retry scheduled and no close coming.
		const { manager, sockets } = setup({ kind: "session", endpointId: "other", projectId: "p", stem: "s" });
		await manager.activate("default");
		sockets[0]?.open();
		await settle();

		expect(getStore().getState().connection).toEqual({ kind: "connected" });
		expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["default"]);
	});

	it("closes every socket on stop", async () => {
		const { manager, sockets } = setup();
		await manager.activate("default");
		sockets[0]?.open();
		await settle();
		await manager.switchEndpoint("other");
		sockets[1]?.open();
		await settle();

		manager.stop();
		expect(sockets.every((socket) => socket.closed)).toBe(true);
		expect(manager.openEndpointIds()).toEqual([]);
		expect(manager.activeClient()).toBeNull();
	});
});
