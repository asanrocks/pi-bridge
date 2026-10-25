// ============================================================================
// Daemon — web serving, Connections, and delivery.
//
// The Daemon serves the built web assets, owns the WebSocket listeners and the
// set of live Connections, and routes each verb to the Worker that owns the
// addressed Project. It holds no Manager, scans no Session storage, and reads no
// Project files: those are execution concerns (ADR 18).
//
// Every execution call goes through a WorkerLink. The local Worker is reached
// through an in-process adapter, so routing has one shape whether the execution
// it addresses runs here or elsewhere.
// ============================================================================

import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { extname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type WebSocket, WebSocketServer } from "ws";
import type { SessionInfo } from "../core/index.ts";
import { type AssetSource, createDiskAssetSource, createEmbeddedAssetSource } from "./asset-source.ts";
import { Connection, type DaemonVerbs } from "./connection.ts";
import embeddedAssets from "./embedded-assets.ts";
import { TrafficLogger } from "./logger.ts";
import { Worker, type WorkerOptions } from "./worker.ts";
import type { WorkerEvent, WorkerLink } from "./worker-link.ts";
import { LocalWorkerLink } from "./worker-local.ts";

const MIME_TYPES: Record<string, string> = {
	".html": "text/html",
	".js": "text/javascript",
	".css": "text/css",
	".png": "image/png",
	".svg": "image/svg+xml",
	".json": "application/json",
	".map": "application/json",
};

const DEFAULT_PORT_RANGE = { start: 33334, end: 33340 }; // [33334, 33340)

export interface DaemonOptions extends WorkerOptions {
	agentDir?: string;
	port?: number;
	webRoot?: string;
	logPath?: string;
	dev?: boolean;
	/** Injectable embedded web assets (default: the bundle-time module).
	 * Test seam for the embedded (single-file) serving path. */
	embeddedAssets?: Record<string, string>;
}

export class Daemon {
	private connections = new Set<Connection>();
	private workerInstance: Worker | null = null;
	private link: WorkerLink | null = null;
	private unsubscribeEvents: (() => void) | null = null;
	/** The Worker's latest active/streaming snapshot. The Worker owns the
	 * registry; the Daemon caches the last report so a synchronous launcher read
	 * does not have to await execution. */
	private active: SessionInfo[] = [];
	private wss: WebSocketServer | null = null;
	private httpServer: HttpServer | null = null;
	private port: number | undefined;
	private webRoot: string | undefined;
	private assetSource!: AssetSource;
	private staticRoots = new Set<string>();
	private logger: TrafficLogger | null = null;
	private devMode = false;

	async start(options: DaemonOptions = {}): Promise<void> {
		this.port = options.port;
		this.webRoot = options.webRoot;
		this.devMode = options.dev ?? false;

		// Injectable embedded assets (test seam); otherwise the bundled web
		// assets serve when no --web-root is given (single-file distribution).
		const embedded =
			options.embeddedAssets ??
			(!options.webRoot && Object.keys(embeddedAssets).length > 0
				? (embeddedAssets as Record<string, string>)
				: null);
		this.assetSource = embedded
			? createEmbeddedAssetSource(embedded)
			: createDiskAssetSource(this.webRoot ?? join(import.meta.dirname, "../../dist/web"));
		// A Project id may not collide with a top-level asset name: the server
		// would serve the asset instead of the Project's page. `assets` is
		// vite's output dir, present in every build. The Daemon owns this list
		// because it owns the asset surface; the Worker refuses a Project that
		// collides with one.
		this.staticRoots = new Set(["assets", ...this.assetSource.rootNames()]);

		if (options.logPath) {
			this.logger = TrafficLogger.open(options.logPath);
		}

		// Execution ownership starts before serving: Project configuration,
		// runtime dependencies, the Session-id uniqueness check, and the
		// host-local storage lock all fail startup here rather than on the first
		// request.
		const worker = await Worker.create({
			...options,
			agentDir: options.agentDir ?? getAgentDir(),
			reservedProjectIds: this.staticRoots,
		});
		this.workerInstance = worker;
		this.link = new LocalWorkerLink(worker);
		this.active = await this.link.listActiveSessions();
		// Served-state changes become wire pushes here: the Worker reports state,
		// delivery is the Daemon's.
		this.unsubscribeEvents = this.link.onEvent((event) => this.onWorkerEvent(event));

		await this.startServer();
	}

	/** The Worker this Daemon hosts (ADR 18). */
	get worker(): Worker {
		if (!this.workerInstance) throw new Error("Daemon is not started");
		return this.workerInstance;
	}

	/** The execution link routing calls through. */
	private get workerLink(): WorkerLink {
		if (!this.link) throw new Error("Daemon is not started");
		return this.link;
	}

	/** Returns the address the server is listening on, or null if not started. */
	get address(): { port: number; host: string } | null {
		if (!this.httpServer) return null;
		const addr = this.httpServer.address() as AddressInfo;
		return { port: addr.port, host: addr.address };
	}

	async dispose(): Promise<void> {
		await this.stopServer();
		if (this.logger) {
			this.logger.dispose();
			this.logger = null;
		}
		this.unsubscribeEvents?.();
		this.unsubscribeEvents = null;
		const link = this.link;
		const worker = this.workerInstance;
		this.link = null;
		this.workerInstance = null;
		// The link owns the observation leases; disposing the Worker stops
		// admission, drains every admitted effect, and only then releases storage
		// exclusion and Session-id claims.
		await link?.dispose().catch(() => {});
		await worker?.dispose().catch(() => {});
	}

	/** The Worker's active/streaming snapshot, as last reported. */
	listActiveSessions(): SessionInfo[] {
		return this.active;
	}

	private pushAll(frame: Record<string, unknown>): void {
		for (const conn of this.connections) conn.push(frame);
	}

	/** One Worker state change, encoded as the wire push that carries it. */
	private onWorkerEvent(event: WorkerEvent): void {
		switch (event.kind) {
			case "sessions_changed": {
				const frame: Record<string, unknown> = {
					kind: "sessions_changed",
					projectId: event.projectId,
					sessions: event.page.sessions,
					hasMore: event.page.hasMore,
				};
				if (event.page.nextCursor) frame.nextCursor = event.page.nextCursor;
				this.pushAll(frame);
				return;
			}
			case "active_sessions_changed":
				this.active = event.sessions;
				this.pushAll({ kind: "active_sessions_changed", sessions: event.sessions });
				return;
			case "pinned_models_changed":
				// The wire carries the resolved list, and the Worker owns it: re-read
				// its catalogue rather than encoding a second source of truth here.
				void this.workerLink
					.info()
					.then((info) => this.pushAll({ kind: "pinned_models_changed", pinnedModels: info.pinnedModels }))
					.catch(() => {});
		}
	}
	// ── Daemon verbs (called by Connection) ───────────────────────────────

	private daemonVerbs: DaemonVerbs = {
		listSessions: (projectId, max, cursor) => this.workerLink.listSessions(projectId, max, cursor),

		listActiveSessions: () => this.active,

		openSession: async (projectId, stem, conn, cursor) => {
			try {
				// The sink exists before acquisition: initial sync is delivered from
				// inside it, and this build has one observation per Connection.
				const sink = conn.beginAttach();
				const lease = this.workerLink.observeSession({ projectId, stem }, cursor ?? null, sink);
				let session: { projectId: string; sessionId: string; stem: string };
				try {
					session = await lease.ready;
				} catch (err) {
					lease.release();
					return { ok: false, error: (err as Error).message };
				}
				// A socket that closed while this open was in flight owns no demand:
				// release the lease instead of attaching it to a dead Connection.
				if (conn.isDisposed) {
					lease.release();
					return { ok: false, error: "Connection closed before the observation started" };
				}
				conn.finishAttach(lease, session);
				return { ok: true, session };
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},

		newSession: async (projectId, conn, text, options) => {
			try {
				const { images, model, thinkingLevel } = options ?? {};
				// Creation is a command: it admits the first prompt and returns the
				// allocated address, which the caller then observes.
				const session = await this.workerLink.createSession(projectId, text, { images, model, thinkingLevel });
				const sink = conn.beginAttach();
				const lease = this.workerLink.observeSession(
					{ projectId: session.projectId, stem: session.stem },
					null,
					sink,
				);
				let ready: { projectId: string; sessionId: string; stem: string };
				try {
					ready = await lease.ready;
				} catch (err) {
					lease.release();
					return { ok: false, error: (err as Error).message };
				}
				if (conn.isDisposed) {
					lease.release();
					return { ok: false, error: "Connection closed before the observation started" };
				}
				conn.finishAttach(lease, ready);
				return { ok: true, session: ready };
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},

		prompt: (address, text, images) => this.workerLink.prompt(address, text, images),
		abort: (address) => this.workerLink.abort(address),
		discardSteer: (address) => this.workerLink.discardSteer(address),
		setModel: (address, provider, modelId) => this.workerLink.setModel(address, provider, modelId),
		setThinkingLevel: (address, level) => this.workerLink.setThinkingLevel(address, level),
		renameSession: (address, name) => this.workerLink.renameSession(address, name),
		setLabel: (address, entryId, label) => this.workerLink.setLabel(address, entryId, label),
		navigate: (address, entryId) => this.workerLink.navigate(address, entryId),
		recoverTurn: (address) => this.workerLink.recoverTurn(address),

		detach: (conn) => {
			conn.detach();
		},

		closeSession: async (projectId, stem) => {
			try {
				await this.workerLink.closeSession(projectId, stem);
				return { ok: true };
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},

		archiveSession: async (projectId, stem) => {
			try {
				await this.workerLink.archiveSession(projectId, stem);
				return { ok: true };
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},

		listFiles: (prefix: string, projectId: string) => this.workerLink.listFiles(prefix, projectId),

		readFile: (path: string, state?: string) => this.workerLink.readFile(path, state ?? "worktree"),

		listDirectory: (path: string, state?: string) => this.workerLink.listDirectory(path, state ?? "worktree"),

		gitShow: (address, commit) => this.workerLink.gitShow(address, commit),

		gitBase: (directory: string, commit: string) => this.workerLink.gitBase(directory, commit),

		gitDiff: (directory: string, oldState: string, newState: string) =>
			this.workerLink.gitDiff(directory, oldState, newState),

		getDaemonInfo: async () => {
			// Projects and the execution-backed catalogue are the Worker's; dev mode
			// is the Daemon's, because it describes how this server relays the client.
			const info = await this.workerLink.info();
			return { ...info, devMode: this.devMode };
		},

		setModelPinned: (provider: string, modelId: string, pinned: boolean) =>
			this.workerLink.setModelPinned(provider, modelId, pinned),
	};

	// ── Server ────────────────────────────────────────────────────────────

	/** Serve the shell: the client resolves the address (ADR 11). */
	private serveShell(res: ServerResponse): void {
		const shell = this.assetSource.read("/index.html");
		if (shell.kind !== "file") {
			res.writeHead(404);
			res.end("Not found");
			return;
		}
		res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-cache" });
		res.end(shell.content);
	}

	/** Probe whether a port is available on :: by creating a temporary listener. */
	private async probePort(port: number): Promise<boolean> {
		return new Promise((resolve) => {
			const server = createNetServer();
			server.once("error", () => {
				server.close(() => resolve(false));
			});
			server.listen(port, "::", () => {
				server.close(() => resolve(true));
			});
		});
	}

	private async startServer(): Promise<void> {
		this.httpServer = createServer((req, res) => {
			const path = req.url?.split("?")[0] || "/";
			const first = path.split("/")[1] ?? "";

			// Paths under the asset surface are resources: a miss is a 404, and
			// traversal (`..`) under a root is rejected by the source's containment
			// check before any read (ADR 11 security boundary rule). Everything
			// else is a client address — hand back the shell and let the SPA route
			// it (ADR 11).
			if (first === "" || !this.staticRoots.has(first)) {
				this.serveShell(res);
				return;
			}

			const read = this.assetSource.read(path);
			if (read.kind === "forbidden") {
				res.writeHead(403);
				res.end("Forbidden");
				return;
			}
			if (read.kind === "missing") {
				res.writeHead(404);
				res.end("Not found");
				return;
			}

			const headers: Record<string, string> = {
				"Content-Type": MIME_TYPES[extname(path)] ?? "application/octet-stream",
			};
			// Vite content-hashes everything under `assets/`; `index.html` must
			// revalidate so a redeploy isn't masked by a stale shell, and `sw.js`
			// must revalidate so worker update checks see a new version promptly.
			if (path.startsWith("/assets/")) headers["Cache-Control"] = "public, max-age=31536000, immutable";
			else if (path === "/index.html" || path === "/sw.js") headers["Cache-Control"] = "no-cache";
			res.writeHead(200, headers);
			res.end(read.content);
		});

		const wss = new WebSocketServer({ server: this.httpServer });
		this.wss = wss;

		wss.on("connection", (ws: WebSocket) => {
			const conn = new Connection(ws, this.daemonVerbs, this.logger, this.devMode);
			this.connections.add(conn);

			ws.on("close", () => {
				// Releasing the observation (and so the Worker access) is the
				// Connection's job; execution is not cancelled by a socket close.
				conn.dispose();
				this.connections.delete(conn);
			});
		});

		// When no explicit port, probe the default range for a semi-deterministic port.
		if (this.port === undefined) {
			for (let p = DEFAULT_PORT_RANGE.start; p < DEFAULT_PORT_RANGE.end; p++) {
				if (await this.probePort(p)) {
					this.port = p;
					break;
				}
			}
		}

		return new Promise((resolve) => {
			this.httpServer!.listen(this.port ?? 0, "::", () => {
				resolve();
			});
		});
	}

	private async stopServer(): Promise<void> {
		if (!this.wss) return;
		for (const ws of this.wss.clients) {
			ws.close();
		}
		this.wss.close();
		this.wss = null;
		this.connections.clear();
		if (this.httpServer) {
			return new Promise((resolve) => {
				this.httpServer!.close(() => resolve());
			});
		}
	}
}
