// pi-bridge CLI entrypoint (ADR 18).
//
// Usage: pi-bridge [--mode=auto|daemon|worker] [--socket <path>] [--daemon <ws-url>]
//                  [--port <port>] [--log <path>] [--dev] [--allow <[id=]dir>]... [--web-root <dir>]
//
// Roles:
//   auto (default)  join a running daemon as a Worker, or start a daemon and
//                   host a Worker in this process. Joining needs no port: the
//                   Worker finds the daemon on one UNIX socket.
//   daemon          serve the web app and registered Workers only. Fails if the
//                   socket is already owned, rather than silently changing roles.
//   worker          register these Projects with an existing daemon (local
//                   socket by default, `--daemon <ws-url>` for a remote one).
//                   Fails when no compatible daemon answers.
//
// Project configuration applies to the Worker; the web listener applies to the
// Daemon. A combined invocation hosts the shared daemon in the foreground, so
// exiting it disconnects other Workers' browsers while those Workers keep
// running.

import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { openWorkerLink, probeWorkerSocket, removeStaleSocket } from "./host/daemon-socket.ts";
import { isSocketTaken, resolveStartupRole } from "./host/discovery.ts";
import { Daemon, type DaemonOptions, Worker } from "./host/index.ts";
import { type Link, webSocketLink } from "./host/transport.ts";
import { type ServedWorker, serveWorker, WORKER_ENDPOINT } from "./host/worker-protocol.ts";
import { commit, date, piCore, version } from "./version.ts";

type Mode = "auto" | "daemon" | "worker";

const USAGE = `Usage: pi-bridge [options]

Options:
  --mode=auto|daemon|worker  Role to take (default: auto)
  --socket <path>            Daemon UNIX socket (default: ~/.pi/bridge.sock)
  --daemon <ws-url>          Remote daemon to register with (implies worker mode)
  --allow <[id=]dir>         Project to serve (repeatable; worker role)
  --port <port>              Web listener port (daemon role)
  --web-root <dir>           Serve web assets from a directory
  --log <path>               Record WebSocket traffic as JSONL
  --dev                      Enable the browser console relay
  -v, --version              Print versions
  -h, --help                 Print this help`;

/** Normalize `--flag=value` into `--flag value` for every long option. */
function splitFlagValues(argv: string[]): string[] {
	const out: string[] = [];
	for (const arg of argv) {
		const match = /^(--[a-z-]+)=(.*)$/.exec(arg);
		if (match) out.push(match[1] as string, match[2] as string);
		else out.push(arg);
	}
	return out;
}

/** The default discovery socket: one per user, independent of pi's agent dir. */
function defaultSocketPath(): string {
	return join(homedir(), ".pi", "bridge.sock");
}

function fail(message: string): never {
	console.error(`pi-bridge: ${message}`);
	process.exit(1);
}

async function main() {
	process.title = "pi-bridge";
	// `--flag=value` and `--flag value` are both accepted: the documentation
	// writes `--mode=daemon`, and muscle memory writes the space form.
	const args = splitFlagValues(process.argv.slice(2));
	const daemonOptions: DaemonOptions = {};
	const allow: string[] = [];
	let mode: Mode = "auto";
	let socketPath = defaultSocketPath();
	let remoteDaemon: string | null = null;

	for (let i = 0; i < args.length; i++) {
		switch (args[i]) {
			case "--mode": {
				const value = args[++i];
				if (value !== "auto" && value !== "daemon" && value !== "worker") {
					fail(`invalid --mode: ${String(value)}`);
				}
				mode = value;
				break;
			}
			case "--socket":
				socketPath = args[++i] ?? fail("--socket needs a path");
				break;
			case "--daemon":
				remoteDaemon = args[++i] ?? fail("--daemon needs a ws:// or wss:// URL");
				break;
			case "--port":
				daemonOptions.port = parseInt(args[++i], 10);
				break;
			case "--log":
				daemonOptions.logPath = args[++i];
				break;
			case "--dev":
				daemonOptions.dev = true;
				break;
			case "--allow":
				allow.push(args[++i]);
				break;
			case "--web-root":
				daemonOptions.webRoot = args[++i];
				break;
			case "--version":
			case "-v":
				console.log(`pi-bridge ${version} (${commit}, ${date})`);
				console.log(`pi-core ${piCore}`);
				process.exit(0);
				break;
			case "--help":
			case "-h":
				console.log(USAGE);
				process.exit(0);
				break;
			default:
				fail(`unknown argument: ${args[i]}`);
		}
	}

	// Pass allow entries directly; a Worker defaults to its cwd in Worker.start.
	if (allow.length > 0) daemonOptions.allow = allow;
	if (remoteDaemon !== null && mode === "daemon") fail("--daemon cannot be combined with --mode=daemon");
	if (remoteDaemon !== null) mode = "worker";

	// ── Role selection ────────────────────────────────────────────────────
	let role: "worker" | "daemon";
	if (mode === "worker") {
		role = "worker";
	} else if (mode === "daemon") {
		// Explicit daemon: never fall back to another role.
		const probe = await probeWorkerSocket(socketPath);
		if (probe.kind === "live") fail(`a daemon already owns ${socketPath}`);
		if (probe.kind === "refused") fail(probe.reason);
		if (probe.kind === "stale") removeStaleSocket(socketPath);
		role = "daemon";
	} else {
		const decision = await resolveStartupRole({
			probe: () => probeWorkerSocket(socketPath),
			removeStale: () => removeStaleSocket(socketPath),
		});
		if ("error" in decision) fail(decision.error);
		role = decision.role;
	}

	// ── Worker only ───────────────────────────────────────────────────────
	if (role === "worker") {
		await runWorker(remoteDaemon ?? null, socketPath, daemonOptions);
		return;
	}

	// ── Daemon (combined by default, standalone with --mode=daemon) ───────
	// A daemon serves the Worker socket so local Workers can join without a port
	// guess; it hosts a Worker itself only in the combined invocation, so
	// `--mode=daemon` never runs a Project it was not asked to serve.
	const daemon = new Daemon();
	try {
		await daemon.start({
			...daemonOptions,
			localWorker: mode === "auto",
			workerSocketPath: socketPath,
		});
	} catch (err) {
		await daemon.dispose().catch(() => {});
		// Losing the bind race is a role decision, not a failure: the winner owns
		// the socket, so this invocation joins it (ADR 18).
		if (mode === "auto" && isSocketTaken(err)) {
			await runWorker(null, socketPath, daemonOptions);
			return;
		}
		throw err;
	}
	const web = daemon.address;
	report({ role: mode === "auto" ? "daemon+worker" : "daemon", daemon, socketPath, web });
	installShutdown(async () => {
		await daemon.dispose();
	});
}

/** Backoff between Worker re-registration attempts: bounded, so a daemon
 * restart is picked up quickly and a permanently absent one is not hammered. */
const WORKER_RETRY_MIN_MS = 250;
const WORKER_RETRY_MAX_MS = 5_000;

function workerRetryDelay(attempt: number): number {
	return Math.min(WORKER_RETRY_MIN_MS * 2 ** Math.max(0, attempt - 1), WORKER_RETRY_MAX_MS);
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Serve this process's Projects as a Worker, and keep serving them across a
 * daemon restart (ADR 18). The first registration must succeed — an explicit
 * worker launch with no daemon is an error, not a retry loop. After that, a
 * lost link disposes this process's runtimes, re-registers under the names it
 * already published, and lets clients rebuild observations from a fresh
 * replace. Command replies lost with the link are never replayed.
 */
async function runWorker(remoteUrl: string | null, socketPath: string, options: DaemonOptions): Promise<void> {
	let stopping = false;
	let active: ServedWorker | null = null;
	// Execution lifetime is the process's, not a link's: a lost registration
	// releases its accesses but must not dispose the runtimes, or an admitted
	// turn would be aborted by a Daemon restart (ADR 18).
	let instance: Worker | null = null;
	let preferredNames: string[] | undefined;

	installShutdown(async () => {
		stopping = true;
		const served = active;
		const worker = instance;
		active = null;
		instance = null;
		served?.peer.dispose(new Error("shutting down"));
		await worker?.dispose();
	});

	let attempt = 0;
	for (;;) {
		try {
			const link = await connectWorkerLink(remoteUrl, socketPath);
			const served = await serveWorker(link, {
				openWorker: async (claimProjectNames) => {
					if (instance !== null) return await instance.reclaim(claimProjectNames);
					const created = await Worker.create({
						agentDir: options.agentDir,
						allow: options.allow,
						reservedProjectIds: undefined,
						claimProjectNames,
					});
					instance = created;
					// Poisoning is not recoverable in place: the claims it retained (storage
					// exclusion, Session ids) can never be released, so this process can serve
					// nothing more and a successor process must take over. Exit instead of
					// retrying reclaim on a Worker that refuses every open (ADR 18).
					created.onEvent((event) => {
						if (event.kind !== "unavailable" || stopping) return;
						stopping = true;
						console.error(`pi-bridge: worker unavailable (${event.reason}); restart to serve these Projects`);
						void created
							.dispose()
							.catch((err) => console.error("pi-bridge: poisoned worker teardown failed:", err))
							.finally(() => process.exit(1));
					});
					return created;
				},
				...(preferredNames ? { preferredNames } : {}),
			});
			active = served;
			// Re-registration asks for the names this process already published:
			// a silently suffixed name would break bookmarks and drafts.
			preferredNames = served.acceptedNames;
			attempt = 0;
			report({ role: "worker", worker: served, remoteDaemon: remoteUrl, socketPath });
			await served.closed;
			if (active === served) active = null;
		} catch (err) {
			if (stopping) return;
			// The first attempt must be conclusive: an explicit worker launch has no
			// daemon to wait for. Later failures are a restart to ride out.
			if (attempt === 0 && preferredNames === undefined) {
				const message = err instanceof Error ? err.message : String(err);
				fail(remoteUrl === null ? `${message}; start one with \`pi-bridge --mode=daemon\`` : message);
			}
			console.error(`pi-bridge: worker link lost (${err instanceof Error ? err.message : String(err)}); retrying`);
		}
		if (stopping) return;
		attempt += 1;
		await delay(workerRetryDelay(attempt));
	}
}

/** Open the link a Worker registers on: an explicit URL, or the daemon socket
 * whose handshake connection this link keeps. */
async function connectWorkerLink(remoteUrl: string | null, socketPath: string): Promise<Link> {
	if (remoteUrl !== null) {
		const ws = new WebSocket(`${remoteUrl.replace(/\/$/, "")}${WORKER_ENDPOINT}`);
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", (err: Error) => reject(err));
		});
		return webSocketLink(ws);
	}
	return openWorkerLink(socketPath);
}

function report(context: {
	role: "worker" | "daemon" | "daemon+worker";
	worker?: ServedWorker;
	daemon?: Daemon;
	remoteDaemon?: string | null;
	socketPath: string;
	web?: { port: number; host: string } | null;
}): void {
	console.log(`pi-bridge ${version} (${commit}, ${date})`);
	if (context.worker) {
		const where = context.remoteDaemon ?? context.socketPath;
		console.log(`role: worker`);
		console.log(`daemon: ${where}`);
		console.log(`projects: ${context.worker.acceptedNames.join(", ") || "(none)"}`);
		return;
	}
	const web = context.web;
	const port = web?.port ?? 0;
	console.log(`role: ${context.role}`);
	console.log(`daemon socket: ${context.socketPath}`);
	if (context.role === "daemon+worker") {
		console.log("hosting: the shared daemon (exiting disconnects other workers' browsers)");
	}
	console.log(`web: http://localhost:${port}/`);
}

function installShutdown(stop: () => Promise<void>): void {
	let stopping = false;
	const shutdown = (signal: string) => {
		if (stopping) return;
		stopping = true;
		void stop()
			.catch((err) => console.error(`pi-bridge: ${signal} shutdown failed:`, err))
			.finally(() => process.exit(0));
	};
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
	console.error("pi-bridge error:", err);
	process.exit(1);
});
