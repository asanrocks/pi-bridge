// ============================================================================
// Daemon — web serving, Connections, registration, and delivery.
//
// The Daemon serves the built web assets, owns the WebSocket listeners and the
// set of live Connections, and routes typed RPC verbs to the Worker that owns
// the addressed Project. It holds no Manager, scans no Session storage, and
// reads no Project files: those are Worker responsibilities (ADR 18).
//
// Every Worker reaches the Daemon through a WorkerLink. The local Worker is an
// in-process adapter, a remote Worker answers over a socket, and routing code
// never branches on which. Registration decides which link owns a Project name;
// delivery is bound to the registration generation that authorized it.
// ============================================================================

import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { extname, join } from "node:path";
import { type WebSocket, WebSocketServer } from "ws";
import type { OperationTarget, PrefixCursor, ProjectInfo, SessionInfo, SessionRef } from "../core/index.ts";
import { type AssetSource, createDiskAssetSource, createEmbeddedAssetSource } from "./asset-source.ts";
import { Connection, type DaemonVerbs } from "./connection.ts";
import embeddedAssets from "./embedded-assets.ts";
import { TrafficLogger } from "./logger.ts";
import { type AdvertisedProject, type WorkerRegistration, WorkerRegistry } from "./registration.ts";
import { webSocketLink } from "./transport.ts";
import { Worker, type WorkerOptions } from "./worker.ts";
import type { WorkerEvent, WorkerInfo, WorkerLink } from "./worker-link.ts";
import { LocalWorkerLink } from "./worker-local.ts";
import { LinkPeer, RemoteWorkerLink, WORKER_ENDPOINT, WORKER_PROTOCOL_VERSION } from "./worker-protocol.ts";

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

/** The Worker id a combined invocation registers under. */
const LOCAL_WORKER_ID = "local";

export interface DaemonOptions extends WorkerOptions {
	agentDir?: string;
	port?: number;
	webRoot?: string;
	logPath?: string;
	dev?: boolean;
	/** Injectable embedded web assets (default: the bundle-time module).
	 * Test seam for the embedded (single-file) serving path. */
	embeddedAssets?: Record<string, string>;
	/** Host a local Worker in this process (default). `false` serves only
	 * registered Workers, for a standalone daemon. */
	localWorker?: boolean;
	/** UNIX socket that local Workers register on. Omitted means the TCP port
	 * alone, which is all a remote Worker needs. */
	workerSocketPath?: string;
	/** Deadline for one Worker's capability report in `getDaemonInfo`. A Worker
	 * that misses it contributes its last successful report instead of holding
	 * up the reply. Test seam; the default is generous for a loaded host. */
	workerInfoTimeoutMs?: number;
}

/** Default capability-report deadline. A Worker is on the same link that
 * delivers Documents, so a reply this late has effectively failed. */
const DEFAULT_WORKER_INFO_TIMEOUT_MS = 5_000;

/** One registered Worker: its link plus the rows it reported. The Daemon keeps
 * these only for delivery aggregation; execution stays in the link. */
interface WorkerSlot {
	link: WorkerLink;
	/** True once the Worker acknowledged that its Projects can answer. A
	 * registration claims its names before the Worker exists, so announcing the
	 * directory then would name Projects whose every operation is refused. */
	ready: boolean;
	/** This Worker's latest active/streaming rows. */
	active: SessionInfo[];
	/** The last capability report this Worker answered. Kept so a transient
	 * failure degrades to stale-but-usable instead of removing its Projects from
	 * navigation. */
	info: WorkerInfo | null;
	/** Event subscription to `link`, dropped with the slot so a replaced or
	 * refused link can never write into a successor's delivery state. */
	unsubscribe: () => void;
}

export class Daemon {
	private connections = new Set<Connection>();
	private wss: WebSocketServer | null = null;
	private httpServer: HttpServer | null = null;
	private port: number | undefined;
	private assetSource!: AssetSource;
	private staticRoots = new Set<string>();
	private logger: TrafficLogger | null = null;
	private devMode = false;
	private workerInstance: Worker | null = null;
	private registry = new WorkerRegistry();
	private slots = new Map<string, WorkerSlot>();
	/** The Worker registration endpoint, outside the asset surface. */
	private workerWss: WebSocketServer | null = null;
	private workerIpcServer: HttpServer | null = null;
	private workerSocketPath: string | null = null;
	private nextRemoteWorkerId = 0;
	/** Closers for live Worker links: shutdown drops them first, so a Worker
	 * cannot re-register against a server that is going away. */
	private peerClosers = new Map<string, () => void>();
	/** Serialized form of the last published directory, so an unchanged snapshot
	 * is not re-sent. */
	private publishedDirectory: string | null = null;
	private workerInfoTimeoutMs = DEFAULT_WORKER_INFO_TIMEOUT_MS;

	async start(options: DaemonOptions = {}): Promise<void> {
		this.port = options.port;
		this.devMode = options.dev ?? false;
		this.workerInfoTimeoutMs = options.workerInfoTimeoutMs ?? DEFAULT_WORKER_INFO_TIMEOUT_MS;
		this.workerSocketPath = options.workerSocketPath ?? null;

		// Injectable embedded assets (test seam); otherwise the bundled web
		// assets serve when no --web-root is given (single-file distribution).
		const embedded =
			options.embeddedAssets ??
			(!options.webRoot && Object.keys(embeddedAssets).length > 0
				? (embeddedAssets as Record<string, string>)
				: null);
		this.assetSource = embedded
			? createEmbeddedAssetSource(embedded)
			: createDiskAssetSource(options.webRoot ?? join(import.meta.dirname, "../../dist/web"));
		// A Project id may not collide with a top-level asset name: the server
		// would serve the asset instead of the Project's page. `assets` is
		// vite's output dir, present in every build. The Daemon owns this list
		// because it owns the asset surface; the Worker enforces it at
		// registration.
		this.staticRoots = new Set(["assets", ...this.assetSource.rootNames()]);
		// The registry is the atomic name-claim authority, so the reserved set
		// belongs to it: a remote Worker's `assets` claim must fail exactly like the
		// local Worker's startup check, before any name of that set is published.
		this.registry = new WorkerRegistry({ reserved: this.staticRoots });

		if (options.logPath) {
			this.logger = TrafficLogger.open(options.logPath);
		}

		// Execution ownership starts before serving: project configuration,
		// runtime dependencies, and the Session-id uniqueness check all fail
		// startup here rather than on the first request. Project names are
		// claimed through the directory, so a collision is resolved — or a
		// conflicting explicit name is refused — before any Project is served.
		this.registry.onChange(() => this.publishDirectory());
		// A standalone daemon hosts no Worker: it serves whatever registers. The
		// combined invocation still hosts one by default.
		if (options.localWorker !== false) {
			const worker = await Worker.create({
				...options,
				reservedProjectIds: this.staticRoots,
				claimProjectNames: (planned) =>
					this.registry
						.register(
							LOCAL_WORKER_ID,
							planned.map((project) => ({ name: project.suggestedName, explicit: project.explicit })),
						)
						.projects.slice(),
			});
			this.workerInstance = worker;
			this.serveWorkerLink(LOCAL_WORKER_ID, new LocalWorkerLink(worker), worker.listActiveSessions());
			// Prime the row metadata before the directory names these Projects: a
			// launcher read is unscoped and carries no catalogue to enrich them later.
			await this.readWorkerInfo(this.slots.get(LOCAL_WORKER_ID)!);
		}

		await this.startServer();
	}

	/** The local Worker this Daemon hosts. In-process composition (ADR 18). */
	get worker(): Worker {
		if (!this.workerInstance) throw new Error("Daemon is not started");
		return this.workerInstance;
	}

	/** The Worker/Project directory this Daemon serves (ADR 18). */
	get directory(): WorkerRegistry {
		return this.registry;
	}

	/**
	 * Serve one registered Worker. The link outlives registration handling so
	 * late frames from a replaced registration can be recognized and dropped.
	 */
	serveWorkerLink(workerId: string, link: WorkerLink, initialActive: SessionInfo[] = [], ready = true): void {
		// A Worker id can be retried on the same socket after a refused
		// registration; the previous slot never owns a name, so replacing it
		// only drops its event subscription.
		this.slots.get(workerId)?.unsubscribe();
		const slot: WorkerSlot = {
			link,
			ready,
			active: initialActive,
			info: null,
			unsubscribe: link.onEvent((event) => this.onWorkerEvent(workerId, event)),
		};
		this.slots.set(workerId, slot);
		// A ready slot makes its claimed names routable, so the directory must
		// announce them here even when registration's own change was held back
		// (a registration can be claimed before its link exists). An unready slot
		// publishes nothing: the `ready` handshake does that.
		if (ready) this.publishDirectory();
	}

	/** Stop serving a Worker: its Projects become unavailable, its observations
	 * end, and delivery from the old link is dropped by generation. */
	dropWorker(workerId: string): void {
		const slot = this.slots.get(workerId);
		if (!slot) return;
		const registration = this.registry.registrationOf(workerId);
		// End the observations this registration authorized before its names are
		// released: their accesses belong to a link that is going away, so an
		// observation must not outlive it (ADR 18).
		if (registration) {
			for (const conn of this.connections) conn.releaseAuthorizedBy(registration.authorization);
		}
		slot.unsubscribe();
		this.slots.delete(workerId);
		// `unregister` publishes the directory through its change listener: the
		// slot is already gone, so the snapshot no longer names this Worker.
		this.registry.unregister(workerId);
		this.publishActiveSessions();
	}

	/** Returns the address the server is listening on, or null if not started. */
	get address(): { port: number; host: string } | null {
		const address = this.httpServer?.address();
		// A server that has not bound yet — or whose bind failed — reports no
		// address; only a listening TCP listener has a port to name.
		if (address === null || address === undefined || typeof address === "string") return null;
		return { port: address.port, host: address.address };
	}

	async dispose(): Promise<void> {
		await this.stopServer();
		if (this.logger) {
			this.logger.dispose();
			this.logger = null;
		}
		const slots = [...this.slots.values()];
		this.slots.clear();
		for (const slot of slots) slot.unsubscribe();
		const worker = this.workerInstance;
		this.workerInstance = null;
		await Promise.all(slots.map((slot) => slot.link.dispose()));
		// A withdrawn (poisoned) Worker has no slot left, so the loop above never
		// reached it. Its claims stay retained until process exit; this only reports
		// the failure instead of hiding it.
		await worker?.dispose().catch(() => {});
	}

	// ── Routing ───────────────────────────────────────────────────────────

	/** The registration that owns a Project name. Throws for an unknown or
	 * unavailable Project, so no operation can target a retired owner. */
	private ownerOf(projectId: string): WorkerRegistration {
		const owner = this.registry.ownerOf(projectId);
		if (!owner) throw new Error(`Unknown project: ${projectId}`);
		// A claimed-but-not-ready Worker is as unusable as an absent one: the
		// directory does not name its Projects yet, so no client can legitimately
		// address them.
		if (!this.slots.get(owner.workerId)?.ready) throw new Error(`Project is unavailable: ${projectId}`);
		return owner;
	}

	private linkFor(projectId: string): WorkerLink {
		const owner = this.ownerOf(projectId);
		const slot = this.slots.get(owner.workerId);
		if (!slot) throw new Error(`Project is unavailable: ${projectId}`);
		return slot.link;
	}

	/** The link a command may run on, checked against the client's binding. A
	 * command composed against a replaced registration is refused instead of
	 * executing on the new owner's unrelated Session (ADR 18). */
	private linkForTarget(target: OperationTarget): WorkerLink {
		const owner = this.ownerOf(target.projectId);
		if (target.authorization !== owner.authorization) {
			throw new Error(`Project ${target.projectId} is now served by a different registration; reopen it`);
		}
		const slot = this.slots.get(owner.workerId);
		if (!slot) throw new Error(`Project is unavailable: ${target.projectId}`);
		return slot.link;
	}

	/** Reject a Project operation whose client named a superseded registration.
	 * An omitted binding is a raw client that never received the directory; the
	 * browser always sends one. */
	private requireAuthorization(projectId: string, authorization: string | undefined): void {
		if (authorization === undefined) return;
		const owner = this.ownerOf(projectId);
		if (authorization !== owner.authorization) {
			throw new Error(`Project ${projectId} is now served by a different registration; reopen it`);
		}
	}

	// ── Delivery ──────────────────────────────────────────────────────────

	private pushAll(frame: Record<string, unknown>): void {
		for (const conn of this.connections) conn.push(frame);
	}

	/** The authoritative directory: every client gets the current snapshot when
	 * it connects, and each later change is published in order.
	 *
	 * Only ready registrations appear. Name claiming happens before the Worker
	 * can answer, so an unready claim is held back and published by the `ready`
	 * acknowledgement instead. A client that refreshes `getDaemonInfo` on the
	 * directory change therefore always sees a Worker that can report itself.
	 *
	 * A change that leaves the visible snapshot identical is not published: a
	 * registration claimed before its link exists, and any redundant trigger,
	 * would otherwise make every client re-read a directory that did not move. */
	private publishDirectory(): void {
		const workers = this.directorySnapshot();
		const key = JSON.stringify(workers.map((w) => [w.workerId, w.generation, w.projects]));
		if (key === this.publishedDirectory) return;
		this.publishedDirectory = key;
		this.pushAll({ kind: "workers_changed", workers });
	}

	/** The registrations a client may see. A claim made mid-initialization owns
	 * its names but cannot answer for them yet, so the connect-time snapshot and
	 * every later change use the same filter. */
	private directorySnapshot(): WorkerRegistration[] {
		return this.registry.snapshot().workers.filter((worker) => this.slots.get(worker.workerId)?.ready === true);
	}

	/** One Worker's active rows changed: publish the union the daemon serves,
	 * so a client never sees one Worker's snapshot erase another's. */
	private publishActiveSessions(): void {
		this.pushAll({ kind: "active_sessions_changed", sessions: this.aggregateActiveSessions() });
	}

	private aggregateActiveSessions(): SessionInfo[] {
		const rows: SessionInfo[] = [];
		for (const slot of this.slots.values()) rows.push(...slot.active);
		return rows.sort(compareSessionRows);
	}

	/** One Worker's capability report, bounded and failure-tolerant. A stalled or
	 * failing Worker yields its last successful report, so its Projects stay
	 * navigable and every other Worker's request is unaffected. */
	private async readWorkerInfo(slot: WorkerSlot): Promise<WorkerInfo | null> {
		try {
			const info = await withDeadline(slot.link.info(), this.workerInfoTimeoutMs);
			slot.info = info;
			return info;
		} catch {
			return slot.info;
		}
	}

	private onWorkerEvent(workerId: string, event: WorkerEvent): void {
		const slot = this.slots.get(workerId);
		// A retired registration's late event must not rewrite delivery state.
		if (!slot) return;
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
				break;
			}
			case "active_sessions_changed":
				slot.active = event.sessions;
				this.publishActiveSessions();
				break;
			case "pinned_models_changed":
				// The client re-reads the addressed Project's Worker; a Daemon-wide
				// union would name a list no Project on screen is running.
				this.pushAll({ kind: "pinned_models_changed" });
				break;
			case "unavailable":
				// A poisoned Worker retained its storage and Session-id claims, so it
				// can never serve again (ADR 18). Withdraw the registration: its names
				// leave the directory, its observations end, and a replacement process
				// can claim the names instead of finding them owned by a dead Worker.
				this.dropWorker(workerId);
				break;
		}
	}

	/**
	 * Start a Document observation for an addressed Session, returning the
	 * observation id and the Session reference. The Worker owns acquisition and
	 * the returned lease; this method only binds delivery to the registration
	 * that owns the Project and installs the observation on the Connection. A
	 * socket that closed while the open was in flight owns no demand, so no
	 * observation is started for it.
	 */
	private async observe(
		conn: Connection,
		link: WorkerLink,
		target: OperationTarget,
		cursor: PrefixCursor | null,
		observation?: string,
	): Promise<{ observation: string; session: SessionRef } | null> {
		if (conn.isDisposed) return null;
		// Delivery and cache eligibility both bind to the registration that owns
		// the Project, including the daemon incarnation (ADR 18).
		const authorization = this.registry.ownerOf(target.projectId)?.authorization ?? null;
		return conn.observe({
			observation,
			authorization,
			open: (id, sink) => link.observeSession({ target, observation: id, cursor }, sink),
		});
	}

	// ── Daemon verbs (called by Connection) ───────────────────────────────

	private daemonVerbs: DaemonVerbs = {
		/** Resolve-or-activate a Session address and start observing it. The
		 * client's captured registration is checked before the Worker is reached,
		 * so an open composed against a replaced registration fails instead of
		 * being served by the Project's new owner (ADR 18). */
		openSession: async (projectId, stem, conn, cursor, requestedObservation, authorization) => {
			this.requireAuthorization(projectId, authorization);
			const owner = this.ownerOf(projectId);
			const link = this.linkFor(projectId);
			// Cache eligibility is bound to the registration that authorized it
			// (ADR 18): equal Project name and sessionId under a fresh registration
			// prove nothing about the content, so the cursor is dropped and the
			// client receives a full replace.
			const authorized = this.registry.authorizes(projectId, cursor?.authorization);
			const target: OperationTarget = { projectId, stem, authorization: owner.authorization };
			return this.observe(conn, link, target, authorized ? (cursor ?? null) : null, requestedObservation);
		},

		/**
		 * Create a Session and admit its first prompt. Creation is a command, not
		 * an observation: the caller starts observing the returned address, and an
		 * already-running turn is covered by that initial sync.
		 */
		newSession: async (projectId, text, options) => {
			// Creation admits a prompt, so it is bound like a command: a
			// replacement registration must not receive it.
			this.requireAuthorization(projectId, options?.authorization);
			return this.linkFor(projectId).createSession(projectId, text, {
				images: options?.images,
				model: options?.model,
				thinkingLevel: options?.thinkingLevel,
			});
		},

		/** One explicitly targeted Session command. The Worker holds the
		 * Activation for the command's whole lifetime. */
		prompt: (target, text, images) => this.linkForTarget(target).prompt(target, text, images),
		abort: (target) => this.linkForTarget(target).abort(target),
		discardSteer: (target) => this.linkForTarget(target).discardSteer(target),
		setModel: (target, provider, modelId) => this.linkForTarget(target).setModel(target, provider, modelId),
		setThinkingLevel: (target, level) => this.linkForTarget(target).setThinkingLevel(target, level),
		renameSession: (target, name) => this.linkForTarget(target).renameSession(target, name),
		setLabel: (target, entryId, label) => this.linkForTarget(target).setLabel(target, entryId, label),
		navigate: (target, entryId) => this.linkForTarget(target).navigate(target, entryId),
		recoverTurn: (target) => this.linkForTarget(target).recoverTurn(target),

		listSessions: (projectId, max, cursor) => this.linkFor(projectId).listSessions(projectId, max, cursor),

		listActiveSessions: () => this.aggregateActiveSessions(),

		closeSession: async (projectId, stem, authorization) => {
			this.requireAuthorization(projectId, authorization);
			await this.linkFor(projectId).closeSession(projectId, stem);
		},

		archiveSession: async (projectId, stem, authorization) => {
			this.requireAuthorization(projectId, authorization);
			await this.linkFor(projectId).archiveSession(projectId, stem);
		},

		listFiles: (prefix, projectId) => this.linkFor(projectId).listFiles(prefix, projectId),

		readFile: (projectId, path, state) => this.linkFor(projectId).readFile(path, state),

		listDirectory: (projectId, path, state) => this.linkFor(projectId).listDirectory(path, state),

		gitShow: (target, commit) => this.linkForTarget(target).gitShow(target, commit),

		gitBase: (projectId, directory, commit) => this.linkFor(projectId).gitBase(directory, commit),

		gitDiff: (projectId, directory, oldState, newState) =>
			this.linkFor(projectId).gitDiff(directory, oldState, newState),

		getDaemonInfo: async (projectId) => {
			const projects = this.directoryProjects();
			// The launcher renders Projects and active Sessions only, so an unscoped
			// read carries no execution-backed catalogue. A Project's catalogue is
			// read on commit, scoped to the Worker that serves it.
			if (projectId === undefined) {
				return {
					projects,
					models: [],
					pinnedModels: [],
					visibleModels: [],
					thinkingLevels: [],
					devMode: this.devMode,
				};
			}
			const slot = this.slots.get(this.ownerOf(projectId).workerId);
			if (!slot) throw new Error(`Project is unavailable: ${projectId}`);
			const info = await this.readWorkerInfo(slot);
			if (!info) throw new Error(`Project is unavailable: ${projectId}`);
			return {
				projects,
				models: info.models,
				pinnedModels: info.pinnedModels,
				visibleModels: info.visibleModels,
				thinkingLevels: info.thinkingLevels,
				devMode: this.devMode,
			};
		},

		// Pinned models belong to a Worker's `enabledModels` scope, so the write
		// names the Project whose Worker is written.
		setModelPinned: (projectId, provider, modelId, pinned) =>
			this.linkFor(projectId).setModelPinned(provider, modelId, pinned),
	};

	/** The Project rows a client may navigate to. The directory owns the names;
	 * a ready Worker's last report enriches them with cwd and defaults. A Worker
	 * that never answered still contributes addressable rows. */
	private directoryProjects(): ProjectInfo[] {
		const projects: ProjectInfo[] = [];
		for (const worker of this.registry.snapshot().workers) {
			const slot = this.slots.get(worker.workerId);
			if (!slot?.ready) continue;
			for (const name of worker.projects) {
				const known = slot.info?.projects.find((project) => project.id === name);
				projects.push(known ?? { id: name, cwd: "", defaultModel: null, defaultThinkingLevel: null });
			}
		}
		return projects;
	}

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

	/**
	 * Bind the web listener once. Resolves on `listening`, rejects on a bind
	 * failure: an unhandled `error` event on the HTTP server would crash the
	 * process, and a bind failure is a role or configuration decision, never a
	 * reason to die (ADR 18).
	 */
	private listenOnce(port: number): Promise<void> {
		const server = this.httpServer;
		if (!server) return Promise.reject(new Error("HTTP server is not created"));
		return new Promise<void>((resolve, reject) => {
			const onError = (err: Error) => {
				server.off("listening", onListening);
				reject(err);
			};
			const onListening = () => {
				server.off("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(port, "::");
		});
	}

	/**
	 * Bind the web listener.
	 *
	 * A port chosen from the default range is a preference, not a promise: probing
	 * and binding are separate operations, so a port free a moment ago may belong
	 * to another process now. An `EADDRINUSE` therefore advances to the next
	 * candidate and finally to an OS-assigned port. An explicitly requested port is
	 * the user's choice and is bound exactly once; its conflict is reported rather
	 * than served on a port nobody was told about. Any other bind error fails the
	 * start with its own code.
	 */
	private async listen(): Promise<void> {
		const requested = this.port;
		const candidates: number[] = [];
		if (requested === undefined) {
			for (let port = DEFAULT_PORT_RANGE.start; port < DEFAULT_PORT_RANGE.end; port++) candidates.push(port);
		} else {
			candidates.push(requested);
		}

		for (const port of candidates) {
			try {
				await this.listenOnce(port);
				this.port = this.address?.port ?? port;
				return;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
			}
		}
		if (requested !== undefined) throw new Error(`Web port ${requested} is already in use`);
		// Every preferred port is taken: a launch with no preference gets an
		// ephemeral one instead of failing.
		await this.listenOnce(0);
		this.port = this.address?.port ?? 0;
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

		// Two upgrade surfaces on one port: browser Connections and Worker
		// registrations. They never share a socket, so routing is a path check at
		// the upgrade, not a frame heuristic.
		const wss = new WebSocketServer({ noServer: true });
		this.workerWss = new WebSocketServer({ noServer: true });
		this.wss = wss;

		this.httpServer.on("upgrade", (req, socket, head) => {
			const path = (req.url ?? "").split("?")[0];
			if (path === WORKER_ENDPOINT) {
				this.workerWss?.handleUpgrade(req, socket, head, (ws) => this.onWorkerSocket(ws));
				return;
			}
			wss.handleUpgrade(req, socket, head, (ws) => this.onClientSocket(ws));
		});

		// The UNIX socket carries Worker registration only: it is the discovery
		// address a local Worker knows without configuration, and it never serves
		// the browser surface.
		if (this.workerSocketPath) await this.startWorkerSocket(this.workerSocketPath);

		await this.listen();
	}

	/** Bind the Worker registration socket. A local Worker connects to this
	 * path, so joining a running daemon needs no port guess. */
	private async startWorkerSocket(path: string): Promise<void> {
		// The default socket lives under `$HOME/.pi`, which nothing else creates
		// when this process hosts no Worker: a missing parent binds as EACCES.
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const ipcWss = new WebSocketServer({ noServer: true });
		const server = createServer();
		server.on("upgrade", (req, socket, head) => {
			const reqPath = (req.url ?? "").split("?")[0];
			if (reqPath !== WORKER_ENDPOINT) {
				socket.destroy();
				return;
			}
			ipcWss.handleUpgrade(req, socket, head, (ws) => this.onWorkerSocket(ws));
		});
		await new Promise<void>((resolve, reject) => {
			const onError = (err: Error) => reject(err);
			server.once("error", onError);
			server.listen(path, () => {
				server.off("error", onError);
				resolve();
			});
		});
		this.workerIpcServer = server;
	}

	/** Accept one browser Connection: directory authority first, then pushes. */
	private onClientSocket(ws: WebSocket): void {
		const conn = new Connection(ws, this.daemonVerbs, this.logger, this.devMode);
		this.connections.add(conn);
		// Delivery is bound to the registration that authorized an observation:
		// a replacement registration must not feed the previous owner's Documents
		// to its clients (ADR 18).
		conn.setDeliveryGuard((authorization) =>
			authorization === null ? true : this.registry.hasAuthorization(authorization),
		);
		// Directory authority before anything else: the snapshot is the starting
		// point every later change is ordered after. It is filtered the same way a
		// later change is: a Worker still initializing has claimed names but cannot
		// answer for them, and naming them here would advertise Projects whose
		// operations are refused.
		conn.push({ kind: "workers_changed", workers: this.directorySnapshot() });
		ws.on("close", () => {
			// Releasing the observations (and so the Worker accesses) is the
			// Connection's job; execution is not cancelled by a socket close. The drain
			// is not awaited here, but it runs to completion and refuses late work.
			void conn.dispose();
			this.connections.delete(conn);
		});
	}

	/**
	 * Accept one remote Worker: its first request must be `register`, which
	 * claims Project names atomically. Answering that request is what makes the
	 * registration live, so a Worker exists before any operation can be routed
	 * to it. A disconnect releases the name claim and ends its observations.
	 */
	private onWorkerSocket(ws: WebSocket): void {
		const workerId = `worker-${++this.nextRemoteWorkerId}`;
		const peer = new LinkPeer(webSocketLink(ws));
		let link: RemoteWorkerLink | null = null;
		let registered = false;

		peer.onRequest(async (frame) => {
			// Discovery handshake: a live listener is not necessarily a compatible
			// bridge daemon, so a local Worker proves both before joining.
			if (frame.verb === "ping") return { protocol: WORKER_PROTOCOL_VERSION };
			// Readiness boundary: claiming names makes them owned but not yet
			// answerable, so the Worker publishes itself only once it can serve.
			if (frame.verb === "ready") {
				const slot = registered ? this.slots.get(workerId) : undefined;
				if (!slot) throw new Error(`Worker is not registered: ${workerId}`);
				if (!slot.ready) {
					// Read the capability report before publishing: a client refreshes
					// `getDaemonInfo` on the directory change, and an unreported Worker
					// would answer the other Projects' reads with no metadata for its own.
					await this.readWorkerInfo(slot);
					slot.ready = true;
					this.publishDirectory();
				}
				return {};
			}
			if (frame.verb !== "register") throw new Error(`Worker is not registered: ${String(frame.verb)}`);
			if (registered) throw new Error(`Worker is already registered: ${workerId}`);
			const advertised = (frame.projects ?? []) as AdvertisedProject[];
			const preferred = frame.preferred as string[] | undefined;
			// The link is usable only once the name claim commits, so the slot exists
			// while the directory change is published. A refused claim removes the
			// slot again: a link that owns no Project must never appear in the
			// delivery aggregation, or `getDaemonInfo` would query it forever. The
			// slot starts unready, so this claim publishes nothing until `ready`.
			const remote = new RemoteWorkerLink(peer);
			this.serveWorkerLink(workerId, remote, [], false);
			let registration: WorkerRegistration;
			try {
				registration = this.registry.register(workerId, advertised, preferred);
			} catch (err) {
				// Remove the slot without publishing: the refused registration claimed
				// no name, so the directory never named it. Its event subscription goes
				// with it — the link stays open to carry the error reply and a retry on
				// the same socket, so leaving the listener behind would accumulate one
				// per refusal.
				this.slots.get(workerId)?.unsubscribe();
				this.slots.delete(workerId);
				throw err;
			}
			link = remote;
			registered = true;
			return { workerId, generation: registration.generation, projects: registration.projects };
		});

		this.peerClosers.set(workerId, () => peer.dispose(new Error("Worker disconnected")));
		peer.onClose(() => {
			this.peerClosers.delete(workerId);
			const remote = link;
			// A Worker that never completed registration claimed nothing.
			if (!registered || !remote) return;
			this.dropWorker(workerId);
		});
	}

	private async stopServer(): Promise<void> {
		// Worker links first: a Worker that reconnects during shutdown must not
		// register against a server that is already going away.
		for (const close of this.peerClosers.values()) close();
		this.peerClosers.clear();
		for (const ws of this.wss?.clients ?? []) ws.close();
		this.wss?.close();
		this.wss = null;
		for (const ws of this.workerWss?.clients ?? []) ws.close();
		this.workerWss?.close();
		this.workerWss = null;
		if (this.workerIpcServer) {
			const server = this.workerIpcServer;
			this.workerIpcServer = null;
			await new Promise<void>((resolve) => server.close(() => resolve()));
			// The socket file outlives the listener; removing it here is what makes
			// the next launch see "absent" rather than "stale".
			if (this.workerSocketPath) rmSync(this.workerSocketPath, { force: true });
		}
		this.connections.clear();
		if (this.httpServer) {
			return new Promise((resolve) => {
				this.httpServer?.close(() => resolve());
			});
		}
	}
}

/** Fail a promise that does not settle within `ms`. The original promise keeps
 * running; callers only need the deadline, never its late value. */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Worker did not answer in time")), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

/** Active-session rows are ordered newest first; equal timestamps fall back to
 * the address so the aggregate is stable across Workers. */
function compareSessionRows(a: SessionInfo, b: SessionInfo): number {
	const byTime = Date.parse(b.timestamp) - Date.parse(a.timestamp);
	if (byTime !== 0) return byTime;
	if (a.projectId !== b.projectId) return a.projectId < b.projectId ? -1 : 1;
	return a.stem < b.stem ? 1 : a.stem > b.stem ? -1 : 0;
}
