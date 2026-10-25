// ============================================================================
// connectionRegistry — one live Daemon connection per endpoint (ADR 18).
//
// A socket belongs to an endpoint, not to the routed address. This module owns
// the lifecycle of every endpoint connection: its WebSocket, its BridgeClient,
// its push pipeline, and its reconnect schedule. Only the routed connection
// writes the store; a background connection keeps its socket, its Mirror, and
// its retry loop until it is activated again, which re-reads its Projects,
// models, and active snapshot.
//
// One endpoint is routable at this stage: the daemon that served the page. The
// registry exists so the connection layer is already keyed by endpoint, which
// is what the next change (a second endpoint) builds on. It does not yet expose
// switching.
// ============================================================================

import {
	type BridgeClient,
	BridgeClient as BridgeClientClass,
	type BridgeTransport,
	type ListActiveSessionsReply,
} from "../../../../src/core/index.ts";
import { parseRoute } from "../lib/routes.ts";
import { rememberAddress } from "../persist/addressIndex.ts";
import type { ConnectionState } from "../state/store.ts";
import { getStore } from "../state/store.tsx";
import { type ConnectionPipeline, createConnectionPipeline } from "./connectionPipeline.ts";
import { backoff, WsTransport } from "./connectionTransport.ts";
import { hookConsole } from "./devConsole.ts";
import { refreshDirectory, resetDirectory } from "./directory.ts";
import { DEFAULT_ENDPOINT_ID, type Endpoint, endpointSocketUrl, findEndpoint } from "./endpoints.ts";
import { openAliasAddress, openSessionAddress, showLauncherAddress, showProjectAddress } from "./sessionBoot.ts";
import { discardSessionCandidate } from "./sessionCandidate.ts";
import { resetProjectPages } from "./sessionPages.ts";

// After this many failed attempts, state shifts to "unreachable".
const UNREACHABLE_THRESHOLD = 5;
// If the init RPC (getDaemonInfo + listActiveSessions) does not resolve in this
// window, treat it as init_failed rather than hanging in "connecting".
const INIT_TIMEOUT_MS = 8000;

/** Injectable seams. Defaults are the browser's; tests supply fakes so the
 * registry can be exercised without a socket, a URL, or timers. */
export interface ConnectionDeps {
	/** Open the socket for one endpoint. */
	openSocket: (url: string) => WebSocket;
	/** Resolve an endpoint's WebSocket URL. Null means this endpoint is not in
	 * the saved configuration; the manager must not connect elsewhere. */
	socketUrl: (endpointId: string) => string | null;
	/** Build the typed RPC client over a transport. */
	createClient: (transport: BridgeTransport) => BridgeClient;
	/** The route this tab is showing. */
	currentRoute: () => ReturnType<typeof parseRoute>;
	/** Reconnect delay for an attempt (0-based). */
	backoff: (attempt: number) => number;
	/** Endpoint lookup for its URL; tests may omit saved endpoints. */
	findEndpoint: (endpointId: string) => Endpoint | null;
}

interface ManagedConnection {
	endpointId: string;
	ws: WebSocket | null;
	client: BridgeClient | null;
	pipeline: ConnectionPipeline | null;
	reconnect: ReturnType<typeof setTimeout> | null;
	attempt: number;
	/** True once this connection completed initialization at least once, so a
	 * later drop is "reconnecting" rather than a first "connecting". */
	wasConnected: boolean;
	state: ConnectionState;
	initializing: { client: BridgeClient; promise: Promise<boolean> } | null;
	disposed: boolean;
}

export interface ConnectionManager {
	/** Show `endpointId`: commit it to the store, connect it if needed, and
	 * initialize it. */
	activate: (endpointId: string) => Promise<void>;
	/** Show another daemon from the UI: release the routed attachment on the
	 * endpoint being left, land on the launcher, then activate the new one. */
	switchEndpoint: (endpointId: string) => Promise<void>;
	/** Retry the active connection now (manual affordance). */
	retry: () => void;
	/** The active endpoint's client, or null while it has no socket. */
	activeClient: () => BridgeClient | null;
	/** The endpoint this manager last activated. */
	activeEndpointId: () => string;
	/** Close every socket and clear all state (unmount). */
	stop: () => void;
	/** Live endpoint ids, for tests and diagnostics. */
	openEndpointIds: () => string[];
}

const defaultDeps: ConnectionDeps = {
	openSocket: (url) => new WebSocket(url),
	socketUrl: (endpointId) => {
		const endpoint = findEndpoint(endpointId);
		return endpoint === null ? null : endpointSocketUrl(endpoint);
	},
	createClient: (transport) => new BridgeClientClass(transport),
	currentRoute: () => parseRoute(window.location.pathname),
	backoff,
	findEndpoint,
};

export function createConnectionManager(overrides: Partial<ConnectionDeps> = {}): ConnectionManager {
	const deps: ConnectionDeps = { ...defaultDeps, ...overrides };
	const connections = new Map<string, ManagedConnection>();
	let active: string | null = null;

	const publish = (connection: ManagedConnection): void => {
		if (active === connection.endpointId) getStore().getState().setConnectionState(connection.state);
	};

	/** Init finished: this connection is established and its retry counter resets. */
	const markConnected = (connection: ManagedConnection): void => {
		connection.wasConnected = true;
		connection.attempt = 0;
		connection.state = { kind: "connected" };
		publish(connection);
	};

	const ensure = (endpointId: string): ManagedConnection => {
		const existing = connections.get(endpointId);
		if (existing) return existing;
		const created: ManagedConnection = {
			endpointId,
			ws: null,
			client: null,
			pipeline: null,
			reconnect: null,
			attempt: 0,
			wasConnected: false,
			state: { kind: "connecting" },
			initializing: null,
			disposed: false,
		};
		connections.set(endpointId, created);
		return created;
	};

	/**
	 * Initialize the connection that is on screen: read that daemon's Projects,
	 * models, and active snapshot, then resolve the routed address. A background
	 * connection is not initialized; activating it does that, so the store never
	 * holds one daemon's Projects under another's endpoint.
	 */
	const initialize = (connection: ManagedConnection): Promise<boolean> => {
		const client = connection.client;
		if (!client) return Promise.resolve(false);
		if (connection.initializing?.client === client) return connection.initializing.promise;
		const endpointId = connection.endpointId;
		const superseded = (): boolean => connection.disposed || connection.client !== client || active !== endpointId;

		const initialization = { client, promise: Promise.resolve(false) };
		connection.initializing = initialization;
		initialization.promise = (async () => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const timeout = new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("daemon did not respond")), INIT_TIMEOUT_MS);
				});
				// The directory read is the shared one (directory.ts): a change that
				// lands while initialization is still running is reconciled by that read
				// instead of being dropped here, and the Projects used below are read
				// back from the store so a newer read's answer wins.
				const [directoryReply, activeReply] = await Promise.race([
					Promise.all([refreshDirectory(endpointId, client), client.listActiveSessions()]),
					timeout,
				]);
				// Stale-connection guard: a superseded connection must not write the
				// store.
				if (superseded()) return false;

				const store = getStore();
				// Development mode is a serving concern of the daemon that answered.
				if (directoryReply?.devMode) {
					store.getState().setDevMode(true);
					hookConsole(client);
				}

				// Active/streaming snapshot of this daemon.
				const activeSessions = (activeReply as unknown as ListActiveSessionsReply).sessions ?? [];
				for (const row of activeSessions) rememberAddress(endpointId, row.projectId, row.stem, row.sessionId);
				store.getState().setActiveSessions(endpointId, activeSessions);

				// Sidebar folder pages are connection-scoped: a reconnect may be
				// talking to a restarted daemon, so drop them — and the reads still in
				// flight, which would otherwise repopulate them with the old daemon's
				// rows.
				resetProjectPages(endpointId);

				// Route-driven open (ADR 11). The URL is read at boot and on every
				// reconnect; it is not a second live navigation machine. A route for
				// another endpoint belongs to a switch that has not happened yet.
				const route = deps.currentRoute();
				if (route.kind !== "launcher" && route.endpointId !== endpointId) {
					markConnected(connection);
					return true;
				}
				const projects = store.getState().backends[endpointId]?.projects ?? [];
				if (route.kind === "session") {
					const known = projects.some((project) => project.id === route.projectId);
					if (!known) {
						showLauncherAddress();
					} else {
						await openSessionAddress(client, route.projectId, route.stem, superseded, { endpointId });
					}
				} else if (route.kind === "alias") {
					// ADR 13: resolve the alias once per boot/reconnect. The URL keeps the
					// alias form while the store holds the resolved address.
					const outcome = await openAliasAddress(endpointId, client, "latest");
					if (superseded()) return false;
					if (!outcome) showLauncherAddress();
				} else if (route.kind === "project") {
					const known = projects.some((project) => project.id === route.projectId);
					if (!known) showLauncherAddress();
					else showProjectAddress(endpointId, route.projectId);
				} else {
					showLauncherAddress();
				}

				if (superseded()) return false;

				// Success: mark connected and reset the retry counter.
				markConnected(connection);
				return true;
			} catch (err) {
				if (superseded()) return false;
				const message = err instanceof Error ? err.message : String(err);
				connection.state = { kind: "init_failed", error: message };
				publish(connection);
				return false;
			} finally {
				if (timer) clearTimeout(timer);
				if (connection.initializing === initialization) connection.initializing = null;
			}
		})();
		return initialization.promise;
	};

	/** Open the endpoint's socket. A connection never waits for the routed
	 * endpoint; each retries on its own schedule. */
	const ensureConnected = (connection: ManagedConnection): void => {
		if (connection.disposed || connection.ws || connection.reconnect) return;
		const url = deps.socketUrl(connection.endpointId);
		if (url === null) {
			// A named endpoint that is not configured has no destination. Connecting
			// to the page's daemon instead would silently retarget every scoped key,
			// so this is a terminal state until the configuration exists or the user
			// retries after adding it.
			connection.state = { kind: "init_failed", error: `Unknown daemon endpoint: ${connection.endpointId}` };
			publish(connection);
			return;
		}
		let ws: WebSocket;
		try {
			ws = deps.openSocket(url);
		} catch {
			// A URL that cannot even be opened is a failed attempt, not a crash:
			// schedule the next try like any other drop.
			connection.state = { kind: "unreachable", attempt: Math.max(1, connection.attempt) };
			publish(connection);
			scheduleReconnect(connection);
			return;
		}
		connection.ws = ws;

		ws.onopen = () => {
			if (connection.disposed || connection.ws !== ws) {
				ws.close();
				return;
			}
			const transport = new WsTransport(ws);
			const client = deps.createClient(transport);
			connection.client = client;
			connection.pipeline = createConnectionPipeline(
				client,
				connection.endpointId,
				() => active === connection.endpointId,
			);
			client.onPush = connection.pipeline.onPush;
			// Don't mark connected until the init RPC resolves — the WS being
			// open is necessary, not sufficient.
			if (active === connection.endpointId) void initialize(connection);
		};

		ws.onclose = () => {
			if (connection.ws !== ws) return;
			// This socket's pipeline dies with it; a later socket gets a fresh one.
			connection.pipeline?.cleanup();
			connection.pipeline = null;
			connection.client?.disconnect();
			connection.client = null;
			connection.ws = null;
			resetDirectory(connection.endpointId);
			if (connection.disposed) return;
			connection.attempt += 1;
			connection.state =
				connection.attempt >= UNREACHABLE_THRESHOLD
					? { kind: "unreachable", attempt: connection.attempt }
					: connection.wasConnected
						? { kind: "reconnecting", attempt: connection.attempt }
						: { kind: "connecting" };
			publish(connection);
			scheduleReconnect(connection);
		};

		ws.onerror = () => {
			// onclose is the reliable signal; nothing to do here but guard.
			if (connection.disposed || connection.ws !== ws) return;
		};
	};

	const scheduleReconnect = (connection: ManagedConnection): void => {
		if (connection.disposed || connection.reconnect) return;
		connection.reconnect = setTimeout(
			() => {
				connection.reconnect = null;
				ensureConnected(connection);
			},
			deps.backoff(Math.max(0, connection.attempt - 1)),
		);
	};

	/** Close one connection and forget it: its socket, timers, and pipeline. */
	const closeConnection = (connection: ManagedConnection): void => {
		connection.disposed = true;
		if (connection.reconnect) clearTimeout(connection.reconnect);
		connection.reconnect = null;
		connection.pipeline?.cleanup();
		connection.pipeline = null;
		connection.client?.disconnect();
		connection.client = null;
		connection.ws?.close();
		connection.ws = null;
		// The record belongs to the connection that produced it: forgetting the
		// endpoint drops its Projects, pages, and catalogue with it.
		getStore().getState().dropBackend(connection.endpointId);
		connections.delete(connection.endpointId);
	};

	const activate = async (endpointId: string): Promise<void> => {
		if (active === endpointId) return;
		active = endpointId;
		// The endpoint scopes every Project-scoped key; commit it before anything
		// reads or writes one. Its own reply repaints the rest.
		getStore()
			.getState()
			.setCurrentEndpoint(endpointId === DEFAULT_ENDPOINT_ID ? null : endpointId);
		const connection = ensure(endpointId);
		publish(connection);
		ensureConnected(connection);
		if (connection.client) await initialize(connection);
	};

	/** Show another daemon: the leaving endpoint's attachment ends, the tab lands
	 * on the endpoint-agnostic launcher, and the new endpoint initializes (which
	 * re-resolves the route it now owns). */
	const switchEndpoint = async (endpointId: string): Promise<void> => {
		if (endpointId === active) return;
		const leaving = active;
		if (leaving !== null) {
			// The server releases what the attachment held; a failure is not worth
			// blocking the switch on (the socket close releases it too).
			await (connections.get(leaving)?.client?.detach() ?? Promise.resolve()).catch(() => undefined);
			discardSessionCandidate(leaving);
		}
		showLauncherAddress();
		await activate(endpointId);
	};

	const retry = (): void => {
		if (active === null) return;
		const connection = connections.get(active);
		if (!connection || connection.disposed) return;
		if (connection.client && connection.ws?.readyState === WebSocket.OPEN) {
			void initialize(connection);
			return;
		}
		if (connection.reconnect) {
			clearTimeout(connection.reconnect);
			connection.reconnect = null;
		}
		connection.attempt = 0;
		connection.state = { kind: "connecting" };
		publish(connection);
		ensureConnected(connection);
	};

	const stop = (): void => {
		for (const connection of [...connections.values()]) closeConnection(connection);
		active = null;
	};

	return {
		activate,
		switchEndpoint,
		retry,
		activeClient: () => (active === null ? null : (connections.get(active)?.client ?? null)),
		activeEndpointId: () => active ?? DEFAULT_ENDPOINT_ID,
		stop,
		openEndpointIds: () => [...connections.keys()],
	};
}

// ---------------------------------------------------------------------------
// The app's manager (one per tab). Tests build their own.
// ---------------------------------------------------------------------------

let manager: ConnectionManager | null = null;

export function getConnectionManager(): ConnectionManager {
	manager ??= createConnectionManager();
	return manager;
}

/** The active endpoint's client — what `useRpc` and the pull loop address. */
export function activeClient(): BridgeClient | null {
	return getConnectionManager().activeClient();
}
