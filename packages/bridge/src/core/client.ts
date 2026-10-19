// ============================================================================
// Client-side document mirror + BridgeClient — pure, browser-safe.
// Syncs to the server's canonical Document via Replace snapshots + Patches,
// plus lazy-field pull orchestration.
//
// Does NOT include: WebSocket transport, rendering.
// ============================================================================

import { applyPatch, CompactCodec, getAtPath, setAtPath } from "./document.ts";
import type { PayloadKey } from "./persistence.ts";
import type {
	Document,
	GitDiffState,
	ImageContent,
	JsonValue,
	ModelRef,
	PatchOp,
	PrefixCursor,
	RpcReply,
	RpcRequestBody,
	ServerPushMessage,
	SessionListCursor,
	SessionRef,
	SnapshotState,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PullRequestItem {
	entryId: string;
	fieldPath: string;
}

export interface PullResponseItem {
	entryId: string;
	fieldPath: string;
	value: JsonValue;
}

// ---------------------------------------------------------------------------
// DocumentMirror
// ---------------------------------------------------------------------------

export class DocumentMirror {
	/** The local mirror. Never authoritative — replaced on reconnect. */
	document: Document;

	constructor(document?: Document) {
		this.document = document ?? emptyMirror();
	}

	/**
	 * Replace the entire document with a server snapshot (Replace push).
	 * Called on connect, reconnect, and session switch.
	 * Reassigns the root — consumers holding the old reference see it stale.
	 */
	applyReplace(snapshot: Document): void {
		this.document = snapshot;
	}

	/**
	 * Apply an incremental patch batch from the server.
	 * Produces a new Document root; replaces the mirror reference.
	 * Each Patch is an atomic transaction.
	 */
	applyPatch(ops: PatchOp[]): void {
		this.document = applyPatch(this.document, ops);
	}

	/**
	 * Given a set of lazy field paths the UI needs to display,
	 * return the subset that are still `null` (not yet fetched).
	 *
	 * Call this before sending a PullRequest to the server.
	 * Paths already populated are filtered out — no redundant pulls.
	 */
	needsPull(pending: PullRequestItem[]): PullRequestItem[] {
		return pending.filter((w) => {
			const value = getAtPath(this.document, w.fieldPath);
			return value === null || value === undefined;
		});
	}

	/**
	 * Merge pull response values into the document.
	 * Produces a new Document root with each field set; replaces the mirror.
	 */
	ingestPullResponse(values: PullResponseItem[]): void {
		this.document = values.reduce((doc, v) => setAtPath(doc, v.fieldPath, v.value), this.document);
	}
}

// ---------------------------------------------------------------------------
// planPull — pure batching step for the pull queue (ADR 09)
// ---------------------------------------------------------------------------

/**
 * Filter a raw pending list down to the items worth pulling: dedupe by
 * fieldPath, drop fields already populated in the mirror (`needsPull`),
 * drop fields with an in-flight pull (`loadingPaths`).
 */
export function planPull(
	pending: PullRequestItem[],
	mirror: DocumentMirror,
	loadingPaths: ReadonlySet<string>,
): PullRequestItem[] {
	const seen = new Set<string>();
	const deduped: PullRequestItem[] = [];
	for (const w of pending) {
		if (seen.has(w.fieldPath)) continue;
		seen.add(w.fieldPath);
		deduped.push(w);
	}
	return mirror.needsPull(deduped).filter((w) => !loadingPaths.has(w.fieldPath));
}

// ---------------------------------------------------------------------------
// Transport interface (constructor-injected, browser-safe)
// ---------------------------------------------------------------------------

export interface BridgeTransport {
	send(data: string): void;
	onMessage: ((data: string) => void) | null;
}

// ---------------------------------------------------------------------------
// BridgeClient — typed RPC + push demux
// ---------------------------------------------------------------------------

type PendingRpc = {
	resolve: (reply: RpcReply) => void;
	reject: (err: Error) => void;
};

export class BridgeClient {
	readonly mirror: DocumentMirror;
	private transport: BridgeTransport;
	private pending = new Map<string, PendingRpc>();
	private nextId = 0;
	private codec = new CompactCodec();
	private _onPush: ((msg: ServerPushMessage) => void) | null = null;
	private readonly pushListeners = new Set<(msg: ServerPushMessage) => void>();
	private readonly disconnectListeners = new Set<() => void>();

	constructor(transport: BridgeTransport) {
		this.mirror = new DocumentMirror();
		this.transport = transport;

		this.transport.onMessage = (data: string) => {
			try {
				const msg = this.codec.decodeIncoming(data);
				this.handleMessage(msg as unknown as Record<string, unknown>);
			} catch {
				// Ignore malformed messages
			}
		};
	}

	/** Register a push listener (replace + patch). Called by the UI. */
	set onPush(listener: ((msg: ServerPushMessage) => void) | null) {
		this._onPush = listener;
	}

	/** Add a push listener alongside `onPush` (ADR 17). Returns a release. */
	addPushListener(listener: (msg: ServerPushMessage) => void): () => void {
		this.pushListeners.add(listener);
		return () => this.pushListeners.delete(listener);
	}

	/** The underlying DocumentMirror (read-only convenience). */
	get document(): DocumentMirror {
		return this.mirror;
	}

	// ── Verb methods ─────────────────────────────────────────────────────

	/** Attached-session verbs take the selection identity that authorized them
	 * (ADR 17): the host rejects a command whose id no longer owns the
	 * attachment before it can have any effect. Omitted keeps legacy
	 * compatibility (checked only when present). */
	prompt(text: string, images?: ImageContent[], selectionId?: string): Promise<RpcReply> {
		const body: Record<string, unknown> = { verb: "prompt", text };
		if (images && images.length > 0) body.images = images;
		if (selectionId !== undefined) body.selectionId = selectionId;
		return this.call(body as unknown as RpcRequestBody);
	}

	abort(selectionId?: string): Promise<RpcReply> {
		return this.call(withSelection({ verb: "abort" }, selectionId));
	}

	discardSteer(selectionId?: string): Promise<RpcReply> {
		return this.call(withSelection({ verb: "discardSteer" }, selectionId));
	}

	setModel(provider: string, model: string, selectionId?: string): Promise<RpcReply> {
		return this.call(withSelection({ verb: "setModel", provider, model }, selectionId));
	}

	setThinkingLevel(level: string, selectionId?: string): Promise<RpcReply> {
		return this.call(withSelection({ verb: "setThinkingLevel", level }, selectionId));
	}

	setModelPinned(provider: string, modelId: string, pinned: boolean): Promise<RpcReply> {
		return this.call({ verb: "setModelPinned", provider, modelId, pinned });
	}

	renameSession(name: string, selectionId?: string): Promise<RpcReply> {
		return this.call(withSelection({ verb: "renameSession", name }, selectionId));
	}

	setLabel(entryId: string, label: string, selectionId?: string): Promise<RpcReply> {
		return this.call(withSelection({ verb: "setLabel", entryId, label }, selectionId));
	}

	navigate(entryId: string | null, selectionId?: string): Promise<RpcReply> {
		return this.call(withSelection({ verb: "navigate", entryId }, selectionId));
	}

	/** Recover the broken tail turn (ADR 16). The reply's `action` carries
	 * what ran: "retry" (silent re-request from a clean boundary — a failed
	 * turn is branched past, an unfinished run is bare-continued) or
	 * "continue" (branch past the dead turn and send a visible "Continue."
	 * message — dangling or mid-run-terminated tools). */
	recoverTurn(selectionId?: string): Promise<RpcReply> {
		return this.call(withSelection({ verb: "recoverTurn" }, selectionId));
	}

	/** Query one creation operation's receipt (ADR 17). Queries never resend. */
	resolveCreation(operationId: string): Promise<RpcReply> {
		return this.call({ verb: "resolveCreation", operationId });
	}

	/** Resolve-or-activate a session by address (ADR 11). */
	openSession(projectId: string, stem: string, cursor?: PrefixCursor): Promise<RpcReply> {
		return this.call(
			cursor ? { verb: "openSession", projectId, stem, cursor } : { verb: "openSession", projectId, stem },
		);
	}

	/** Atomically select a session (ADR 17). The reply's `outcome` reports what
	 * committed; the address-bearing initial-sync barrier carries the same
	 * `selectionId` and is what the persistence client commits on. */
	selectSession(projectId: string, stem: string, operationId: string, cursor?: PrefixCursor): Promise<RpcReply> {
		return this.call(
			cursor
				? { verb: "selectSession", operationId, projectId, stem, cursor }
				: { verb: "selectSession", operationId, projectId, stem },
		);
	}

	/** Cancel one selection attempt (ADR 17). Idempotent and operation-scoped. */
	cancelSelection(operationId: string): Promise<RpcReply> {
		return this.call({ verb: "cancelSelection", operationId });
	}

	/** Ask what this connection's attachment actually is (ADR 17): the session
	 * and the selection operation that owns it. The client reconciles an
	 * unconfirmed selection outcome against this server evidence. */
	currentSelection(): Promise<RpcReply> {
		return this.call({ verb: "currentSelection" });
	}

	/** Create a new unflushed session in a Project (ADR 11). The first
	 * prompt's text is admitted before attach (ADR 12 slice); optional
	 * `images` attach to it and `model`/`thinkingLevel` are applied before
	 * admission (the Project home's pre-session choices). */
	newSession(
		projectId: string,
		text: string,
		options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string; operationId?: string },
	): Promise<RpcReply> {
		return this.call({ verb: "newSession", projectId, text, ...options });
	}

	listSessions(projectId: string, max?: number, cursor?: SessionListCursor | null): Promise<RpcReply> {
		const body: Record<string, unknown> & { verb: string } = { verb: "listSessions", projectId };
		if (max !== undefined) body.max = max;
		if (cursor !== undefined && cursor !== null) body.cursor = cursor;
		return this.call(body as RpcRequestBody);
	}

	listActiveSessions(): Promise<RpcReply> {
		return this.call({ verb: "listActiveSessions" });
	}

	getDaemonInfo(): Promise<RpcReply> {
		return this.call({ verb: "getDaemonInfo" });
	}

	pull(requests: { entryId: string; fieldPath: string }[]): Promise<RpcReply> {
		return this.call({ verb: "pull", requests });
	}

	/** Resolve or activate one session for reading (ADR 17). Never attaches. */
	fetchSession(projectId: string, stem: string): Promise<RpcReply> {
		return this.call({ verb: "fetchSession", projectId, stem });
	}

	/** Register lifecycle observation of one session (ADR 17). */
	observe(projectId: string, stem: string): Promise<RpcReply> {
		return this.call({ verb: "observe", projectId, stem });
	}

	unobserve(observeId: string): Promise<RpcReply> {
		return this.call({ verb: "unobserve", observeId });
	}

	/** Fetch entry descriptions (ADR 17): references plus kind-specific
	 * metadata, no bodies. Scoped by `session` when supplied. */
	fetchEntries(entryIds: string[], session?: SessionRef): Promise<RpcReply> {
		return this.call(session ? { verb: "fetchEntries", entryIds, session } : { verb: "fetchEntries", entryIds });
	}

	/** Fetch one payload slot (ADR 17). Does not subscribe. */
	fetchPayload(entryId: string, key?: PayloadKey, session?: SessionRef): Promise<RpcReply> {
		return this.call({
			verb: "fetchPayload",
			entryId,
			...(key === undefined ? {} : { key }),
			...(session === undefined ? {} : { session }),
		});
	}

	/** Own live payload demand for one slot (ADR 17). */
	watchPayload(projectId: string, stem: string, entryId: string, key?: PayloadKey): Promise<RpcReply> {
		return this.call({
			verb: "watchPayload",
			projectId,
			stem,
			entryId,
			...(key === undefined ? {} : { key }),
		});
	}

	unwatchPayload(watchId: string): Promise<RpcReply> {
		return this.call({ verb: "unwatchPayload", watchId });
	}

	/** Detach from the attached session (back to the Project home). */
	detach(): Promise<RpcReply> {
		return this.call({ verb: "detach" });
	}

	/** Terminate the live instance for a session address (closeSession verb). */
	closeSession(projectId: string, stem: string): Promise<RpcReply> {
		return this.call({ verb: "closeSession", projectId, stem });
	}

	/** Close a session and move its file under the archive prefix
	 * (archiveSession verb). The file survives; it is no longer discovered. */
	archiveSession(projectId: string, stem: string): Promise<RpcReply> {
		return this.call({ verb: "archiveSession", projectId, stem });
	}

	/** Path completion (ADR 12): `prefix` is resolved against the Project's
	 * cwd, so the Project home can complete before anything is attached. */
	listFiles(projectId: string, prefix: string): Promise<RpcReply> {
		return this.call({ verb: "listFiles", projectId, prefix });
	}

	/** Read one absolute path's content at a repository state (see
	 * ReadFileRequest): omitted or "worktree" from the filesystem, a pinned
	 * object id / "head" / "index" from git. */
	readFile(path: string, state?: SnapshotState): Promise<RpcReply> {
		return this.call(state === undefined ? { verb: "readFile", path } : { verb: "readFile", path, state });
	}

	/** List one absolute directory's immediate children at a repository state
	 * (see ListDirectoryRequest). Lazy: one directory per call. */
	listDirectory(path: string, state?: SnapshotState): Promise<RpcReply> {
		return this.call(state === undefined ? { verb: "listDirectory", path } : { verb: "listDirectory", path, state });
	}

	gitShow(commit: string, selectionId?: string): Promise<RpcReply> {
		return this.call(withSelection({ verb: "gitShow", commit }, selectionId));
	}

	/** The comparison base for reviewing one commit (see GitBaseRequest): the
	 * commit's first parent, or the repository's empty-tree oid for a root
	 * commit. Attachment-free, like the browser's read queries. */
	gitBase(directory: string, commit: string): Promise<RpcReply> {
		return this.call({ verb: "gitBase", directory, commit });
	}

	/** The browser's diff *directive* — the file list, statuses, and line counts
	 * between two repository states under an absolute directory (see
	 * GitDiffRequest). Content is fetched per file with `readFile`. */
	gitDiff(directory: string, oldState: GitDiffState, newState: GitDiffState): Promise<RpcReply> {
		return this.call({ verb: "gitDiff", directory, old: oldState, new: newState });
	}

	console(level: "log" | "warn" | "error", args: JsonValue[]): Promise<RpcReply> {
		return this.call({ verb: "console", level, args });
	}

	// ── Disconnect ───────────────────────────────────────────────────────

	/** Reject all pending RPCs. Called on transport close. */
	disconnect(): void {
		for (const [, pending] of this.pending) {
			pending.reject(new Error("Disconnected"));
		}
		this.pending.clear();
		for (const listener of [...this.disconnectListeners]) {
			try {
				listener();
			} catch {
				// A listener must never break the client.
			}
		}
	}

	/** Register a transport-close listener. The persistence instance uses it to
	 * stop claiming live coverage and to mark a lost selection unconfirmed. */
	addDisconnectListener(listener: () => void): () => void {
		this.disconnectListeners.add(listener);
		return () => this.disconnectListeners.delete(listener);
	}

	// ── Internal ─────────────────────────────────────────────────────────

	private call(body: RpcRequestBody): Promise<RpcReply> {
		const id = String(++this.nextId);
		const request: Record<string, unknown> = { id, ...body };
		// Register before sending: an in-process transport can deliver the reply
		// synchronously, and a reply that arrives before the pending entry exists
		// would be dropped and hang the caller.
		return new Promise<RpcReply>((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			try {
				this.transport.send(JSON.stringify(request));
			} catch (error) {
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private handleMessage(msg: Record<string, unknown>): void {
		// Push frames have no `id`
		if (!("id" in msg) || msg.id === undefined) {
			const push = msg as unknown as ServerPushMessage;
			if (push.kind === "replace") {
				this.mirror.applyReplace(push.document);
			} else if (push.kind === "patch") {
				this.mirror.applyPatch(push.ops);
			}
			if (this._onPush) this._onPush(push);
			for (const listener of this.pushListeners) listener(push);
			return;
		}

		// RPC reply — resolve pending promise
		const reply = msg as unknown as RpcReply;
		const pending = this.pending.get(reply.id);
		if (pending) {
			this.pending.delete(reply.id);
			pending.resolve(reply);
		}
	}
}

// ---------------------------------------------------------------------------
// Internal
// ---------------------------------------------------------------------------

/** Attach the authorizing selection id to an attached-session verb body. */
function withSelection(body: Record<string, unknown>, selectionId: string | undefined): RpcRequestBody {
	if (selectionId !== undefined) body.selectionId = selectionId;
	return body as unknown as RpcRequestBody;
}

function emptyMirror(): Document {
	return {
		status: {
			leafId: null,
			name: "",
			model: { provider: "", modelId: "" },
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: { total: 0 },
				messages: 0,
			},
			contextUsage: null,
			pendingSteer: [],
			inFlightTools: {},
		},
		entries: {},
	};
}
