import type {
	ArchiveSessionRequest,
	CancelSelectionRequest,
	ClientMessage,
	CloseSessionRequest,
	CreationReceipt,
	DirectoryListing,
	EntryReference,
	FetchEntriesRequest,
	FetchPayloadRequest,
	FetchPayloadsRequest,
	FetchSessionRequest,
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
	ObserveSessionRequest,
	PayloadDelta,
	PayloadKey,
	PayloadResult,
	PersistencePush,
	PinnedModelInfo,
	ProjectInfo,
	PromptRequest,
	ReadFileRequest,
	RenameSessionRequest,
	ResolveCreationRequest,
	SelectionBarrierMessage,
	SelectionOutcome,
	SelectSessionRequest,
	SessionInfo,
	SessionListCursor,
	SessionRef,
	SetLabelRequest,
	SetModelPinnedRequest,
	SetModelRequest,
	SetThinkingLevelRequest,
	SnapshotFile,
	UnobserveSessionRequest,
	UnwatchPayloadRequest,
	WatchPayloadRequest,
} from "../core/index.ts";
import { MAX_IMAGE_BASE64_LENGTH, MAX_IMAGES_PER_MESSAGE } from "../core/index.ts";
import type { TrafficLogger } from "./logger.ts";
import type { Manager } from "./manager.ts";
import type { PersistenceTransaction } from "./persistence-publisher.ts";

/** Wire-image validation: images are opaque base64 blobs relayed to the
 * provider, so only the envelope fields and wire limits are checked — but
 * the fields must be present, because `ImageContent` allows null bodies for
 * decoded-projection blocks that must never cross the wire. */
function hasInvalidImages(images: unknown): boolean {
	if (images === undefined) return false;
	if (!Array.isArray(images) || images.length > MAX_IMAGES_PER_MESSAGE) return true;
	return images.some((i) => {
		if (i === null || typeof i !== "object") return true;
		const img = i as ImageContent;
		return (
			typeof img.data !== "string" || img.data.length > MAX_IMAGE_BASE64_LENGTH || typeof img.mimeType !== "string"
		);
	});
}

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
	/** Resolve-or-activate `(projectId, stem)` for reading without attaching.
	 * Throws on an unknown Project, an invalid stem, or a missing file. A
	 * dormant session becomes an Activation with no Connections, so normal idle
	 * collection applies. */
	resolveSession: (projectId: string, stem: string) => Promise<{ session: SessionRef; manager: Manager }>;
	/** Atomically select `(projectId, stem)` (ADR 17): prepare the activation
	 * while the current attachment stays live, then commit the swap — unless a
	 * cancel won the race. */
	selectSession: (
		projectId: string,
		stem: string,
		conn: Connection,
		operationId: string,
	) => Promise<{ ok: boolean; error?: string; outcome?: SelectionOutcome }>;
	/** Cancel one selection attempt (ADR 17), serialized with its commitment. */
	cancelSelection: (conn: Connection, operationId: string) => Promise<SelectionOutcome>;
	/** Create a new unflushed session in a Project (ADR 17). The first
	 * prompt's `text` is required and admitted without attaching: the daemon
	 * reserves `operationId` before creating any activation and retains the
	 * receipt; a refused admission disposes the fresh activation, so no empty
	 * session is ever created. Optional `images` attach to the first prompt;
	 * `model`/`thinkingLevel` are applied before admission. */
	newSession: (
		projectId: string,
		conn: Connection,
		text: string,
		options: { operationId: string; images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
	) => Promise<{ ok: boolean; error?: string; session?: SessionRef }>;
	/** Query one creation receipt (ADR 17): null when absent from this daemon
	 * lifetime. Queries never resend the prompt. */
	resolveCreation: (operationId: string) => Promise<CreationReceipt | null>;
	/** Release this Connection's attachment (activation stays alive for GC). */
	detach: (conn: Connection) => void;
	/** Terminate the live instance for `(projectId, stem)` — a kill, not a
	 * GC: disposes the activation now, ignoring idle policy, streaming state,
	 * and attached Connections. */
	closeSession: (projectId: string, stem: string) => Promise<{ ok: boolean; error?: string }>;
	/** Close a session, then move its file into the reserved archive prefix.
	 * The close is unconditional; the move requires a durable file. */
	archiveSession: (projectId: string, stem: string) => Promise<{ ok: boolean; error?: string }>;
	/** Broadcast a Project's refreshed first page (rename, settle). */
	sessionsChanged: (projectId: string) => void;
	/** Path completion (ADR 12): resolved against `projectId`'s cwd, so it does
	 * not require an attachment (the Project home completes pre-send). Throws
	 * on an unknown Project. */
	listFiles: (prefix: string, projectId: string) => Array<{ path: string; isDirectory: boolean }>;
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
	gitShow: (commit: string, cwd?: string) => Promise<{ output: string; truncated: boolean }>;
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

/** The WebSocket surface a Connection needs: one inbound listener and raw
 * string sends. Structural so an in-memory serialized socket can drive the
 * production handler; `ws` satisfies it. */
export interface ConnectionSocket {
	on(event: "message", listener: (data: { toString(): string }) => void): void;
	send(data: string): void;
}

/** One session's lifecycle feed on this Connection: shared by its observations
 * and its payload watches, independent of the attachment (ADR 17). */
interface SessionFeed {
	readonly session: SessionRef;
	readonly manager: Manager;
	unsubscribe: () => void;
	/** Client-visible observation ids sharing this lifecycle feed. */
	readonly observeIds: Set<string>;
	/** Live payload demand keeping the feed open without an observation. */
	watches: number;
	/** Serializes watch delivery: each delivery awaits a payload read, and a
	 * later transaction must not overtake it. */
	pump: Promise<void>;
}

/** One live payload watch owned by this Connection (ADR 17). */
interface WatchEntry {
	readonly watchId: string;
	readonly session: SessionRef;
	readonly manager: Manager;
	readonly entryId: string;
	readonly key?: PayloadKey;
	ended: boolean;
}

// ============================================================================
// Connection — owns one WebSocket, attached to at most one Manager
// ============================================================================

export class Connection {
	private ws: ConnectionSocket;
	private daemonVerbs: DaemonVerbs;
	private logger: TrafficLogger | null;
	private devMode: boolean;
	private _attachedManager: Manager | null = null;
	private _attachedSession: SessionRef | null = null;
	private _disposed = false;
	/** ADR 17: one lifecycle subscription per observed/watched session. Keeping
	 * it separate from the attachment is the point — observing B does not detach
	 * A and claims no live coverage (no Connections are attached to B). */
	private readonly feeds = new Map<string, SessionFeed>();
	private readonly observeIds = new Map<string, string>();
	/** ADR 17 payload demand owned by this Connection. */
	private readonly watches = new Map<string, WatchEntry>();
	private watchCounter = 0;
	private observeCounter = 0;
	/** The selection operation that committed the current attachment (ADR 17).
	 * Attachment-bound mutations carry it, so a command issued from a
	 * superseded view is rejected before it can affect the new attachment. */
	private _attachedSelectionId: string | null = null;
	/**
	 * Selection attempts on this Connection. `preparing` until the host either
	 * commits (the attach) or a cancel wins; entries are retained as tombstones
	 * so a late cancel can report the stage it reached and can never detach a
	 * newer selection. Per-connection state, cleared on dispose.
	 */
	private readonly selections = new Map<string, "preparing" | "committed" | "cancelled">();

	constructor(ws: ConnectionSocket, daemonVerbs: DaemonVerbs, logger: TrafficLogger | null, devMode: boolean) {
		this.ws = ws;
		this.daemonVerbs = daemonVerbs;
		this.logger = logger;
		this.devMode = devMode;

		// A Connection starts unattached. The Daemon attaches it via
		// selectSession (ADR 17).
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

	get attachedManager(): Manager | null {
		return this._attachedManager;
	}

	/** The address + identity of the attached session (ADR 11). */
	get attachedSession(): SessionRef | null {
		return this._attachedSession;
	}

	/** True once the socket closed and the Connection was disposed. A disposed
	 * Connection must never be attached: nothing would ever release it, so the
	 * daemon skips the attach and lets the activation idle-collect instead. */
	get isDisposed(): boolean {
		return this._disposed;
	}

	attach(manager: Manager, session: SessionRef, selectionId: string | null = null): void {
		this.detach();
		this._attachedManager = manager;
		this._attachedSession = session;
		this._attachedSelectionId = selectionId;
		// The selection barrier (ADR 17): the address-bearing frame the client
		// commits on, sent synchronously at attach — before any persistence
		// frame for this session can flow on this Connection. Conversation
		// data itself arrives through the persistence protocol, so the barrier
		// carries identity only.
		const barrier: SelectionBarrierMessage = { kind: "selection", session, selectionId };
		this.send(barrier as unknown as Record<string, unknown>);
	}

	detach(): void {
		this._attachedSelectionId = null;
		this._attachedManager = null;
		this._attachedSession = null;
	}

	// ── Selection (ADR 17) ────────────────────────────────────────────────

	/** Register an attempt. False for an id already seen: a duplicate request
	 * must not start a second swap. */
	beginSelection(operationId: string): boolean {
		if (this.selections.has(operationId)) return false;
		this.selections.set(operationId, "preparing");
		return true;
	}

	/** Commit unless a cancel arrived while preparation was in flight. The
	 * check and the caller's attach happen with no await between them. */
	commitSelection(operationId: string): "committed" | "cancelled" {
		const state = this.selections.get(operationId);
		if (state === "cancelled") return "cancelled";
		this.selections.set(operationId, "committed");
		return "committed";
	}

	/** Forget an attempt that failed before committing. */
	abandonSelection(operationId: string): void {
		if (this.selections.get(operationId) === "preparing") this.selections.delete(operationId);
	}

	/** Cancel one attempt. Idempotent, and it never detaches a newer selection:
	 * `after_commit` only when this operation still owns the attachment. */
	cancelSelection(operationId: string): "before_commit" | "after_commit" | "stale" {
		const state = this.selections.get(operationId);
		if (state === "preparing") {
			this.selections.set(operationId, "cancelled");
			return "before_commit";
		}
		if (state === "committed" && this._attachedSelectionId === operationId) return "after_commit";
		return "stale";
	}

	/** The Manager for an attached-session verb. A command carrying a
	 * selection id that no longer owns the attachment is rejected before it
	 * has any effect. */
	private attachedFor(selectionId?: unknown): Manager {
		if (!this._attachedManager) throw new Error("no session attached");
		if (typeof selectionId === "string" && selectionId !== this._attachedSelectionId) {
			throw new Error("Selection changed");
		}
		return this._attachedManager;
	}

	dispose(): void {
		this._disposed = true;
		this.detach();
		for (const feed of this.feeds.values()) feed.unsubscribe();
		this.feeds.clear();
		this.observeIds.clear();
		this.watches.clear();
		this.selections.clear();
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
					const manager = this.attachedFor(msg.selectionId);
					const m = msg as unknown as PromptRequest;
					if (typeof m.text !== "string") throw new Error("Missing `text`");
					// Light shape validation: images are opaque base64 blobs relayed
					// to the provider; only the envelope fields and wire limits are
					// checked here.
					if (hasInvalidImages(m.images)) throw new Error("Invalid `images`");
					await manager.prompt(m.text, m.images);
					this.sendReply(id, true);
					break;
				}
				case "abort": {
					const manager = this.attachedFor(msg.selectionId);
					await manager.abort();
					this.sendReply(id, true);
					break;
				}
				case "discardSteer": {
					const manager = this.attachedFor(msg.selectionId);
					await manager.discardSteer();
					this.sendReply(id, true);
					break;
				}
				case "setModel": {
					const manager = this.attachedFor(msg.selectionId);
					const m = msg as unknown as SetModelRequest;
					await manager.setModel(m.provider, m.model);
					this.sendReply(id, true);
					break;
				}
				case "setThinkingLevel": {
					const manager = this.attachedFor(msg.selectionId);
					const m = msg as unknown as SetThinkingLevelRequest;
					await manager.setThinkingLevel(m.level);
					this.sendReply(id, true);
					break;
				}
				case "renameSession": {
					const manager = this.attachedFor(msg.selectionId);
					const session = this._attachedSession;
					if (!session) throw new Error("no session attached");
					const m = msg as unknown as RenameSessionRequest;
					if (typeof m.name !== "string") throw new Error("Missing `name`");
					await manager.renameSession(m.name);
					this.sendReply(id, true);
					this.daemonVerbs.sessionsChanged(session.projectId);
					break;
				}
				case "setLabel": {
					const manager = this.attachedFor(msg.selectionId);
					const m = msg as unknown as SetLabelRequest;
					if (typeof m.entryId !== "string") throw new Error("Missing `entryId`");
					if (typeof m.label !== "string") throw new Error("Missing `label`");
					await manager.setLabel(m.entryId, m.label);
					this.sendReply(id, true);
					break;
				}
				case "navigate": {
					const manager = this.attachedFor(msg.selectionId);
					const m = msg as unknown as NavigateRequest;
					if (m.entryId !== null && typeof m.entryId !== "string") throw new Error("Missing `entryId`");
					await manager.navigate(m.entryId);
					this.sendReply(id, true);
					break;
				}
				case "recoverTurn": {
					const manager = this.attachedFor(msg.selectionId);
					// The Manager re-derives the boundary and refuses when the tail
					// is not recoverable; `action` reports which repair ran.
					const action = await manager.recoverTurn();
					this.send({ id, ok: true, action: action as unknown as JsonValue });
					break;
				}

				// ── Navigation verbs (Daemon, side-effectful) ──────────────
				case "resolveCreation": {
					const m = msg as unknown as ResolveCreationRequest;
					if (typeof m.operationId !== "string" || m.operationId === "") {
						throw new Error("Missing `operationId`");
					}
					const receipt = await this.daemonVerbs.resolveCreation(m.operationId);
					this.send({ id, ok: true, receipt: receipt as unknown as JsonValue });
					break;
				}
				case "selectSession": {
					const m = msg as unknown as SelectSessionRequest;
					if (typeof m.operationId !== "string" || m.operationId === "") {
						throw new Error("Missing `operationId`");
					}
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.stem !== "string" || m.stem === "") throw new Error("Missing `stem`");
					const result = await this.daemonVerbs.selectSession(m.projectId, m.stem, this, m.operationId);
					if (result.ok) this.send({ id, ok: true, outcome: result.outcome as unknown as JsonValue });
					else this.sendReply(id, false, result.error);
					break;
				}
				case "cancelSelection": {
					const m = msg as unknown as CancelSelectionRequest;
					if (typeof m.operationId !== "string" || m.operationId === "") {
						throw new Error("Missing `operationId`");
					}
					const outcome = await this.daemonVerbs.cancelSelection(this, m.operationId);
					this.send({ id, ok: true, outcome: outcome as unknown as JsonValue });
					break;
				}
				case "currentSelection": {
					// Connection-local, like `pull`: the client asks what actually owns
					// the attachment after a lost selection outcome (ADR 17). Attempts
					// still preparing are reported so a reconciling client cannot
					// mistake an in-flight attempt for a settled one.
					const pending = [...this.selections]
						.filter(([, state]) => state === "preparing")
						.map(([operationId]) => operationId);
					this.send({
						id,
						ok: true,
						session: (this._attachedSession ?? null) as unknown as JsonValue,
						selectionId: (this._attachedSelectionId ?? null) as unknown as JsonValue,
						pending: pending as unknown as JsonValue,
					});
					break;
				}
				case "newSession": {
					const m = msg as unknown as NewSessionRequest;
					if (typeof m.projectId !== "string" || m.projectId === "") throw new Error("Missing `projectId`");
					if (typeof m.text !== "string" || m.text.trim() === "") throw new Error("Missing `text`");
					if (hasInvalidImages(m.images)) throw new Error("Invalid `images`");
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
					if (typeof m.operationId !== "string" || m.operationId === "") {
						throw new Error("Missing `operationId`");
					}
					const result = await this.daemonVerbs.newSession(m.projectId, this, m.text, {
						operationId: m.operationId,
						images: m.images,
						model: m.model,
						thinkingLevel: m.thinkingLevel,
					});
					if (result.ok) this.send({ id, ok: true, session: (result.session ?? null) as unknown as JsonValue });
					else this.sendReply(id, false, result.error);
					break;
				}
				case "detach": {
					this.daemonVerbs.detach(this);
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
					const entries = this.daemonVerbs.listFiles(m.prefix, m.projectId);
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
					// Requires an attachment: the recorded commit belongs to the
					// attached session's repository, so its cwd is the query base.
					const manager = this.attachedFor(msg.selectionId);
					const result = await this.daemonVerbs.gitShow(m.commit, manager.cwd);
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

				// ── Conversation persistence (ADR 17) ──────────────────────
				case "fetchEntries": {
					const m = msg as unknown as FetchEntriesRequest;
					if (!Array.isArray(m.entryIds) || m.entryIds.some((entryId) => typeof entryId !== "string")) {
						throw new Error("Invalid `entryIds`");
					}
					const manager = await this.managerFor(m.session);
					// ADR 17: served from the Activation's incremental persistence view,
					// so a read never rehashes the session history.
					const entries = await manager.persistence.snapshots(m.entryIds);
					this.send({ id, ok: true, entries: entries as unknown as JsonValue });
					break;
				}
				case "fetchPayload": {
					const m = msg as unknown as FetchPayloadRequest;
					if (typeof m.entryId !== "string" || m.entryId === "") throw new Error("Missing `entryId`");
					const manager = await this.managerFor(m.session);
					// The reference travels with the value: a client validates that the
					// payload still belongs to the revision it requested, and caches a
					// sealed value under its own representation, never the requested one.
					const { result, reference } = await manager.persistence.payload(m.entryId, m.key);
					this.send({
						id,
						ok: true,
						result: result as unknown as JsonValue,
						reference: reference as unknown as JsonValue,
					});
					break;
				}

				case "fetchPayloads": {
					const m = msg as unknown as FetchPayloadsRequest;
					if (!Array.isArray(m.items)) throw new Error("Invalid `items`");
					for (const item of m.items) {
						if (
							item === null ||
							typeof item !== "object" ||
							typeof item.entryId !== "string" ||
							item.entryId === ""
						) {
							throw new Error("Invalid `items`");
						}
					}
					const manager = await this.managerFor(m.session);
					// One resolution and one reply for the whole read set: the values
					// are independent reads, so batching is free.
					const results: Array<{
						entryId: string;
						key?: PayloadKey;
						result: PayloadResult;
						reference: EntryReference | null;
					}> = [];
					for (const item of m.items) {
						const { result, reference } = await manager.persistence.payload(item.entryId, item.key);
						results.push({
							entryId: item.entryId,
							...(item.key === undefined ? {} : { key: item.key }),
							result,
							reference,
						});
					}
					this.send({ id, ok: true, results: results as unknown as JsonValue });
					break;
				}

				// ── Conversation observation (ADR 17) ──────────────────────
				case "fetchSession": {
					const m = msg as unknown as FetchSessionRequest;
					if (typeof m.projectId !== "string" || typeof m.stem !== "string") {
						throw new Error("Missing `projectId` or `stem`");
					}
					const { session, manager } = await this.daemonVerbs.resolveSession(m.projectId, m.stem);
					const snapshot = await manager.persistence.snapshot();
					this.send({
						id,
						ok: true,
						session,
						metadata: manager.metadata(),
						index: snapshot.index,
						version: snapshot.version,
					});
					break;
				}
				case "observe": {
					const m = msg as unknown as ObserveSessionRequest;
					if (typeof m.projectId !== "string" || typeof m.stem !== "string") {
						throw new Error("Missing `projectId` or `stem`");
					}
					const { session, manager } = await this.daemonVerbs.resolveSession(m.projectId, m.stem);
					const observeId = `observe-${++this.observeCounter}`;
					const feed = await this.ensureFeed(m.projectId, m.stem, manager, session);
					feed.observeIds.add(observeId);
					this.observeIds.set(observeId, session.sessionId);
					// The feed subscribed before this snapshot: a seal that lands during
					// the snapshot still reaches the client, which drops transactions at
					// or below the snapshot version.
					const snapshot = await manager.persistence.snapshot();
					this.send({
						id,
						ok: true,
						observeId,
						session,
						metadata: manager.metadata(),
						index: snapshot.index,
						version: snapshot.version,
					});
					break;
				}
				case "unobserve": {
					const m = msg as unknown as UnobserveSessionRequest;
					if (typeof m.observeId !== "string") throw new Error("Missing `observeId`");
					const sessionId = this.observeIds.get(m.observeId);
					this.observeIds.delete(m.observeId);
					if (sessionId) {
						const feed = this.feeds.get(sessionId);
						feed?.observeIds.delete(m.observeId);
						if (feed) this.releaseFeedIfIdle(feed);
					}
					this.sendReply(id, true);
					break;
				}
				case "watchPayload": {
					const m = msg as unknown as WatchPayloadRequest;
					if (typeof m.projectId !== "string" || typeof m.stem !== "string") {
						throw new Error("Missing `projectId` or `stem`");
					}
					if (typeof m.entryId !== "string" || m.entryId === "") throw new Error("Missing `entryId`");
					const { session, manager } = await this.daemonVerbs.resolveSession(m.projectId, m.stem);
					const feed = await this.ensureFeed(m.projectId, m.stem, manager, session);
					const watchId = `watch-${++this.watchCounter}`;
					const watch: WatchEntry = { watchId, session, manager, entryId: m.entryId, key: m.key, ended: false };
					this.watches.set(watchId, watch);
					feed.watches++;
					const result = await manager.persistence.payload(m.entryId, m.key);
					// A pending value handed to a subscriber is what a seal replaces.
					if (result.result.state === "available" && m.key !== undefined) {
						manager.persistence.recordDelivered(m.entryId, m.key, result.result.value);
					}
					const { index } = await feed.manager.persistence.snapshot();
					const live = index.some((reference) => reference.id === m.entryId && reference.state === "pending");
					this.send({
						id,
						ok: true,
						watchId,
						result: result.result as unknown as JsonValue,
						reference: result.reference as unknown as JsonValue,
						live,
					});
					break;
				}
				case "unwatchPayload": {
					const m = msg as unknown as UnwatchPayloadRequest;
					if (typeof m.watchId !== "string") throw new Error("Missing `watchId`");
					const watch = this.watches.get(m.watchId);
					this.watches.delete(m.watchId);
					if (watch) {
						const feed = this.feeds.get(watch.session.sessionId);
						if (feed) {
							feed.watches = Math.max(0, feed.watches - 1);
							this.releaseFeedIfIdle(feed);
						}
					}
					this.sendReply(id, true);
					break;
				}

				default:
					throw new Error(`Unknown verb: ${verb}`);
			}
		} catch (err) {
			this.sendReply(id, false, (err as Error).message);
		}
	}

	// ── Conversation feeds (ADR 17) ───────────────────────────────────────

	/** Subscribe to one session's lifecycle once, shared by observations and
	 * payload watches. */
	private async ensureFeed(
		projectId: string,
		stem: string,
		manager: Manager,
		session: SessionRef,
	): Promise<SessionFeed> {
		const existing = this.feeds.get(session.sessionId);
		if (existing) return existing;
		const feed: SessionFeed = {
			session,
			manager,
			observeIds: new Set<string>(),
			watches: 0,
			pump: Promise.resolve(),
			unsubscribe: () => {},
		};
		feed.unsubscribe = manager.persistence.subscribe((transaction) => {
			this.sendPersistence(feed, transaction);
			feed.pump = feed.pump.then(() => this.deliverWatches(feed, transaction)).catch(() => {});
		});
		this.feeds.set(session.sessionId, feed);
		void projectId;
		void stem;
		return feed;
	}

	private releaseFeedIfIdle(feed: SessionFeed): void {
		if (feed.observeIds.size > 0 || feed.watches > 0) return;
		feed.unsubscribe();
		this.feeds.delete(feed.session.sessionId);
	}

	/** One transaction per observation, in publisher order. */
	private sendPersistence(feed: SessionFeed, transaction: PersistenceTransaction): void {
		if (feed.observeIds.size === 0) return;
		const changes = transaction.changes as unknown as JsonValue;
		for (const observeId of feed.observeIds) {
			const frame: PersistencePush = {
				kind: "persistence",
				observeId,
				session: feed.session,
				version: transaction.version,
				changes: changes as unknown as PersistencePush["changes"],
			};
			this.send(frame as unknown as Record<string, unknown>);
		}
	}

	/** Deliver one transaction to this feed's payload watches. A pending
	 * revision streams its current value; a seal, removal, abandonment, or
	 * source failure ends the watch with a terminal result. */
	private async deliverWatches(feed: SessionFeed, transaction: PersistenceTransaction): Promise<void> {
		const sessionId = feed.session.sessionId;
		const matching = (): readonly WatchEntry[] =>
			[...this.watches.values()].filter((watch) => watch.session.sessionId === sessionId && !watch.ended);

		const endWatch = (
			watchId: string,
			entryId: string,
			key: PayloadKey | undefined,
			result: PayloadResult,
			reference?: EntryReference,
		): void => {
			const watch = this.watches.get(watchId);
			if (!watch) return;
			watch.ended = true;
			this.sendPayload(watchId, watch.session, entryId, key, result, true, reference);
			this.watches.delete(watchId);
		};

		/** Re-read one pending entry's watched slots and deliver them. One read
		 * and one splice per slot: several watchers of the same slot share the
		 * delivery. */
		const deliverPending = async (entryId: string): Promise<void> => {
			const groups = new Map<string, WatchEntry[]>();
			for (const watch of matching()) {
				if (watch.entryId !== entryId) continue;
				const slot = `${watch.entryId}\u0000${watch.key ?? ""}`;
				const group = groups.get(slot);
				if (group) group.push(watch);
				else groups.set(slot, [watch]);
			}
			for (const group of groups.values()) {
				const first = group[0] as WatchEntry;
				const { result } = await feed.manager.persistence.payload(first.entryId, first.key);
				// A growing pending body travels as a splice on the value each
				// subscriber already holds; only an unexpressible change sends the
				// whole value again.
				const delta =
					result.state === "available" && first.key !== undefined
						? feed.manager.persistence.recordDelivered(first.entryId, first.key, result.value)
						: null;
				for (const watch of group) {
					if (delta) this.sendPayloadDelta(watch.watchId, watch.session, watch.entryId, watch.key, delta);
					else this.sendPayload(watch.watchId, watch.session, watch.entryId, watch.key, result, false);
				}
			}
		};

		for (const change of transaction.changes) {
			if (change.type === "pending") {
				await deliverPending(change.entryId);
				continue;
			}
			if (change.type === "availability") {
				if (change.description === null) {
					for (const watch of matching()) {
						if (watch.entryId !== change.entryId) continue;
						endWatch(watch.watchId, watch.entryId, watch.key, { state: "removed" });
					}
					continue;
				}
				if (change.description.state !== "available") continue;
				// A sealed description is one-shot: its watcher already received the
				// terminal value when the watch started.
				if (change.description.description.state !== "pending") continue;
				await deliverPending(change.entryId);
				continue;
			}

			if (change.type === "seal") {
				for (const watch of matching()) {
					if (watch.entryId !== change.reference.id) continue;
					const removed = watch.key !== undefined && change.removedKeys.includes(watch.key);
					const replaced =
						watch.key === undefined ? undefined : change.values.find((value) => value.key === watch.key);
					if (removed) {
						endWatch(watch.watchId, watch.entryId, watch.key, { state: "removed" }, change.reference);
					} else if (replaced) {
						endWatch(
							watch.watchId,
							watch.entryId,
							watch.key,
							{ state: "available", revision: 0, value: replaced.value },
							change.reference,
						);
					} else {
						// The layout kept the key but nothing replaced it: serve the final
						// value (a never-demanded body is fetched once, then final).
						const { result } = await feed.manager.persistence.payload(watch.entryId, watch.key);
						endWatch(watch.watchId, watch.entryId, watch.key, result, change.reference);
					}
				}
				continue;
			}

			if (change.type === "abandoned") {
				for (const watch of matching()) {
					if (!change.entryIds.includes(watch.entryId)) continue;
					endWatch(watch.watchId, watch.entryId, watch.key, { state: "removed" });
				}
				continue;
			}

			if (change.type === "source_failure") {
				for (const watch of matching()) {
					endWatch(watch.watchId, watch.entryId, watch.key, {
						state: "failed",
						revision: 0,
						error: change.error,
					});
				}
			}
		}
	}

	private sendPayloadDelta(
		watchId: string,
		session: SessionRef,
		entryId: string,
		key: PayloadKey | undefined,
		delta: PayloadDelta,
	): void {
		const frame = {
			kind: "payload",
			watchId,
			session,
			entryId,
			...(key === undefined ? {} : { key }),
			delta,
		};
		this.send(frame as unknown as Record<string, unknown>);
	}

	private sendPayload(
		watchId: string,
		session: SessionRef,
		entryId: string,
		key: PayloadKey | undefined,
		result: PayloadResult,
		terminal: boolean,
		reference?: EntryReference,
	): void {
		const frame = {
			kind: "payload",
			watchId,
			session,
			entryId,
			...(key === undefined ? {} : { key }),
			result,
			...(reference === undefined ? {} : { reference }),
			...(terminal ? { terminal: true } : {}),
		};
		this.send(frame as unknown as Record<string, unknown>);
	}

	/** The Manager for a session-scoped read: the feed, the matching attachment,
	 * or a fresh resolution. Never changes the attachment. */
	private async managerFor(session?: SessionRef): Promise<Manager> {
		if (!session) {
			if (!this._attachedManager) throw new Error("no session attached");
			return this._attachedManager;
		}
		const feed = this.feeds.get(session.sessionId);
		if (feed) return feed.manager;
		if (this._attachedSession?.sessionId === session.sessionId && this._attachedManager) {
			return this._attachedManager;
		}
		const resolved = await this.daemonVerbs.resolveSession(session.projectId, session.stem);
		// A replaced file (verified reopen) must not answer for a stale handle.
		if (resolved.session.sessionId !== session.sessionId) throw new Error("Session identity changed");
		return resolved.manager;
	}

	// ── Helpers ───────────────────────────────────────────────────────────

	private send(data: Record<string, unknown>): void {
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
