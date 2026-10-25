// ============================================================================
// Client-side document mirror + BridgeClient — pure, browser-safe.
// Syncs to the server's canonical Document via Replace snapshots + Patches,
// plus lazy-field pull orchestration.
//
// The client owns one Document observation at a time: a socket follows one
// Session's stream, identified on the wire so a late frame from a released
// observation is dropped instead of advancing a successor's Mirror. Which
// observation the UI follows is the shell's decision, not this module's.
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
	ObservationId,
	PatchOp,
	PrefixCursor,
	RpcReply,
	RpcRequestBody,
	ServerPushMessage,
	SessionAddress,
	SessionListCursor,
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
// ClientObservation — the one Document stream this client follows
// ---------------------------------------------------------------------------

/**
 * One Document observation on this socket: its Mirror and the server's open
 * reply. It exists before the request is sent, so a cached seed can land in the
 * Mirror the initial sync will advance, and a release during acquisition is
 * still meaningful.
 */
export interface ClientObservation {
	readonly id: ObservationId;
	readonly mirror: DocumentMirror;
	/** The server's open reply. A failed reply is still a resolved promise: the
	 * caller branches on `ok` rather than on rejection. */
	readonly reply: Promise<RpcReply>;
	released: boolean;
	/** Settle `reply`. Internal to `BridgeClient`, which owns correlation. */
	resolve(reply: RpcReply): void;
	reject(error: Error): void;
}

/** What `beginObservation` may prepare before the request leaves. */
export interface BeginObservationOptions {
	/** Prefix cursor derived from the cached records (ADR 09). */
	cursor?: PrefixCursor;
	/** Cached content the initial sync advances. Applied to the new observation's
	 * Mirror, never to a Mirror a previous observation owned. */
	seed?: Document;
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
	private nextObservation = 0;
	private _onPush: ((msg: ServerPushMessage) => void) | null = null;
	/** The committed observation: what the UI shows. */
	private current: ClientObservation | null = null;
	/** The observation being acquired. It becomes `current` when its initial sync
	 * arrives, so a failed or superseded open publishes nothing. */
	private acquiring: ClientObservation | null = null;
	/** Stands in for "no observation" so `mirror` needs no null check. Never
	 * mutated by the server: frames reach only a live observation's Mirror. */
	private idle = new DocumentMirror();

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

	/** The visible observation's Mirror, or an idle one when nothing is
	 * committed. An acquisition's seeded Mirror is deliberately excluded: it is
	 * not the view until its initial sync arrives. */
	get mirror(): DocumentMirror {
		return this.current?.mirror ?? this.idle;
	}

	/** The committed observation: what the UI shows. Null before the first open
	 * commits (and after the runtime ends it). */
	currentObservation(): ClientObservation | null {
		return this.current;
	}

	/** The observation being acquired, if any. Its Mirror holds the seed and the
	 * initial-sync delta; it is not the view until the commit above. */
	acquiringObservation(): ClientObservation | null {
		return this.acquiring;
	}

	// ── Observations ─────────────────────────────────────────────────────

	/**
	 * Start following an address. The record and its Mirror exist before the
	 * request is sent, so the caller can seed cached content and the initial-sync
	 * delta lands in the Mirror it will be committed from.
	 *
	 * The observation being acquired replaces the visible one only when its
	 * initial sync arrives (commit-then-release): a failed or superseded open
	 * leaves the current view and its stream untouched.
	 */
	beginObservation(address: SessionAddress, options: BeginObservationOptions = {}): ClientObservation {
		// A newer open supersedes the acquisition in flight; the visible observation
		// keeps delivering until the successor commits.
		if (this.acquiring !== null) this.abandonObservation(this.acquiring);
		const observation = this.createObservation(options);
		this.acquiring = observation;
		const body: RpcRequestBody = {
			verb: "openSession",
			projectId: address.projectId,
			stem: address.stem,
			observation: observation.id,
			...(options.cursor === undefined ? {} : { cursor: options.cursor }),
		};
		this.call(body).then(observation.resolve, observation.reject);
		return observation;
	}

	/** End the followed observation. Idempotent; the Worker decides whether the
	 * Activation then idles out. A running turn is not cancelled. */
	releaseObservation(): void {
		const acquiring = this.acquiring;
		const current = this.current;
		this.acquiring = null;
		this.current = null;
		if (acquiring !== null) this.abandonObservation(acquiring);
		if (current !== null) this.abandonObservation(current);
	}

	/** Give up an acquisition the caller will not commit (a failed open). The
	 * visible observation keeps its stream. */
	abandonObservation(observation: ClientObservation): void {
		if (observation.released) return;
		observation.released = true;
		if (this.acquiring === observation) this.acquiring = null;
		if (this.current === observation) this.current = null;
		void this.call({ verb: "release", observation: observation.id }).catch(() => {
			// A dropped link already released everything; a failed release must not
			// fail the navigation that caused it.
		});
	}

	/** Fetch withheld lazy values for the visible observation. */
	pull(requests: { entryId: string; fieldPath: string }[]): Promise<RpcReply> {
		const observation = this.current ?? this.acquiring;
		if (observation === null) return Promise.reject(new Error("No observation to pull for"));
		return this.call({ verb: "pull", observation: observation.id, requests });
	}

	// ── Verb methods ─────────────────────────────────────────────────────

	prompt(text: string, images?: ImageContent[]): Promise<RpcReply> {
		return images && images.length > 0
			? this.call({ verb: "prompt", text, images })
			: this.call({ verb: "prompt", text });
	}

	abort(): Promise<RpcReply> {
		return this.call({ verb: "abort" });
	}

	discardSteer(): Promise<RpcReply> {
		return this.call({ verb: "discardSteer" });
	}

	setModel(provider: string, model: string): Promise<RpcReply> {
		return this.call({ verb: "setModel", provider, model });
	}

	setThinkingLevel(level: string): Promise<RpcReply> {
		return this.call({ verb: "setThinkingLevel", level });
	}

	setModelPinned(provider: string, modelId: string, pinned: boolean): Promise<RpcReply> {
		return this.call({ verb: "setModelPinned", provider, modelId, pinned });
	}

	renameSession(name: string): Promise<RpcReply> {
		return this.call({ verb: "renameSession", name });
	}

	setLabel(entryId: string, label: string): Promise<RpcReply> {
		return this.call({ verb: "setLabel", entryId, label });
	}

	navigate(entryId: string | null): Promise<RpcReply> {
		return this.call({ verb: "navigate", entryId });
	}

	/** Recover the broken tail turn (ADR 16). The reply's `action` carries
	 * what ran: "retry" (silent re-request from a clean boundary — a failed
	 * turn is branched past, an unfinished run is bare-continued) or
	 * "continue" (branch past the dead turn and send a visible "Continue."
	 * message — dangling or mid-run-terminated tools). */
	recoverTurn(): Promise<RpcReply> {
		return this.call({ verb: "recoverTurn" });
	}

	/** Create a new unflushed session in a Project (ADR 11). The first
	 * prompt's text is admitted before attach (ADR 12 slice); optional
	 * `images` attach to it and `model`/`thinkingLevel` are applied before
	 * admission (the Project home's pre-session choices). */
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
	 * object id / "head" / "index" from git. */
	readFile(path: string, state?: SnapshotState): Promise<RpcReply> {
		return this.call(state === undefined ? { verb: "readFile", path } : { verb: "readFile", path, state });
	}

	/** List one absolute directory's immediate children at a repository state
	 * (see ListDirectoryRequest). Lazy: one directory per call. */
	listDirectory(path: string, state?: SnapshotState): Promise<RpcReply> {
		return this.call(state === undefined ? { verb: "listDirectory", path } : { verb: "listDirectory", path, state });
	}

	gitShow(commit: string): Promise<RpcReply> {
		return this.call({ verb: "gitShow", commit });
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

	/** Reject all pending RPCs and drop the followed observation. Called on
	 * transport close: the server released everything the socket owned. */
	disconnect(): void {
		for (const [, pending] of this.pending) {
			pending.reject(new Error("Disconnected"));
		}
		this.pending.clear();
		if (this.current !== null) this.current.released = true;
		if (this.acquiring !== null) this.acquiring.released = true;
		this.current = null;
		this.acquiring = null;
	}

	// ── Internal ─────────────────────────────────────────────────────────

	/** One observation record with its reply deferred to `call`. */
	private createObservation(options: BeginObservationOptions): ClientObservation {
		let resolve!: (reply: RpcReply) => void;
		let reject!: (error: Error) => void;
		const reply = new Promise<RpcReply>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		// A release during acquisition leaves nobody awaiting the reply; a dropped
		// link must not surface as an unhandled rejection.
		void reply.catch(() => {});
		const observation: ClientObservation = {
			id: `obs-${++this.nextObservation}`,
			mirror: new DocumentMirror(),
			reply,
			released: false,
			resolve,
			reject,
		};
		if (options.seed !== undefined) observation.mirror.applyReplace(options.seed);
		return observation;
	}

	private call(body: RpcRequestBody): Promise<RpcReply> {
		const id = String(++this.nextId);
		const request: Record<string, unknown> = { id, ...body };
		// The correlation record is installed before the request leaves. A transport
		// may answer synchronously — an in-process link, or a `send` that fails
		// immediately — and a reply delivered inside `send` must find its pending
		// record instead of being dropped, which would leave the caller on a promise
		// no later event can settle.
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

	/** Promote the acquired observation: the successor's snapshot is authoritative,
	 * so the previous view's lease ends now. */
	private commit(observation: ClientObservation): void {
		const previous = this.current;
		this.acquiring = null;
		this.current = observation;
		if (previous !== null && previous !== observation) this.abandonObservation(previous);
	}

	private handleMessage(msg: Record<string, unknown>): void {
		// Push frames have no `id`
		if (!("id" in msg) || msg.id === undefined) {
			const push = msg as unknown as ServerPushMessage;
			if (push.kind === "replace" || push.kind === "patch") {
				// Route by observation: a frame from a released observation must
				// neither advance a Mirror nor be painted.
				const acquiring = this.acquiring;
				const observation = acquiring !== null && acquiring.id === push.observation ? acquiring : this.current;
				if (observation === null || observation.id !== push.observation) return;
				if (push.kind === "replace") observation.mirror.applyReplace(push.document);
				else observation.mirror.applyPatch(push.ops);
				// The initial sync establishes the successor's authority: commit, then
				// release the view it replaced.
				const initialSync = push.kind === "replace" || push.session !== undefined;
				if (initialSync && observation === acquiring) this.commit(observation);
			} else if (push.kind === "observation_ended") {
				// The server ended this lease. Forget it locally without sending a
				// release, so a later open cannot inherit a dead observation id.
				for (const observation of [this.acquiring, this.current]) {
					if (observation?.id !== push.observation) continue;
					observation.released = true;
					if (this.acquiring === observation) this.acquiring = null;
					if (this.current === observation) this.current = null;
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
