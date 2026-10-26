import type { WebSocket } from "ws";
import type {
	AbortRequest,
	ArchiveSessionRequest,
	ClientMessage,
	CloseSessionRequest,
	DirectoryListing,
	DiscardSteerRequest,
	GetDaemonInfoReply,
	GetDaemonInfoRequest,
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
	OperationTarget,
	PinnedModelInfo,
	PrefixCursor,
	ProjectInfo,
	PromptRequest,
	PullRequest,
	ReadFileRequest,
	RecoverTurnRequest,
	ReleaseRequest,
	RenameSessionRequest,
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

/**
 * Backlog at which a client that stopped reading loses its socket. Document
 * frames are large and can arrive faster than a stalled peer drains them, so an
 * unbounded buffer would grow without limit. Closing is the recovery path: it
 * releases the observations and Worker accesses that socket held, and the
 * browser reconnects and re-observes. The budget is deliberately generous — a
 * healthy initial sync of a large Session must never trip it.
 *
 * The framed Worker link carries the same budget for its own socket; it lives
 * beside that link because the link owns its socket.
 */
export const MAX_DELIVERY_BACKLOG_BYTES = 8 * 1024 * 1024;

// ============================================================================
// DaemonVerbs — the Connection → Daemon seam (ADR 11)
//
// Handlers return domain values and throw on failure; this Connection is the
// one place that encodes an outcome as a wire reply, so a verb cannot answer a
// request twice or invent its own envelope.
// ============================================================================

export interface DaemonVerbs {
	/** Static Project configuration (ADR 11). Never a cwd allowlist: clients
	 * address sessions by `(projectId, stem)`. Async because per-Project
	 * default-model resolution may check auth. `projectId` scopes the
	 * execution-backed catalogue to that Project's serving Worker (ADR 18);
	 * omitted means the launcher, which renders no catalogue. */
	getDaemonInfo: (projectId?: string) => Promise<{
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
	/** Pin or unpin one model in the addressed Project's Worker (ADR 15, ADR 18).
	 * The new list arrives as a `pinned_models_changed` push, which triggers a
	 * scoped re-read. */
	setModelPinned: (projectId: string, provider: string, modelId: string, pinned: boolean) => Promise<void>;
	/** Paginated history query for one Project. */
	listSessions: (
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
	) => Promise<{ sessions: SessionInfo[]; hasMore: boolean; nextCursor?: SessionListCursor }>;
	/** Global active/streaming snapshot (the union of every serving Worker). */
	listActiveSessions: () => SessionInfo[];
	/** Resolve-or-activate `(projectId, stem)` and start observing it on this
	 * Connection. `authorization` is the registration the client selected when it
	 * began the navigation; a mismatch is refused so a replacement cannot
	 * silently serve the previous owner's open. The Worker owns acquisition; the
	 * result carries the observation id and Session reference after initial sync
	 * has been sent. Null means nothing was started because the Connection was
	 * already disposed. Throws are reported as a failed reply. */
	openSession: (
		projectId: string,
		stem: string,
		conn: Connection,
		cursor?: PrefixCursor | null,
		observation?: string,
		authorization?: string,
	) => Promise<{ session: SessionRef; observation: string } | null>;
	/** Create a new unflushed session in a Project. The first prompt's `text` is
	 * required and admitted server-side (ADR 12 slice); a refused admission
	 * disposes the fresh activation, so no empty session is ever created.
	 * Optional `images` attach to the first prompt; optional `model` and
	 * `thinkingLevel` are applied before admission. The caller observes the
	 * returned address. */
	newSession: (
		projectId: string,
		text: string,
		options?: {
			images?: ImageContent[];
			model?: ModelRef;
			thinkingLevel?: string;
			authorization?: string;
		},
	) => Promise<SessionRef>;
	/** One explicitly targeted Session command. The Worker retains the
	 * Activation for the command's whole lifetime, including asynchronous
	 * preflight; the target's registration binding is verified here. */
	prompt: (target: OperationTarget, text: string, images?: ImageContent[]) => Promise<void>;
	abort: (target: OperationTarget) => Promise<void>;
	discardSteer: (target: OperationTarget) => Promise<void>;
	setModel: (target: OperationTarget, provider: string, modelId: string) => Promise<void>;
	setThinkingLevel: (target: OperationTarget, level: string) => Promise<void>;
	renameSession: (target: OperationTarget, name: string) => Promise<void>;
	setLabel: (target: OperationTarget, entryId: string, label: string) => Promise<void>;
	navigate: (target: OperationTarget, entryId: string | null) => Promise<void>;
	recoverTurn: (target: OperationTarget) => Promise<"retry" | "continue">;
	/** Terminate the live instance for `(projectId, stem)` — a kill, not a GC:
	 * disposes the activation now, ignoring idle policy, streaming state, and
	 * outstanding observations. `authorization` is the registration the client
	 * targeted; a mismatch is an error. */
	closeSession: (projectId: string, stem: string, authorization?: string) => Promise<void>;
	/** Close a Session, then move its file into the reserved archive prefix. The
	 * close is unconditional; the move requires a durable file. */
	archiveSession: (projectId: string, stem: string, authorization?: string) => Promise<void>;
	/** Path completion (ADR 12): resolved against `projectId`'s cwd, so it does
	 * not require an attachment (the Project home completes pre-send). Throws
	 * on an unknown Project. */
	listFiles: (prefix: string, projectId: string) => Promise<Array<{ path: string; isDirectory: boolean }>>;
	/** Read one absolute path at one repository state (ADR 14). A missing path
	 * is an `absent` value, not a throw; an invalid state/path or a spawn
	 * failure throws (converted to an ok:false reply). Omitted state reads the
	 * live filesystem. The Project selects the Worker that interprets it. */
	readFile: (projectId: string, path: string, state?: string) => Promise<SnapshotFile>;
	/** List one absolute directory's immediate children at one repository state
	 * (ADR 14). A missing directory is an `absent` value, not a throw. */
	listDirectory: (projectId: string, path: string, state?: string) => Promise<DirectoryListing>;
	/** Show a commit (`git show --stat`) for an ADR 10 change card. The Worker
	 * serving the target's Project runs git: the recorded commit belongs to that
	 * execution environment, not the first one that happened to register. */
	gitShow: (target: OperationTarget, commit: string) => Promise<{ output: string; truncated: boolean }>;
	/** Resolve the comparison base for reviewing one commit (ADR 14): its first
	 * parent, or the repository's empty-tree oid for a root commit. */
	gitBase: (projectId: string, directory: string, commit: string) => Promise<{ baseline: string }>;
	/** The browser's diff *directive* (file list, statuses, counts) between two
	 * repository states under an absolute directory (see GitDiffRequest).
	 * Throws like gitShow. */
	gitDiff: (
		projectId: string,
		directory: string,
		oldState: string,
		newState: string,
	) => Promise<{ files: GitDiffFileStat[]; filesOmitted?: number; untrackedOmitted: number }>;
}

// ============================================================================
// Connection — owns one WebSocket and any number of observations
// ============================================================================

/** One Document observation on this Connection: its reserved lifetime and the
 * registration that authorized it. The lifecycle slot is installed before the
 * Worker is asked to open it, so a release — a socket close, a superseded view,
 * a synchronous initial-sync delivery failure — always finds an owner. The map
 * indexes slots by wire id; the slot owns release and cleanup (ADR 18). */
interface ObservationEntry {
	slot: Slot<ObservationLease>;
	/** The registration generation that authorized this observation, or null
	 * when the Connection is not bound to a registry (tests). */
	authorization: string | null;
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
	private deliveryGuard: ((authorization: string | null) => boolean) | null = null;
	private _disposed = false;

	constructor(ws: WebSocket, daemonVerbs: DaemonVerbs, logger: TrafficLogger | null, devMode: boolean) {
		this.ws = ws;
		this.daemonVerbs = daemonVerbs;
		this.logger = logger;
		this.devMode = devMode;

		// A Connection starts unobserved. The Daemon attaches observations via
		// openSession/newSession.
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

	// ── Attachment state ──────────────────────────────────────────────────

	/** True once the socket closed and the Connection was disposed. A disposed
	 * Connection must never be attached: nothing would ever release it, so the
	 * daemon skips the attach and lets the activation idle-collect instead. */
	get isDisposed(): boolean {
		return this._disposed;
	}

	/**
	 * Bind delivery to a registration generation (ADR 18). The Daemon installs
	 * this so a Document frame is only delivered while the registration that
	 * authorized the observation is still the live owner of its Project. Without
	 * a guard — a bare Connection in tests, or a single-process daemon that
	 * never re-registers — delivery is unconditional.
	 */
	setDeliveryGuard(guard: ((authorization: string | null) => boolean) | null): void {
		this.deliveryGuard = guard;
	}

	/** The registration generation an observation was opened under. */
	authorizationOf(observationId: string): string | null {
		return this.observations.get(observationId)?.authorization ?? null;
	}

	/**
	 * Start observing a Session. The Worker's `open` factory returns a lease that
	 * exists before acquisition begins, so this call owns a releasable resource
	 * from the first moment — including while initial sync is being delivered
	 * synchronously and may dispose this Connection.
	 *
	 * The record is installed before `open`, so that disposal (or a socket drop,
	 * or a registration replacement) finds it and releases what the completion
	 * eventually produces. The initial-sync frame still precedes the caller's
	 * reply, because `ready` is awaited here.
	 */
	async observe(request: {
		observation?: string;
		authorization: string | null;
		open: (observation: string, sink: (frame: ObservationFrame) => void) => ObservationLease;
	}): Promise<{ observation: string; session: SessionRef }> {
		// A browser names its own observations (`obs-N`, see `BridgeClient`); a raw
		// client may omit the id. The server-assigned namespace is distinct on
		// purpose: sharing one prefix would let the first assigned id release a
		// browser's observation and take over its routing.
		const id = request.observation ?? `srv-${++this.nextObservation}`;
		// A client may re-open the address it already observes with the same id
		// (its Mirror continues, so nothing new was prepared). Retire the previous
		// lease first: overwriting the routing index would leave it unreleasable.
		if (this.observations.has(id)) this.release(id);
		let terminalBeforeReply = false;
		let replySent = false;
		// Reserve before the factory: the Worker may deliver initial sync
		// synchronously from inside `open`, and that delivery can dispose this
		// Connection. The slot already exists, so cleanup reaches the lease the
		// factory later returns.
		const slot = this.observationScope.reserve<ObservationLease>(`observation:${id}`, {
			dispose: (lease) => lease.release(),
			onSettled: () => {
				if (this.observations.get(id)?.slot === slot) this.observations.delete(id);
			},
		});
		this.observations.set(id, { slot, authorization: request.authorization });
		slot.start(() =>
			request.open(id, (frame) => {
				if (this.observations.get(id)?.slot !== slot) return;
				// A terminal frame is a lifecycle event, not Document content. If the
				// authorizing registration is gone, suppress delivery but still release
				// the record and its lease below.
				if (this.deliveryAllowed(request.authorization)) {
					this.send({ ...frame, observation: id } as unknown as Record<string, unknown>);
				}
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
			if (this.observations.get(id)?.slot === slot) this.release(id);
			throw err;
		}
		if (this.observations.get(id)?.slot !== slot) {
			// The caller's own release won: the terminal frame only says the Worker
			// stopped, not that the acquisition is still wanted.
			throw new Error("Observation was released during acquisition");
		}
		if (terminalBeforeReply) {
			// The snapshot and terminal frame both went out; the reply closes the
			// acquisition. Release rather than forget: a remote lease is the only
			// holder that sends `releaseObservation`, and dropping the record here
			// would leave the link's sink and the Worker's lease behind.
			this.release(id);
		}
		replySent = true;
		return { observation: id, session };
	}

	/** True while this observation's authorizing registration still owns it. */
	private deliveryAllowed(authorization: string | null): boolean {
		return this.deliveryGuard === null || this.deliveryGuard(authorization);
	}

	/** Release one observation. The Worker decides whether the Activation then
	 * idles out; a running turn is not cancelled. Idempotent: removing the record
	 * from the map is the release, so a second call finds nothing, and a release
	 * during acquisition makes the lease it later produces end instead of
	 * publish. */
	release(observationId: string): void {
		const observation = this.observations.get(observationId);
		if (!observation) return;
		// Remove the routing index first so a reentrant frame delivery is dropped;
		// the slot still owns the lease and its cleanup.
		this.observations.delete(observationId);
		observation.slot.release();
	}

	/** Release every observation authorized by a retired registration (ADR 18).
	 * A Worker disconnect ends the client observations it was serving: their
	 * accesses point at a dead link, and their lazy demand can never be answered.
	 * The client keeps its last-known Mirror until it opens the Session again. */
	releaseAuthorizedBy(authorization: string): void {
		for (const [id, observation] of [...this.observations]) {
			if (observation.authorization === authorization) this.release(id);
		}
	}

	/** Release every observation on this Connection (socket close, dispose). */
	detach(): void {
		for (const id of [...this.observations.keys()]) this.release(id);
	}

	/**
	 * Dispose this Connection: stop admission, release every observation, and wait
	 * for the leases those releases produce. Disposal is itself an owner, so it
	 * reports closure instead of dropping the drain (ADR 18). A socket close
	 * handler cannot await, so it discards the returned promise; the drain still
	 * runs to completion.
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
	 * from an observation: the request names the address and the registration it
	 * was composed against, and the Worker holds the Activation for the call. */
	private requireTarget(target: OperationTarget | undefined): OperationTarget {
		if (!target || typeof target.projectId !== "string" || typeof target.stem !== "string") {
			throw new Error("Missing `target`");
		}
		if (typeof target.authorization !== "string" || target.authorization === "") {
			throw new Error("Missing `target.authorization`");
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
				// ── Session verbs (explicitly targeted) ────────────────────
				case "prompt": {
					const m = msg as unknown as PromptRequest;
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
					await this.daemonVerbs.prompt(this.requireTarget(m.target), m.text, images);
					this.sendReply(id, true);
					break;
				}
				case "abort": {
					const m = msg as unknown as AbortRequest;
					await this.daemonVerbs.abort(this.requireTarget(m.target));
					this.sendReply(id, true);
					break;
				}
				case "discardSteer": {
					const m = msg as unknown as DiscardSteerRequest;
					await this.daemonVerbs.discardSteer(this.requireTarget(m.target));
					this.sendReply(id, true);
					break;
				}
				case "setModel": {
					const m = msg as unknown as SetModelRequest;
					await this.daemonVerbs.setModel(this.requireTarget(m.target), m.provider, m.model);
					this.sendReply(id, true);
					break;
				}
				case "setThinkingLevel": {
					const m = msg as unknown as SetThinkingLevelRequest;
					await this.daemonVerbs.setThinkingLevel(this.requireTarget(m.target), m.level);
					this.sendReply(id, true);
					break;
				}
				case "renameSession": {
					const m = msg as unknown as RenameSessionRequest;
					if (typeof m.name !== "string") throw new Error("Missing `name`");
					// The Worker publishes the refreshed Project page itself: it owns the
					// Session list and is the only layer that knows when the name landed.
					await this.daemonVerbs.renameSession(this.requireTarget(m.target), m.name);
					this.sendReply(id, true);
					break;
				}
				case "setLabel": {
					const m = msg as unknown as SetLabelRequest;
					if (typeof m.entryId !== "string") throw new Error("Missing `entryId`");
					if (typeof m.label !== "string") throw new Error("Missing `label`");
					await this.daemonVerbs.setLabel(this.requireTarget(m.target), m.entryId, m.label);
					this.sendReply(id, true);
					break;
				}
				case "navigate": {
					const m = msg as unknown as NavigateRequest;
					if (m.entryId !== null && typeof m.entryId !== "string") throw new Error("Missing `entryId`");
					await this.daemonVerbs.navigate(this.requireTarget(m.target), m.entryId);
					this.sendReply(id, true);
					break;
				}
				case "recoverTurn": {
					const m = msg as unknown as RecoverTurnRequest;
					// The Manager re-derives the boundary and refuses when the tail
					// is not recoverable; `action` reports which repair ran.
					const action = await this.daemonVerbs.recoverTurn(this.requireTarget(m.target));
					this.send({ id, ok: true, action: action as unknown as JsonValue });
					break;
				}

				// ── Navigation verbs (Daemon, side-effectful) ──────────────
				case "openSession": {
					const m = msg as unknown as OpenSessionRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.stem !== "string" || m.stem === "") throw new Error("Missing `stem`");
					const result = await this.daemonVerbs.openSession(
						m.projectId,
						m.stem,
						this,
						m.cursor ?? null,
						m.observation,
						m.authorization,
					);
					// A disposed Connection started nothing. Answering ok with a null
					// Session would make the client commit an observation the server never
					// installed, so the acquisition failure is reported as one.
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
					if (m.authorization !== undefined && typeof m.authorization !== "string") {
						throw new Error("Invalid `authorization`");
					}
					const session = await this.daemonVerbs.newSession(m.projectId, m.text, {
						images: m.images,
						model: m.model,
						thinkingLevel: m.thinkingLevel,
						authorization: m.authorization,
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
					await this.daemonVerbs.closeSession(m.projectId, m.stem, m.authorization);
					this.sendReply(id, true);
					break;
				}
				case "archiveSession": {
					const m = msg as unknown as ArchiveSessionRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.stem !== "string" || m.stem === "") throw new Error("Missing `stem`");
					await this.daemonVerbs.archiveSession(m.projectId, m.stem, m.authorization);
					this.sendReply(id, true);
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
					const m = msg as unknown as GetDaemonInfoRequest;
					if (m.projectId !== undefined && typeof m.projectId !== "string") {
						throw new Error("Invalid `projectId`");
					}
					const info = await this.daemonVerbs.getDaemonInfo(m.projectId);
					const reply: GetDaemonInfoReply = { id, ok: true, ...info };
					this.send(reply as unknown as Record<string, unknown>);
					break;
				}
				case "setModelPinned": {
					const m = msg as unknown as SetModelPinnedRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.provider !== "string" || m.provider === "") throw new Error("Missing `provider`");
					if (typeof m.modelId !== "string" || m.modelId === "") throw new Error("Missing `modelId`");
					if (typeof m.pinned !== "boolean") throw new Error("Missing `pinned`");
					await this.daemonVerbs.setModelPinned(m.projectId, m.provider, m.modelId, m.pinned);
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
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.path !== "string" || m.path === "") throw new Error("Missing `path`");
					if (m.state !== undefined && (typeof m.state !== "string" || m.state === "")) {
						throw new Error("Invalid `state`");
					}
					// The Project selects the Worker that owns this filesystem and Git
					// repository; an absolute path is not a global address (ADR 18).
					const result = await this.daemonVerbs.readFile(m.projectId, m.path, m.state);
					this.send({ id, ok: true, ...result });
					break;
				}
				case "listDirectory": {
					const m = msg as unknown as ListDirectoryRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.path !== "string" || m.path === "") throw new Error("Missing `path`");
					if (m.state !== undefined && (typeof m.state !== "string" || m.state === "")) {
						throw new Error("Invalid `state`");
					}
					// Same Project-scoped Worker as readFile.
					const listing = await this.daemonVerbs.listDirectory(m.projectId, m.path, m.state);
					this.send({ id, ok: true, ...listing });
					break;
				}
				case "gitShow": {
					const m = msg as unknown as GitShowRequest;
					if (typeof m.commit !== "string" || m.commit === "") throw new Error("Missing `commit`");
					// The target names the Session whose Project runs git: the recorded
					// commit belongs to that repository, never to another Worker's.
					const result = await this.daemonVerbs.gitShow(this.requireTarget(m.target), m.commit);
					this.send({ id, ok: true, ...result });
					break;
				}
				case "gitBase": {
					const m = msg as unknown as GitBaseRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.directory !== "string" || m.directory === "") throw new Error("Missing `directory`");
					if (typeof m.commit !== "string" || m.commit === "") throw new Error("Missing `commit`");
					// The Project selects the Worker that owns the repository.
					const result = await this.daemonVerbs.gitBase(m.projectId, m.directory, m.commit);
					this.send({ id, ok: true, ...result });
					break;
				}
				case "gitDiff": {
					const m = msg as unknown as GitDiffRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.directory !== "string" || m.directory === "") throw new Error("Missing `directory`");
					if (typeof m.old !== "string" || typeof m.new !== "string") throw new Error("Missing diff states");
					const result = await this.daemonVerbs.gitDiff(m.projectId, m.directory, m.old, m.new);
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
					const observation = this.observations.get(m.observation);
					if (!observation || observation.slot.state !== "live") throw new Error("Unknown observation");
					if (!m.requests || !Array.isArray(m.requests)) throw new Error("Missing `requests` array");
					const values = await observation.slot.value!.pull(m.requests);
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

	/** Send one frame. Document frames are observation-scoped, so the wire
	 * compaction form is not used here: a bare append value carries no
	 * observation and could not be routed (ADR 18). */
	private send(data: Record<string, unknown>): void {
		if (this._disposed) return;
		// A client that stops reading must lose its socket instead of growing an
		// unbounded push backlog. Disposing releases every observation and the
		// Worker accesses they hold, so a stalled tab cannot pin an Activation
		// (ADR 18); the browser reconnects and re-observes.
		if (this.ws.bufferedAmount > MAX_DELIVERY_BACKLOG_BYTES) {
			void this.dispose();
			try {
				this.ws.close(1013, "delivery backlog exceeded");
			} catch {
				// Already closing.
			}
			return;
		}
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
