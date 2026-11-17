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
	GitDiffFileStat,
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

export interface DaemonVerbs {
	/** Static Project configuration (architecture.md §2). Never a cwd allowlist: clients
	 * address sessions by `(projectId, stem)`. Async because per-Project
	 * default-model resolution may check auth. */
	getDaemonInfo: () => Promise<DaemonInfo & { devMode: boolean }>;
	/** Replace the daemon-global pinned model list with this ordered list
	 * (ADR 20). The resolved list arrives in a `daemon_info_changed` push: the
	 * replacement is a proposal, so the frame that carries the verdict is the
	 * whole aggregate it belongs to. */
	setPinnedModels: (models: PinnedModelSelection[]) => Promise<void>;
	/** Dictation credentials, minted or registered by the daemon because a page
	 * can do neither (see `asr-credentials.ts`). Daemon-global: the ASR session
	 * runs from the browser to the endpoint, not through this socket. */
	asrCredentials: () => Promise<AsrCredential>;
	/** Rewrite one draft through the upstream text-polish service (see
	 * `text-polish.ts`). Daemon-global for the same reason: the page cannot speak
	 * the protocol, so the daemon does. Rejects when the feature is off. */
	textPolish: (text: string) => Promise<string>;
	/** Paginated history query for one Project. */
	listSessions: (
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
	) => Promise<{ sessions: SessionInfo[]; hasMore: boolean; nextCursor?: SessionListCursor }>;
	/** The queue: the Inbox-and-Later snapshot, ordered Inbox → Later, then
	 * placement stamp descending. */
	listQueue: () => Promise<SessionInfo[]>;
	/** Place a session: Inbox, Later, or Archive. Legal on a dormant session;
	 * Archive also ends the runtime. The queue change arrives as a
	 * `queue_changed` push. */
	setSessionLocation: (
		projectId: string,
		stem: string,
		location: SessionLocation,
	) => Promise<{ ok: boolean; error?: string }>;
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
	 * admission (the Project home's pre-session model choice). */
	newSession: (
		projectId: string,
		conn: Connection,
		text: string,
		options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
	) => Promise<AttachOutcome>;
	/** Release this Connection's attachment (activation stays alive for GC). */
	detach: (conn: Connection) => void;
	/** End the session's runtime, then move its file into the reserved trash
	 * prefix. The stop is unconditional (ignoring idle policy, streaming state,
	 * and attached Connections); the move requires a durable file. */
	trashSession: (projectId: string, stem: string) => Promise<{ ok: boolean; error?: string }>;
	/** Broadcast a Project's refreshed first page (rename, settle). */
	sessionsChanged: (projectId: string) => void;
	/** Path completion (ADR 12): resolved against `projectId`'s cwd, so it does
	 * not require an attachment (the Project home completes pre-send). Throws
	 * on an unknown Project. */
	listFiles: (prefix: string, projectId: string) => Promise<Array<{ path: string; isDirectory: boolean }>>;
	/** Read one absolute path at one repository state (ADR 14). A missing path
	 * is an `absent` value, not a throw; an invalid state/path or a spawn
	 * failure throws (converted to an ok:false reply). An omitted state reads
	 * the live filesystem. Attachment-free. */
	readFile: (path: string, state?: string) => Promise<SnapshotFile>;
	/** List one absolute directory's immediate children at one repository state
	 * (ADR 14). A missing directory is an `absent` value, not a throw.
	 * Attachment-free. */
	listDirectory: (path: string, state?: string) => Promise<DirectoryListing>;
	/** Show a commit (`git show --stat`) for an host/git-stamps.md change card. Throws on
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

/** What a verb handler may touch: the daemon seam, the attachment's commands
 * and target, the reply path, and the attachment generation current at
 * admission — nothing else of the Connection's state, and no runtime.
 *
 * The verb is a type parameter so `send` is correlated with it: a handler can
 * only answer with its own verb's success reply (`RpcReplyFor<V>`), and the
 * literal it builds is checked against that. The default is the whole verb set,
 * which is the erased shape the dispatcher holds. */
export interface VerbContext<V extends RpcVerb = RpcVerb> {
	/** The Daemon's verb implementation (architecture.md §2). */
	readonly daemonVerbs: DaemonVerbs;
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
	/** The acknowledgement or error reply. */
	reply(id: string, ok: boolean, error?: string): void;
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
