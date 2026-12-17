// ============================================================================
// BridgeClient — the protocol component's browser half: typed RPC + push demux.
// Syncs to the server's canonical Document via Replace snapshots + Patches,
// plus lazy-field pull orchestration. The replica itself is the Replication
// component's (`../replication/index.ts`): this file is the seam the glossary
// names, typed RPC (topology) wrapped around a DocumentMirror (sync).
//
// Does NOT include: WebSocket transport, rendering.
// ============================================================================

import type { SessionCommandArgs } from "../command-spec.ts";
import type { ImageContent, JsonValue, ModelRef } from "../document/contract.ts";
import { DocumentMirror } from "../replication/index.ts";
import { CompactCodec } from "./compact-codec.ts";
import type {
	GitDiffState,
	GitHistoryQuery,
	NewSessionReply,
	OpenSessionReply,
	PinnedModelSelection,
	PrefixCursor,
	PullReply,
	PullRequestItem,
	RpcReply,
	RpcReplyOutcomeFor,
	RpcRequestBody,
	ServerPushMessage,
	SessionListCursor,
	SessionLocation,
	SnapshotState,
} from "./contract.ts";
import { isServerPushMessage } from "./pushes.ts";
import {
	decodeAckReply,
	decodeAsrCredentialsReply,
	decodeCompactReply,
	decodeDaemonInfoReply,
	decodeGitBaseReply,
	decodeGitDiffReply,
	decodeGitHistoryReply,
	decodeGitRefsReply,
	decodeGitResetPreviewReply,
	decodeGitResetReply,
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
import { checkSchema, ServerPushMessageSchema } from "./wire-schema.ts";
import { ReplyEnvelopeSchema } from "./wire-verbs.ts";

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
	/** The compact-frame decoder (`./compact-codec.ts`): holds the template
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
			// A bare JSON string is a compacted frame (`./compact-codec.ts`):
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
		...[text, images, model, thinkingLevel]: SessionCommandArgs<"prompt">
	): Promise<RpcReplyOutcomeFor<"prompt">> {
		// Carries ride only when present: an omitted model/level leaves pi's
		// session selection (the last applied one) in force.
		return this.call({
			verb: "prompt",
			text,
			...(images && images.length > 0 ? { images } : {}),
			...(model ? { model } : {}),
			...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		}).then(decodeAckReply);
	}

	abort(): Promise<RpcReplyOutcomeFor<"abort">> {
		return this.call({ verb: "abort" }).then(decodeAckReply);
	}

	/** Compact the context now (pi's manual `compact()`). Completion-style: the
	 * reply arrives after the summary was appended, and carries pi's
	 * `tokensBefore` / `estimatedTokensAfter`; failures are `ok: false` with pi's
	 * reason ("Nothing to compact", "Already compacted", "Compaction
	 * cancelled"). `customInstructions` focuses the summary. */
	compact(...[customInstructions]: SessionCommandArgs<"compact">): Promise<RpcReplyOutcomeFor<"compact">> {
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

	renameSession(...[name]: SessionCommandArgs<"renameSession">): Promise<RpcReplyOutcomeFor<"renameSession">> {
		return this.call({ verb: "renameSession", name }).then(decodeAckReply);
	}

	setLabel(...[entryId, label]: SessionCommandArgs<"setLabel">): Promise<RpcReplyOutcomeFor<"setLabel">> {
		return this.call({ verb: "setLabel", entryId, label }).then(decodeAckReply);
	}

	navigate(...[entryId]: SessionCommandArgs<"navigate">): Promise<RpcReplyOutcomeFor<"navigate">> {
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
		parentStem?: string | null,
	): Promise<RpcReplyOutcomeFor<"listSessions">> {
		return this.call({
			verb: "listSessions",
			projectId,
			...(max !== undefined ? { max } : {}),
			...(cursor !== undefined && cursor !== null ? { cursor } : {}),
			...(parentStem !== undefined && parentStem !== null ? { parentStem } : {}),
		}).then(decodeListSessionsReply);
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
	 * object id / "head" / "index" from git. `encoding: "base64"` returns a
	 * bounded image payload on the binary variant. */
	readFile(path: string, state?: SnapshotState, encoding?: "base64"): Promise<RpcReplyOutcomeFor<"readFile">> {
		const request = {
			verb: "readFile" as const,
			path,
			...(state === undefined ? {} : { state }),
			...(encoding === undefined ? {} : { encoding }),
		};
		return this.call(request).then(decodeReadFileReply);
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

	/** One page of the commit log under an absolute directory (see
	 * GitHistoryRequest). A ref-scoped query names a full ref; otherwise the
	 * scope walks HEAD's ancestry or every local branch and tag. */
	gitHistory(directory: string, query: GitHistoryQuery = {}): Promise<RpcReplyOutcomeFor<"gitHistory">> {
		return this.call({ verb: "gitHistory", directory, ...query }).then(decodeGitHistoryReply);
	}

	/** The branches, tags, and worktree checkouts of the repository under an
	 * absolute directory (see GitRefsRequest). */
	gitRefs(directory: string): Promise<RpcReplyOutcomeFor<"gitRefs">> {
		return this.call({ verb: "gitRefs", directory }).then(decodeGitRefsReply);
	}

	/** What resetting a worktree to `target` would drop (see
	 * GitResetPreviewRequest). A read, so the confirmation dialog can state the
	 * loss before anything moves. */
	gitResetPreview(directory: string, target: string): Promise<RpcReplyOutcomeFor<"gitResetPreview">> {
		return this.call({ verb: "gitResetPreview", directory, target }).then(decodeGitResetPreviewReply);
	}

	/** Reset a worktree to `target` (see GitResetRequest). `expectedHead` is the
	 * preview's `head`; a worktree that moved since is refused. */
	gitReset(
		directory: string,
		target: string,
		options: { clean: boolean; expectedHead: string },
	): Promise<RpcReplyOutcomeFor<"gitReset">> {
		return this.call({ verb: "gitReset", directory, target, ...options }).then(decodeGitResetReply);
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
			// A push is the second half of the wire's trust boundary: the daemon's
			// frames are checked against the same declarations a request is, before
			// the mirror applies one or a listener sees it. The cost is the frame's
			// own size — a Document-bearing replace measures 5 ms at 50 entries and
			// 35 ms at 500, a queue frame 2–6 ms — paid once per frame, on attach
			// and on each publication; patches, the bulk of the stream, are tens of
			// microseconds. Nothing below this seam re-checks a frame: the payload
			// arrives typed.
			if (!isServerPushMessage(msg)) {
				this.protocolError(`unknown frame kind: ${String(msg.kind)}`);
				return;
			}
			// `kind` names the frame in the diagnostic even after the check
			// narrowed the value away: a violated frame is not the union's type.
			const kind = msg.kind;
			if (!checkSchema(ServerPushMessageSchema, msg)) {
				this.protocolError(`malformed ${kind} push`);
				return;
			}
			const push = msg;
			// The Mirror decides admission (Replication's `applyFrame`; the rule is in
			// core/protocol.md §Push frames): a live patch of another attachment — or
			// any live frame before an initial sync established one — changes nothing
			// and is not forwarded either, so no listener can publish a document the
			// mirror dropped.
			if ((push.kind === "replace" || push.kind === "patch") && this.mirror.applyFrame(push) === "dropped") {
				return;
			}
			if (this._onPush) this._onPush(push);
			return;
		}

		// RPC reply — resolve pending promise. The envelope is checked here so a
		// malformed frame is reported as a protocol violation rather than
		// resolving a caller with a shape it cannot read; the verb's own fields
		// are its decoder's business.
		if (!checkSchema(ReplyEnvelopeSchema, msg)) {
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
