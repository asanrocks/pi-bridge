// ============================================================================
// Daemon socket probing — one WebSocket handshake over the UNIX socket
// (ADR 18). Shared by startup discovery and by the Worker's own connect.
// ============================================================================

import { lstatSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { WebSocket } from "ws";
import type { ProbeResult } from "./discovery.ts";
import { type Link, webSocketLink } from "./transport.ts";
import { WORKER_ENDPOINT, WORKER_PROTOCOL_VERSION } from "./worker-protocol.ts";

/** Handshake timeout: a listener that does not answer is not a daemon, and one
 * that answers slowly is not one worth waiting for. */
const PROBE_TIMEOUT_MS = 1500;

/** The `ws+unix:` URL a Worker uses to reach a daemon socket. */
export function workerSocketUrl(socketPath: string): string {
	return `ws+unix:${socketPath}:${WORKER_ENDPOINT}`;
}

/** True when something accepts connections on `socketPath`. A refused connect
 * with the file present is a stale socket, not a missing one. An entry that is
 * not a socket at all is reported instead: a refused connect says nothing
 * about what the path names. */
function canConnect(socketPath: string): Promise<"ok" | "absent" | "stale" | { error: string }> {
	return new Promise((resolve) => {
		const socket = createConnection(socketPath);
		const done = (result: "ok" | "absent" | "stale" | { error: string }) => {
			socket.destroy();
			resolve(result);
		};
		socket.once("connect", () => done("ok"));
		socket.once("error", (err: NodeJS.ErrnoException) => {
			if (err.code === "ENOENT") return done("absent");
			if (err.code === "ECONNREFUSED" || err.code === "ENOTSOCK") {
				// A refused connect proves nothing about the entry: Linux reports
				// ECONNREFUSED for a regular file too, so classifying that as stale
				// would let startup unlink an unrelated file. Only a UNIX socket can
				// be an abandoned daemon endpoint.
				return isSocketEntry(socketPath)
					? done("stale")
					: done({ error: `${socketPath} exists but is not a UNIX socket` });
			}
			return done({ error: `Cannot reach ${socketPath}: ${err.code ?? err.message}` });
		});
	});
}

/** True when the path itself is a UNIX socket. `lstat` deliberately does not
 * follow a symlink: only a socket entry may be treated as an abandoned
 * endpoint, and removal must never follow a link to some other file. */
function isSocketEntry(socketPath: string): boolean {
	try {
		return lstatSync(socketPath).isSocket();
	} catch {
		return false;
	}
}

/**
 * Remove a path the probe reported as a stale socket. The entry is re-checked
 * here because the probe's answer describes the moment it ran: a file that
 * replaced the socket meanwhile must not be unlinked.
 */
export function removeStaleSocket(socketPath: string): void {
	try {
		if (!lstatSync(socketPath).isSocket()) {
			throw new Error(`${socketPath} is not a UNIX socket; refusing to remove it`);
		}
	} catch (err) {
		// The entry is already gone: nothing to recover.
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
		throw err;
	}
	rmSync(socketPath, { force: true });
}

/** Open a Worker link to a daemon socket, or report why it did not work. */
export function connectWorkerSocket(socketPath: string): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(workerSocketUrl(socketPath));
		const timer = setTimeout(() => {
			ws.terminate();
			reject(new Error(`Timed out connecting to ${socketPath}`));
		}, PROBE_TIMEOUT_MS);
		ws.once("open", () => {
			clearTimeout(timer);
			resolve(ws);
		});
		ws.once("error", (err: Error) => {
			clearTimeout(timer);
			reject(err);
		});
	});
}

/** A live socket, or the same classification the probe reports, plus the
 * connection that answered when it is live. */
type Handshake = { kind: "live"; ws: WebSocket } | Exclude<ProbeResult, { kind: "live" }>;

/** Ask one open socket for its protocol version. A one-shot listener keeps
 * this independent of the request/reply peer a link will install later. */
function ping(ws: WebSocket): Promise<Record<string, unknown> | null> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (reply: Record<string, unknown> | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			ws.off("message", onMessage);
			resolve(reply);
		};
		const onMessage = (data: unknown): void => {
			try {
				const frame = JSON.parse(String(data)) as Record<string, unknown>;
				if (frame !== null && typeof frame === "object" && frame.id === "probe") finish(frame);
			} catch {
				// Not a protocol frame: keep waiting for the answer.
			}
		};
		const timer = setTimeout(() => finish(null), PROBE_TIMEOUT_MS);
		ws.on("message", onMessage);
		ws.send(JSON.stringify({ id: "probe", verb: "ping" }));
	});
}

/** Connect once and prove the peer is a compatible daemon. The caller owns the
 * socket when the result is live. */
async function handshake(socketPath: string): Promise<Handshake> {
	const reachable = await canConnect(socketPath);
	if (reachable !== "ok") {
		return reachable === "absent" || reachable === "stale"
			? { kind: reachable }
			: { kind: "refused", reason: reachable.error };
	}

	let ws: WebSocket;
	try {
		ws = await connectWorkerSocket(socketPath);
	} catch (err) {
		return {
			kind: "refused",
			reason: `${socketPath} accepted a connection but not a WebSocket: ${(err as Error).message}`,
		};
	}

	const reply = await ping(ws);
	if (reply === null) {
		ws.close();
		return { kind: "refused", reason: `${socketPath} is live but did not answer as a pi-bridge daemon.` };
	}
	if (reply.ok !== true) {
		ws.close();
		return { kind: "refused", reason: `${socketPath} refused the handshake: ${String(reply.error)}` };
	}
	if (reply.protocol !== WORKER_PROTOCOL_VERSION) {
		ws.close();
		return {
			kind: "refused",
			reason: `${socketPath} speaks pi-bridge worker protocol ${String(reply.protocol)}, this build speaks ${WORKER_PROTOCOL_VERSION}. Stop the old daemon or use a different --socket.`,
		};
	}
	return { kind: "live", ws };
}

/**
 * Probe the socket: connect, ask for the protocol version, and check it. Only
 * a compatible answer counts as live, so a stale file, an unrelated unix
 * service, and a mismatched bridge all produce distinct, actionable results.
 */
export async function probeWorkerSocket(socketPath: string): Promise<ProbeResult> {
	const result = await handshake(socketPath);
	if (result.kind !== "live") return result;
	result.ws.close();
	return { kind: "live" };
}

/**
 * Open the link a Worker registers on, reusing the handshake connection
 * instead of probing and reconnecting. Throws with the probe's reason when the
 * socket is not a compatible daemon.
 */
export async function openWorkerLink(socketPath: string): Promise<Link> {
	const result = await handshake(socketPath);
	if (result.kind === "live") return webSocketLink(result.ws);
	throw new Error(result.kind === "refused" ? result.reason : `no pi-bridge daemon on ${socketPath}`);
}
