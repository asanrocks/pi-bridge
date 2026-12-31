// ============================================================================
// useConnection — WebSocket lifecycle + the connection state machine:
// connecting → connected | init_failed, and on drop → reconnecting →
// unreachable (after threshold). The URL (architecture.md §2) is the navigation source
// of truth: boot and every reconnect re-resolves `/`, `/<projectId>`, or
// `/<projectId>/<stem>`.
//
// The per-connection work lives in sibling modules:
//   - connectionTransport — WebSocket adapter + reconnect backoff
//   - connectionPipeline  — listing and daemon push ingestion
//   - sessionApp          — the Session component instance, its socket, and the
//                           route-driven boot policy
//   - devConsole          — dev-mode console relay
// ============================================================================

import { useCallback, useEffect, useRef } from "react";
import { BridgeClient } from "../../../../src/model/index.ts";
import { claimBootReload, clearReloadClaim, reloadFromDaemon } from "../lib/appUpgrade.ts";
import { BASE_PATH } from "../lib/basePath.ts";
import { APP_BUILD } from "../lib/buildStamp.ts";
import { parseRoute } from "../lib/routes.ts";
import { type ConnectionState, getStore } from "../state/index.ts";
import { forgetRememberedPassword, readRememberedPassword, rememberPassword, takeAuthPasswordFromUrl } from "./auth.ts";
import { type BuildMismatch, detectBuildMismatch } from "./buildMismatch.ts";
import { createConnectionPipeline } from "./connectionPipeline.ts";
import { backoff, WsTransport } from "./connectionTransport.ts";
import { hookConsole, unhookConsole } from "./devConsole.ts";
import { type ApplyPush, createPushGate, PUSH_GATE_LIMIT } from "./pushGate.ts";
import {
	acquireSessionApp,
	sessionBootRoute,
	sessionInterruptPublication,
	sessionObserve,
	sessionRestoreRoute,
	setSessionClient,
} from "./sessionApp.ts";

// After this many failed reconnect attempts, state shifts to "unreachable".
const UNREACHABLE_THRESHOLD = 5;
// If the init RPC (getDaemonInfo + listQueue) doesn't resolve in this
// window, treat it as init_failed rather than hanging in "connecting".
const INIT_TIMEOUT_MS = 8000;

export function useConnection(): { retry: () => void; submitAuth: (password: string) => void } {
	const clientRef = useRef<BridgeClient | null>(null);
	const wsRef = useRef<WebSocket | null>(null);
	const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const disposedRef = useRef(false);
	const wasConnectedRef = useRef(false);
	// Reconnect attempt counter; 0 while connected. Drives the
	// connecting→unreachable threshold and backoff exponent.
	const attemptRef = useRef(0);
	// True from socket open until the init reply (or its failure) settles. While
	// it is set, an undecodable frame is a candidate symptom of a build the app
	// cannot read, not a verdict: the build check owns the message.
	const initPendingRef = useRef(false);
	const deferredProtocolErrorRef = useRef<string | null>(null);
	// Set when the daemon runs another build than this app. A mismatch is not a
	// connection problem, so the socket closes deliberately and nothing retries.
	const mismatchRef = useRef<BuildMismatch | null>(null);
	// The socket currently awaiting an auth response, and the password submitted
	// for it (remembered only after auth_ok). The magic-URL password is held
	// separately until the first challenge consumes it.
	const authSocketRef = useRef<WebSocket | null>(null);
	const pendingAuthPasswordRef = useRef<string | null>(null);
	const bootstrapAuthRef = useRef<string | null>(null);
	// The connection's push gate: frames are held until the build check decides,
	// then replayed. It lives with the socket that delivered them.
	const gateRef = useRef<ReturnType<typeof createPushGate> | null>(null);
	// The pipeline's ingestion function for the current socket: the gate replays
	// its held frames through it once the build check passes.
	const applyPushRef = useRef<ApplyPush | null>(null);

	/** Surface one undecodable frame and drop the socket, so the reconnect's
	 * initial sync repairs the stream. A repeat is version skew. */
	const failProtocol = useCallback((message: string) => {
		getStore()
			.getState()
			.pushToast(
				"protocol-error",
				`Incompatible message from the daemon (${message}). Reconnecting — if it repeats, reload the page.`,
			);
		wsRef.current?.close();
	}, []);

	const initDaemonInfo = useCallback(
		async (client: BridgeClient) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				// A fresh baseline starts this socket's daemon-info revision domain:
				// the Daemon behind it may have restarted with a lower counter.
				getStore().getState().resetDaemonInfo();
				const timeout = new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("daemon did not respond")), INIT_TIMEOUT_MS);
				});
				const [daemonReply] = await Promise.race([Promise.all([client.getDaemonInfo()]), timeout]);

				// Stale-client guard: a superseded connection must not write into the store.
				if (clientRef.current !== client) return;

				const store = getStore();
				// A refused aggregate is a failed init: the daemon is up but will not
				// describe itself, which no later frame repairs.
				if (!daemonReply.ok) throw new Error(daemonReply.failure?.message ?? "the daemon refused its info");
				const info = daemonReply;

				// Build first: everything below assumes this app's dialect. The daemon
				// serves the app it ships with, so a reload is the fix — unless this
				// document already reloaded into this very build and still disagrees,
				// which means the assets on disk are not the running process's build.
				const mismatch = detectBuildMismatch(info, APP_BUILD);
				if (mismatch !== null) {
					initPendingRef.current = false;
					mismatchRef.current = mismatch;
					gateRef.current?.abandon();
					// Booting: the reader has not seen this page act yet, so the reload is
					// silent — it is the same app catching up with its daemon. Mid-session
					// it would throw away a turn on screen, so that tab states the
					// disagreement and leaves the reload to the connection control.
					//
					// One claim per daemon build: a reload creates a document with no
					// memory, so a daemon whose served assets are not its own build would
					// loop. A daemon that reports no build cannot be claimed against, so
					// that case is stated rather than reloaded into.
					const booting = !wasConnectedRef.current;
					const reloading = booting && mismatch.daemon !== null && claimBootReload(mismatch.daemon);
					store.getState().setConnectionState({
						kind: "build_mismatch",
						daemon: mismatch.daemon,
						app: mismatch.app,
						retried: booting && !reloading,
					});
					wsRef.current?.close();
					if (reloading) void reloadFromDaemon();
					return;
				}

				// Same build: an undecodable frame seen meanwhile was a genuine protocol
				// error after all.
				const deferred = deferredProtocolErrorRef.current;
				deferredProtocolErrorRef.current = null;
				if (deferred !== null) {
					initPendingRef.current = false;
					gateRef.current?.abandon();
					failProtocol(deferred);
					return;
				}
				initPendingRef.current = false;
				clearReloadClaim();

				// Release the frames held while the check ran, then read the reply. The
				// held cohort is the queue snapshot and any aggregate push; both are
				// ordered against this reply by their own revisions, so replaying them
				// first cannot publish older state.
				const applyPush = applyPushRef.current;
				if (applyPush !== null) gateRef.current?.open(applyPush);

				// Daemon aggregate — Projects, models, thinking levels, the pinned
				// scope. One write, and the frame's revision decides whether it is
				// newer than a push that crossed it (the Daemon serializes its
				// aggregate reads, so both describe one state that moved).
				store.getState().applyDaemonInfo(info);
				if (info.devMode) {
					store.getState().setDevMode(true);
					hookConsole(client);
				}

				// The queue is not fetched here: the Connection's first push is its
				// snapshot (host/runtime.md §Queue publication), so a reconnect cannot pair a query reply with a
				// delta the browser already applied.

				// Sidebar folder pages are connection-scoped: a reconnect may be
				// talking to a restarted daemon, so drop them. Expanded folders see
				// the reset (new record object) and refetch through their effects.
				store.getState().resetSessionPages();

				// Route-driven open (architecture.md §2). The URL is read at boot and after
				// every reconnect; the application's Session component owns the
				// transition, so this layer only supplies the reply's Project list.
				await sessionBootRoute(parseRoute(window.location.pathname), { projects: info.projects ?? [] });

				if (clientRef.current !== client) return;

				// Success: mark connected and reset the doom counter. The down-state
				// affordances (TopBar chip / Launcher panel) react to the state alone.
				wasConnectedRef.current = true;
				attemptRef.current = 0;
				store.getState().setConnectionState({ kind: "connected" });
			} catch (err) {
				initPendingRef.current = false;
				if (clientRef.current !== client) return;
				const msg = err instanceof Error ? err.message : String(err);
				getStore().getState().setConnectionState({ kind: "init_failed", error: msg });
			} finally {
				if (timer) clearTimeout(timer);
			}
		},
		[failProtocol],
	);

	const connect = useCallback(() => {
		const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
		const wsUrl = `${protocol}//${window.location.host}${BASE_PATH}`;
		const ws = new WebSocket(wsUrl);
		wsRef.current = ws;

		// Per-connection teardown. Populated by startProtocol (the pipeline's
		// cleanup lives there, where `client` is in scope); invoked by onclose so
		// a dead/superseded socket never leaks its listener or strands a pending
		// flush.
		let connectionCleanup: (() => void) | null = null;

		const sendAuthResponse = (password: string) => {
			pendingAuthPasswordRef.current = password;
			try {
				ws.send(JSON.stringify({ kind: "auth_response", password }));
			} catch {
				ws.close();
			}
		};

		const startProtocol = (initialFrame?: string) => {
			if (disposedRef.current || wsRef.current !== ws) {
				ws.close();
				return;
			}

			// Per-connection state: the build check remembers nothing about a
			// socket before this one.
			initPendingRef.current = true;
			deferredProtocolErrorRef.current = null;
			mismatchRef.current = null;
			const gate = createPushGate(PUSH_GATE_LIMIT);
			gateRef.current = gate;

			const transport = new WsTransport(ws);
			const client = new BridgeClient(transport, {
				onProtocolError: (message) => {
					if (wsRef.current !== ws) return;
					// The daemon's first frame (the queue snapshot) precedes the build
					// reply. Until init settles, an undecodable frame is a candidate
					// symptom of a build this app cannot read rather than a verdict, and
					// the build check is what names the cause.
					if (initPendingRef.current) {
						deferredProtocolErrorRef.current = message;
						return;
					}
					failProtocol(message);
				},
			});
			clientRef.current = client;
			setSessionClient(client);

			// Push routing, frozen at cleanup. Session content goes to the Session
			// component (which owns its replica, publication, and cache); listing
			// and daemon frames are applied here. A revision gap in the queue is
			// unrecoverable on this socket, so the owner replaces the connection
			// and the new snapshot repairs it.
			const pipeline = createConnectionPipeline(
				client,
				{
					observe: sessionObserve,
					interruptPublication: sessionInterruptPublication,
				},
				{
					onResyncNeeded: (reason) => {
						getStore()
							.getState()
							.pushToast("queue-resync", `Out of sync with the daemon (${reason}). Reconnecting.`);
						ws.close();
					},
				},
			);
			applyPushRef.current = pipeline.onPush;
			client.onPush = (push) => {
				if (gate.route(push, pipeline.onPush) !== "overflow") return;
				// A daemon that ships a backlog before answering an RPC is not a peer
				// this client can order: replace the connection instead of applying a
				// stream whose beginning is already lost.
				gate.abandon();
				getStore().getState().setConnectionState({
					kind: "init_failed",
					error: "the daemon sent a frame backlog before answering its build check",
				});
				ws.close();
			};
			connectionCleanup = pipeline.cleanup;

			// The first frame may have been the queue snapshot that arrived before
			// the auth handshake decision; deliver it before init starts.
			if (initialFrame !== undefined) transport.onMessage?.(initialFrame);

			// Don't mark connected until the init RPC resolves — the WS being
			// open is necessary, not sufficient.
			void initDaemonInfo(client);
		};

		const onAuthMessage = (data: string) => {
			let frame: unknown;
			try {
				frame = JSON.parse(data);
			} catch {
				failProtocol("malformed auth frame");
				return;
			}
			const kind = typeof frame === "object" && frame !== null ? (frame as { kind?: unknown }).kind : undefined;
			if (kind === "auth_ok") {
				const accepted = pendingAuthPasswordRef.current;
				if (accepted !== null) rememberPassword(accepted);
				pendingAuthPasswordRef.current = null;
				bootstrapAuthRef.current = null;
				authSocketRef.current = null;
				getStore().getState().setConnectionState({ kind: "connecting" });
				startProtocol();
				return;
			}
			if (kind === "auth_failed") {
				bootstrapAuthRef.current = null;
				pendingAuthPasswordRef.current = null;
				forgetRememberedPassword();
				getStore().getState().setConnectionState({ kind: "auth_required", failed: true });
				return;
			}
			failProtocol("unexpected auth frame");
		};

		const handleChallenge = () => {
			authSocketRef.current = ws;
			const candidate = bootstrapAuthRef.current ?? readRememberedPassword();
			if (candidate !== null) {
				sendAuthResponse(candidate);
				return;
			}
			pendingAuthPasswordRef.current = null;
			getStore().getState().setConnectionState({ kind: "auth_required", failed: false });
		};

		ws.onopen = () => {
			if (disposedRef.current || wsRef.current !== ws) {
				ws.close();
				return;
			}
			// The first frame distinguishes the optional auth challenge from the
			// normal protocol, whose first frame is the queue snapshot.
			ws.onmessage = (ev) => {
				const raw = ev.data as string;
				let frame: unknown;
				try {
					frame = JSON.parse(raw);
				} catch {
					// Not auth: hand it to BridgeClient, which owns malformed-frame policy.
					startProtocol(raw);
					return;
				}
				const kind = typeof frame === "object" && frame !== null ? (frame as { kind?: unknown }).kind : undefined;
				if (kind === "auth_challenge") {
					ws.onmessage = (authEv) => onAuthMessage(authEv.data as string);
					handleChallenge();
					return;
				}
				startProtocol(raw);
			};
		};

		ws.onclose = () => {
			// Tear down this connection's pipeline before the early-return
			// below skips reconnect.
			connectionCleanup?.();
			connectionCleanup = null;

			if (authSocketRef.current === ws) authSocketRef.current = null;
			if (wsRef.current === ws) pendingAuthPasswordRef.current = null;

			// Disposed or superseded socket: no state writes, no reconnect. The
			// per-connection refs below belong to the *current* socket, so they are
			// cleared only after this guard: a superseded socket's close event must
			// not reset the state the socket that replaced it is relying on.
			if (disposedRef.current || wsRef.current !== ws) return;
			initPendingRef.current = false;
			gateRef.current = null;
			applyPushRef.current = null;
			setSessionClient(null);
			clientRef.current?.disconnect();
			clientRef.current = null;
			// The console relay targets this connection's client; a reconnect
			// re-hooks it (once — the hook never nests) when init reports dev
			// mode again. Until then, nothing is relayed through a dead socket.
			unhookConsole();

			// A mismatch closed this socket on purpose. Retrying cannot change
			// either side's build, so the state stands until the user acts.
			if (mismatchRef.current !== null) return;

			attemptRef.current += 1;
			const attempt = attemptRef.current;
			const unreachable = attempt >= UNREACHABLE_THRESHOLD;
			const wasConnected = wasConnectedRef.current;

			const store = getStore();
			let next: ConnectionState;
			if (unreachable) {
				next = { kind: "unreachable", attempt };
			} else if (wasConnected) {
				next = { kind: "reconnecting", attempt };
			} else {
				next = { kind: "connecting" };
			}
			store.getState().setConnectionState(next);

			const delay = backoff(attempt - 1);
			reconnectTimerRef.current = setTimeout(() => {
				connect();
			}, delay);
		};

		ws.onerror = () => {
			// onclose is the reliable signal; nothing to do here but guard.
			if (disposedRef.current || wsRef.current !== ws) return;
		};
	}, [initDaemonInfo, failProtocol]);

	// Manual retry from the Launcher / TopBar chip for the states that reconnect
	// (a build mismatch is not one of them: its action is the reload). If the WS
	// is open (init_failed), re-run init. Otherwise cancel the backoff and connect
	// now.
	const retry = useCallback(() => {
		const client = clientRef.current;
		const ws = wsRef.current;
		const mismatched = mismatchRef.current !== null;
		if (!mismatched && client && ws && ws.readyState === WebSocket.OPEN) {
			void initDaemonInfo(client);
			return;
		}
		if (reconnectTimerRef.current) {
			clearTimeout(reconnectTimerRef.current);
			reconnectTimerRef.current = null;
		}
		// Cleared before the new socket exists: the old socket's close event is
		// suppressed by the identity guard, not by the mismatch flag.
		mismatchRef.current = null;
		attemptRef.current = 0;
		getStore().getState().setConnectionState({ kind: "connecting" });
		connect();
	}, [connect, initDaemonInfo]);

	// The auth dialog's submit: send the password on the socket waiting for it.
	// The password is remembered only after the daemon answers auth_ok.
	const submitAuth = useCallback((password: string) => {
		const ws = authSocketRef.current;
		if (ws === null || ws.readyState !== WebSocket.OPEN) return;
		pendingAuthPasswordRef.current = password;
		getStore().getState().setConnectionState({ kind: "auth_required", failed: false });
		try {
			ws.send(JSON.stringify({ kind: "auth_response", password }));
		} catch {
			ws.close();
		}
	}, []);

	useEffect(() => {
		disposedRef.current = false;
		// A magic URL carries the password in the fragment; take it before the
		// first socket connects and clean the address bar.
		const urlPassword = takeAuthPasswordFromUrl();
		if (urlPassword !== null) bootstrapAuthRef.current = urlPassword;
		const onHashChange = () => {
			const next = takeAuthPasswordFromUrl();
			if (next === null) return;
			bootstrapAuthRef.current = next;
			const authWs = authSocketRef.current;
			if (authWs === null || authWs.readyState !== WebSocket.OPEN) return;
			pendingAuthPasswordRef.current = next;
			getStore().getState().setConnectionState({ kind: "auth_required", failed: false });
			try {
				authWs.send(JSON.stringify({ kind: "auth_response", password: next }));
			} catch {
				authWs.close();
			}
		};
		window.addEventListener("hashchange", onHashChange);
		// The Session component is browser state, owned by the mounted app
		// tree: this effect holds one ownership for the connection's lifetime
		// and releases it on unmount (the last release closes the instance).
		const releaseSessionApp = acquireSessionApp();
		// Cache-first boot: restore the route's session from the local cache
		// in parallel with the first connect, so the conversation paints before
		// the wire answers. The restore's race guard keeps the wire
		// authoritative; with no local truth the address stays unclaimed and
		// the Launcher's down states show while connecting.
		// Value-only restore: the read produces the seed, and the Session
		// component decides whether it becomes visible.
		void sessionRestoreRoute(parseRoute(window.location.pathname));
		connect();
		return () => {
			window.removeEventListener("hashchange", onHashChange);
			disposedRef.current = true;
			if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
			wsRef.current?.close();
			clientRef.current?.disconnect();
			setSessionClient(null);
			unhookConsole();
			void releaseSessionApp();
		};
	}, [connect]);

	return { retry, submitAuth };
}
