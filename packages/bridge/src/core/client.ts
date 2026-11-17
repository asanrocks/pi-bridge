// ============================================================================
// Client-side document mirror + BridgeClient — pure, browser-safe.
// Syncs to the server's canonical Document via Replace snapshots + Patches,
// plus lazy-field pull orchestration.
//
// Does NOT include: WebSocket transport, rendering.
// ============================================================================

import { CompactCodec } from "./compact-codec.ts";
import type { Document, ImageContent, JsonValue, ModelRef, PatchOp } from "./document/contract.ts";
import { applyPatch, entryIdOf, getAtPath, setAtPath } from "./document/index.ts";
import {
	decodeAckReply,
	decodeAsrCredentialsReply,
	decodeCompactReply,
	decodeDaemonInfoReply,
	decodeGitBaseReply,
	decodeGitDiffReply,
	decodeGitShowReply,
	decodeListDirectoryReply,
	decodeListFilesReply,
	decodeListQueueReply,
	decodeListSessionsReply,
	decodeNewSessionReply,
	decodeOpenSessionReply,
	decodePullReply,
	decodeReadFileReply,
	decodeRecoverTurnReply,
	decodeTextPolishReply,
} from "./replies.ts";
import type {
	GitDiffState,
	ListSessionsRequest,
	NewSessionReply,
	OpenSessionReply,
	PinnedModelSelection,
	PrefixCursor,
	PromptRequest,
	PulledValue,
	PullReply,
	PullRequestItem,
	RpcReply,
	RpcReplyOutcomeFor,
	RpcRequestBody,
	ServerPushMessage,
	SessionListCursor,
	SessionLocation,
	SnapshotState,
} from "./types.ts";

/** The push kinds on the wire (`ServerPushMessage`): an object frame with no
 * `id` and a kind outside this set is a protocol violation — the daemon and
 * the app ship together, so an unrecognized kind is version skew. */
const PUSH_KINDS = new Set([
	"replace",
	"patch",
	"queue_changed",
	"session_settled",
	"daemon_info_changed",
	"worker_unavailable",
	"session_closed",
]);

// ---------------------------------------------------------------------------
// DocumentMirror
// ---------------------------------------------------------------------------

export class DocumentMirror {
	/** The local mirror. Never authoritative — replaced on reconnect. */
	document: Document;

	/** Monotonic revision of this mirror's document. Advanced by a wholesale
	 * `applyReplace` and by any patch that replaces an entry root an earlier
	 * revision had already installed. Structural identity (paths, block
	 * counts, text lengths) cannot see a same-id replacement that differs
	 * only in content those never read, so consumers gate re-projection on
	 * the revision instead. */
	revision = 0;

	private _generation: number | null = null;

	constructor(document?: Document) {
		this.document = document ?? emptyMirror();
	}

	/** The attachment generation of the last address-bearing frame applied
	 * (architecture.md §7): the observation stream this mirror currently replicates.
	 * Null before one arrives (a seeded cache mirror). Live frames are
	 * admitted only while they match it — see BridgeClient's ingestion rule. */
	get generation(): number | null {
		return this._generation;
	}

	/** Record the attachment generation an address-bearing frame (an initial
	 * sync) carries. Direct document applications (candidate promotion, cache
	 * seeding) leave it unchanged: they replicate the same stream. */
	setGeneration(generation: number): void {
		this._generation = generation;
	}

	/**
	 * Replace the entire document with a server snapshot (Replace push).
	 * Called on connect, reconnect, and session switch.
	 * Reassigns the root — consumers holding the old reference see it stale.
	 */
	applyReplace(snapshot: Document): void {
		this.document = snapshot;
		this.revision++;
	}

	/**
	 * Apply an incremental patch batch from the server.
	 * Produces a new Document root; replaces the mirror reference.
	 * Each Patch is an atomic transaction.
	 */
	applyPatch(ops: PatchOp[]): void {
		for (const op of ops) {
			if (op.op !== "add" && op.op !== "replace") continue;
			const entryId = entryIdOf(op.path);
			if (entryId !== null && this.document.entries[entryId] !== undefined) this.revision++;
		}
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
	ingestPullResponse(values: readonly PulledValue[]): void {
		this.document = values.reduce((doc, v) => setAtPath(doc, v.fieldPath, v.value), this.document);
	}
}

// ---------------------------------------------------------------------------
// planPull — pure batching step for the pull queue (core/sync.md)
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

/** Construction options. */
export interface BridgeClientOptions {
	/** A message the client could not decode or did not recognize: malformed
	 * JSON, a compacted frame with no established run, or a frame shape
	 * outside the protocol. Fired at most once per client — a violation is
	 * never silently tolerated — and the caller owns the recovery: the web
	 * client toasts and closes the socket, so the reconnect path's initial
	 * sync repairs the stream. */
	onProtocolError?: (message: string) => void;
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
	private _onPush: ((msg: ServerPushMessage) => void) | null = null;
	private onProtocolError: ((message: string) => void) | undefined;
	/** The compact-frame decoder (core/compact-codec.ts): holds the template
	 * the full-form frames on this socket prime. */
	private codec = new CompactCodec();
	/** Latched: one violation surfaces once; the caller closes the transport. */
	private violated = false;

	constructor(transport: BridgeTransport, options: BridgeClientOptions = {}) {
		this.mirror = new DocumentMirror();
		this.transport = transport;
		this.onProtocolError = options.onProtocolError;

		this.transport.onMessage = (data: string) => {
			let parsed: unknown;
			try {
				parsed = JSON.parse(data);
			} catch {
				this.protocolError("malformed message");
				return;
			}
			// A bare JSON string is a compacted frame (core/compact-codec.ts):
			// the appended value of the run the held template established.
			if (typeof parsed === "string") {
				const frame = this.codec.decode(parsed);
				if (frame === null) {
					this.protocolError("compacted frame with no established run");
					return;
				}
				this.handleMessage(frame);
				return;
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
				this.protocolError("message is not a frame");
				return;
			}
			this.codec.observe(parsed as Record<string, unknown>);
			this.handleMessage(parsed as Record<string, unknown>);
		};
	}

	/** Register a push listener (replace + patch). Called by the UI. */
	set onPush(listener: ((msg: ServerPushMessage) => void) | null) {
		this._onPush = listener;
	}

	/** The underlying DocumentMirror (read-only convenience). */
	get document(): DocumentMirror {
		return this.mirror;
	}

	// ── Verb methods ─────────────────────────────────────────────────────

	prompt(
		text: string,
		images?: ImageContent[],
		model?: ModelRef,
		thinkingLevel?: string,
	): Promise<RpcReplyOutcomeFor<"prompt">> {
		// Carries ride only when present: an omitted model/level leaves pi's
		// session selection (the last applied one) in force.
		const body: PromptRequest = { verb: "prompt", text };
		if (images && images.length > 0) body.images = images;
		if (model) body.model = model;
		if (thinkingLevel !== undefined) body.thinkingLevel = thinkingLevel;
		return this.call(body).then(decodeAckReply);
	}

	abort(): Promise<RpcReplyOutcomeFor<"abort">> {
		return this.call({ verb: "abort" }).then(decodeAckReply);
	}

	/** Compact the context now (pi's manual `compact()`). Completion-style: the
	 * reply arrives after the summary was appended, and carries pi's
	 * `tokensBefore` / `estimatedTokensAfter`; failures are `ok: false` with pi's
	 * reason ("Nothing to compact", "Already compacted", "Compaction
	 * cancelled"). `customInstructions` focuses the summary. */
	compact(customInstructions?: string): Promise<RpcReplyOutcomeFor<"compact">> {
		return this.call(
			customInstructions !== undefined && customInstructions !== ""
				? { verb: "compact", customInstructions }
				: { verb: "compact" },
		).then(decodeCompactReply);
	}

	discardSteer(): Promise<RpcReplyOutcomeFor<"discardSteer">> {
		return this.call({ verb: "discardSteer" }).then(decodeAckReply);
	}

	/** Replace the daemon-global pinned list, in order (ADR 20). The result —
	 * filtered to what the catalogue resolves — arrives in the
	 * `daemon_info_changed` push that restates the daemon aggregate. */
	setPinnedModels(models: PinnedModelSelection[]): Promise<RpcReplyOutcomeFor<"setPinnedModels">> {
		return this.call({ verb: "setPinnedModels", models }).then(decodeAckReply);
	}

	renameSession(name: string): Promise<RpcReplyOutcomeFor<"renameSession">> {
		return this.call({ verb: "renameSession", name }).then(decodeAckReply);
	}

	setLabel(entryId: string, label: string): Promise<RpcReplyOutcomeFor<"setLabel">> {
		return this.call({ verb: "setLabel", entryId, label }).then(decodeAckReply);
	}

	navigate(entryId: string | null): Promise<RpcReplyOutcomeFor<"navigate">> {
		return this.call({ verb: "navigate", entryId }).then(decodeAckReply);
	}

	/** Recover the broken tail turn (ADR 16). The reply's `action` carries
	 * what ran: "retry" (silent re-request from a clean boundary — a failed
	 * turn is branched past, an unfinished run is bare-continued) or
	 * "continue" (branch past the dead turn and send a visible "Continue."
	 * message — dangling or mid-run-terminated tools). */
	recoverTurn(): Promise<RpcReplyOutcomeFor<"recoverTurn">> {
		return this.call({ verb: "recoverTurn" }).then(decodeRecoverTurnReply);
	}

	/** Resolve-or-activate a session by address (architecture.md §2). The reply names the
	 * address this Connection attached to; the initial sync was pushed before
	 * it. */
	async openSession(projectId: string, stem: string, cursor?: PrefixCursor): Promise<OpenSessionReply> {
		const reply = await this.call(
			cursor ? { verb: "openSession", projectId, stem, cursor } : { verb: "openSession", projectId, stem },
		);
		return decodeOpenSessionReply(reply);
	}

	/** Create a new unflushed session in a Project (architecture.md §2). The first
	 * prompt's text is admitted before attach (ADR 12 slice); optional
	 * `images` attach to it and `model`/`thinkingLevel` are applied before
	 * admission (the Project home's pre-session choices). `operationId` is
	 * the creation's identity: the host stamps it onto the transition's
	 * initial-sync frame and reply so the client's selection owner can
	 * attribute them. */
	async newSession(
		projectId: string,
		text: string,
		options: {
			operationId: string;
			images?: ImageContent[];
			model?: ModelRef;
			thinkingLevel?: string;
		},
	): Promise<NewSessionReply> {
		return decodeNewSessionReply(await this.call({ verb: "newSession", projectId, text, ...options }));
	}

	listSessions(
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
	): Promise<RpcReplyOutcomeFor<"listSessions">> {
		const body: ListSessionsRequest = { verb: "listSessions", projectId };
		if (max !== undefined) body.max = max;
		if (cursor !== undefined && cursor !== null) body.cursor = cursor;
		return this.call(body).then(decodeListSessionsReply);
	}

	/** The queue: the global Inbox-and-Later listing, ordered Inbox → Later,
	 * then placement stamp descending. A query: the browser's live queue comes
	 * from pushes (host/runtime.md §Queue publication). */
	listQueue(): Promise<RpcReplyOutcomeFor<"listQueue">> {
		return this.call({ verb: "listQueue" }).then(decodeListQueueReply);
	}

	/** Place a session: Inbox, Later, or Archive. Moving to Archive also ends
	 * the runtime. The result arrives in the next queue delta (host/runtime.md §Queue publication). */
	setSessionLocation(
		projectId: string,
		stem: string,
		location: SessionLocation,
	): Promise<RpcReplyOutcomeFor<"setSessionLocation">> {
		return this.call({ verb: "setSessionLocation", projectId, stem, location }).then(decodeAckReply);
	}

	getDaemonInfo(): Promise<RpcReplyOutcomeFor<"getDaemonInfo">> {
		return this.call({ verb: "getDaemonInfo" }).then(decodeDaemonInfoReply);
	}

	/** Daemon-held dictation credentials (see AsrCredentialsRequest). The page
	 * never holds an ASR secret; a registered device or a minted token is all
	 * it receives. */
	asrCredentials(): Promise<RpcReplyOutcomeFor<"asrCredentials">> {
		return this.call({ verb: "asrCredentials" }).then(decodeAsrCredentialsReply);
	}

	/** Rewrite one composer draft (see TextPolishRequest). The daemon speaks the
	 * upstream protocol because a page cannot; only the text crosses the wire,
	 * and only when the operator enabled the feature. */
	textPolish(text: string): Promise<RpcReplyOutcomeFor<"textPolish">> {
		return this.call({ verb: "textPolish", text }).then(decodeTextPolishReply);
	}

	/** Read one batch of lazy fields from the attached observation. The reply
	 * names the attachment generation its values describe: a mirror that has
	 * moved on (a reattach on this socket) drops them. */
	async pull(requests: PullRequestItem[]): Promise<PullReply> {
		return decodePullReply(await this.call({ verb: "pull", requests }));
	}

	/** Detach from the attached session (back to the Project home). */
	detach(): Promise<RpcReplyOutcomeFor<"detach">> {
		return this.call({ verb: "detach" }).then(decodeAckReply);
	}

	/** End the session's runtime, then move its file under the trash prefix
	 * (trashSession verb). The file survives; it is no longer discovered. */
	trashSession(projectId: string, stem: string): Promise<RpcReplyOutcomeFor<"trashSession">> {
		return this.call({ verb: "trashSession", projectId, stem }).then(decodeAckReply);
	}

	/** Path completion (ADR 12): `prefix` is resolved against the Project's
	 * cwd, so the Project home can complete before anything is attached. */
	listFiles(projectId: string, prefix: string): Promise<RpcReplyOutcomeFor<"listFiles">> {
		return this.call({ verb: "listFiles", projectId, prefix }).then(decodeListFilesReply);
	}

	/** Read one absolute path's content at a repository state (see
	 * ReadFileRequest): omitted or "worktree" from the filesystem, a pinned
	 * object id / "head" / "index" from git. */
	readFile(path: string, state?: SnapshotState): Promise<RpcReplyOutcomeFor<"readFile">> {
		return this.call(state === undefined ? { verb: "readFile", path } : { verb: "readFile", path, state }).then(
			decodeReadFileReply,
		);
	}

	/** List one absolute directory's immediate children at a repository state
	 * (see ListDirectoryRequest). Lazy: one directory per call. */
	listDirectory(path: string, state?: SnapshotState): Promise<RpcReplyOutcomeFor<"listDirectory">> {
		return this.call(
			state === undefined ? { verb: "listDirectory", path } : { verb: "listDirectory", path, state },
		).then(decodeListDirectoryReply);
	}

	gitShow(commit: string): Promise<RpcReplyOutcomeFor<"gitShow">> {
		return this.call({ verb: "gitShow", commit }).then(decodeGitShowReply);
	}

	/** The comparison base for reviewing one commit (see GitBaseRequest): the
	 * commit's first parent, or the repository's empty-tree oid for a root
	 * commit. Attachment-free, like the browser's read queries. */
	gitBase(directory: string, commit: string): Promise<RpcReplyOutcomeFor<"gitBase">> {
		return this.call({ verb: "gitBase", directory, commit }).then(decodeGitBaseReply);
	}

	/** The browser's diff *directive* — the file list, statuses, and line counts
	 * between two repository states under an absolute directory (see
	 * GitDiffRequest). Content is fetched per file with `readFile`. */
	gitDiff(directory: string, oldState: GitDiffState, newState: GitDiffState): Promise<RpcReplyOutcomeFor<"gitDiff">> {
		return this.call({ verb: "gitDiff", directory, old: oldState, new: newState }).then(decodeGitDiffReply);
	}

	console(level: "log" | "warn" | "error", args: JsonValue[]): Promise<RpcReplyOutcomeFor<"console">> {
		return this.call({ verb: "console", level, args }).then(decodeAckReply);
	}

	// ── Disconnect ───────────────────────────────────────────────────────

	/** Reject all pending RPCs. Called on transport close. */
	disconnect(): void {
		for (const [, pending] of this.pending) {
			pending.reject(new Error("Disconnected"));
		}
		this.pending.clear();
	}

	// ── Internal ─────────────────────────────────────────────────────────

	/** Surface one undecodable or unrecognized message. Fired once: the
	 * caller closes the transport, so a burst before the close cannot stack. */
	private protocolError(message: string): void {
		if (this.violated) return;
		this.violated = true;
		this.onProtocolError?.(message);
	}

	private call(body: RpcRequestBody): Promise<RpcReply> {
		const id = String(++this.nextId);
		const request: Record<string, unknown> = { id, ...body };
		return new Promise<RpcReply>((resolve, reject) => {
			// Correlation precedes transmission: a transport may deliver a reply
			// inside `send` (an in-process link) or fail synchronously (a closed
			// socket). Installing the pending record first means a synchronous
			// reply finds its caller; a throwing `send` removes the record and
			// rejects exactly once, so a failed request leaves nothing pending.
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
			// The daemon and the app ship together; an unrecognized frame means a
			// version skew nothing below this seam can recover from.
			if (typeof msg.kind !== "string" || !PUSH_KINDS.has(msg.kind)) {
				this.protocolError(`unknown frame kind: ${String(msg.kind)}`);
				return;
			}
			const push = msg as unknown as ServerPushMessage;
			if (push.kind === "replace") {
				// A replace is an address-bearing initial sync: it establishes the
				// attachment generation this mirror replicates (architecture.md §7). The
				// generation is required on every observation frame.
				this.mirror.setGeneration(push.generation);
				this.mirror.applyReplace(push.document);
			} else if (push.kind === "patch") {
				if (push.session !== undefined) {
					// Address-bearing: a cursor-aware initial sync — it establishes
					// the generation like a replace.
					this.mirror.setGeneration(push.generation);
				} else {
					// A live patch belongs to the attachment the mirror replicates
					// (architecture.md §7): one from any other attachment — same address or
					// not — must not touch the mirror. A mirror with no
					// established generation holds no observation, so it admits
					// nothing either.
					if (this.mirror.generation === null || push.generation !== this.mirror.generation) {
						return;
					}
				}
				this.mirror.applyPatch(push.ops);
			}
			if (this._onPush) this._onPush(push);
			return;
		}

		// RPC reply — resolve pending promise. The envelope is checked here so a
		// malformed frame is reported as a protocol violation rather than
		// resolving a caller with a shape it cannot read; the verb's own fields
		// are its decoder's business.
		if (!isReplyEnvelope(msg)) {
			this.protocolError("malformed reply");
			return;
		}
		const pending = this.pending.get(msg.id);
		if (pending) {
			this.pending.delete(msg.id);
			pending.resolve(msg);
		}
	}
}

// ---------------------------------------------------------------------------
// Internal
// ---------------------------------------------------------------------------

/** A reply's envelope: the correlation id, the outcome, and the host's reason
 * when it refused. The remaining keys are the verb's payload, which its own
 * decoder reads; they are JSON because the frame is parsed JSON. */
function isReplyEnvelope(msg: Record<string, unknown>): msg is Record<string, unknown> & RpcReply {
	return (
		typeof msg.id === "string" &&
		typeof msg.ok === "boolean" &&
		(msg.error === undefined || typeof msg.error === "string")
	);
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
