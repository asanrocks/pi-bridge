// ============================================================================
// connectionRegistry unit tests — one connection per endpoint (ADR 18).
//
// The socket, the transport, and the RPC client are injected, so these tests
// exercise the lifecycle the registry owns: which endpoint is routed, which
// record its init writes, what a background socket may and may not paint, and
// that a drop schedules only that endpoint's retry.
// ============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeClient } from "../../../../src/core/index.ts";
import { getStore } from "../state/store.tsx";
import { type ConnectionDeps, createConnectionManager } from "./connectionRegistry.ts";
import { DEFAULT_ENDPOINT_ID } from "./endpoints.ts";
import * as navigation from "./navigation.ts";

const project = (id: string) => ({ id, cwd: `/${id}`, defaultModel: null, defaultThinkingLevel: null });

// Node test env: the push pipeline touches DOM scheduling APIs when it is
// created. Stub the minimum surface; no flush is asserted here.
const g = globalThis as unknown as {
	document?: unknown;
	requestAnimationFrame?: () => number;
	cancelAnimationFrame?: () => void;
};
g.document = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };
g.requestAnimationFrame = () => 1;
g.cancelAnimationFrame = () => {};

// `writeRoute` publishes through history.replaceState; the tab's location is the
// test's own business.
const location = { pathname: "/" };
(globalThis as unknown as { window: unknown }).window = {
	location,
	history: {
		replaceState: (_state: unknown, _title: string, path: string) => {
			location.pathname = path;
		},
	},
};

interface FakeSocket {
	onopen: (() => void) | null;
	onclose: (() => void) | null;
	onerror: (() => void) | null;
	readyState: number;
	bufferedAmount: number;
	close: () => void;
	send: (data: string) => void;
	closed: boolean;
}

function fakeSocket(): FakeSocket {
	return {
		onopen: null,
		onclose: null,
		onerror: null,
		readyState: 1,
		bufferedAmount: 0,
		closed: false,
		close() {
			this.closed = true;
			this.readyState = 3;
			this.onclose?.();
		},
		send() {},
	};
}

/** A client stub: the registry needs the init RPCs, observation leases, the
 * push setter, and disconnect. Written structurally — `BridgeClient` has private
 * members, so the stub is cast at the boundary. */
interface FakeClient {
	onPush: ((msg: never) => void) | null;
	disconnected: boolean;
	releaseCalls: number;
	openCalls: string[];
	releaseObservation(observation: unknown): void;
	beginObservation(
		projectId: string,
		stem: string,
		cursor?: unknown,
	): {
		id: string;
		address: { projectId: string; stem: string };
		mirror: { document: unknown };
		session: unknown;
		reply: Promise<{ id: string; ok: boolean; session: { projectId: string; stem: string; sessionId: string } }>;
		released: boolean;
	};
	getDaemonInfo(): Promise<{
		ok: boolean;
		projects: unknown[];
		models: unknown[];
		pinnedModels: unknown[];
		visibleModels: unknown[];
		thinkingLevels: unknown[];
		devMode: boolean;
	}>;
	listActiveSessions(): Promise<{ ok: boolean; sessions: unknown[] }>;
	push(msg: unknown): void;
	disconnect(): void;
}

function fakeClient(projects: string[]): FakeClient {
	const client: FakeClient = {
		onPush: null,
		disconnected: false,
		releaseCalls: 0,
		openCalls: [],
		releaseObservation() {
			client.releaseCalls += 1;
		},
		beginObservation(projectId, stem) {
			const id = `obs-${client.openCalls.length + 1}`;
			client.openCalls.push(stem);
			return {
				id,
				address: { projectId, stem },
				mirror: { document: { status: {}, entries: {} } },
				session: null,
				reply: Promise.resolve({
					id: "open",
					ok: true,
					session: { projectId, stem, sessionId: `sid-${stem}` },
				}),
				released: false,
			};
		},
		async getDaemonInfo() {
			return {
				ok: true,
				projects: projects.map(project),
				models: [],
				pinnedModels: [],
				visibleModels: [],
				thinkingLevels: [],
				devMode: false,
			};
		},
		async listActiveSessions() {
			return { ok: true, sessions: [] };
		},
		push(msg: unknown) {
			client.onPush?.(msg as never);
		},
		disconnect() {
			client.disconnected = true;
		},
	};
	return client;
}

function deps(overrides: Partial<ConnectionDeps> & { sockets?: FakeSocket[]; clients?: FakeClient[] }) {
	const sockets: FakeSocket[] = overrides.sockets ?? [];
	const clients: FakeClient[] = overrides.clients ?? [];
	return {
		sockets,
		clients,
		deps: {
			openSocket: () => {
				const socket = fakeSocket();
				sockets.push(socket);
				return socket as unknown as WebSocket;
			},
			socketUrl: (endpointId: string) => `ws://${endpointId}.test`,
			createClient: () => {
				const client = fakeClient(clients.length === 0 ? ["alpha"] : [`remote-${clients.length}`]);
				clients.push(client);
				return client as unknown as BridgeClient;
			},
			currentRoute: () => ({ kind: "launcher" }) as const,
			backoff: () => 1000,
			findEndpoint: (endpointId: string) => ({
				id: endpointId,
				label: endpointId,
				url: `ws://${endpointId}.test`,
			}),
			listEndpointIds: () => [DEFAULT_ENDPOINT_ID, "remote"],
			...overrides,
		} satisfies ConnectionDeps,
	};
}

beforeEach(() => {
	vi.useFakeTimers();
});

/** Settle the init chain the socket's open triggered (fake timers). */
async function flush(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0);
	await Promise.resolve();
}

afterEach(() => {
	vi.useRealTimers();
	getStore().getState().dropBackend(DEFAULT_ENDPOINT_ID);
	getStore().getState().dropBackend("remote");
	getStore().getState().setCurrentEndpoint(null);
});

describe("connection registry", () => {
	it("opens one socket per endpoint and routes only the active daemon", async () => {
		const { deps: d, sockets, clients } = deps({});
		const manager = createConnectionManager(d);

		const activating = manager.activate(DEFAULT_ENDPOINT_ID);
		sockets[0]?.onopen?.();
		await activating;
		await flush();

		expect(sockets).toHaveLength(1);
		// The init reply lands in the routed endpoint's record.
		expect(
			getStore()
				.getState()
				.backends.default?.projects.map((p) => p.id),
		).toEqual(["alpha"]);
		expect(manager.activeClient()).toBe(clients[0]);

		// A second endpoint gets its own socket and client; the first stays live.
		const switching = manager.activate("remote");
		sockets[1]?.onopen?.();
		await switching;
		await flush();

		expect(sockets).toHaveLength(2);
		expect(manager.openEndpointIds().sort()).toEqual(["default", "remote"]);
		expect(getStore().getState().backends.remote?.projects).toHaveLength(1);
		expect(
			getStore()
				.getState()
				.backends.default?.projects.map((p) => p.id),
		).toEqual(["alpha"]);
		// The routed endpoint is the one the view reads.
		expect(getStore().getState().currentEndpointId).toBe("remote");

		manager.stop();
	});

	it("keeps a background connection from painting the routed view", async () => {
		const { deps: d, sockets, clients } = deps({});
		const manager = createConnectionManager(d);

		const activating = manager.activate(DEFAULT_ENDPOINT_ID);
		sockets[0]?.onopen?.();
		await activating;
		await flush();

		const switching = manager.activate("remote");
		sockets[1]?.onopen?.();
		await switching;
		await flush();

		const document = getStore().getState().document;
		// A replace for the background daemon must not paint, and its registry
		// data must still land in its own record.
		clients[0]?.push({
			kind: "replace",
			session: { projectId: "alpha", stem: "s", sessionId: "sess-alpha" },
			document,
		});
		expect(getStore().getState().document).toBe(document);
		expect(getStore().getState().currentProjectId).toBeNull();

		manager.stop();
	});

	it("schedules a retry for the dropped endpoint only", async () => {
		const { deps: d, sockets } = deps({});
		const manager = createConnectionManager(d);

		const activating = manager.activate(DEFAULT_ENDPOINT_ID);
		sockets[0]?.onopen?.();
		await activating;
		await flush();

		const switching = manager.activate("remote");
		sockets[1]?.onopen?.();
		await switching;
		await flush();

		sockets[1]?.close();
		// The dropped endpoint reports its own state (it had connected once); its
		// peer stays connected.
		expect(getStore().getState().connection.kind).toBe("reconnecting");
		expect(manager.openEndpointIds().sort()).toEqual(["default", "remote"]);

		await vi.advanceTimersByTimeAsync(2000);
		// The retry opened a third socket (only for the dropped endpoint).
		expect(sockets).toHaveLength(3);

		manager.stop();
	});
});

describe("endpoint switching (ADR 18)", () => {
	it("releases the leaving attachment, lands on the launcher, and activates the new daemon", async () => {
		const { deps: d, sockets, clients } = deps({});
		const manager = createConnectionManager(d);

		const activating = manager.activate(DEFAULT_ENDPOINT_ID);
		sockets[0]?.onopen?.();
		await activating;
		await flush();
		// Stand in for a routed observation: the controller commits it when the
		// client reports the open succeeded.
		const active = clients[0];
		if (!active) throw new Error("no client");
		await navigation.openSession(DEFAULT_ENDPOINT_ID, active as never, "alpha", "s");
		expect(getStore().getState().currentStem).toBe("s");

		const switching = manager.switchEndpoint("remote");
		sockets[1]?.onopen?.();
		await switching;
		await flush();

		// The leaving daemon's attachment ended; this tab shows the new endpoint.
		expect(clients[0]?.releaseCalls).toBe(1);
		expect(getStore().getState().currentEndpointId).toBe("remote");
		expect(getStore().getState().currentProjectId).toBeNull();
		expect(getStore().getState().currentStem).toBeNull();

		manager.stop();
	});

	it("does not serve a route that names another endpoint", async () => {
		const {
			deps: d,
			sockets,
			clients,
		} = deps({
			currentRoute: () => ({ kind: "session", endpointId: "remote", projectId: "alpha", stem: "s" }) as const,
		});
		const manager = createConnectionManager(d);

		const activating = manager.activate(DEFAULT_ENDPOINT_ID);
		sockets[0]?.onopen?.();
		await activating;
		await flush();

		// The route belongs to the endpoint that has not been activated yet.
		expect(clients[0]?.openCalls).toEqual([]);
		expect(getStore().getState().connection.kind).toBe("connected");

		manager.stop();
	});
});
