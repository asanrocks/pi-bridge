// ============================================================================
// Client-side document mirror + BridgeClient — pure, browser-safe.
// Syncs to the server's canonical Document via Replace snapshots + Patches,
// plus lazy-field pull orchestration.
//
// The client owns the wire envelope, RPC correlation, observation leases, and
// one Mirror per observation. It deliberately owns no navigation: which
// observation the UI follows, which transition may commit, and which address a
// command targets are decided by the web navigation controller (ADR 18). A
// command therefore always carries its explicit target; nothing here reads "the
// current view" to guess it.
//
// Does NOT include: WebSocket transport, rendering, navigation.
// ============================================================================

import { applyPatch, getAtPath, setAtPath } from "./document.ts";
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
	SessionAddress,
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
// ClientObservation — one observation's client-side state
// ---------------------------------------------------------------------------

/**
 * One Document observation on this socket: the address it names, its Mirror,
 * and the server's reply. It exists before the reply arrives, so the caller can
 * seed the Mirror initial sync will advance and a release during acquisition is
 * still meaningful.
 */
export interface ClientObservation {
	readonly id: string;
	readonly address: SessionAddress;
	readonly mirror: DocumentMirror;
	/** Set by the first address-bearing frame (and by the reply). */
	session: SessionRef | null;
	/** The server's open reply; rejects only when the socket goes away. */
	readonly reply: Promise<RpcReply>;
	released: boolean;
}

// ---------------------------------------------------------------------------
// BridgeClient — typed RPC + push demux
// ---------------------------------------------------------------------------

type PendingRpc = {
	resolve: (reply: RpcReply) => void;
	reject: (err: Error) => void;
};

export class BridgeClient {
	private transport: BridgeTransport;
	private pending = new Map<string, PendingRpc>();
	private nextId = 0;
	/** Set by `disconnect`: the socket is gone, so no request can be answered. */
	private disconnected = false;
	private _onPush: ((msg: ServerPushMessage) => void) | null = null;
	/** One Mirror and lease record per observation. A socket may carry several. */
	private observations = new Map<string, ClientObservation>();
	private nextObservation = 0;

	constructor(transport: BridgeTransport) {
		this.transport = transport;

		this.transport.onMessage = (data: string) => {
			try {
				const msg = JSON.parse(data) as Record<string, unknown>;
				this.handleMessage(msg);
			} catch {
				// Ignore malformed messages
			}
		};
	}

	/** Register a push listener (replace + patch). Called by the UI. */
	set onPush(listener: ((msg: ServerPushMessage) => void) | null) {
		this._onPush = listener;
	}

	/** The observation record for an id, or null once released. */
	observationOf(id: string): ClientObservation | null {
		return this.observations.get(id) ?? null;
	}

	// ── Observations ─────────────────────────────────────────────────────

	/**
	 * Start one observation. The record exists before the request is sent, so
	 * the caller can seed `mirror` with cached content and a release during
	 * acquisition reaches the Worker's pending record. Returns the record; its
	 * `reply` is the server's acknowledgement.
	 */
	beginObservation(projectId: string, stem: string, cursor?: PrefixCursor): ClientObservation {
		const id = `obs-${++this.nextObservation}`;
		let resolveReply!: (reply: RpcReply) => void;
		let rejectReply!: (err: Error) => void;
		const reply = new Promise<RpcReply>((resolve, reject) => {
			resolveReply = resolve;
			rejectReply = reject;
		});
		const observation: ClientObservation = {
			id,
			address: { projectId, stem },
			mirror: new DocumentMirror(),
			session: null,
			reply,
			released: false,
		};
		// An observation released before its reply arrives may have nobody awaiting
		// it; a disconnect must not surface as an unhandled rejection.
		void reply.catch(() => {});
		this.observations.set(id, observation);
		const body: RpcRequestBody = cursor
			? { verb: "openSession", projectId, stem, cursor, observation: id }
			: { verb: "openSession", projectId, stem, observation: id };
		this.call(body).then(resolveReply, rejectReply);
		return observation;
	}

	/** End one observation's lease. Idempotent; the Worker decides whether the
	 * Activation then idles out. A running turn is not cancelled. */
	releaseObservation(observation: ClientObservation): void {
		if (observation.released) return;
		observation.released = true;
		this.observations.delete(observation.id);
		void this.call({ verb: "release", observation: observation.id }).catch(() => {
			// A dropped link already released everything; a failed release must
			// not fail the navigation that caused it.
		});
	}

	/** Fetch withheld lazy values for one observation. */
	pull(observation: ClientObservation, requests: PullRequestItem[]): Promise<RpcReply> {
		return this.call({ verb: "pull", observation: observation.id, requests });
	}

	// ── Typed verb methods ───────────────────────────────────────────────

	prompt(target: SessionAddress, text: string, images?: ImageContent[]): Promise<RpcReply> {
		return images && images.length > 0
			? this.call({ verb: "prompt", target, text, images })
			: this.call({ verb: "prompt", target, text });
	}

	abort(target: SessionAddress): Promise<RpcReply> {
		return this.call({ verb: "abort", target });
	}

	discardSteer(target: SessionAddress): Promise<RpcReply> {
		return this.call({ verb: "discardSteer", target });
	}

	setModel(target: SessionAddress, provider: string, model: string): Promise<RpcReply> {
		return this.call({ verb: "setModel", target, provider, model });
	}

	setThinkingLevel(target: SessionAddress, level: string): Promise<RpcReply> {
		return this.call({ verb: "setThinkingLevel", target, level });
	}

	/** Pin or unpin one model in the daemon-global list (ADR 15). */
	setModelPinned(provider: string, modelId: string, pinned: boolean): Promise<RpcReply> {
		return this.call({ verb: "setModelPinned", provider, modelId, pinned });
	}

	renameSession(target: SessionAddress, name: string): Promise<RpcReply> {
		return this.call({ verb: "renameSession", target, name });
	}

	setLabel(target: SessionAddress, entryId: string, label: string): Promise<RpcReply> {
		return this.call({ verb: "setLabel", target, entryId, label });
	}

	navigate(target: SessionAddress, entryId: string | null): Promise<RpcReply> {
		return this.call({ verb: "navigate", target, entryId });
	}

	/** Recover the broken tail turn (ADR 16). The reply's `action` carries
	 * what ran: "retry" (silent re-request from a clean boundary — a failed
	 * turn is branched past, an unfinished run is bare-continued) or
	 * "continue" (branch past the dead turn and send a visible "Continue."
	 * message — dangling or mid-run-terminated tools). */
	recoverTurn(target: SessionAddress): Promise<RpcReply> {
		return this.call({ verb: "recoverTurn", target });
	}

	/** Create a new unflushed Session in a Project. Creation is a command: it
	 * admits the first prompt and returns the allocated address. The caller
	 * observes it, and that initial sync carries the in-flight turn.
	 *
	 */
	newSession(
		projectId: string,
		text: string,
		options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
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
	 * object id / "head" / "index" from git. The path is interpreted by the
	 * Worker serving `projectId`. */
	readFile(path: string, state?: SnapshotState): Promise<RpcReply> {
		return this.call(state === undefined ? { verb: "readFile", path } : { verb: "readFile", path, state });
	}

	/** List one absolute directory's immediate children at a repository state
	 * (see ListDirectoryRequest). Lazy: one directory per call. */
	listDirectory(path: string, state?: SnapshotState): Promise<RpcReply> {
		return this.call(state === undefined ? { verb: "listDirectory", path } : { verb: "listDirectory", path, state });
	}

	gitShow(target: SessionAddress, commit: string): Promise<RpcReply> {
		return this.call({ verb: "gitShow", target, commit });
	}

	/** The comparison base for reviewing one commit (see GitBaseRequest): the
	 * commit's first parent, or the repository's empty-tree oid for a root
	 * commit. `projectId` selects the Worker that runs git. */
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

	/** Reject all pending RPCs and drop every lease record. Called on transport
	 * close: the server released everything the socket owned. Every later call
	 * fails fast — a transport that drops sends silently would otherwise leave
	 * a promise nobody can ever settle. */
	disconnect(): void {
		this.disconnected = true;
		for (const [, pending] of this.pending) {
			pending.reject(new Error("Disconnected"));
		}
		this.pending.clear();
		this.observations.clear();
	}

	// ── Internal ─────────────────────────────────────────────────────────

	private call(body: RpcRequestBody): Promise<RpcReply> {
		if (this.disconnected) return Promise.reject(new Error("Disconnected"));
		const id = String(++this.nextId);
		const request: Record<string, unknown> = { id, ...body };
		// The correlation record is installed before the request leaves: a transport
		// that answers inside `send` must find it, or the reply is dropped and the
		// caller waits for a promise nothing can settle (ADR 18).
		return new Promise<RpcReply>((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			try {
				this.transport.send(JSON.stringify(request));
			} catch (err) {
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	private handleMessage(msg: Record<string, unknown>): void {
		// Push frames have no `id`
		if (!("id" in msg) || msg.id === undefined) {
			const push = msg as unknown as ServerPushMessage;
			if (push.kind === "replace" || push.kind === "patch") {
				// Route by observation: a socket may multiplex several Documents,
				// and a frame must never mutate another Session's Mirror.
				const observation = this.observations.get(push.observation);
				if (observation) {
					if (push.kind === "replace") observation.mirror.applyReplace(push.document);
					else observation.mirror.applyPatch(push.ops);
					if (push.session) observation.session = push.session;
				}
			}
			if (push.kind === "observation_ended") {
				// The server already ended this lease. Forget it locally without sending
				// a release, and let the push listener invalidate a view that followed
				// it.
				const observation = this.observations.get(push.observation);
				if (observation) {
					observation.released = true;
					this.observations.delete(push.observation);
				}
			}
			if (this._onPush) this._onPush(push);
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

/** The Session reference in an open/newSession reply, or null. */
export function sessionOf(reply: RpcReply): SessionRef | null {
	const value = reply.session;
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const { projectId, sessionId, stem } = record;
	if (typeof projectId !== "string" || typeof sessionId !== "string" || typeof stem !== "string") return null;
	return { projectId, sessionId, stem };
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
