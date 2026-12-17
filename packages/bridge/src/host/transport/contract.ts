// ============================================================================
// transport contract — the two seams one browser Connection is built against.
//
// `DaemonVerbs` is the Connection → Daemon seam (architecture.md §2): everything the daemon
// executes that a verb can reach. `VerbContext` is what a verb handler may
// touch, `VerbHandlerFor` is the handler shape for one verb, and
// `HandlerMessage` is the admitted request a handler runs. Both sides are
// values, so the component never learns the daemon's classes, and the daemon
// never learns a handler's internals.
//
// The seam is composed of the capabilities a verb can address, and each is a
// type of its own, so a handler's context names only the capability that
// handler may reach. `DaemonVerbs` is the intersection the daemon implements as
// one value; the Connection's transition line, which owns attach and detach,
// holds the whole of it.
//
// The declarations live here rather than beside the handler tables so an
// outside caller (the daemon, a test harness) can name the seam without
// reaching an implementation file.
// ============================================================================

import type {
	AsrCredential,
	AttachOutcome,
	ClientMessage,
	DaemonInfo,
	DirectoryListing,
	Failure,
	GitCommit,
	GitDiffFileStat,
	GitHead,
	GitHistoryScope,
	GitRef,
	GitWorktree,
	ImageContent,
	ModelRef,
	PinnedModelSelection,
	PrefixCursor,
	RpcHandlerVerb,
	RpcReplyFor,
	RpcRequestFor,
	RpcTransitionVerb,
	RpcVerb,
	SessionInfo,
	SessionListCursor,
	SessionLocation,
	SnapshotFile,
} from "../../core/index.ts";
import type { SessionCommands } from "../session-commands.ts";
import type { SessionTarget } from "../worker/contract.ts";
import type { Connection } from "./connection.ts";

// ============================================================================
// DaemonVerbs — the Connection → Daemon seam (architecture.md §2)
// ============================================================================

/** The attachment transitions. They run on the Connection's serialized
 * transition line rather than from a verb handler, because each replaces the
 * state a handler would otherwise be reading. */
export interface DaemonAttachmentVerbs {
	/** Resolve-or-activate `(projectId, stem)` and attach this Connection. */
	openSession: (
		projectId: string,
		stem: string,
		conn: Connection,
		cursor?: PrefixCursor | null,
	) => Promise<AttachOutcome>;
	/** Create a new unflushed session in a Project and attach this Connection.
	 * The first prompt's `text` is required and admitted server-side before
	 * the attach (ADR 12 slice); a refused admission disposes the fresh
	 * activation, so no empty session is ever created. Optional `images`
	 * attach to the first prompt; optional `model` is applied before
	 * admission (the Project home's pre-session model choice).
	 *
	 * `attribution` is the creation's operation id, handed to the attach so the
	 * address-bearing frame it emits names the creation. It travels here, not on
	 * the Connection, because it belongs to one acquisition. */
	newSession: (
		projectId: string,
		conn: Connection,
		text: string,
		options: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string } | undefined,
		attribution: { readonly operationId: string },
	) => Promise<AttachOutcome>;
	/** Release this Connection's attachment (activation stays alive for GC). */
	detach: (conn: Connection) => void;
}

/** The address-addressed state a verb changes without touching an attachment:
 * ending a runtime, moving its file, placing its row. */
export interface DaemonSessionVerbs {
	/** End the session's runtime, then move its file into the reserved trash
	 * prefix. The stop is unconditional (ignoring idle policy, streaming state,
	 * and attached Connections); the move requires a durable file. A refusal
	 * throws a `FailureError` whose kind a caller can act on. */
	trashSession: (projectId: string, stem: string) => Promise<void>;
	/** Place a session: Inbox, Later, or Archive. Legal on a dormant session;
	 * Archive also ends the runtime. The queue change arrives as a
	 * `queue_changed` push. Refuses like `trashSession`. */
	setSessionLocation: (projectId: string, stem: string, location: SessionLocation) => Promise<void>;
	/** Broadcast a Project's refreshed first page (rename, settle). */
	sessionsChanged: (projectId: string) => void;
}

/** The attachment-free reads: history, the queue, and path completion. */
export interface DaemonQueryVerbs {
	/** Paginated history query for one Project, or one agent-tree directory when
	 * `parentStem` names a spawner (whole and unpaged). */
	listSessions: (
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
		parentStem?: string | null,
	) => Promise<{ sessions: SessionInfo[]; hasMore: boolean; nextCursor?: SessionListCursor }>;
	/** The queue: the Inbox-and-Later snapshot, ordered Inbox → Later, then
	 * placement stamp descending. */
	listQueue: () => Promise<SessionInfo[]>;
	/** Path completion (ADR 12): resolved against `projectId`'s cwd, so it does
	 * not require an attachment (the Project home completes pre-send). Throws
	 * on an unknown Project. */
	listFiles: (prefix: string, projectId: string) => Promise<Array<{ path: string; isDirectory: boolean }>>;
}

/** The repository read surface behind the viewer and review verbs (ADR 14).
 * Every call names an absolute path or directory and needs no attachment. */
export interface DaemonRepositoryVerbs {
	/** Read one absolute path at one repository state. A missing path is an
	 * `absent` value, not a throw; an invalid state/path or a spawn failure
	 * throws (converted to an ok:false reply). An omitted state reads the live
	 * filesystem. `encoding: "base64"` returns a bounded image payload. */
	readFile: (path: string, state?: string, encoding?: "base64") => Promise<SnapshotFile>;
	/** List one absolute directory's immediate children at one repository
	 * state. A missing directory is an `absent` value, not a throw. */
	listDirectory: (path: string, state?: string) => Promise<DirectoryListing>;
	/** Show a commit (`git show --stat`) for a host/git-stamps.md change card.
	 * Throws on invalid commits and spawn failures (converted to an ok:false
	 * reply). */
	gitShow: (commit: string, cwd?: string) => Promise<{ output: string; truncated: boolean }>;
	/** Resolve the comparison base for reviewing one commit (ADR 14): its first
	 * parent, or the repository's empty-tree oid for a root commit. */
	gitBase: (directory: string, commit: string) => Promise<{ baseline: string }>;
	/** The browser's diff *directive* (file list, statuses, counts) between two
	 * repository states under an absolute directory. Throws like gitShow. */
	gitDiff: (
		directory: string,
		oldState: string,
		newState: string,
	) => Promise<{ files: GitDiffFileStat[]; head: GitHead | null; filesOmitted?: number; untrackedOmitted: number }>;
	/** One page of the repository's commit log (see GitHistoryRequest). */
	gitHistory: (
		directory: string,
		options: { scope?: GitHistoryScope; ref?: string; max?: number; skip?: number; withMessage?: boolean },
	) => Promise<{ commits: GitCommit[]; hasMore: boolean }>;
	/** The branches, tags, and worktree checkouts of the repository under an
	 * absolute directory (see GitRefsRequest). */
	gitRefs: (directory: string) => Promise<{ refs: GitRef[]; worktrees: GitWorktree[]; head: GitHead | null }>;
	/** What resetting one worktree to one commit would drop, read before the
	 * confirmation dialog (see GitResetPreviewRequest). */
	gitResetPreview: (
		directory: string,
		target: string,
	) => Promise<{
		head: GitHead | null;
		target: { oid: string; subject: string };
		commits: { leaving: number; unreachable: number; subjects: string[] };
		files: {
			paths: string[];
			changing: number;
			updated: number;
			removed: number;
			restored: number;
		};
		uncommitted: {
			staged: { paths: string[]; count: number };
			unstaged: { paths: string[]; count: number };
			untracked: { paths: string[]; count: number };
		};
	}>;
	/** Move a worktree to a commit (see GitResetRequest). `expectedHead` is the
	 * preview's `head`; a worktree that moved since is refused. */
	gitReset: (
		directory: string,
		target: string,
		options: { clean: boolean; expectedHead: string },
	) => Promise<{ head: GitHead | null; cleaned: number }>;
}

/** The daemon-global aggregate and its one mutation. */
export interface DaemonSettingsVerbs {
	/** Static Project configuration (architecture.md §2). Never a cwd allowlist: clients
	 * address sessions by `(projectId, stem)`. Async because per-Project
	 * default-model resolution may check auth. */
	getDaemonInfo: () => Promise<DaemonInfo & { devMode: boolean }>;
	/** Replace the daemon-global pinned model list with this ordered list
	 * (ADR 20). The resolved list arrives in a `daemon_info_changed` push: the
	 * replacement is a proposal, so the frame that carries the verdict is the
	 * whole aggregate it belongs to. */
	setPinnedModels: (models: PinnedModelSelection[]) => Promise<void>;
}

/** The two daemon-global services a page cannot speak: dictation credentials and
 * the text-polish rewrite. */
export interface DaemonServiceVerbs {
	/** Dictation credentials, minted or registered by the daemon because a page
	 * can do neither (see `asr-credentials.ts`). Daemon-global: the ASR session
	 * runs from the browser to the endpoint, not through this socket. */
	asrCredentials: () => Promise<AsrCredential>;
	/** Rewrite one draft through the upstream text-polish service (see
	 * `text-polish.ts`). Daemon-global for the same reason: the page cannot speak
	 * the protocol, so the daemon does. Rejects when the feature is off. */
	textPolish: (text: string) => Promise<string>;
}

/** Everything a Connection may ask the daemon: one value, six capabilities. */
export type DaemonVerbs = DaemonAttachmentVerbs &
	DaemonSessionVerbs &
	DaemonQueryVerbs &
	DaemonRepositoryVerbs &
	DaemonSettingsVerbs &
	DaemonServiceVerbs;

/** What a verb handler may touch: the daemon capabilities a handler can reach,
 * the attachment's commands and target, the reply path, and the attachment
 * generation current at admission — nothing else of the Connection's state, and
 * no runtime.
 *
 * The capabilities are separate fields rather than one composed value so a
 * handler can only name what its verb implies: a query handler has no
 * `openSession`, and a session verb has no repository read. The Connection
 * passes its one daemon implementation under each field, so the narrowing costs
 * no allocation.
 *
 * The verb is a type parameter so `send` is correlated with it: a handler can
 * only answer with its own verb's success reply (`RpcReplyFor<V>`), and the
 * literal it builds is checked against that. The default is the whole verb set,
 * which is the erased shape the dispatcher holds. */
export interface VerbContext<V extends RpcVerb = RpcVerb> {
	/** The address-addressed state verbs (Trash, placement, refresh). */
	readonly sessions: DaemonSessionVerbs;
	readonly queries: DaemonQueryVerbs;
	readonly repository: DaemonRepositoryVerbs;
	readonly settings: DaemonSettingsVerbs;
	readonly services: DaemonServiceVerbs;
	readonly devMode: boolean;
	/** The target-bound commands a session verb addresses, captured at handler
	 * entry — before any await. They name the Activation they were composed for,
	 * so a transition that completes while the command runs cannot retarget it,
	 * and the owning Worker refuses a target whose Activation ended. */
	requireCommands(): SessionCommands;
	/** The attachment's target: the address, identity, and reported cwd a verb
	 * needs for attachment-bound reads. */
	requireTarget(): SessionTarget;
	/** The attachment generation current when the request was admitted
	 * (architecture.md §7): the generation its reply's payload describes (a pull reads
	 * the attachment that was current at admission; a reattach supersedes
	 * it, so the client drops the reply). */
	readonly attachmentGeneration: number;
	/** The acknowledgement or refusal of a verb that answers with no value. A
	 * refusal carries the failure the decision site raised; `failureOf` states
	 * it for a throw that named no kind. */
	reply(id: string, ok: boolean, failure?: Failure): void;
	/** A typed reply frame (query data, command results): this verb's own
	 * success shape, so the frame a handler builds is exactly the contract its
	 * client decodes and another verb's reply is a type error. */
	send(reply: RpcReplyFor<V>): void;
}

/** A handler for one verb: `msg` is that verb's declared payload and `ctx`
 * carries the same verb, so both sides of the body are correlated with the key
 * the table holds the handler under. */
export type VerbHandlerFor<V extends RpcHandlerVerb> = (ctx: VerbContext<V>, msg: RpcRequestFor<V>) => Promise<void>;

/** One admitted request that a handler owns: `ClientMessage` is the decoded
 * union the socket decoder produces, minus the transition verbs, which the
 * Connection runs as its own serialized line. The dispatcher's switch
 * (connection-verbs.ts) narrows this to one verb per arm, so a handler is only
 * ever reached with the payload its key names. */
export type HandlerMessage = Exclude<ClientMessage, { verb: RpcTransitionVerb }>;
