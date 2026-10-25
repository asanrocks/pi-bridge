import type { WebSocket } from "ws";
import type {
	ArchiveSessionRequest,
	ClientMessage,
	CloseSessionRequest,
	DirectoryListing,
	GetDaemonInfoReply,
	GitBaseRequest,
	GitDiffFileStat,
	GitDiffRequest,
	GitShowRequest,
	ImageContent,
	JsonValue,
	ListDirectoryRequest,
	ListFilesRequest,
	ListSessionsRequest,
	ModelRef,
	NavigateRequest,
	NewSessionRequest,
	ObservationFrame,
	OpenSessionRequest,
	PinnedModelInfo,
	PrefixCursor,
	ProjectInfo,
	PromptRequest,
	PullRequest,
	ReadFileRequest,
	ReleaseRequest,
	RenameSessionRequest,
	SessionAddress,
	SessionInfo,
	SessionListCursor,
	SessionRef,
	SetLabelRequest,
	SetModelPinnedRequest,
	SetModelRequest,
	SetThinkingLevelRequest,
	SnapshotFile,
} from "../core/index.ts";
import { MAX_IMAGE_BASE64_LENGTH, MAX_IMAGES_PER_MESSAGE } from "../core/index.ts";
import { LifecycleScope, type Slot } from "./lifecycle.ts";
import type { TrafficLogger } from "./logger.ts";
import type { ObservationLease } from "./worker-link.ts";

// ============================================================================
// DaemonVerbs — the Connection → Daemon seam (ADR 11)
// ============================================================================

export interface DaemonVerbs {
	/** Static Project configuration (ADR 11). Never a cwd allowlist: clients
	 * address sessions by `(projectId, stem)`. Async because per-Project
	 * default-model resolution may check auth. */
	getDaemonInfo: () => Promise<{
		projects: ProjectInfo[];
		models: {
			provider: string;
			id: string;
			name: string;
			reasoning: boolean;
			supportedThinkingLevels?: string[];
		}[];
		pinnedModels: PinnedModelInfo[];
		/** Resolved `provider/modelId` keys of the picker's normal tier (ADR 15). */
		visibleModels: string[];
		thinkingLevels: string[];
		devMode: boolean;
	}>;
	/** Pin or unpin one model in the daemon-global list (ADR 15). The new list
	 * arrives as a `pinned_models_changed` push. */
	setModelPinned: (provider: string, modelId: string, pinned: boolean) => Promise<void>;
	/** Paginated history query for one Project. */
	listSessions: (
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
	) => Promise<{ sessions: SessionInfo[]; hasMore: boolean; nextCursor?: SessionListCursor }>;
	/** Global active/streaming snapshot. */
	listActiveSessions: () => SessionInfo[];
	/** Resolve-or-activate `(projectId, stem)` and start one observation on this
	 * Connection. The Worker owns acquisition; the result carries the observation
	 * id and Session reference after initial sync has been sent. Null means
	 * nothing was started because the Connection was already disposed. */
	openSession: (
		projectId: string,
		stem: string,
		conn: Connection,
		cursor?: PrefixCursor | null,
		observation?: string,
	) => Promise<{ observation: string; session: SessionRef } | null>;
	/** Create a new unflushed session in a Project. The first prompt's `text` is
	 * required and admitted server-side before the reply (ADR 12 slice); a
	 * refused admission disposes the fresh activation, so no empty session is
	 * ever created. Optional `images` attach to the first prompt; optional
	 * `model` is applied before admission (the Project home's pre-session model
	 * choice). The caller observes the returned address. */
	newSession: (
		projectId: string,
		text: string,
		options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
	) => Promise<SessionRef>;
	/** One Session command, addressed by the Connection's selected Session. The
	 * Connection never holds a Manager, so every execution verb is the Daemon's
	 * to route (ADR 18). */
	prompt: (address: SessionAddress, text: string, images?: ImageContent[]) => Promise<void>;
	abort: (address: SessionAddress) => Promise<void>;
	discardSteer: (address: SessionAddress) => Promise<void>;
	setModel: (address: SessionAddress, provider: string, modelId: string) => Promise<void>;
	setThinkingLevel: (address: SessionAddress, level: string) => Promise<void>;
	renameSession: (address: SessionAddress, name: string) => Promise<void>;
	setLabel: (address: SessionAddress, entryId: string, label: string) => Promise<void>;
	navigate: (address: SessionAddress, entryId: string | null) => Promise<void>;
	recoverTurn: (address: SessionAddress) => Promise<"retry" | "continue">;

	/** Terminate the live instance for `(projectId, stem)` — a kill, not a
	 * GC: disposes the activation now, ignoring idle policy, streaming state,
	 * and attached Connections. */
	closeSession: (projectId: string, stem: string) => Promise<{ ok: boolean; error?: string }>;
	/** Close a session, then move its file into the reserved archive prefix.
	 * The close is unconditional; the move requires a durable file. */
	archiveSession: (projectId: string, stem: string) => Promise<{ ok: boolean; error?: string }>;
	/** Path completion (ADR 12): resolved against `projectId`'s cwd, so it does
	 * not require an attachment (the Project home completes pre-send). Throws
	 * on an unknown Project. */
	listFiles: (prefix: string, projectId: string) => Promise<Array<{ path: string; isDirectory: boolean }>>;
	/** Read one absolute path at one repository state (ADR 14). A missing path
	 * is an `absent` value, not a throw; an invalid state/path or a spawn
	 * failure throws (converted to an ok:false reply). An omitted state reads
	 * the live filesystem. Attachment-free. */
	readFile: (path: string, state?: string) => Promise<SnapshotFile>;
	/** List one absolute directory's immediate children at one repository state
	 * (ADR 14). A missing directory is an `absent` value, not a throw.
	 * Attachment-free. */
	listDirectory: (path: string, state?: string) => Promise<DirectoryListing>;
	/** Show a commit (`git show --stat`) for an ADR 10 change card. Throws on
	 * invalid commits and spawn failures (converted to an ok:false reply). */
	gitShow: (address: SessionAddress, commit: string) => Promise<{ output: string; truncated: boolean }>;
	/** Resolve the comparison base for reviewing one commit (ADR 14): its first
	 * parent, or the repository's empty-tree oid for a root commit.
	 * Attachment-free, like the browser's read queries. */
	gitBase: (directory: string, commit: string) => Promise<{ baseline: string }>;
	/** The browser's diff *directive* (file list, statuses, counts) between two
	 * repository states under an absolute directory (see GitDiffRequest).
	 * Throws like gitShow. Attachment-free. */
	gitDiff: (
		directory: string,
		oldState: string,
		newState: string,
	) => Promise<{ files: GitDiffFileStat[]; filesOmitted?: number; untrackedOmitted: number }>;
}

// ============================================================================
// Connection — owns one WebSocket and any number of observations
// ============================================================================

/** One Document observation on this Connection. The lifecycle slot is installed
 * before the Worker is asked to open it, so a release — a socket close, a
 * superseding open, or a synchronous initial-sync failure — always finds an
 * owner. The map indexes slots by wire id; the slot owns release and cleanup. */
interface ObservationEntry {
	slot: Slot<ObservationLease>;
	/** Set once the Worker has confirmed the observation; commands address the
	 * most recently confirmed one. */
	session: SessionRef | null;
}

export class Connection {
	private ws: WebSocket;
	private daemonVerbs: DaemonVerbs;
	private logger: TrafficLogger | null;
	private devMode: boolean;
	private observations = new Map<string, ObservationEntry>();
	/** Owns observation slots. Disposal drains it; the map is the routing index. */
	private observationScope = new LifecycleScope("Connection");
	private nextObservation = 0;
	private _disposed = false;

	constructor(ws: WebSocket, daemonVerbs: DaemonVerbs, logger: TrafficLogger | null, devMode: boolean) {
		this.ws = ws;
		this.daemonVerbs = daemonVerbs;
		this.logger = logger;
		this.devMode = devMode;

		// A Connection starts unobserved. The Daemon attaches observations via
		// openSession.
		ws.on("message", (data) => {
			try {
				const msg = JSON.parse(data.toString()) as ClientMessage;
				this.logger?.log("in", msg as unknown as Record<string, unknown>);
				this.handleMessage(msg);
			} catch {
				// Ignore malformed messages
			}
		});
	}

	// ── Observation state ─────────────────────────────────────────────────

	/** True once the socket closed and the Connection was disposed. A disposed
	 * Connection must never be attached: nothing would ever release it, so the
	 * Daemon skips the attach and lets the activation idle-collect instead. */
	get isDisposed(): boolean {
		return this._disposed;
	}

	/**
	 * Start observing a Session. The Worker's `open` factory returns a lease that
	 * exists before acquisition begins, so this call owns a releasable resource
	 * from the first moment — including while initial sync is being delivered
	 * synchronously and may dispose this Connection.
	 *
	 * The record is installed before `open`, so that disposal (or a socket drop,
	 * or a superseding open) finds it and releases what the completion
	 * produces. The initial-sync frame still precedes the caller's reply,
	 * because `ready` is awaited here.
	 */
	async observe(request: {
		observation?: string;
		open: (observation: string, sink: (frame: ObservationFrame) => void) => ObservationLease;
	}): Promise<{ observation: string; session: SessionRef } | null> {
		// A browser names its own observations (`obs-N`, see `BridgeClient`); a raw
		// client may omit the id. The server-assigned namespace is distinct on
		// purpose: sharing one prefix would let the first assigned id release a
		// browser's observation and take over its routing.
		const id = request.observation ?? `srv-${++this.nextObservation}`;
		// A client may re-open an id it already observes: retire the previous
		// lease first, or overwriting the index would leave it unreleasable.
		if (this.observations.has(id)) this.release(id);
		let terminalBeforeReply = false;
		let replySent = false;
		// Reserve before the factory: the Worker may deliver initial sync
		// synchronously from inside `open`, and that delivery can dispose this
		// Connection. The slot already exists, so cleanup reaches the lease the
		// factory later returns.
		const entry: ObservationEntry = { slot: null as unknown as Slot<ObservationLease>, session: null };
		const slot = this.observationScope.reserve<ObservationLease>(`observation:${id}`, {
			dispose: (lease) => lease.release(),
			onSettled: () => {
				if (this.observations.get(id) === entry) this.observations.delete(id);
			},
		});
		entry.slot = slot;
		this.observations.set(id, entry);
		slot.start(() =>
			request.open(id, (frame) => {
				if (this.observations.get(id) !== entry) return;
				this.send({ ...frame, observation: id } as unknown as Record<string, unknown>);
				// A runtime-terminal frame ends the lease on the Worker side. If the
				// open reply has already gone out, forget the record now; otherwise the
				// reply still has to report the address the snapshot established.
				if (frame.kind === "observation_ended") {
					if (replySent) this.release(id);
					else terminalBeforeReply = true;
				}
			}),
		);
		let session: SessionRef;
		const lease = await slot.ready;
		try {
			session = await lease.ready;
		} catch (err) {
			// A superseded acquisition owns no replacement's demand.
			if (this.observations.get(id) === entry) this.release(id);
			throw err;
		}
		if (this.observations.get(id) !== entry) {
			// The caller's own release won: the terminal frame only says the Worker
			// stopped, not that the acquisition is still wanted.
			throw new Error("Observation was released during acquisition");
		}
		entry.session = session;
		if (terminalBeforeReply) {
			// The snapshot and terminal frame both went out; the reply closes the
			// acquisition. Release rather than forget: the lease is what sends the
			// Worker's release, and dropping the record here would leave it behind.
			this.release(id);
		}
		replySent = true;
		return { observation: id, session };
	}

	/** Release one observation. The Worker decides whether the Activation then
	 * idles out; a running turn is not cancelled. Idempotent: removing the record
	 * from the map is the release, so a second call finds nothing, and a release
	 * during acquisition makes the lease it later produces end instead of
	 * publish. */
	release(observationId: string): void {
		const entry = this.observations.get(observationId);
		if (!entry) return;
		// Remove the routing index first so a reentrant frame delivery is dropped;
		// the slot still owns the lease and its cleanup.
		this.observations.delete(observationId);
		entry.slot.release();
	}

	/** Release every observation on this Connection (socket close, dispose). */
	detach(): void {
		for (const id of [...this.observations.keys()]) this.release(id);
	}

	/**
	 * Dispose this Connection: stop admission, release every observation, and wait
	 * for the leases those releases produce. Disposal is itself an owner, so it
	 * reports closure instead of dropping the drain. A socket close handler cannot
	 * await, so it discards the returned promise; the drain still runs to
	 * completion.
	 */
	async dispose(): Promise<void> {
		this._disposed = true;
		this.detach();
		// Every slot is already releasing; the drain joins those releases and waits
		// for the leases they produce. A poisoned report stays inspectable through
		// the scope.
		await this.observationScope.drain("Connection disposed");
	}

	/** Validate an explicit command target. Commands never infer their Session
	 * from an observation: the request names the address it was composed for, so
	 * a navigation during the call cannot retarget it. */
	private requireTarget(target: SessionAddress | undefined): SessionAddress {
		if (!target || typeof target.projectId !== "string" || typeof target.stem !== "string") {
			throw new Error("Missing `target`");
		}
		return target;
	}

	/** Push a daemon-originated frame (sessions_changed / active_sessions_changed). */
	push(frame: Record<string, unknown>): void {
		this.send(frame);
	}

	// ── Message handler ──────────────────────────────────────────────────

	private async handleMessage(msg: ClientMessage): Promise<void> {
		const { id, verb } = msg;

		try {
			switch (verb) {
				// ── Attached session verbs ─────────────────────────────────
				case "prompt": {
					const m = msg as unknown as PromptRequest;
					const address = this.requireTarget(m.target);
					if (typeof m.text !== "string") throw new Error("Missing `text`");
					// Light shape validation: images are opaque base64 blobs relayed
					// to the provider; only the envelope fields and wire limits are
					// checked here.
					const images = m.images;
					if (
						images !== undefined &&
						(!Array.isArray(images) ||
							images.length > MAX_IMAGES_PER_MESSAGE ||
							images.some(
								(i) =>
									i === null ||
									typeof i !== "object" ||
									typeof (i as ImageContent).data !== "string" ||
									(i as ImageContent).data.length > MAX_IMAGE_BASE64_LENGTH ||
									typeof (i as ImageContent).mimeType !== "string",
							))
					) {
						throw new Error("Invalid `images`");
					}
					await this.daemonVerbs.prompt(address, m.text, images);
					this.sendReply(id, true);
					break;
				}
				case "abort": {
					const address = this.requireTarget((msg as { target?: SessionAddress }).target);
					await this.daemonVerbs.abort(address);
					this.sendReply(id, true);
					break;
				}
				case "discardSteer": {
					const address = this.requireTarget((msg as { target?: SessionAddress }).target);
					await this.daemonVerbs.discardSteer(address);
					this.sendReply(id, true);
					break;
				}
				case "setModel": {
					const m = msg as unknown as SetModelRequest;
					const address = this.requireTarget(m.target);
					await this.daemonVerbs.setModel(address, m.provider, m.model);
					this.sendReply(id, true);
					break;
				}
				case "setThinkingLevel": {
					const m = msg as unknown as SetThinkingLevelRequest;
					const address = this.requireTarget(m.target);
					await this.daemonVerbs.setThinkingLevel(address, m.level);
					this.sendReply(id, true);
					break;
				}
				case "renameSession": {
					const m = msg as unknown as RenameSessionRequest;
					const address = this.requireTarget(m.target);
					if (typeof m.name !== "string") throw new Error("Missing `name`");
					// The Worker owns the Project page's metadata and publishes the refresh.
					await this.daemonVerbs.renameSession(address, m.name);
					this.sendReply(id, true);
					break;
				}
				case "setLabel": {
					const m = msg as unknown as SetLabelRequest;
					const address = this.requireTarget(m.target);
					if (typeof m.entryId !== "string") throw new Error("Missing `entryId`");
					if (typeof m.label !== "string") throw new Error("Missing `label`");
					await this.daemonVerbs.setLabel(address, m.entryId, m.label);
					this.sendReply(id, true);
					break;
				}
				case "navigate": {
					const m = msg as unknown as NavigateRequest;
					const address = this.requireTarget(m.target);
					if (m.entryId !== null && typeof m.entryId !== "string") throw new Error("Missing `entryId`");
					await this.daemonVerbs.navigate(address, m.entryId);
					this.sendReply(id, true);
					break;
				}
				case "recoverTurn": {
					const address = this.requireTarget((msg as { target?: SessionAddress }).target);
					// The Worker re-derives the boundary and refuses when the tail
					// is not recoverable; `action` reports which repair ran.
					const action = await this.daemonVerbs.recoverTurn(address);
					this.send({ id, ok: true, action: action as unknown as JsonValue });
					break;
				}

				// ── Navigation verbs (Daemon, side-effectful) ──────────────
				case "openSession": {
					const m = msg as unknown as OpenSessionRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.stem !== "string" || m.stem === "") throw new Error("Missing `stem`");
					if (m.observation !== undefined && typeof m.observation !== "string") {
						throw new Error("Invalid `observation`");
					}
					const result = await this.daemonVerbs.openSession(
						m.projectId,
						m.stem,
						this,
						m.cursor ?? null,
						m.observation,
					);
					// A disposed Connection started nothing. Answering ok with a null
					// Session would make the client commit an observation the server
					// never installed, so the acquisition failure is reported as one.
					if (!result) throw new Error("Connection closed before the observation started");
					this.send({
						id,
						ok: true,
						session: result.session as unknown as JsonValue,
						observation: result.observation as unknown as JsonValue,
					});
					break;
				}
				case "newSession": {
					const m = msg as unknown as NewSessionRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.text !== "string" || m.text.trim() === "") throw new Error("Missing `text`");
					if (m.images !== undefined && !Array.isArray(m.images)) throw new Error("Invalid `images`");
					if (
						m.model !== undefined &&
						(typeof m.model !== "object" ||
							m.model === null ||
							typeof m.model.provider !== "string" ||
							typeof m.model.modelId !== "string")
					) {
						throw new Error("Invalid `model`");
					}
					if (m.thinkingLevel !== undefined && typeof m.thinkingLevel !== "string") {
						throw new Error("Invalid `thinkingLevel`");
					}
					const session = await this.daemonVerbs.newSession(m.projectId, m.text, {
						images: m.images,
						model: m.model,
						thinkingLevel: m.thinkingLevel,
					});
					this.send({ id, ok: true, session: session as unknown as JsonValue });
					break;
				}
				case "release": {
					const m = msg as unknown as ReleaseRequest;
					if (typeof m.observation !== "string") throw new Error("Missing `observation`");
					this.release(m.observation);
					this.sendReply(id, true);
					break;
				}
				case "closeSession": {
					const m = msg as unknown as CloseSessionRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.stem !== "string" || m.stem === "") throw new Error("Missing `stem`");
					const result = await this.daemonVerbs.closeSession(m.projectId, m.stem);
					if (result.ok) this.sendReply(id, true);
					else this.sendReply(id, false, result.error);
					break;
				}
				case "archiveSession": {
					const m = msg as unknown as ArchiveSessionRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.stem !== "string" || m.stem === "") throw new Error("Missing `stem`");
					const result = await this.daemonVerbs.archiveSession(m.projectId, m.stem);
					if (result.ok) this.sendReply(id, true);
					else this.sendReply(id, false, result.error);
					break;
				}

				// ── Daemon query verbs ─────────────────────────────────────
				case "listSessions": {
					const m = msg as unknown as ListSessionsRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					const result = await this.daemonVerbs.listSessions(m.projectId, m.max ?? undefined, m.cursor ?? null);
					const reply: Record<string, unknown> = {
						id,
						ok: true,
						sessions: result.sessions,
						hasMore: result.hasMore,
					};
					if (result.nextCursor) reply.nextCursor = result.nextCursor;
					this.send(reply);
					break;
				}
				case "listActiveSessions": {
					this.send({ id, ok: true, sessions: this.daemonVerbs.listActiveSessions() });
					break;
				}
				case "getDaemonInfo": {
					const info = await this.daemonVerbs.getDaemonInfo();
					const reply: GetDaemonInfoReply = { id, ok: true, ...info };
					this.send(reply as unknown as Record<string, unknown>);
					break;
				}
				case "setModelPinned": {
					const m = msg as unknown as SetModelPinnedRequest;
					if (typeof m.provider !== "string" || m.provider === "") throw new Error("Missing `provider`");
					if (typeof m.modelId !== "string" || m.modelId === "") throw new Error("Missing `modelId`");
					if (typeof m.pinned !== "boolean") throw new Error("Missing `pinned`");
					await this.daemonVerbs.setModelPinned(m.provider, m.modelId, m.pinned);
					this.send({ id, ok: true });
					break;
				}
				case "listFiles": {
					const m = msg as unknown as ListFilesRequest;
					if (typeof m.prefix !== "string") throw new Error("Missing `prefix`");
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					// Project-addressed, not attachment-scoped (ADR 12): relative
					// paths resolve against the Project cwd, so the Project home's
					// pre-send completion needs no attachment.
					const entries = await this.daemonVerbs.listFiles(m.prefix, m.projectId);
					this.send({ id, ok: true, entries });
					break;
				}
				case "readFile": {
					const m = msg as unknown as ReadFileRequest;
					if (typeof m.path !== "string" || m.path === "") throw new Error("Missing `path`");
					if (m.state !== undefined && (typeof m.state !== "string" || m.state === "")) {
						throw new Error("Invalid `state`");
					}
					// Attachment-free (ADR 14): the path is absolute, so no Session is
					// needed to resolve it. An omitted state reads the live filesystem.
					const result = await this.daemonVerbs.readFile(m.path, m.state);
					this.send({ id, ok: true, ...result });
					break;
				}
				case "listDirectory": {
					const m = msg as unknown as ListDirectoryRequest;
					if (typeof m.path !== "string" || m.path === "") throw new Error("Missing `path`");
					if (m.state !== undefined && (typeof m.state !== "string" || m.state === "")) {
						throw new Error("Invalid `state`");
					}
					// Attachment-free, like readFile.
					const listing = await this.daemonVerbs.listDirectory(m.path, m.state);
					this.send({ id, ok: true, ...listing });
					break;
				}
				case "gitShow": {
					const m = msg as unknown as GitShowRequest;
					if (typeof m.commit !== "string" || m.commit === "") throw new Error("Missing `commit`");
					// The target names the Session whose Project runs git: the recorded
					// commit belongs to that repository, never to another one.
					const address = this.requireTarget(m.target);
					const result = await this.daemonVerbs.gitShow(address, m.commit);
					this.send({ id, ok: true, ...result });
					break;
				}
				case "gitBase": {
					const m = msg as unknown as GitBaseRequest;
					if (typeof m.directory !== "string" || m.directory === "") throw new Error("Missing `directory`");
					if (typeof m.commit !== "string" || m.commit === "") throw new Error("Missing `commit`");
					// Attachment-free: the absolute directory owns the commit.
					const result = await this.daemonVerbs.gitBase(m.directory, m.commit);
					this.send({ id, ok: true, ...result });
					break;
				}
				case "gitDiff": {
					const m = msg as unknown as GitDiffRequest;
					if (typeof m.directory !== "string" || m.directory === "") throw new Error("Missing `directory`");
					if (typeof m.old !== "string" || typeof m.new !== "string") throw new Error("Missing diff states");
					// Attachment-free (ADR 14): the absolute directory scopes the diff.
					const result = await this.daemonVerbs.gitDiff(m.directory, m.old, m.new);
					this.send({ id, ok: true, ...result });
					break;
				}

				// ── Dev-mode console relay ─────────────────────────────────
				case "console": {
					if (!this.devMode) throw new Error("console verb requires --dev mode");
					this.sendReply(id, true);
					break;
				}

				// ── Connection-local verb ──────────────────────────────────
				case "pull": {
					const m = msg as unknown as PullRequest;
					if (typeof m.observation !== "string") throw new Error("Missing `observation`");
					const entry = this.observations.get(m.observation);
					if (!entry || entry.slot.state !== "live") throw new Error("Unknown observation");
					if (!m.requests || !Array.isArray(m.requests)) throw new Error("Missing `requests` array");
					// The Worker resolves the fields and acquires live demand for provisional
					// paths; the Connection forwards the values it never inspects.
					const values = await entry.slot.value!.pull(m.requests);
					this.send({ id, ok: true, values });
					break;
				}

				default:
					throw new Error(`Unknown verb: ${verb}`);
			}
		} catch (err) {
			this.sendReply(id, false, (err as Error).message);
		}
	}

	// ── Helpers ───────────────────────────────────────────────────────────

	/** Send one frame. Document frames are observation-scoped, so no wire
	 * compaction form is used: a bare append value carries no observation and
	 * could not be routed within a multiplexed socket. */
	private send(data: Record<string, unknown>): void {
		if (this._disposed) return;
		try {
			this.ws.send(JSON.stringify(data));
			this.logger?.log("out", data);
		} catch {
			// Socket closed
		}
	}

	private sendReply(id: string, ok: boolean, error?: string): void {
		const reply: Record<string, unknown> = { id, ok };
		if (error) reply.error = error;
		this.send(reply);
	}
}
