import { existsSync } from "node:fs";
import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { extname, join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type WebSocket, WebSocketServer } from "ws";
import {
	type BuildMismatch,
	buildLabel,
	type Failure,
	type ServerPushMessage,
	type SessionInfo,
	type SessionRef,
} from "../core/index.ts";
import { buildStamp } from "../version.ts";
import type { AsrCredentialProvider } from "./asr-credentials.ts";
import { createAsrCredentialProvider } from "./asr-credentials.ts";
import { type AssetSource, createDiskAssetSource, createEmbeddedAssetSource } from "./asset-source.ts";
import { createDaemonInfoPublication, type DaemonInfoPublication } from "./daemon-info/index.ts";
import embeddedAssets from "./embedded-assets.ts";
import { TrafficLogger } from "./logger.ts";
import { setDaemonTitle } from "./process-title.ts";
import { createQueuePublication, type QueuePublication } from "./queue-publication/index.ts";
import { bindWorkerCommands } from "./session-commands.ts";
import { resolveBasePath } from "./settings.ts";
import { buildProjects } from "./storage/index.ts";
import { createTextPolishProvider, TEXT_POLISH_IDENTITY_ENV, type TextPolishProvider } from "./text-polish.ts";
import { Connection, type DaemonVerbs } from "./transport/index.ts";
import type { DaemonSocket } from "./worker/index.ts";
import {
	adoptWorkerHost,
	createWorkerHost,
	type LocalRuntimeFactory,
	type ObservedSession,
	type SessionTarget,
	startDaemonSocket,
	WORKER_REJECTED_CLOSE_CODE,
	type WorkerEvent,
	type WorkerHello,
	type WorkerHost,
	type WorkerHostMode,
	type WorkerObservationSink,
} from "./worker/index.ts";
import { createWorkerRouting, type WorkerRouting } from "./worker-routing/index.ts";

const MIME_TYPES: Record<string, string> = {
	".html": "text/html",
	".js": "text/javascript",
	".css": "text/css",
	".png": "image/png",
	".svg": "image/svg+xml",
	".json": "application/json",
	// The install manifest. Chromium rejects a manifest served as
	// `application/octet-stream`, which is the fallthrough, and then silently
	// reports the app as non-installable.
	".webmanifest": "application/manifest+json",
	".map": "application/json",
};

const DEFAULT_PORT_RANGE = { start: 33334, end: 33340 }; // [33334, 33340)
const AUTH_TIMEOUT_MS = 30_000;

export interface DaemonOptions {
	agentDir?: string;
	port?: number;
	/** URL path for the browser app and socket. Overrides bridge/settings.json. */
	basePath?: string;
	webRoot?: string;
	logPath?: string;
	/** When set, browser sockets must answer the plaintext password challenge
	 * before a Connection is created. Omitted: no authentication. */
	authPassword?: string;
	dev?: boolean;
	/** `--allow` entries: `<path>` or `<id>=<path>` (architecture.md §2). Defaults to
	 * `[process.cwd()]`. Used by the in-process and spawn Worker modes; a
	 * connected Worker brings its own Project set. */
	allow?: string[];
	/** How the Daemon obtains its Workers. Default: one in-process Worker over
	 * `allow`. Several registrations may serve different Projects; the accepted
	 * set becomes the routing table. */
	workerModes?: WorkerHostMode[];
	/** Bind this UNIX socket and accept Worker registrations on it. This is the
	 * discovery address a local Worker dials, so `pi-bridge` in another terminal
	 * can join a running Daemon with no port or URL. Omitted: no dial-in
	 * registrations, which is what a test or an embedder that supplies
	 * `workerModes` wants. */
	registrationSocketPath?: string;
	/** Injectable runtime factory (in-process Worker only). Test seam. */
	runtimeFactory?: LocalRuntimeFactory;
	/** Injectable embedded web assets (default: the bundle-time module).
	 * Test seam for the embedded (single-file) serving path. */
	embeddedAssets?: Record<string, string>;
	/** Shared model runtime (in-process Worker only; tests). */
	modelRuntime?: ModelRuntime;
	/** Idle GC delays in ms (architecture.md §2). Test seam. */
	idleGcMs?: number;
	unflushedIdleGcMs?: number;
	/** Queue publication interval (host/runtime.md §Queue publication). Test seam: the default five
	 * seconds would make every publication test a wait. */
	queuePublishIntervalMs?: number;
}

export class Daemon {
	private connections = new Set<Connection>();
	/** The accepted registrations and the Project id → registration table. The
	 * Daemon holds no Project configuration of its own: the table is the join of
	 * what the Workers advertised and this Daemon accepted (architecture.md §2). */
	private routing: WorkerRouting = createWorkerRouting();
	/** The browser queue frame: the merged slices, their versions, the published
	 * baseline, its revision, and the one publication timer
	 * (host/runtime.md §Queue publication). */
	private queue!: QueuePublication;
	/** The daemon aggregate: the revision, the serialized read, and the
	 * coalescing push. */
	private info!: DaemonInfoPublication;
	private wss: WebSocketServer | null = null;
	private httpServer: HttpServer | null = null;
	/** The dial-in registration listener, when one was requested. */
	private registrationSocket: DaemonSocket | null = null;
	private port: number | undefined;
	private basePath = "/";
	private webRoot: string | undefined;
	private assetSource!: AssetSource;
	private staticRoots = new Set<string>();
	private logger: TrafficLogger | null = null;
	private authPasswordValue: string | null = null;
	private devMode = false;
	private agentDir: string = "";
	/** Dictation credentials (device registration or SAMI minting). Created with
	 * the Daemon so a provider failure never outlives one request; it reads the
	 * access key from the environment at construction. Daemon-global, not
	 * Project state: the browser cannot mint or register. */
	private asrCredentials: AsrCredentialProvider = createAsrCredentialProvider();
	/** Draft rewriting through the upstream text-polish service. The identity path
	 * is resolved lazily against `agentDir`. Daemon-global for the same reason:
	 * the browser cannot speak the upstream protocol. */
	private textPolish: TextPolishProvider = createTextPolishProvider({
		identityPath: () => this.textPolishIdentityPath(),
	});
	/** True once `dispose` began: the Worker link closing during a clean
	 * shutdown is expected, not a withdrawal. */
	private disposing = false;

	/** Publish this Daemon's half of the process title: how many Worker
	 * registrations it routes. The Worker half, when this process hosts one,
	 * arrives from the same title owner and the two compose into
	 * `daemon+worker`. */
	private publishTitle(): void {
		setDaemonTitle({ workers: this.routing.hosts.length });
	}

	async start(options: DaemonOptions = {}): Promise<void> {
		// The Worker establishes pi-core's offline mode (it is the half that
		// creates runtimes and extensions), so a standalone Worker process is
		// covered by the same rule as an embedded one.

		this.port = options.port;
		this.webRoot = options.webRoot;
		this.agentDir = options.agentDir ?? getAgentDir();
		this.basePath = resolveBasePath(this.agentDir, options.basePath);
		this.authPasswordValue = options.authPassword ?? null;
		this.devMode = options.dev ?? false;

		// The two publication owners are created before the first registration:
		// a registration's slices seed the queue, and its acceptance is the first
		// aggregate trigger.
		this.queue = createQueuePublication({
			broadcast: (frame) => this.pushToAll(frame),
			...(options.queuePublishIntervalMs !== undefined ? { intervalMs: options.queuePublishIntervalMs } : {}),
		});
		this.info = createDaemonInfoPublication({
			// The registration's own environment, read per aggregate: its pinned
			// scope is Worker-owned, so a cached value would be a second copy.
			sources: () => this.routing.hosts.map((host) => host.service),
			build: buildStamp,
			broadcast: (frame) => this.pushToAll(frame),
		});

		// Injectable embedded assets (test seam); otherwise the bundled web
		// assets serve when no --web-root is given (single-file distribution).
		const embedded =
			options.embeddedAssets ??
			(!options.webRoot && Object.keys(embeddedAssets).length > 0
				? (embeddedAssets as Record<string, string>)
				: null);
		if (embedded !== null && !options.webRoot) {
			// A source checkout normally has the empty stub here, so this means a
			// previous single-file build left its payload behind and it is now
			// shadowing the disk build. Name the escape hatches instead of serving
			// an old web bundle silently.
			const diskRoot = join(import.meta.dirname, "../../dist/web");
			if (existsSync(join(diskRoot, "index.html"))) {
				console.warn(
					`pi-bridge: serving embedded web assets; ${diskRoot} is present but shadowed. ` +
						"Pass --web-root to serve the disk build (npm run dev does), or run npm run clean.",
				);
			}
		}
		this.assetSource = embedded
			? createEmbeddedAssetSource(embedded)
			: createDiskAssetSource(this.webRoot ?? join(import.meta.dirname, "../../dist/web"));
		// A Project id may not collide with a top-level asset name: the server
		// would serve the asset instead of the Project's page. `assets` is
		// vite's output dir, present in every build.
		this.staticRoots = new Set(["assets", ...this.assetSource.rootNames()]);

		if (options.logPath) {
			this.logger = TrafficLogger.open(options.logPath);
		}

		// The Worker modes decide who owns Project configuration and Session
		// storage. In-process and spawn build their set from `--allow`; a connected
		// Worker advertises its own, and each handshake is validated before any
		// route exists.
		const allow = options.allow ?? [process.cwd()];
		const modes: WorkerHostMode[] = options.workerModes ?? [
			{ kind: "in-process", projects: buildProjects(allow, this.agentDir, this.staticRoots) },
		];

		// The Worker owns Projects, Session storage, the Activation lifetime, pi
		// runtimes, the model catalogue, settings, and the repository surface. The
		// Daemon keeps the asset surface, the Connections, delivery, and the two
		// daemon-global credential services (ASR, text polish).
		await this.startWorkers(modes, options);

		// The dial-in listener is bound before the web listener: a Worker that
		// joins this process should be routable before a browser is told the
		// Daemon exists.
		if (options.registrationSocketPath !== undefined) {
			this.registrationSocket = await startDaemonSocket({
				socketPath: options.registrationSocketPath,
				onWorker: (ws, hello) => this.acceptWorkerSocket(ws, hello),
				webAddress: () => this.webUrl,
			});
		}

		await this.startServer();
	}

	/**
	 * Create every registration and claim its Project names. A registration is
	 * accepted only if every Project it advertises is free: partial acceptance
	 * would make `/<projectId>` ambiguous, so a conflict fails the whole start and
	 * every Worker created so far is disposed.
	 */
	private async startWorkers(modes: WorkerHostMode[], options: DaemonOptions): Promise<void> {
		const created: WorkerHost[] = [];
		try {
			for (const mode of modes) {
				// The callbacks need the host they belong to, but the host only
				// exists after creation; events that arrive before this assignment
				// are dropped rather than attributed to the wrong registration.
				const holder: { host: WorkerHost | null } = { host: null };
				const host = await createWorkerHost({
					mode,
					agentDir: this.agentDir,
					reservedProjectIds: this.staticRoots,
					...(options.modelRuntime !== undefined ? { modelRuntime: options.modelRuntime } : {}),
					...(options.runtimeFactory !== undefined ? { runtimeFactory: options.runtimeFactory } : {}),
					...(options.idleGcMs !== undefined ? { idleGcMs: options.idleGcMs } : {}),
					...(options.unflushedIdleGcMs !== undefined ? { unflushedIdleGcMs: options.unflushedIdleGcMs } : {}),
					onEvent: (event) => {
						if (holder.host !== null) this.onWorkerEvent(holder.host, event);
					},
					onUnavailable: (why) => {
						if (holder.host !== null) void this.onWorkerUnavailable(holder.host, why);
					},
					onBuildMismatch: (mismatch) => this.warnBuildMismatch(mismatch),
				});
				holder.host = host;
				// The host joins the cleanup set before its Projects are validated:
				// the registration whose claim fails must be disposed with the rest,
				// or a spawned Worker leaks past the failed startup — alive, holding
				// its socket and its session-directory claims.
				created.push(host);
				this.routing.claim(host);
			}
		} catch (error) {
			for (const host of created.reverse()) await host.dispose().catch(() => {});
			this.routing.clear();
			throw error;
		}
		// Seed every slice from the Worker's materialized state (see
		// `seedQueue`): a fresh registration can hold persisted queue state.
		await Promise.all(created.map((host) => this.queue.seed(host.service)));
		// Establish the baseline the first Connection's snapshot is seeded from,
		// so the snapshot and the deltas that follow describe one queue.
		this.queue.publish();
		this.publishTitle();
	}

	/**
	 * One Worker dialed in. Adoption validates and wires the link; the Project
	 * claim is then the same all-or-nothing rule a hosted registration uses, so
	 * `/<projectId>` stays unambiguous however the Worker arrived. A refused
	 * registration closes with the rejected code, so the Worker that dialed in
	 * stops instead of reconnecting against a decision that cannot change.
	 */
	private acceptWorkerSocket(ws: WebSocket, hello: WorkerHello): void {
		void this.adoptWorker(ws, hello).catch((error: unknown) => {
			// An adoption that failed outside the refusal paths is a bug, not a
			// decision the Worker could outwait: end the link with the rejected
			// code so the Worker stops and the failure is visible instead of
			// retried into forever.
			this.refuseWorkerSocket(ws, error instanceof Error ? error.message : String(error));
		});
	}

	/**
	 * Close a registration this Daemon will not route. The close code is the
	 * Worker's instruction: the rejected code is terminal (the same handshake
	 * cannot succeed on a retry, so the Worker stops), while a refusal during
	 * shutdown closes gracefully — the Worker should retry the next Daemon, not
	 * die because this one is stopping. The code must be sent while the socket
	 * is still open: after a disposal it can no longer be delivered, and the
	 * Worker would mistake the refusal for a lost link and reconnect forever.
	 */
	private refuseWorkerSocket(ws: WebSocket, reason: string): void {
		console.error(`Daemon: refused a Worker registration: ${reason}`);
		try {
			ws.close(this.disposing ? 1000 : WORKER_REJECTED_CLOSE_CODE, reason);
		} catch {
			// Already gone; the registration was never routed.
		}
	}

	private async adoptWorker(ws: WebSocket, hello: WorkerHello): Promise<void> {
		if (this.disposing) {
			this.refuseWorkerSocket(ws, "daemon is shutting down");
			return;
		}
		// The callbacks need the host they belong to, but the host only exists
		// after adoption; events arriving before this assignment are dropped
		// rather than attributed to the wrong registration.
		const holder: { host: WorkerHost | null } = { host: null };
		const host = await adoptWorkerHost({
			ws,
			hello,
			reservedProjectIds: this.staticRoots,
			onEvent: (event) => {
				if (holder.host !== null) this.onWorkerEvent(holder.host, event);
			},
			onUnavailable: (why) => {
				if (holder.host !== null) void this.onWorkerUnavailable(holder.host, why);
			},
			onBuildMismatch: (mismatch) => this.warnBuildMismatch(mismatch),
		});
		holder.host = host;

		// Shutdown may have begun while the link was being adopted: completing the
		// registration would install routes into a draining Daemon that nothing
		// disposes. Refused — gracefully, so the Worker retries the next Daemon.
		const refusal = this.disposing ? "daemon is shutting down" : this.routing.collision(host.info.projects);
		if (refusal !== null) {
			// Refuse before disposing: the close code must leave while the socket is
			// open, and the host's `dispose` (closeLink) lets the in-flight close
			// handshake finish instead of aborting it. Nothing was routed, so there
			// is nothing to withdraw — dropping the link is the whole refusal.
			this.refuseWorkerSocket(ws, refusal);
			holder.host = null;
			await host.dispose().catch(() => {});
			return;
		}

		this.routing.claim(host);
		// Seed before the aggregate is published: a dial-in registration can hold
		// persisted queue state, and an empty default would hide it.
		await this.queue.seed(host.service);
		this.publishTitle();
		// A newly registered Worker changes the aggregate: its Projects, its
		// catalogue, and the pinned scope's union. Publishing is unconditional
		// rather than diffed — a registration moves once per process.
		this.info.schedule();
		this.queue.request();
	}

	/** Returns the address the server is listening on, or null if not started. */
	get address(): { port: number; host: string } | null {
		if (!this.httpServer) return null;
		const addr = this.httpServer.address() as AddressInfo;
		return { port: addr.port, host: addr.address };
	}

	/** The banner appends a slash-led alias to this URL, also advertised by discovery. */
	get webUrl(): string | null {
		const addr = this.address;
		return addr === null ? null : `http://localhost:${addr.port}${this.basePath.slice(0, -1)}`;
	}

	/** The password browser sockets must present, or null when auth is off.
	 * The CLI reads it to append the magic-URL fragment to the startup banner. */
	get authPassword(): string | null {
		return this.authPasswordValue;
	}

	/** The Worker registrations this Daemon accepted (diagnostics). */
	get registrations(): Array<{ id: string; incarnation: string; generation: number }> {
		return this.routing.hosts.map((host) => host.service.registration);
	}

	/** Every Project id this Daemon routes to a registration (diagnostics). */
	get projectIds(): string[] {
		return [...this.routing.projectIds];
	}

	/** The global queue as the registrations report it now (diagnostics, tests). */
	async listQueue(): Promise<SessionInfo[]> {
		return [...(await this.routing.listQueue())];
	}

	/** Stop serving and drain. Idempotent. The connection set is snapshotted
	 * first: every Connection's transition drain is awaited after the server
	 * stops, so an attachment transition still in flight when the socket
	 * closed settles before the daemon's teardown returns. */
	async dispose(): Promise<void> {
		this.disposing = true;
		// Stop announcing before anything they own is torn down: a pending
		// publication would otherwise read a drained registration set.
		this.queue?.dispose();
		this.info?.dispose();
		// Stop accepting registrations first: a Worker that joined during teardown
		// would be routed to a Daemon that is already draining. Closing the
		// listener drops the links without asking those Workers to stop — their
		// runtimes belong to their own processes.
		await this.registrationSocket?.close().catch(() => {});
		this.registrationSocket = null;
		const connections = [...this.connections];
		await this.stopServer();
		await Promise.allSettled(connections.map((conn) => conn.dispose()));
		if (this.logger) {
			this.logger.dispose();
			this.logger = null;
		}
		const workers = [...this.routing.hosts];
		this.routing.clear();
		setDaemonTitle(null);
		await Promise.allSettled(workers.map((host) => host.dispose()));
	}

	/** A Worker-reported state change. The Worker reports rows and occurrences;
	 * the Daemon owns aggregation, the publication interval, and addressing the
	 * frames (host/runtime.md §Queue publication). */
	private onWorkerEvent(host: WorkerHost, event: WorkerEvent): void {
		if (event.kind === "queue_changed") {
			this.queue.apply(host.service, event);
			return;
		}
		if (event.kind === "history_changed") {
			this.queue.invalidateHistory(event.projectId);
			return;
		}
		if (event.kind === "session_settled") {
			// An occurrence, not queue state: delivered immediately so a run shorter
			// than the publication interval still announces itself. The outcome
			// travels unfiltered — a Stop or a failure is a fact, and what to do
			// about it is the client's policy (host/runtime.md §Queue publication).
			this.pushToAll({
				kind: "session_settled",
				session: event.session,
				outcome: event.outcome,
				...(event.name !== undefined ? { name: event.name } : {}),
			});
			return;
		}
		if (event.kind === "pinned_models_changed") {
			// The pinned scope is Worker-owned and the picker shows the union over
			// every registration, so the Daemon re-states its whole aggregate: one
			// frame carries the pinned verdict and the lists it sits beside.
			this.info.schedule();
		}
	}

	/** A registration from another build is reported, not refused: the Daemon is
	 * canonical, so this is the one place that knows the pair, and the operator is
	 * the only one who can act on it. */
	private warnBuildMismatch(mismatch: BuildMismatch): void {
		const peer = mismatch.peer === null ? "an unknown build" : buildLabel(mismatch.peer);
		console.warn(
			`Daemon: worker runs ${peer}, this daemon is ${buildLabel(mismatch.own)}; continuing — restart the worker if behavior looks wrong.`,
		);
	}

	/** The Worker can serve nothing more: withdraw its routes so no browser sees
	 * Projects that would answer every operation with a refusal. The Worker
	 * process keeps its runtimes; a reconnect is a new registration. */
	private async onWorkerUnavailable(host: WorkerHost, why: Failure): Promise<void> {
		// A link that closes because this Daemon is stopping is not a failure.
		if (this.disposing) return;
		if (!this.routing.hosts.includes(host)) return;
		// Withdraw exactly this registration's Projects: the other Workers keep
		// serving, so a failure is scoped to the execution that failed.
		const withdrawn = this.routing.withdraw(host);
		// Its rows leave the queue; the removal rides the next publication, and
		// no completion is announced for them.
		this.queue.forget(host.service);
		this.publishTitle();
		// Announce the loss before anything describes it. This runs synchronously
		// inside the withdrawal, ahead of the observation closes the link's own
		// teardown sinks (the same tick, after the listeners return) and ahead of
		// the aggregate read (a later task): a client that hears this first can
		// say why an address vanished and can land on the launcher directly
		// instead of a Project home that the next frame removes.
		if (withdrawn.length > 0) {
			this.pushToAll({ kind: "worker_unavailable", projectIds: withdrawn, failure: why });
		}
		// Its Projects are no longer routable, so an open tab must not keep
		// offering them: the aggregate is re-stated without them.
		this.info.schedule();
		console.error(`Daemon: worker unavailable, routes withdrawn: ${why.message}`);
		await host.dispose().catch(() => {});
	}

	// ── Broadcasts ────────────────────────────────────────────────────────

	private pushToAll(frame: ServerPushMessage): void {
		for (const conn of this.connections) conn.push(frame);
	}

	/** Where the text-polish guest identity lives: the operator's override, else a
	 * file beside the bridge settings. Never inside a Project: it is a daemon
	 * credential (a private key), not repository content. */
	private textPolishIdentityPath(): string {
		const override = process.env[TEXT_POLISH_IDENTITY_ENV];
		if (override !== undefined && override !== "") return override;
		return join(this.agentDir, "bridge", "wxime-identity.json");
	}

	// ── Daemon verbs (called by Connection) ───────────────────────────────

	/** Attach `conn` to one Worker observation: the Connection mints the
	 * attachment generation and supplies the frame sink before the observation
	 * exists, so the initial sync it emits during acquisition already belongs to
	 * the new attachment. The returned generation and target are what the
	 * transition's reply names. */
	private async attach(
		host: WorkerHost,
		conn: Connection,
		open: (sink: WorkerObservationSink) => Promise<ObservedSession>,
		operationId?: string,
	): Promise<{ target: SessionTarget; generation: number }> {
		return conn.attach(async (sink) => {
			const observed = await open(sink);
			// The commands name the target this observation serves: a later
			// transition cannot retarget them, and the Worker refuses a target
			// whose Activation ended instead of reaching its successor. They are
			// bound to the Worker that served the observation, so a command can
			// never be sent to a different registration that happens to serve the
			// same address.
			return {
				target: observed.target,
				observation: observed.observation,
				commands: bindWorkerCommands(host.service, observed.target, observed.observation),
			};
		}, operationId);
	}

	private daemonVerbs: DaemonVerbs = {
		listSessions: (projectId, max, cursor, parentStem) =>
			this.routing.require(projectId).service.listSessions(projectId, max, cursor ?? null, parentStem ?? null),

		listQueue: () => this.routing.listQueue(),

		setSessionLocation: async (projectId, stem, location) => {
			await this.routing.require(projectId).service.setSessionLocation({ projectId, stem }, location);
		},

		openSession: async (projectId, stem, conn, cursor) => {
			const host = this.routing.require(projectId);
			const attached = await this.attach(host, conn, (sink) =>
				host.service.observeSession({ projectId, stem }, { cursor: cursor ?? null, sink }),
			);
			return { session: sessionRefOf(attached.target), generation: attached.generation };
		},

		newSession: async (projectId, conn, text, options, attribution) => {
			const host = this.routing.require(projectId);
			const attached = await this.attach(
				host,
				conn,
				(sink) => host.service.createSession(projectId, { text, ...options, sink }),
				attribution.operationId,
			);
			return { session: sessionRefOf(attached.target), generation: attached.generation };
		},

		detach: (conn) => {
			conn.detach();
		},

		trashSession: async (projectId, stem) => {
			await this.routing.require(projectId).service.trashSession({ projectId, stem });
			// The row leaves the Project's history too; the queue change came
			// from the Worker.
			this.queue.invalidateHistory(projectId);
		},

		sessionsChanged: (projectId) => this.queue.invalidateHistory(projectId),

		// The browser cannot mint a SAMI token or register a device; it gets the
		// result and never the access key. See asr-credentials.ts.
		asrCredentials: () => this.asrCredentials.get(),

		// The browser cannot speak the polish protocol either (AES-ECB, secp128r1
		// ECDH, signed headers); only the draft crosses this socket. See
		// text-polish.ts.
		textPolish: (text: string) => this.textPolish.polish(text),

		// Everything below is Worker-owned: Project files, Git, the model
		// catalogue, and the global settings scope. The Daemon forwards the request
		// and the reply unchanged, because a remote Worker's filesystem is not
		// reachable from here.
		listFiles: (prefix, projectId) => this.routing.require(projectId).service.listFiles(prefix, projectId),
		readFile: (path, state, encoding) => this.routing.forPath(path).service.readFile(path, state, encoding),
		listDirectory: (path, state) => this.routing.forPath(path).service.listDirectory(path, state),
		gitShow: (commit, cwd) =>
			this.routing.forPath(cwd ?? process.cwd()).service.gitShow(commit, cwd ?? process.cwd()),
		gitBase: (directory, commit) => this.routing.forPath(directory).service.gitBase(directory, commit),
		gitDiff: (directory, oldState, newState) =>
			this.routing.forPath(directory).service.gitDiff(directory, oldState, newState),
		gitHistory: (directory, options) => this.routing.forPath(directory).service.gitHistory(directory, options),
		gitRefs: (directory) => this.routing.forPath(directory).service.gitRefs(directory),
		gitResetPreview: (directory, target) =>
			this.routing.forPath(directory).service.gitResetPreview(directory, target),
		gitReset: (directory, target, options) =>
			this.routing.forPath(directory).service.gitReset(directory, target, options),

		getDaemonInfo: async () => ({
			...(await this.info.read()),
			devMode: this.devMode,
		}),

		setPinnedModels: (models) => {
			// The pinned scope is Worker-global; with several registrations the
			// last writer would otherwise silently drop the others' view, so the
			// replacement is broadcast to every registered Worker.
			return Promise.all(this.routing.hosts.map((host) => host.service.setPinnedModels(models))).then(
				() => undefined,
			);
		},
	};

	// ── Server ────────────────────────────────────────────────────────────

	/** Gate one browser socket behind the optional plaintext password. The
	 * Connection and its queue snapshot do not exist until `auth_ok`, so an
	 * unauthenticated socket receives no protocol frames. A wrong password
	 * keeps the socket open for another attempt. */
	private authenticateSocket(ws: WebSocket, password: string): void {
		let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
			ws.close();
		}, AUTH_TIMEOUT_MS);
		const send = (frame: object) => {
			this.logger?.log("out", frame);
			try {
				ws.send(JSON.stringify(frame));
			} catch {
				// Socket already closed.
			}
		};
		const onClose = () => {
			if (timer !== null) clearTimeout(timer);
			timer = null;
		};
		const onMessage = (data: unknown) => {
			let frame: unknown;
			try {
				frame = JSON.parse(String(data));
			} catch {
				send({ kind: "auth_failed" });
				return;
			}
			const kind = typeof frame === "object" && frame !== null ? (frame as { kind?: unknown }).kind : undefined;
			if (kind !== "auth_response") {
				send({ kind: "auth_failed" });
				return;
			}
			const supplied = (frame as { password?: unknown }).password;
			this.logger?.log("in", { kind: "auth_response", password: "[redacted]" });
			if (typeof supplied !== "string" || supplied !== password) {
				send({ kind: "auth_failed" });
				return;
			}
			ws.off("message", onMessage);
			ws.off("close", onClose);
			if (timer !== null) clearTimeout(timer);
			timer = null;
			send({ kind: "auth_ok" });
			this.acceptConnection(ws);
		};
		ws.on("message", onMessage);
		ws.on("close", onClose);
		send({ kind: "auth_challenge" });
	}

	/** Install the protocol Connection and its initial queue snapshot. */
	private acceptConnection(ws: WebSocket): void {
		const conn = new Connection(ws, this.daemonVerbs, this.logger, this.devMode);
		this.connections.add(conn);
		// The queue's ordered initialization (host/runtime.md §Queue publication): the Connection joins the
		// broadcast set first, then receives the baseline synchronously, so no
		// publication can land between the two and the client applies exactly
		// the revision it was seeded with. History is queried, never seeded.
		this.queue.sendSnapshot((frame) => conn.push(frame));

		ws.on("close", () => {
			// Disposing the Connection releases its observation, which is what
			// ends its attachment (and lets the Activation idle out).
			void conn.dispose();
			this.connections.delete(conn);
		});
	}

	/** Serve the shell: the client resolves the address (architecture.md §2). */
	private serveShell(res: ServerResponse): void {
		const shell = this.assetSource.read("/index.html");
		if (shell.kind !== "file") {
			res.writeHead(404);
			res.end("Not found");
			return;
		}
		res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-cache" });
		res.end(
			this.basePath === "/"
				? shell.content
				: shell.content.toString("utf8").replace('<base href="/">', `<base href="${this.basePath}">`),
		);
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
		const prefix = this.basePath.slice(0, -1);
		this.httpServer = createServer((req, res) => {
			const url = req.url ?? "/";
			const pathname = url.split("?", 1)[0] || "/";
			if (pathname === prefix) {
				res.writeHead(308, { Location: this.basePath + url.slice(pathname.length) });
				res.end();
				return;
			}
			if (!pathname.startsWith(this.basePath)) {
				res.writeHead(404);
				res.end("Not found");
				return;
			}
			// Keep the address encoded. Only the browser decodes Project and stem segments.
			const path = pathname.slice(prefix.length);
			const first = path.split("/")[1] ?? "";

			// Paths under the asset surface are resources: a miss is a 404, and
			// traversal (`..`) under a root is rejected by the source's containment
			// check before any read (architecture.md §2, the security-boundary rule). Everything
			// else is a client address — hand back the shell and let the SPA route
			// it (architecture.md §2).
			if (path === "/index.html" || first === "" || !this.staticRoots.has(first)) {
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
			// Vite content-hashes everything under `assets/`; the shell and the
			// install metadata must revalidate — `index.html` so a redeploy isn't
			// masked by a stale shell, `sw.js` so worker update checks see a new
			// version promptly, and `manifest.webmanifest`/`favicon.svg` so a
			// renamed app or a changed icon actually lands on an installed client.
			// `/icons/*` are unhashed build output: a day of staleness is harmless
			// and saves the refetch, and a real icon change ships under a new name.
			if (path.startsWith("/assets/")) headers["Cache-Control"] = "public, max-age=31536000, immutable";
			else if (path.startsWith("/icons/")) headers["Cache-Control"] = "public, max-age=86400";
			else if (path === "/sw.js" || path === "/manifest.webmanifest" || path === "/favicon.svg")
				headers["Cache-Control"] = "no-cache";
			res.writeHead(200, headers);
			// The manifest's root-relative URLs include the app id, which resolves
			// against the origin even when the manifest lives in a subdirectory.
			if (prefix && path === "/manifest.webmanifest") {
				const manifest = read.content.toString("utf8");
				res.end(manifest.replace(/("(?:id|start_url|scope|src)"\s*:\s*")\//g, `$1${this.basePath}`));
			} else {
				res.end(read.content);
			}
		});

		const wss = new WebSocketServer({ server: this.httpServer, path: this.basePath });
		this.wss = wss;

		wss.on("connection", (ws: WebSocket) => {
			if (this.authPasswordValue !== null) this.authenticateSocket(ws, this.authPasswordValue);
			else this.acceptConnection(ws);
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

/** The wire identity of an addressed Session: the address plus the durable id
 * the Worker resolved. */
function sessionRefOf(target: SessionTarget): SessionRef {
	return { projectId: target.projectId, stem: target.stem, sessionId: target.sessionId };
}
