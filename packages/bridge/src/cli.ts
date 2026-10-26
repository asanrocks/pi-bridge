// pi-bridge CLI entrypoint (ADR 18).
//
// Usage: pi-bridge [--daemon <ws-url>] [--port <port>] [--log <path>] [--dev]
//                  [--allow <[id=]dir>]... [--web-root <dir>]
//
// Roles:
//   (default)      serve the web app and host this invocation's Projects in one
//                  process.
//   --daemon <url> register this invocation's Projects with a Daemon at a
//                  WebSocket URL and serve no web surface. The link reconnects
//                  with bounded backoff while the Project runtimes keep running.
//
// Project configuration applies to the Worker; the web listener applies to the
// Daemon hosting it. This build reaches a Daemon only by explicit URL; finding
// one on a local socket arrives with discovery.

import { WebSocket } from "ws";
import { Daemon, type DaemonOptions, Worker } from "./host/index.ts";
import { type Link, webSocketLink } from "./host/transport.ts";
import { type ServedWorker, serveWorker, WORKER_ENDPOINT } from "./host/worker-protocol.ts";
import { commit, date, piCore, version } from "./version.ts";

const USAGE = `Usage: pi-bridge [options]

Options:
  --daemon <ws-url>          Register with a Daemon at this WebSocket URL
  --allow <[id=]dir>         Project to serve (repeatable)
  --port <port>              Web listener port (default: first free in 33334..)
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

function fail(message: string): never {
	console.error(`pi-bridge: ${message}`);
	process.exit(1);
}

async function main() {
	process.title = "pi-bridge";
	const args = splitFlagValues(process.argv.slice(2));
	const options: DaemonOptions = {};
	const allow: string[] = [];
	let remoteDaemon: string | null = null;

	for (let i = 0; i < args.length; i++) {
		switch (args[i]) {
			case "--daemon":
				remoteDaemon = args[++i] ?? fail("--daemon needs a ws:// or wss:// URL");
				break;
			case "--port":
				options.port = parseInt(args[++i], 10);
				break;
			case "--log":
				options.logPath = args[++i];
				break;
			case "--dev":
				options.dev = true;
				break;
			case "--allow":
				allow.push(args[++i]);
				break;
			case "--web-root":
				options.webRoot = args[++i];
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

	// Pass allow entries directly; a Worker defaults to its cwd.
	if (allow.length > 0) options.allow = allow;

	if (remoteDaemon !== null) {
		await runWorker(remoteDaemon, options);
		return;
	}

	const daemon = new Daemon();
	await daemon.start(options);
	const port = daemon.address?.port ?? 0;
	report({ role: "daemon+worker", daemon, web: { port } });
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
 * Daemon restart. The first registration must succeed — an explicit worker
 * launch with no daemon is an error, not a retry loop. After that, a lost link
 * re-registers under the names this process already published, so an admitted
 * turn keeps running and bookmarks keep resolving. Command replies lost with the
 * link are never replayed.
 */
async function runWorker(remoteUrl: string, options: DaemonOptions): Promise<void> {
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
			const link = await connectWorkerLink(remoteUrl);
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
			report({ role: "worker", worker: served, remoteDaemon: remoteUrl });
			await served.closed;
			if (active === served) active = null;
		} catch (err) {
			if (stopping) return;
			// The first attempt must be conclusive: an explicit worker launch has no
			// daemon to wait for. Later failures are a restart to ride out.
			if (attempt === 0 && preferredNames === undefined) {
				const message = err instanceof Error ? err.message : String(err);
				fail(message);
			}
			console.error(`pi-bridge: worker link lost (${err instanceof Error ? err.message : String(err)}); retrying`);
		}
		if (stopping) return;
		attempt += 1;
		await delay(workerRetryDelay(attempt));
	}
}

/** Open the link a Worker registers on. */
async function connectWorkerLink(remoteUrl: string): Promise<Link> {
	const ws = new WebSocket(`${remoteUrl.replace(/\/$/, "")}${WORKER_ENDPOINT}`);
	await new Promise<void>((resolve, reject) => {
		ws.once("open", () => resolve());
		ws.once("error", (err: Error) => reject(err));
	});
	return webSocketLink(ws);
}

function report(context: {
	role: "worker" | "daemon+worker";
	worker?: ServedWorker;
	daemon?: Daemon;
	remoteDaemon?: string;
	web?: { port: number };
}): void {
	console.log(`pi-bridge ${version} (${commit}, ${date})`);
	if (context.worker) {
		console.log(`role: worker`);
		console.log(`daemon: ${context.remoteDaemon}`);
		console.log(`projects: ${context.worker.acceptedNames.join(", ") || "(none)"}`);
		return;
	}
	console.log(`role: ${context.role}`);
	console.log(`web: http://localhost:${context.web?.port ?? 0}/`);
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
