// ============================================================================
// Protocol contract: the type-only public surface of the wire (core/protocol.md).
//
// The envelopes that carry a Document, the RPC verbs and their replies, the
// pushes, and the daemon and listing values on the wire. Types only, so a
// consumer that needs this vocabulary imports this file and none of the
// component's runtime half — which is what lets Replication name a wire
// envelope without naming the client that composes it. The Document model
// itself lives in the Document component (`../document/contract.ts`); the
// dependency points from here to that component, never back.
//
// The verb envelopes are `Static` of `wire-verbs.ts`'s schemas, so a payload or
// reply has one declaration. The pushes and the values they carry are declared
// here, because an in-process producer writes them and the schema re-encodes
// them; `wire-conformance.ts` keeps that pair equal.
// ============================================================================

import type { Static } from "typebox";
import type { BuildStamp } from "../build-identity.ts";
import type { Document, JsonValue, ModelRef, PatchOp } from "../document/contract.ts";
export type { Failure, FailureKind };

import type { Failure, FailureKind } from "./failure.ts";
import type { RpcRequestBodySchema, replySchemas, VerbReplySchema } from "./wire-verbs.ts";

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
// Optional transport authentication (core/protocol.md §Optional authentication)
//
// These frames cross the socket before a Connection exists. They are not
// `ServerMessage` members: BridgeClient sees only the protocol that starts
// after `auth_ok`.
// ---------------------------------------------------------------------------

export interface AuthChallengeMessage {
	kind: "auth_challenge";
}

export interface AuthResponseMessage {
	kind: "auth_response";
	password: string;
}

export interface AuthFailedMessage {
	kind: "auth_failed";
}

export interface AuthOkMessage {
	kind: "auth_ok";
}

export type AuthServerMessage = AuthChallengeMessage | AuthFailedMessage | AuthOkMessage;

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
	/** Why the link went: the transport's own failure ("worker link closed",
	 * "worker link lost: heartbeat timeout") or the withdrawal the Worker
	 * reported. Stated to the reader as-is, from the same vocabulary a refusal
	 * uses. */
	failure: Failure;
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

export type PromptRequest = RpcPayloadFor<"prompt">;

export type AbortRequest = RpcPayloadFor<"abort">;

/** Compact the attached Session's context now (pi's manual `compact()`), the
 * `/compact [instructions]` equivalent. Completion-style: the reply arrives
 * after the summary was appended (or the attempt failed), and `isCompacting`
 * patches describe the run in the meantime. `customInstructions` focuses the
 * summary; the host trims it and treats an empty string as absent. */
export type CompactRequest = RpcPayloadFor<"compact">;

/** Clear all pending steer/follow-up messages from the session queue. */
export type DiscardSteerRequest = RpcPayloadFor<"discardSteer">;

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
export type SetPinnedModelsRequest = RpcPayloadFor<"setPinnedModels">;

export type RenameSessionRequest = RpcPayloadFor<"renameSession">;

/** Set or clear a user-defined label on one entry (pi `LabelEntry`). An empty
 * string clears. The append is metadata-only — it never enters LLM context —
 * and reaches every attached connection through the refresh patch. */
export type SetLabelRequest = RpcPayloadFor<"setLabel">;

export type NavigateRequest = RpcPayloadFor<"navigate">;

/** Recover the broken tail turn (ADR 16). `failedTurn` branches past the
 * terminal error and continues the run from the pre-error boundary;
 * `interruptedTools` branches past the dangling tool-call turn and re-prompts
 * with a relay of what completed. No payload: the host re-derives the
 * boundary and refuses when the tail is not recoverable. */
export type RecoverTurnRequest = RpcPayloadFor<"recoverTurn">;

/** Resolve-or-activate a session by its address (architecture.md §2). If a live activation
 * for the session exists the Connection reattaches to it; otherwise one is
 * created from the session file. */
export type OpenSessionRequest = RpcPayloadFor<"openSession">;

/** Create a new (initially unflushed) session in a Project (architecture.md §2). The
 * first prompt's `text` is required: it is admitted server-side before the
 * Connection attaches (an ADR 12 slice), so the initial sync the client
 * navigates into already carries the in-flight turn, and a refused prompt
 * disposes the fresh activation — no empty session is ever created. */
export type NewSessionRequest = RpcPayloadFor<"newSession">;

/** History for one Project, or one directory of the agent tree
 * (architecture.md §2). History is the Project's own directory, so a spawned
 * Session is never in a page; a `parentStem` hint asks for that spawner's
 * direct children instead, whole and unpaged. */
export type ListSessionsRequest = RpcPayloadFor<"listSessions">;

export type GetDaemonInfoRequest = RpcPayloadFor<"getDaemonInfo">;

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
export type AsrCredentialsRequest = RpcPayloadFor<"asrCredentials">;

/** Rewrite one composer draft. Daemon-global and attachment-free: the daemon
 * speaks the upstream polish protocol because a page cannot, so the draft is the
 * only thing that crosses this socket. Draft text does leave the machine here,
 * which is why the composer only asks from a press that says so. */
export type TextPolishRequest = RpcPayloadFor<"textPolish">;

export type PullRequest = RpcPayloadFor<"pull">;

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

export type ListFilesRequest = RpcPayloadFor<"listFiles">;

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
export type ReadFileRequest = RpcPayloadFor<"readFile">;

/** List one directory's immediate children at one repository state.
 * Attachment-free and absolutely addressed, like readFile. Listing is lazy:
 * one directory per expansion, never a recursive scan. */
export type ListDirectoryRequest = RpcPayloadFor<"listDirectory">;

export type ConsoleRequest = RpcPayloadFor<"console">;

/** host/git-stamps.md: show a recorded commit's details (`git show --stat`) in the
 * attached session's working directory. Like readFile, this consults the
 * live repository on explicit user demand — the stored stamp labels stay
 * the authoritative display source. */
export type GitShowRequest = RpcPayloadFor<"gitShow">;

/** Resolve the comparison base for reviewing one commit (ADR 14): the first
 * parent's object id, or the repository's empty-tree oid when the commit is a
 * root commit. Attachment-free, like the browser's read queries; the result
 * is a diff state the client can pass back, never a picker value. */
export type GitBaseRequest = RpcPayloadFor<"gitBase">;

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
	 * through the payload verb like any other path (the old side is absent).
	 * `additions` is the host's line count of the file (it has no old side) and
	 * stays 0 when the file was too large to count. */
	untracked?: boolean;
}

/** The repository's HEAD as one directive query saw it. `branch` is null for
 * a detached HEAD, which is a value rather than a failure. */
export interface GitHead {
	oid: string;
	branch: string | null;
}

// ── Repository history: the commit log and the refs that name it ─────────

/** One walk scope for a history query. */
export type GitHistoryScope = "branch" | "all";

/** One commit in the repository's history. `parents` is empty for a root
 * commit; `authoredAt` and `committedAt` are git's strict ISO-8601 times. The
 * committer differs from the author after a rebase or a cherry-pick, so both
 * cross the wire and the client shows each rather than assuming one. */
export interface GitCommit {
	oid: string;
	parents: string[];
	subject: string;
	author: string;
	authoredAt: string;
	committer: string;
	committedAt: string;
	/** The full commit message (subject and body). Present only when the query
	 * asked for it with `withMessage`; a list page leaves it unset. */
	message?: string;
}

export type GitRefKind = "branch" | "tag";

/** One branch or tag, joined to the commit it names (an annotated tag's peeled
 * commit, so a ref and a commit row share one `oid`). `current` marks the
 * branch this worktree's HEAD is attached to. */
export interface GitRef {
	kind: GitRefKind;
	/** Short display name (`main`, `v1.0.0`). */
	name: string;
	/** Full ref (`refs/heads/main`), the value a ref-scoped query names. */
	ref: string;
	oid: string;
	current: boolean;
}

/** One checkout of this repository. `branch` is null for a detached checkout,
 * `oid` for an unborn one; `current` marks the worktree containing the queried
 * directory. */
export interface GitWorktree {
	path: string;
	oid: string | null;
	branch: string | null;
	bare: boolean;
	current: boolean;
}

/** One page of the commit log, without its RPC envelope: the value the
 * repository and Worker seams return. `hasMore` says whether the walk
 * continues past this page. */
export interface GitHistoryPage {
	commits: GitCommit[];
	hasMore: boolean;
}

/** The refs and worktree checkouts of one repository, without the RPC
 * envelope. `head` is null for an unborn HEAD. */
export interface GitRefsSnapshot {
	refs: GitRef[];
	worktrees: GitWorktree[];
	head: GitHead | null;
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
 * *directive* query: it returns the file list, statuses, line counts, and the
 * repository's HEAD, and never patch text. Content comes from `readFile` per
 * file, so the renderer diffs whole snapshots rather than parsing git's patch
 * format. Paths are relative to `directory`, which also scopes the result to
 * that subtree. */
export type GitDiffRequest = RpcPayloadFor<"gitDiff">;

export type GitDiffReply = RpcReplyFor<"gitDiff">;

/** One page of the repository's commit log under an absolute directory. A
 * `ref` (a full ref name or a commit oid) takes precedence over `scope`;
 * omission walks HEAD's ancestry. `withMessage` adds each commit's full
 * message, intended for a one-commit query. Attachment-free, like the browser
 * reads: a history page needs no Session. */
export type GitHistoryRequest = RpcPayloadFor<"gitHistory">;

/** The caller-varying part of a history request: the directory is the
 * verb's own argument, the page and the walk are the query. */
export type GitHistoryQuery = Omit<GitHistoryRequest, "verb" | "directory">;

export type GitHistoryReply = RpcReplyFor<"gitHistory">;

/** The branches, tags, and worktree checkouts of the repository under an
 * absolute directory. Attachment-free like `gitHistory`. */
export type GitRefsRequest = RpcPayloadFor<"gitRefs">;

export type GitRefsReply = RpcReplyFor<"gitRefs">;

/** What a reset of one worktree to one commit would change. A read: it names
 * the commits the branch loses (and how many of those leave every ref), the
 * tracked files the hard reset rewrites, and the uncommitted paths it discards.
 * The write (`gitReset`) is held to the `head` this reply reports. */
export type GitResetPreviewRequest = RpcPayloadFor<"gitResetPreview">;

export type GitResetPreviewReply = RpcReplyFor<"gitResetPreview">;

/** Move a worktree to a commit, dropping the index and (optionally) untracked
 * files. `expectedHead` is the preview's `head`: a worktree that moved since is
 * refused, because a reset keeps no backup. */
export type GitResetRequest = RpcPayloadFor<"gitReset">;

export type GitResetReply = RpcReplyFor<"gitReset">;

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
export type ListQueueRequest = RpcPayloadFor<"listQueue">;

/** Place a Session: moves it between Inbox, Later, and Archive. Legal on a
 * dormant Session (a storage write needs no runtime), and it never changes
 * whether the Session is running — except that moving to Archive also ends
 * the runtime, because archived history is not being worked on. The queue
 * change arrives as a `queue_changed` push. */
export type SetSessionLocationRequest = RpcPayloadFor<"setSessionLocation">;

/** Detach the Connection from its activation (architecture.md §2). Connection-local:
 * unbinds without touching the activation registry. */
export type DetachRequest = RpcPayloadFor<"detach">;

/** Terminate the live instance for a session address, then move its file under
 * the reserved trash prefix of the Project's session directory. The stop is
 * unconditional (a dormant session has no live instance, so only the move
 * happens); it aborts and flushes any in-flight turn and disregards idle
 * policy and attached Connections. Trashed sessions are not discovered by
 * `listSessions` and their stems cannot be addressed, so a trash leaves the
 * client surface entirely; `ok: false` when there is no durable file to move
 * (a fresh session whose first turn never flushed). Unconfirmed by design: the
 * client sends it only on explicit user action. */
export type TrashSessionRequest = RpcPayloadFor<"trashSession">;

/** Union of all RPC request shapes (for type-safe verb methods).
 * Declared by the request schemas: a frame reaches a handler as the
 * type the socket admitted, because both are read from one table. */
export type RpcRequestBody = Static<typeof RpcRequestBodySchema>;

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

export type ListSessionsReply = RpcReplyFor<"listSessions">;

/** The work-queue query's reply: the same row shape as the active
 * list. */
export type ListQueueReply = RpcReplyFor<"listQueue">;

export interface PinnedModelInfo {
	provider: string;
	id: string;
	name: string;
	thinkingLevel?: string;
}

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

export type GetDaemonInfoReply = RpcReplyFor<"getDaemonInfo">;

export type AsrCredentialsReply = RpcReplyFor<"asrCredentials">;

/** The rewritten draft. `text` is what the field should show instead; when the
 * service had nothing to arrange it equals the request's text, and the client
 * records no undo entry for that. */
export type TextPolishReply = RpcReplyFor<"textPolish">;

export type PullReply = RpcReplyFor<"pull">;

export type ListFilesReply = RpcReplyFor<"listFiles">;

/** One path's content at a snapshot. `absent` is a value, not an error: a
 * deleted file, a path that is not in a commit's tree, or an unmerged index
 * entry. `binary` is detected host-side from a NUL byte, so the client never
 * renders mojibake. `path` is the resolved absolute path for a worktree read
 * and the repo-relative path for a commit or index read. */
/** An explicit encoding a read may ask for. `"base64"` returns a bounded image
 * payload (`content` + `mimeType`) on the binary variant; an image that is too
 * large or an unsupported binary comes back without the payload. */
export type ReadFileEncoding = "base64";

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
	| {
			kind: "binary";
			state: SnapshotState;
			path: string;
			bytes: number;
			/** Base64 bytes when the request asked for `encoding: "base64"` and the
			 * file is a bounded image; otherwise absent. */
			content?: string;
			/** Media type paired with `content`. */
			mimeType?: string;
	  };

/** The RPC reply is the payload plus the envelope. The host-side DaemonVerbs
 * seam returns the bare `SnapshotFile`. */
export type ReadFileReply = RpcReplyFor<"readFile">;

/** The index listing reply: the envelope plus the listing. */
export type ListDirectoryReply = RpcReplyFor<"listDirectory">;

export type GitShowReply = RpcReplyFor<"gitShow">;

export type GitBaseReply = RpcReplyFor<"gitBase">;

export type VerbReply = Static<typeof VerbReplySchema>;

/** The `compact` reply: completion-style, unlike a turn, so it names what the
 * summary replaced. The measured usage arrives with the next settled response;
 * `estimatedTokensAfter` is the projection estimate in the meantime. */
export type CompactReply = RpcReplyFor<"compact">;

/** The `recoverTurn` reply: which repair the runtime ran after re-deriving the
 * boundary. */
export type RecoverTurnReply = RpcReplyFor<"recoverTurn">;

/** What an attachment transition establishes, as the Daemon reports it to the
 * Connection: the address it attached to and the generation minted for it. The
 * generation is the one the Connection stamped on the frames the attach
 * emitted, so the reply and those frames name one attachment. A transition that
 * cannot attach throws a `FailureError` instead of returning, so a refusal
 * leaves the Connection on the attachment it already held. */
export interface AttachOutcome {
	readonly session: SessionRef;
	readonly generation: number;
}

/** The reply of `openSession`: the address this Connection attached to and the
 * generation of that attachment. An open creates nothing, so it carries no
 * operation id. */
export type OpenSessionReply = RpcReplyFor<"openSession">;

/** The reply of `newSession`: the address, the attachment generation, and the
 * operation id the host attributed the creation's initial-sync frame and this
 * reply with. The id is required — the client's selection owner admits that
 * frame only while the intent that sent the request still owns the view, and
 * the id is what it matches on before any generation exists to compare. */
export type NewSessionReply = RpcReplyFor<"newSession">;

/** Every verb's successful reply, by verb. The map is the reply schemas: a
 * reply shape and the check that admits it are one declaration, and `RpcVerb`
 * is its key set, so the handler table (`RpcHandlerVerb`) and the decoders
 * enumerate the verbs the schemas declare. */
export type RpcReplyMap = {
	readonly [K in keyof typeof replySchemas]: Static<(typeof replySchemas)[K]>;
};

/** The protocol's verbs, named once by the reply map. */
export type RpcVerb = keyof RpcReplyMap;

/** The successful reply a verb declares. */
export type RpcReplyFor<V extends RpcVerb> = RpcReplyMap[V];

/** Any successful reply: what a handler sends when it answers with a value. */
export type RpcSuccessReply = RpcReplyMap[RpcVerb];

/** A refusal: the id it answers, `ok: false`, and the failure it states. Every
 * verb can fail, so this is not in the reply map. The wire field is optional
 * (a refusal that states nothing still has to settle its call); every decoder
 * produces a value that has one, so a caller reads it without a check. */
export interface RpcFailureReply {
	readonly id: string;
	readonly ok: false;
	readonly failure: Failure;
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
