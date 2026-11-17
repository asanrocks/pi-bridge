// ============================================================================
// Wire-safe types for the bridge data model (core/data-model.md and core/protocol.md)
// ============================================================================

import type { BuildStamp } from "./build-identity.ts";

// ---------------------------------------------------------------------------
// JSON value (for projection of `unknown` fields from SessionEntry)
// ---------------------------------------------------------------------------
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

// ---------------------------------------------------------------------------
// Content blocks (wire-safe projections)
// ---------------------------------------------------------------------------
export interface TextContent {
	type: "text";
	text: string;
	textSignature?: string;
}

export interface ThinkingContent {
	type: "thinking";
	/** null when lazy (not pulled). */
	thinking: string | null;
	thinkingSignature?: string;
	redacted?: boolean;
}

export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface ToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	/** null when lazy (not pulled). Partial object during streaming. */
	arguments: JsonValue | null;
	thoughtSignature?: string;
}

export type Content = TextContent | ThinkingContent | ImageContent | ToolCallBlock;

// ---------------------------------------------------------------------------
// Usage / cost (subset of pi-ai Usage)
// ---------------------------------------------------------------------------
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

// ---------------------------------------------------------------------------
// Entry union (wire-safe projection of SessionEntry)
// ---------------------------------------------------------------------------
export interface EntryBase {
	id: string; // stable identity from the entry's first event; never reused
	parentId: string | null; // set at seal for streamed entries
	timestamp: string; // set at seal for streamed entries
}

/** The live form of an entry: the item in flight, not yet authoritative.
 * `ord` is forbidden because only pi's file order supplies a position, and a
 * live form has none. */
export interface LiveEntryLifecycle {
	isSealed: false;
	ord?: never;
}

/** The authoritative persisted form of an entry. `ord` is the zero-based
 * position in SessionManager.getEntries(), assigned with the seal. */
export interface PersistedEntryLifecycle {
	isSealed: true;
	ord: number;
}

export type EntryLifecycle = LiveEntryLifecycle | PersistedEntryLifecycle;

/** Distribute a lifecycle form over an entry-body union, so `kind` stays a
 * usable discriminant on the resulting union instead of an intersection of
 * unions. */
type WithLifecycle<T, L> = T extends unknown ? T & L : never;

export interface MessageEntryBody extends EntryBase {
	kind: "message";
	/** `system` entries are pi's per-turn system-prompt diffs; the viewmodel
	 * renders them as a system-prompt turn (they are not conversation turns). */
	role: "user" | "assistant" | "system";
	content: Content[];
	/** System-prompt diff (role `system` only), eager: the section names this
	 * boundary sets and removes, so the collapsed card summarizes without the
	 * text. */
	sectionNames?: string[];
	removedSectionNames?: string[];
	/** System-prompt diff text (role `system` only): a string sets or replaces
	 * a named section, `null` removes it. Lazy — `null` until pulled. */
	sections?: JsonValue | null;
	// assistant-only fields. Optional metadata is normalized to `null` when
	// absent (never `undefined`) so the streaming skeleton, the file
	// projection, and cache records all produce one deterministic shape.
	api?: string;
	provider?: string;
	model?: string;
	responseModel?: string | null;
	responseId?: string | null;
	usage?: Usage;
	stopReason?: string;
	errorMessage?: string | null;
	/** Milliseconds the generation took (pi `AssistantMessage.durationMs`),
	 * persisted with the message. `null` when pi didn't record it (legacy or
	 * deferred results). Not part of LLM context. */
	durationMs?: number | null;
}

export interface ToolResultEntryBody extends EntryBase {
	kind: "tool_result";
	toolCallId: string;
	toolName: string;
	/** null when lazy (not pulled). */
	content: Content[] | null;
	/** null when lazy (not pulled). Projected to JsonValue. */
	details: JsonValue | null;
	isError: boolean;
	/** Milliseconds the tool's execution took (pi `ToolResultMessage.durationMs`),
	 * persisted with the message. `null` when pi didn't record it (legacy
	 * results, or a tool that never ran). Not part of LLM context. */
	durationMs?: number | null;
}

export interface CompactionEntryBody extends EntryBase {
	kind: "compaction";
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Usage of the LLM request that produced the summary, when pi recorded it.
	 * The session ledger counts it: a summary is a billed request. It carries no
	 * provider/model identity (pi's entry does not), so it joins the totals but
	 * not the per-model breakdown. */
	usage: Usage | null;
	details: JsonValue | null;
	fromHook: boolean;
}

export interface BranchSummaryEntryBody extends EntryBase {
	kind: "branch_summary";
	fromId: string;
	summary: string;
	details: JsonValue | null;
	fromHook: boolean;
}

export interface ModelChangeEntryBody extends EntryBase {
	kind: "model_change";
	provider: string;
	modelId: string;
}

export interface ThinkingLevelChangeEntryBody extends EntryBase {
	kind: "thinking_level_change";
	thinkingLevel: string;
}

export interface LabelEntryBody extends EntryBase {
	kind: "label";
	targetId: string;
	label: string | undefined;
}

export interface SessionInfoEntryBody extends EntryBase {
	kind: "session_info";
	name: string | undefined;
}

export interface CustomEntryBody extends EntryBase {
	kind: "custom";
	customType: string;
	data: JsonValue | null;
}

export interface CustomMessageEntryBody extends EntryBase {
	kind: "custom_message";
	customType: string;
	content: Content[] | null;
	details: JsonValue | null;
	display: boolean;
}

/** An upstream entry type the projection cannot classify. Carries the raw
 * entry so the unrecognized fallback can show its fields. */
export interface UnknownEntryBody extends EntryBase {
	kind: "unknown";
	sourceType: string;
	data: JsonValue;
}

/** A named upstream entry type the bridge deliberately does not render
 * (context edits, usage records). Named rather than dropped so the silence is
 * an explicit, compiler-checked decision. */
export interface InternalEntryBody extends EntryBase {
	kind: "internal";
	sourceType: string;
}

export interface BashExecutionEntryBody extends EntryBase {
	kind: "bash_execution";
	/** The command the user ran (the `!` / `!!` composer prefix). */
	command: string;
	/** Full output, wire-eager (bounded by the executor's truncation). */
	output: string;
	/** null when the process was killed without an exit code. */
	exitCode: number | null;
	cancelled: boolean;
	truncated: boolean;
	/** Temp file holding the full output when truncated. */
	fullOutputPath: string | null;
	/** `!!` runs are excluded from the LLM context; the card renders muted. */
	excludeFromContext: boolean;
}

/** The body of every entry variant, without its lifecycle form. */
export type EntryBody =
	| MessageEntryBody
	| ToolResultEntryBody
	| BashExecutionEntryBody
	| CompactionEntryBody
	| BranchSummaryEntryBody
	| ModelChangeEntryBody
	| ThinkingLevelChangeEntryBody
	| LabelEntryBody
	| SessionInfoEntryBody
	| CustomEntryBody
	| CustomMessageEntryBody
	| UnknownEntryBody
	| InternalEntryBody;

/** One entry variant in either lifecycle form. */
export type MessageEntry = WithLifecycle<MessageEntryBody, EntryLifecycle>;
export type ToolResultEntry = WithLifecycle<ToolResultEntryBody, EntryLifecycle>;
export type BashExecutionEntry = WithLifecycle<BashExecutionEntryBody, EntryLifecycle>;
export type CompactionEntry = WithLifecycle<CompactionEntryBody, EntryLifecycle>;
export type BranchSummaryEntry = WithLifecycle<BranchSummaryEntryBody, EntryLifecycle>;
export type ModelChangeEntry = WithLifecycle<ModelChangeEntryBody, EntryLifecycle>;
export type ThinkingLevelChangeEntry = WithLifecycle<ThinkingLevelChangeEntryBody, EntryLifecycle>;
export type LabelEntry = WithLifecycle<LabelEntryBody, EntryLifecycle>;
export type SessionInfoEntry = WithLifecycle<SessionInfoEntryBody, EntryLifecycle>;
export type CustomEntry = WithLifecycle<CustomEntryBody, EntryLifecycle>;
export type CustomMessageEntry = WithLifecycle<CustomMessageEntryBody, EntryLifecycle>;
export type UnknownEntry = WithLifecycle<UnknownEntryBody, EntryLifecycle>;
export type InternalEntry = WithLifecycle<InternalEntryBody, EntryLifecycle>;

export type Entry =
	| MessageEntry
	| ToolResultEntry
	| BashExecutionEntry
	| CompactionEntry
	| BranchSummaryEntry
	| ModelChangeEntry
	| ThinkingLevelChangeEntry
	| LabelEntry
	| SessionInfoEntry
	| CustomEntry
	| CustomMessageEntry
	| UnknownEntry
	| InternalEntry;

/** Every live form: `isSealed: false` and no `ord`. */
export type LiveEntry = WithLifecycle<EntryBody, LiveEntryLifecycle>;

/** Every authoritative persisted entry: `isSealed: true` and an `ord`. */
export type PersistedEntry = WithLifecycle<EntryBody, PersistedEntryLifecycle>;

/** The one lifecycle predicate: `isSealed` is the only seal authority. */
export function isEntrySealed(entry: Entry): entry is PersistedEntry {
	return entry.isSealed;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
export interface Stats {
	tokens: {
		input: number;
		output: number;
		total: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
	cost: { total: number };
	messages: number;
}

export interface ContextUsage {
	/** Context tokens, or null if no model window is known. */
	tokens: number | null;
	contextWindow: number;
	/** Context usage as a percentage of the window, or null if tokens is null. */
	percent: number | null;
	/** True when `tokens`/`percent` are the host's projection estimate rather
	 * than usage a provider reported. pi answers "unknown" after a compaction
	 * (its last trusted usage predates the boundary) and reports the projection
	 * estimate only as the run's result; the host publishes that estimate here
	 * so the readout keeps a number, and the next settled response clears the
	 * flag with measured usage. */
	estimated: boolean;
}

/** Broken-tail recovery kinds (ADR 16). `failedTurn`: the tail run ended in
 * an error assistant message (failed on its own) or an aborted one (user
 * Stop or the bridge's own dispose-abort — indistinguishable on disk).
 * `interruptedTools`: the tail run's tool calls were left without results
 * (process death mid-execution) — a transcript no provider accepts as-is.
 * `unfinishedTurn`: the tail run's tool calls are all answered but the run
 * never reached its final assistant message (death between tool results and
 * the next completion — or a run a tool deliberately terminated; the two
 * are indistinguishable on disk). */
export type RecoverableTurnKind = "failedTurn" | "interruptedTools" | "unfinishedTurn";

export interface Status {
	leafId: string | null;
	name: string;
	/** Active model identity (provider + modelId). Empty pair {"",""} = no model. */
	model: ModelRef;
	thinkingLevel: string;
	isStreaming: boolean;
	isCompacting: boolean;
	stats: Stats;
	/** Context window usage, synced from AgentSession.getContextUsage(). null when unknown (post-compaction, no response yet). */
	contextUsage: ContextUsage | null;
	/** Pending steer messages queued during streaming (AgentSession queue_update). FIFO; drained as subsequent user turns. Wire-eager — not a lazy field. */
	pendingSteer: string[];
	/** In-flight tool elapsed anchors, keyed by toolCallId: milliseconds the tool
	 * had already run when this status value was produced (host monotonic clock).
	 * Ephemeral, host-owned, never persisted or cached; absent means no tool is
	 * in flight. The client rebases it onto its own clock on receipt, so a
	 * browser whose clock differs from the daemon's still shows the right
	 * elapsed; a reconnecting client recovers the anchor from the initial sync. */
	inFlightTools?: Record<string, number>;
	/** Broken-tail recovery (ADR 16): the recovery kind of the leaf path's tail
	 * run, or null when the tail is not recoverable (normal stop, user abort,
	 * or work appended after the failure). Host-recomputed at every idle
	 * boundary and on navigate; wire-eager. */
	recoverableTurn?: RecoverableTurnKind | null;
}

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------
export interface Document {
	status: Status;
	/** All entries, committed (immutable) + in-flight (provisional id). */
	entries: Record<string, Entry>;
}

// ---------------------------------------------------------------------------
// Patch / operations
// ---------------------------------------------------------------------------
export interface AddOp {
	op: "add";
	path: string;
	value: JsonValue;
}

export interface RemoveOp {
	op: "remove";
	path: string;
}

export interface ReplaceOp {
	op: "replace";
	path: string;
	value: JsonValue;
}

export interface MoveOp {
	op: "move";
	from: string;
	path: string;
}

export interface AppendOp {
	op: "append";
	path: string;
	value: string;
	/** True when this append targets a lazy field (a streamed tool body):
	 * the emitting Connection withholds it from unsubscribed clients exactly
	 * like the full-field replace it stands in for, matching the subscription
	 * against the op's path and its ancestors. Appends without it (message
	 * text and thinking deltas ride those too) are eager by path. */
	lazy?: boolean;
}

export type PatchOp = AddOp | RemoveOp | ReplaceOp | MoveOp | AppendOp;

export interface Patch {
	ops: PatchOp[];
}

/** The pre-wire initial-sync frame the Manager emits at attach (core/sync.md and architecture.md §2):
 * a replace snapshot or a cursor-aware delta, both carrying the session
 * reference. The observing Connection stamps the attachment generation (and
 * a creation's operation id) onto the wire envelope, so the core frame
 * carries content only — the wire messages' `generation` is required and is
 * minted at the socket (architecture.md §7). */
export type InitialSyncFrame =
	| { kind: "replace"; session: SessionRef; document: Document }
	| { kind: "patch"; session: SessionRef; ops: PatchOp[] };

// ---------------------------------------------------------------------------
// Wire protocol messages (core/protocol.md §Two channels on one WebSocket)
// ---------------------------------------------------------------------------

// ── Push (server → client, no `id`) ──────────────────────────────────────

export interface ReplaceMessage {
	kind: "replace";
	/** Session reference (architecture.md §2). Always present: a replace is an initial sync. */
	session: SessionRef;
	document: Document;
	/** The attachment generation that produced this frame (architecture.md §7): one
	 * connection mint per attach, so an observation frame names the
	 * attachment whose stream it belongs to even when the address is
	 * unchanged. Required on every observation frame — an unattributed frame
	 * is a protocol violation and is dropped by the client. An
	 * address-bearing frame establishes the client mirror's generation; a
	 * live frame that does not match it is dropped. */
	generation: number;
	/** Present when this initial sync was emitted by a `newSession`
	 * transition: the operation id of that creation. The frame is otherwise
	 * unattributed; the client's selection owner checks the id before letting
	 * a creation's sync commit the view. */
	operationId?: string;
}

export interface PatchMessage {
	kind: "patch";
	/**
	 * Present only for a cursor-aware initial-sync patch (core/sync.md and architecture.md §2).
	 * A patch without it is a live Document patch and carries no address.
	 */
	session?: SessionRef;
	ops: PatchOp[];
	/** The attachment generation that produced this frame (architecture.md §7), required
	 * on every observation frame: an address-bearing patch establishes the
	 * client mirror's generation, and a live patch that does not match it is
	 * dropped. */
	generation: number;
	/** Present when this initial-sync patch was emitted by a `newSession`
	 * transition: the operation id of that creation (see ReplaceMessage). */
	operationId?: string;
}

/** The queue's first frame on a Connection: every Session placed in the Inbox
 * or Later, ordered Inbox → Later, each group by placement stamp descending.
 * A row is here because the user put it here (directly, or by sending it a
 * message), not because a runtime is retained. */
export interface QueueSnapshotMessage {
	kind: "queue_changed";
	mode: "snapshot";
	revision: number;
	sessions: SessionInfo[];
}

/** The queue's steady state (host/runtime.md §Queue publication): complete changed rows, removed
 * addresses, and the Projects whose cached history the change may have
 * invalidated. Rows, membership, and invalidations commit as one frame, at
 * most once per Daemon publication interval. */
export interface QueueDeltaMessage {
	kind: "queue_changed";
	mode: "delta";
	revision: number;
	upsert: SessionInfo[];
	/** Queued addresses that are no longer in the queue — not Sessions that no
	 * longer exist. */
	remove: SessionAddress[];
	/** Project ids whose cached Session history may be stale. */
	invalidateHistory: string[];
}

export type QueueChangedMessage = QueueSnapshotMessage | QueueDeltaMessage;

/** How one execution ended, in pi's own stop-reason vocabulary: the run
 * finished, it was aborted (a Stop gesture, or a disposal that finalizes a
 * turn), or it failed. */
export type SessionOutcome = "completed" | "aborted" | "error";

/** One execution settled (host/runtime.md §Queue publication). An occurrence, not a sampled state: it is
 * delivered immediately, independently of the queue publication interval, so a
 * run shorter than that interval still announces itself.
 *
 * The outcome is reported, not filtered: an idle queue row reads the same
 * whether the run finished, was stopped, or failed, so no client could derive
 * it, and which outcomes deserve a notification (or a badge dot) is a
 * presentation decision that belongs to the client, not to the host. */
export interface SessionSettledMessage {
	kind: "session_settled";
	session: SessionRef;
	outcome: SessionOutcome;
	/** The Session's display name when the Worker knew it. A client holding the
	 * queue row resolves its own label; this spares the unnamed case the stem. */
	name?: string;
}

/** The daemon's aggregate changed: a Worker registration joined or was
 * withdrawn, or the daemon-global pinned scope was replaced (ADR 15). The
 * frame is the whole mutable aggregate, not a delta — registrations change
 * once per process, so there is nothing to save and no merge rule to get
 * wrong. `getDaemonInfo` is the same shape, so the baseline and the stream
 * cannot drift apart. */
export interface DaemonInfoChangedMessage extends DaemonInfo {
	kind: "daemon_info_changed";
}

/** A Worker registration withdrew, so the Daemon no longer routes the Projects
 * it served. The frame is sent before the two frames that describe the loss —
 * each attached Session's `session_closed`, and the `daemon_info_changed`
 * aggregate without those Projects — so a client can say *why* an address
 * disappeared instead of only that it did. The registration itself is not
 * named: it is daemon-internal, and the Projects are the loss a reader can act
 * on. Not part of the aggregate: the aggregate states what is served now, and
 * a Project that is gone is absent from it rather than described. */
export interface WorkerUnavailableMessage {
	kind: "worker_unavailable";
	/** The Projects that registration owned. Their homes and Sessions have no
	 * address until a registration claims those ids again. */
	projectIds: string[];
	/** Why the link went, in the transport's own words ("worker link closed",
	 * "worker link lost: heartbeat timeout") or as the Worker reported its own
	 * withdrawal. Diagnostic text, stated to the reader as-is. */
	reason: string;
}

/** The live runtime behind an attached Session ended (the Session was moved
 * to Archive or Trash, or a stop ended it). Every Connection attached to that
 * address is detached
 * before the frame is sent, so a session command that arrives afterwards
 * fails with "no session attached" instead of reaching a disposed runtime.
 * A client viewing the closed Session lands on its Project home. */
export interface SessionClosedMessage {
	kind: "session_closed";
	projectId: string;
	stem: string;
	/** The attachment generation of the observation that ended (architecture.md §7),
	 * required: the close names the attachment it severed, so a client can
	 * drop a close that does not describe its current observation. */
	generation: number;
}

export type ServerPushMessage =
	| ReplaceMessage
	| PatchMessage
	| QueueChangedMessage
	| SessionSettledMessage
	| DaemonInfoChangedMessage
	| WorkerUnavailableMessage
	| SessionClosedMessage;

// ── RPC (client → server, with `id`) ─────────────────────────────────────

/** Client→server RPC frame as it arrives on the socket: an unvalidated bag.
 * `verb` selects the handler, but nothing about the payload is known until the
 * socket decoder runs; `ClientMessage` is what a decoded frame is. */
export interface RpcRequest {
	id: string;
	verb: string;
	// Verb-specific payload fields
	[key: string]: JsonValue;
}

/** Server→client RPC reply — same id as the request. The decoding envelope:
 * a reply is one verb's `RpcReplyFor` shape or a refusal once read, and the
 * loose form exists only because the wire is JSON. */
export interface RpcReply {
	id: string;
	ok: boolean;
	// Verb-specific result fields (ok: true) or error (ok: false)
	[key: string]: JsonValue;
}

// ── Union types ──────────────────────────────────────────────────────────

export type ServerMessage = ServerPushMessage | RpcReply;

/** An admitted client request: the verb's declared payload plus the opaque
 * correlation id. The socket decoder produces one (see `RpcRequestFor`); until
 * then a frame is an asserted `RpcRequest`. */
export type ClientMessage = RpcRequestBody & { id: string };

// ---------------------------------------------------------------------------
// Verb-specific RPC payload shapes (typed, for BridgeClient)
// ---------------------------------------------------------------------------

/** Max image attachments per prompt (wire limit, enforced host-side). */
export const MAX_IMAGES_PER_MESSAGE = 5;

/** Max base64 string length per image attachment (wire limit, enforced host-side). */
export const MAX_IMAGE_BASE64_LENGTH = 4.5 * 1024 * 1024;

/** Max pinned models per replacement (wire limit, enforced host-side). A
 * pinned list is a curated shortlist; the cap only bounds a malformed one. */
export const MAX_PINNED_MODELS = 64;

/** Max characters of custom compaction instructions (wire limit, enforced
 * host-side). Instructions focus the summary; the cap only bounds a malformed
 * request. */
export const MAX_COMPACT_INSTRUCTIONS = 8_000;

export interface PromptRequest {
	verb: "prompt";
	text: string;
	/** Optional image attachments (base64 + mimeType), sent as part of the user message. */
	images?: ImageContent[];
	/** Optional model selection carried with the send (the stateless client
	 * API): the worker applies it to pi's session before the turn — recorded
	 * as a `model_change` on the path — and pi re-derives the thinking level
	 * for the switch unless `thinkingLevel` is also carried. Applied only
	 * while the session is idle; a queued steer keeps the running model. */
	model?: ModelRef;
	/** Optional thinking level carried with the send. Applied after the
	 * model (pi clamps it to the model's supported levels); appended to the
	 * path only when it changes the effective level. */
	thinkingLevel?: string;
}

export interface AbortRequest {
	verb: "abort";
}

/** Compact the attached Session's context now (pi's manual `compact()`), the
 * `/compact [instructions]` equivalent. Completion-style: the reply arrives
 * after the summary was appended (or the attempt failed), and `isCompacting`
 * patches describe the run in the meantime. `customInstructions` focuses the
 * summary; the host trims it and treats an empty string as absent. */
export interface CompactRequest {
	verb: "compact";
	customInstructions?: string;
}

/** Clear all pending steer/follow-up messages from the session queue. */
export interface DiscardSteerRequest {
	verb: "discardSteer";
}

/** One entry of a pinned-model replacement: the model's identity plus the
 * thinking level its scope entry carries. The client round-trips what the
 * daemon reported, so a reorder preserves levels instead of re-deriving them. */
export interface PinnedModelSelection {
	provider: string;
	id: string;
	thinkingLevel?: string;
}

/** Replace the daemon-global pinned model list with this ordered list (ADR 20).
 * Position is meaning: the head is a fresh Session's default model, and the
 * cycle order follows. The host filters entries the catalogue cannot resolve
 * and answers with the resulting list inside a `daemon_info_changed` push — a
 * replace is a proposal, the frame is the verdict — so the reply is
 * acknowledgement only. */
export interface SetPinnedModelsRequest {
	verb: "setPinnedModels";
	models: PinnedModelSelection[];
}

export interface RenameSessionRequest {
	verb: "renameSession";
	name: string;
}

/** Set or clear a user-defined label on one entry (pi `LabelEntry`). An empty
 * string clears. The append is metadata-only — it never enters LLM context —
 * and reaches every attached connection through the refresh patch. */
export interface SetLabelRequest {
	verb: "setLabel";
	entryId: string;
	label: string;
}

export interface NavigateRequest {
	verb: "navigate";
	entryId: string | null;
}

/** Recover the broken tail turn (ADR 16). `failedTurn` branches past the
 * terminal error and continues the run from the pre-error boundary;
 * `interruptedTools` branches past the dangling tool-call turn and re-prompts
 * with a relay of what completed. No payload: the host re-derives the
 * boundary and refuses when the tail is not recoverable. */
export interface RecoverTurnRequest {
	verb: "recoverTurn";
}

/** Resolve-or-activate a session by its address (architecture.md §2). If a live activation
 * for the session exists the Connection reattaches to it; otherwise one is
 * created from the session file. */
export interface OpenSessionRequest {
	verb: "openSession";
	projectId: string;
	stem: string;
	/** Optional client cache prefix cursor (core/sync.md). */
	cursor?: PrefixCursor;
}

/** Create a new (initially unflushed) session in a Project (architecture.md §2). The
 * first prompt's `text` is required: it is admitted server-side before the
 * Connection attaches (an ADR 12 slice), so the initial sync the client
 * navigates into already carries the in-flight turn, and a refused prompt
 * disposes the fresh activation — no empty session is ever created. */
export interface NewSessionRequest {
	verb: "newSession";
	projectId: string;
	/** The creation's operation id, minted by the client's selection owner.
	 * It names the *operation*, not the resulting Session (whose address is
	 * unknown until the reply): the initial-sync frame and the reply carry
	 * it back, so the client can admit the frame only while that intent
	 * still owns the view. Required — an unattributed creation is refused. */
	operationId: string;
	/** First prompt text. Required, non-empty. */
	text: string;
	/** Optional image attachments for the first prompt. */
	images?: ImageContent[];
	/** Optional model for the new session, applied before the prompt is
	 * admitted — the Project home's pre-session model choice. */
	model?: ModelRef;
	/** Optional thinking level, applied after the model (pi clamps to the
	 * model's supported levels). */
	thinkingLevel?: string;
}

/** Paginated history query for one Project (architecture.md §2). */
export interface ListSessionsRequest {
	verb: "listSessions";
	projectId: string;
	max?: number | null;
	cursor?: SessionListCursor | null;
}

export interface GetDaemonInfoRequest {
	verb: "getDaemonInfo";
}

/** How the browser authenticates its ASR (dictation) session. The daemon owns
 * any secret involved — a page can neither mint a SAMI token nor register a
 * device — so this is the only credential shape that crosses the wire, and it
 * is a bearer value or a shared identity, never a key. */
export type AsrCredential =
	| {
			/** A shared, non-secret registered device (`packages/asr/docs/protocol.md` §1.4). */
			kind: "device";
			deviceId: string;
	  }
	| {
			/** A minted SAMI token (§1.3) with its advisory expiry. */
			kind: "token";
			token: string;
			expiresAt: number;
	  };

/** Ask the daemon for dictation credentials. Daemon-global and attachment-free:
 * the ASR session itself runs from the browser straight to the endpoint, so
 * nothing about a Session is involved. */
export interface AsrCredentialsRequest {
	verb: "asrCredentials";
}

/** Rewrite one composer draft. Daemon-global and attachment-free: the daemon
 * speaks the upstream polish protocol because a page cannot, so the draft is the
 * only thing that crosses this socket. Draft text does leave the machine here,
 * which is why the composer only asks from a press that says so. */
export interface TextPolishRequest {
	verb: "textPolish";
	/** The whole draft, as the field shows it. */
	text: string;
}

export interface PullRequest {
	verb: "pull";
	requests: PullRequestItem[];
}

/** One lazy field a client asks for: the entry it belongs to and the document
 * path of the field. */
export interface PullRequestItem {
	entryId: string;
	fieldPath: string;
}

/** One requested field's canonical value. A sealed entry answers with the
 * persisted value; a live form answers the current partial one. */
export interface PulledValue extends PullRequestItem {
	value: JsonValue;
}

/** One resolved lazy value and whether its entry is still live (unsealed).
 * A live value keeps streaming, so later patches on its path stay part of the
 * reading observation's demand; a sealed value is one-shot. */
export interface FieldValue extends PullRequestItem {
	value: JsonValue;
	live: boolean;
}

export interface ListFilesRequest {
	verb: "listFiles";
	prefix: string;
	/** ADR 12: relative paths resolve against this Project's cwd, so path
	 * completion works before a session is attached (the Project home). */
	projectId: string;
}

/** Content-addressing for one repository snapshot: a pinned 40/64-hex object
 * id, "head" (resolved at query time), "index" (the staged tree), or
 * "worktree" (the live working tree). This is the one addressing vocabulary
 * for file content — the file viewer, the review diff's per-file payloads,
 * and the diff view's whole-file toggle all name a path plus a state. */
export type SnapshotState = string;

/** Read one path's content at one repository state. Attachment-free (ADR 14):
 * the path is absolute — or `~`-rooted, which the host expands — so nothing
 * about a Session is needed to resolve it. An omitted state reads the live
 * filesystem; see SnapshotState for the other values. */
export interface ReadFileRequest {
	verb: "readFile";
	path: string;
	state?: SnapshotState;
}

/** List one directory's immediate children at one repository state.
 * Attachment-free and absolutely addressed, like readFile. Listing is lazy:
 * one directory per expansion, never a recursive scan. */
export interface ListDirectoryRequest {
	verb: "listDirectory";
	path: string;
	state?: SnapshotState;
}

export interface ConsoleRequest {
	verb: "console";
	level: "log" | "warn" | "error";
	args: JsonValue[];
}

/** host/git-stamps.md: show a recorded commit's details (`git show --stat`) in the
 * attached session's working directory. Like readFile, this consults the
 * live repository on explicit user demand — the stored stamp labels stay
 * the authoritative display source. */
export interface GitShowRequest {
	verb: "gitShow";
	/** Full object id of the recorded commit (validated before spawn). */
	commit: string;
}

/** Resolve the comparison base for reviewing one commit (ADR 14): the first
 * parent's object id, or the repository's empty-tree oid when the commit is a
 * root commit. Attachment-free, like the browser's read queries; the result
 * is a diff state the client can pass back, never a picker value. */
export interface GitBaseRequest {
	verb: "gitBase";
	/** Absolute directory whose repository owns the commit. */
	directory: string;
	/** Full object id of the commit to review (validated before spawn). */
	commit: string;
}

// ── Review surface: repository diff queries over the stamp timeline ─────

/** One endpoint of a review diff query. Either a pinned 40/64-hex object id
 * (a recorded stamp commit), "head" (the repository's current HEAD commit,
 * resolved at query time — recorded oids are pinned labels and can drift
 * after external commits), "index" (the staged tree), or "worktree" (the live
 * working tree, valid only as the `new` end). */
export type GitDiffState = string;

/** Change kind from git's raw status letter. `unknown` is the fallback for a
 * status git reports but the protocol does not name. Untracked files are
 * `added` and also carry `untracked`. */
export type GitDiffFileStatus =
	| "added"
	| "modified"
	| "deleted"
	| "renamed"
	| "copied"
	| "typechange"
	| "unmerged"
	| "unknown";

export interface GitDiffFileStat {
	/** Destination path (for renames: the new name). */
	path: string;
	/** Rename/copy source path when git detected one. */
	oldPath?: string;
	/** The change kind for this path (ADR 14). The file list itself comes from
	 * numstat; the status is a best-effort companion from the raw directive. */
	status: GitDiffFileStatus;
	additions: number;
	deletions: number;
	/** True for binary files (git reports `-` counts). */
	binary: boolean;
	/** True for an untracked (new, unstaged) file, which git's own diff
	 * excludes and the host lists separately. The client fetches its content
	 * through the payload verb like any other path (the old side is absent). */
	untracked?: boolean;
}

// ── Repository browser: directory listing over one state (ADR 14) ────────

/** One entry of a directory listing. `path` is absolute, so it can be fed
 * back to the browser's read and list queries unchanged. */
export interface DirectoryEntry {
	name: string;
	path: string;
	isDirectory: boolean;
}

/** One directory's immediate children at one repository state. `absent` is a
 * value, not an error: the directory does not exist at that state (a deleted
 * directory, a path outside a repository, or a path not in the named tree).
 * `omitted` counts entries the host's cap left out. */
export interface DirectoryListing {
	path: string;
	state: SnapshotState;
	entries: DirectoryEntry[];
	omitted: number;
	absent: boolean;
}

/** Diff two review states under an absolute directory (ADR 14). This is the
 * *directive* query: it returns the file list, statuses, and line counts, and
 * never patch text. Content comes from `readFile` per file, so the renderer
 * diffs whole snapshots rather than parsing git's patch format. Paths are
 * relative to `directory`, which also scopes the result to that subtree. */
export interface GitDiffRequest {
	verb: "gitDiff";
	directory: string;
	old: GitDiffState;
	new: GitDiffState;
}

export interface GitDiffReply {
	id: string;
	ok: true;
	files: GitDiffFileStat[];
	/** Changed files left out by the host's list cap. Present only when some
	 * were left out, so the review can report a partial list honestly. */
	filesOmitted?: number;
	/** Untracked files discovered beyond the host's inclusion cap. Present
	 * only when some were left out, so the summary can stay honest. */
	untrackedOmitted?: number;
}

// ── Project / session address shapes (architecture.md §2) ────────────────────────

/** Client cache prefix cursor (core/sync.md). Identifies the committed entry
 * prefix a client already holds, so initial sync can send only the suffix. */
export interface PrefixCursor {
	sessionId: string;
	/** Entry id at ord = entryCount - 1 (the prefix anchor). */
	lastKnownId: string;
	/** Number of contiguous cached entries (ords 0..entryCount-1). */
	entryCount: number;
}

/** One allowlisted cwd and its pi session namespace (architecture.md §2). */
export interface ProjectInfo {
	id: string;
	cwd: string;
	/** The model a fresh session in this Project resolves to (pi's
	 * `findInitialModel`: the Project's settings default when authed, else a
	 * known-provider default, else the first available model) — what the
	 * Project home's picker shows as the pre-session default. Null when no
	 * model is available. The client still omits `model` on `newSession` when
	 * unset, so this is display-only, not a pinned choice. */
	defaultModel: ModelRef | null;
	/** The thinking level that same resolution yields — the pre-clamp chain
	 * (per-model override for the default model, else the settings default,
	 * else `medium`). Display-only like `defaultModel`: the client clamps it to
	 * the displayed model's supported levels, which is the level the session
	 * runs at (`createAgentSession` clamps the same way at creation, and
	 * `newSession` resolves a model pick through the same chain). Known gap:
	 * pi's per-model thinking-level overrides (`modelThinkingLevels`) are not
	 * reported here, so when the Project home picks a model that has one, the
	 * display shows the un-overridden level while the session runs at the
	 * override. */
	defaultThinkingLevel: string | null;
}

/** Client-facing session address: project id + relative stem within the
 * Project's session directory. `stem` omits the `.jsonl` extension. */
export interface SessionAddress {
	projectId: string;
	stem: string;
}

/** What opening a Session needs: its address, plus the cache identity when the
 * caller knows it (a row read from the catalogue does; a stem derived from a
 * spawn's directory does not, and a missing id only costs a cold replace). */
export interface SessionTarget extends SessionAddress {
	sessionId?: string;
}

/** Initial-sync session reference (architecture.md §2). `sessionId` is the cache identity;
 * `projectId` + `stem` are the client address. */
export interface SessionRef {
	projectId: string;
	sessionId: string;
	stem: string;
}

/** Total-order pagination cursor for `listSessions` (architecture.md §2). */
export interface SessionListCursor {
	sortTimeMs: number;
	stem: string;
}

/** Where a Session belongs in the sidebar — durable, user-visible, and
 * independent of whether anything is executing. `inbox` is the user's
 * attention list (a submitted message puts a Session here); `later` is parked
 * by decision; `archive` is the default resting place: browsable history that
 * nothing is expected of. The first two are the queue. */
export type SessionLocation = "inbox" | "later" | "archive";

/** The queue query: the global snapshot of Inbox and Later Sessions, ordered
 * Inbox → Later, each group by placement stamp descending. Not project-scoped,
 * not paginated. */
export interface ListQueueRequest {
	verb: "listQueue";
}

/** Place a Session: moves it between Inbox, Later, and Archive. Legal on a
 * dormant Session (a storage write needs no runtime), and it never changes
 * whether the Session is running — except that moving to Archive also ends
 * the runtime, because archived history is not being worked on. The queue
 * change arrives as a `queue_changed` push. */
export interface SetSessionLocationRequest {
	verb: "setSessionLocation";
	projectId: string;
	stem: string;
	location: SessionLocation;
}

/** Detach the Connection from its activation (architecture.md §2). Connection-local:
 * unbinds without touching the activation registry. */
export interface DetachRequest {
	verb: "detach";
}

/** Terminate the live instance for a session address, then move its file under
 * the reserved trash prefix of the Project's session directory. The stop is
 * unconditional (a dormant session has no live instance, so only the move
 * happens); it aborts and flushes any in-flight turn and disregards idle
 * policy and attached Connections. Trashed sessions are not discovered by
 * `listSessions` and their stems cannot be addressed, so a trash leaves the
 * client surface entirely; `ok: false` when there is no durable file to move
 * (a fresh session whose first turn never flushed). Unconfirmed by design: the
 * client sends it only on explicit user action. */
export interface TrashSessionRequest {
	verb: "trashSession";
	projectId: string;
	stem: string;
}

/** Union of all RPC request shapes (for type-safe verb methods). */
export type RpcRequestBody =
	| PromptRequest
	| AbortRequest
	| CompactRequest
	| DiscardSteerRequest
	| SetPinnedModelsRequest
	| RenameSessionRequest
	| SetLabelRequest
	| NavigateRequest
	| RecoverTurnRequest
	| OpenSessionRequest
	| NewSessionRequest
	| ListSessionsRequest
	| ListQueueRequest
	| SetSessionLocationRequest
	| GetDaemonInfoRequest
	| AsrCredentialsRequest
	| TextPolishRequest
	| PullRequest
	| ListFilesRequest
	| ReadFileRequest
	| ListDirectoryRequest
	| GitShowRequest
	| GitBaseRequest
	| GitDiffRequest
	| ConsoleRequest
	| DetachRequest
	| TrashSessionRequest;

/** The payload a verb declares: a verb names its request shape exactly once. */
export type RpcPayloadFor<V extends RpcVerb> = Extract<RpcRequestBody, { verb: V }>;

/** One admitted request of one verb: that verb's payload plus its id. */
export type RpcRequestFor<V extends RpcVerb> = RpcPayloadFor<V> & { id: string };

/** The verbs whose request changes this Connection's attachment. They are the
 * Connection's serialized transition line rather than verb handlers: two
 * concurrent attachment decisions would make the reply the client trusts and
 * the attachment the server keeps two operations' results (connection.ts).
 *
 * The list is self-checking through `RpcHandlerVerb`: a transition verb that
 * is missing here stays in the handler set, so the handler table requires a
 * handler for it and fails to compile. */
export type RpcTransitionVerb = "openSession" | "newSession" | "detach";

/** The verbs a handler implements (connection-verbs.ts). */
export type RpcHandlerVerb = Exclude<RpcVerb, RpcTransitionVerb>;

// ── Verb-specific reply shapes ───────────────────────────────────────────

/** Session metadata (architecture.md §2). `stem` is always present, including for an
 * unflushed session; `sessionId` is durable and is the cache/activation key.
 * `timestamp` is an ISO rendering of the ordering value: filesystem mtime for
 * a durable session, the in-memory header creation time before flush. */
/** What a running Session's execution is doing right now (ADR 23): the
 * switcher's preview line, derived host-side from the live Document and the
 * runtime's own phase word. Its presence *is* the row's `running` fact — a row
 * with no activity has nothing executing — so there is no second flag.
 *
 * `startedAt` is the moment the current phase began, computed at emission, so
 * the client rebases it onto its own clock (the same rule `status.
 * inFlightTools` follows) and a reconnecting browser still shows a correct
 * elapsed time. */
export type SessionActivityInfo =
	| { kind: "tool"; name: string; startedAt: string }
	| { kind: "responding" }
	| { kind: "compacting" };

export interface SessionInfo {
	projectId: string;
	sessionId: string;
	/** Relative session path minus the `.jsonl` extension. */
	stem: string;
	/** The durable, user-visible location (see `SessionLocation`); `archive`
	 * when the Session has no stored record. Whether the Session is *running*
	 * is a runtime attribute, not this field: it is reported by `activity`.
	 */
	location: SessionLocation;
	name?: string;
	timestamp: string;
	firstMessageText?: string;
	/** Most recent user/assistant message text (one line, clamped) — the
	 * launcher's preview. A live activation reads it from its Document, so it is
	 * fresher than the last flush; inactive rows use the file scan. */
	lastMessageText?: string;
	/** The latest agent-authored words: the first text block of the last
	 * assistant message, else its first thinking block (a thinking-only step is
	 * still the agent speaking), clamped to one line. It is what a running row's
	 * status line says, so it must never be the human's own prompt: that is
	 * `lastMessageText`, which stays user-or-assistant. */
	lastAgentText?: string;
	/** Latest entry timestamp of any kind: the ordering value `@latest`
	 * resolves to and the archived history sorts by. The row's own time slot
	 * reads the two role clocks below; `timestamp` stays the durable sort key
	 * (mtime / header creation). It never decides the queue's order: a streaming
	 * turn advances it on every delta, so ordering by it moved every other row
	 * under the reader (see `placedAt`). */
	lastActivityAt?: string;
	/** When the human last spoke: the latest user message's timestamp. A
	 * running row measures its time slot from it (`12m`) because every fresher
	 * entry is the agent's own work — a live row writes one per
	 * second, so any other instant pins the label at "just now" for the whole
	 * run. A steer is a user message too, so it restarts the clock: the durable
	 * entry stream cannot tell a steer from a fresh prompt, and both are the
	 * human speaking. */
	lastUserActivity?: string;
	/** When the agent last spoke: the latest assistant message's timestamp, the
	 * time slot of every row that is not running. Absent until something
	 * answered the human. */
	lastAgentActivity?: string;
	/** The instant the placement transition that put this Session in Inbox or
	 * Later was written — the queue's ordering value, so only a decision (a
	 * submission, a user move, a restored refusal) reorders the list. `""` is
	 * the baseline shared by records written before the store stamped them: it
	 * sorts after every stamped placement. Absent on an archived row, which the
	 * queue does not contain. */
	placedAt?: string;
	messageCount?: number;
	/** What the execution is doing, on a running row only (ADR 23). */
	activity?: SessionActivityInfo;
}

export interface ListSessionsReply {
	id: string;
	ok: true;
	sessions: SessionInfo[];
	hasMore?: boolean;
	nextCursor?: SessionListCursor;
}

/** The work-queue query's reply: the same row shape as the active
 * list. */
export interface ListQueueReply {
	id: string;
	ok: true;
	sessions: SessionInfo[];
}

export interface PinnedModelInfo {
	provider: string;
	id: string;
	name: string;
	thinkingLevel?: string;
}

/** The thinking levels the protocol accepts, in ascending effort order — the
 * set `getDaemonInfo` reports and the set a send's `thinkingLevel` carry must
 * name. pi clamps a level to the model's supported subset; a name outside
 * this set is a client error and is refused at the wire. */
export const THINKING_LEVEL_NAMES: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface ModelInfo {
	provider: string;
	/** Provider display name from pi's Provider registry (e.g. "DeepSeek").
	 * Absent when the daemon can't resolve the provider (e.g. it was
	 * configured at session time but is no longer available). */
	providerName?: string;
	id: string;
	name: string;
	reasoning: boolean;
	/** Thinking levels accepted by this model, including "off". */
	supportedThinkingLevels?: string[];
	contextWindow?: number;
}

/**
 * Identity pair for the active model. Carries provider alongside modelId so
 * same-id models offered by multiple providers (e.g. "claude-sonnet-4-5" under
 * both Anthropic and an OpenRouter-compatible provider) stay disambiguated.
 * Mirrors the { provider, modelId } shape of ModelChangeEntry, which is the
 * entry deriveModel projects from.
 */
export interface ModelRef {
	provider: string;
	modelId: string;
}

/** The daemon's mutable aggregate: what its accepted registrations serve and
 * the pinned scope they share. `getDaemonInfo` reports it as a baseline and
 * `daemon_info_changed` re-states it whenever it moves, so the reply and the
 * push carry one shape.
 *
 * `revision` is monotone across both, one per daemon-info read, never reused
 * on one connection domain. A reply may be sent after a push it does not
 * describe (a registration landing between the read and the frame), and the
 * client keeps the newer of the two by this number — the frame it drops costs
 * nothing, because the next one is absolute. */
export interface DaemonInfo {
	revision: number;
	/** The Daemon's build (`core/build-identity.ts`). The browser app was built by
	 * the same build step, so a difference means the app it is running is not the
	 * one this Daemon serves — the app offers to reload, and says so when a reload
	 * could not have helped. Optional because a Daemon older than the check does
	 * not send it: absence is the disagreement `detectBuildMismatch` reports,
	 * not a contract violation. */
	build?: BuildStamp;
	projects: ProjectInfo[];
	models: ModelInfo[];
	/** The daemon's global `enabledModels` scope (settings.json), resolved
	 * against the same catalogue as `models`. The Project home renders it as
	 * the picker's "Pinned" group before a session exists. Project-level
	 * `enabledModels` overrides in `.pi/settings.json` are intentionally not
	 * reflected — this is the global scope only. */
	pinnedModels: PinnedModelInfo[];
	/** The picker's "normal" tier: `provider/modelId` keys whose catalogue
	 * models match a `visibleModels` pattern from the bridge settings file
	 * (ADR 15). Empty means no filter is configured, so every non-pinned model
	 * is normal and nothing folds. Resolution happens host-side; the client
	 * checks these keys against its catalogue. */
	visibleModels: string[];
	thinkingLevels: string[];
}

export interface GetDaemonInfoReply extends DaemonInfo {
	id: string;
	ok: true;
	devMode: boolean;
}

export interface AsrCredentialsReply {
	id: string;
	ok: true;
	auth: AsrCredential;
}

/** The rewritten draft. `text` is what the field should show instead; when the
 * service had nothing to arrange it equals the request's text, and the client
 * records no undo entry for that. */
export interface TextPolishReply {
	id: string;
	ok: true;
	text: string;
}

export interface PullReply {
	id: string;
	ok: true;
	values: PulledValue[];
	/** The attachment generation current when the request was admitted
	 * (architecture.md §7), required: the values describe that attachment's document, so
	 * a client whose mirror has since advanced (a reattach on this socket)
	 * drops them. */
	generation: number;
}

export interface ListFilesReply {
	id: string;
	ok: true;
	entries: Array<{ path: string; isDirectory: boolean }>;
}

/** One path's content at a snapshot. `absent` is a value, not an error: a
 * deleted file, a path that is not in a commit's tree, or an unmerged index
 * entry. `binary` is detected host-side from a NUL byte, so the client never
 * renders mojibake. `path` is the resolved absolute path for a worktree read
 * and the repo-relative path for a commit or index read. */
export type SnapshotFile =
	| {
			kind: "file";
			state: SnapshotState;
			path: string;
			content: string;
			/** True when the file exceeded the byte cap and content is a prefix.
			 * A truncated snapshot is not diffable. */
			truncated: boolean;
			/** Full file size in bytes. */
			bytes: number;
	  }
	| { kind: "absent"; state: SnapshotState; path: string }
	| { kind: "binary"; state: SnapshotState; path: string; bytes: number };

/** The RPC reply is the payload plus the envelope. The host-side DaemonVerbs
 * seam returns the bare `SnapshotFile`. */
export type ReadFileReply = { id: string; ok: true } & SnapshotFile;

/** The index listing reply: the envelope plus the listing. */
export type ListDirectoryReply = { id: string; ok: true } & DirectoryListing;

export interface GitShowReply {
	id: string;
	ok: true;
	/** `git show --stat --no-color <commit>` stdout. */
	output: string;
	/** True when the output exceeded the byte cap and is a prefix. */
	truncated: boolean;
}

export interface GitBaseReply {
	id: string;
	ok: true;
	/** The commit to diff against: the commit's first parent, or the
	 * repository's empty-tree oid for a root commit. */
	baseline: string;
}

export interface VerbReply {
	id: string;
	ok: boolean;
	error?: string;
}

/** The `compact` reply: completion-style, unlike a turn, so it names what the
 * summary replaced. The measured usage arrives with the next settled response;
 * `estimatedTokensAfter` is the projection estimate in the meantime. */
export interface CompactReply {
	id: string;
	ok: true;
	tokensBefore: number;
	estimatedTokensAfter?: number;
}

/** The `recoverTurn` reply: which repair the runtime ran after re-deriving the
 * boundary. */
export interface RecoverTurnReply {
	id: string;
	ok: true;
	action: "retry" | "continue";
}

/** How an attachment transition ended, as the Daemon reports it to the
 * Connection: the address it attached to, or its refusal. A refusal leaves the
 * Connection on the attachment it already held. */
export type AttachOutcome = { ok: true; session: SessionRef } | { ok: false; error?: string };

/** The reply of `openSession`: the address this Connection attached to. An
 * open creates nothing, so it carries no operation id. */
export type OpenSessionReply = { id: string } & AttachOutcome;

/** The reply of `newSession`: the address, plus the operation id the host
 * attributed the creation's initial-sync frame and this reply with. Required
 * — the client's selection owner admits that frame only while the intent that
 * sent the request still owns the view, and the id is what it matches on. */
export type NewSessionReply = { id: string } & (
	| { ok: true; session: SessionRef; operationId: string }
	| { ok: false; error?: string }
);

/** Every verb's successful reply, by verb. This map is the protocol's verb
 * list: `RpcVerb` is its key set, so the handler table (`RpcHandlerVerb`) and
 * the decoder both enumerate the same verbs the requests declare. A reply
 * shape that exists for no verb is not a wire frame, and a verb with no entry
 * here has no handler table to appear in. */
export interface RpcReplyMap {
	abort: VerbReply;
	asrCredentials: AsrCredentialsReply;
	compact: CompactReply;
	console: VerbReply;
	detach: VerbReply;
	discardSteer: VerbReply;
	getDaemonInfo: GetDaemonInfoReply;
	gitBase: GitBaseReply;
	gitDiff: GitDiffReply;
	gitShow: GitShowReply;
	listDirectory: ListDirectoryReply;
	listFiles: ListFilesReply;
	listQueue: ListQueueReply;
	listSessions: ListSessionsReply;
	navigate: VerbReply;
	newSession: NewSessionReply;
	openSession: OpenSessionReply;
	prompt: VerbReply;
	pull: PullReply;
	readFile: ReadFileReply;
	recoverTurn: RecoverTurnReply;
	renameSession: VerbReply;
	setLabel: VerbReply;
	setPinnedModels: VerbReply;
	setSessionLocation: VerbReply;
	textPolish: TextPolishReply;
	trashSession: VerbReply;
}

/** The protocol's verbs, named once by the reply map. */
export type RpcVerb = keyof RpcReplyMap;

/** The successful reply a verb declares. */
export type RpcReplyFor<V extends RpcVerb> = RpcReplyMap[V];

/** Any successful reply: what a handler sends when it answers with a value. */
export type RpcSuccessReply = RpcReplyMap[RpcVerb];

/** A refusal: the id it answers, `ok: false`, and the reason when there is
 * one. Every verb can fail, so this is not in the reply map. */
export interface RpcFailureReply {
	id: string;
	ok: false;
	error?: string;
}

/** Any reply frame: a verb's success shape or a refusal. */
export type ServerReply = RpcSuccessReply | RpcFailureReply;

/** What one verb's call resolves to: its declared success shape, or the
 * refusal the host stated. A caller narrows on `ok`; `BridgeClient` produces
 * one per verb through the decoder that checks the fields it reads. */
export type RpcReplyOutcomeFor<V extends RpcVerb> = RpcReplyFor<V> | RpcFailureReply;

/** The verbs one side of the protocol declares and the other does not. Both
 * sets must be empty, and the check is mechanical: the handler table is
 * intersected with `Record<RpcVerbDrift, never>` (connection-verbs.ts), so with
 * no drift that constraint is `{}`, and with drift it demands a property of
 * type `never` that nothing can supply. A request without a reply entry, or a
 * reply entry without a request, therefore fails to compile instead of drifting
 * silently. */
export type RpcVerbDrift = Exclude<RpcRequestBody["verb"], RpcVerb> | Exclude<RpcVerb, RpcRequestBody["verb"]>;
