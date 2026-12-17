// ============================================================================
// Worker service contract — the Daemon → execution boundary.
//
// A **Daemon** owns browser Connections, the HTTP/WebSocket surface, attachment
// generations, and delivery. A **Worker** owns Project configuration, Session
// storage, the Activation registry, pi runtimes, and repository reads. The two
// halves live in one process today; this module is the contract they would use
// if the Worker moved behind a socket, so it carries only values and opaque
// ids: no `Connection`, `Manager`, `ActivationRecord`, filesystem handle, or
// registry object crosses it.
//
// Three identities are deliberately distinct:
//
//   - `WorkerRegistration` names one Daemon↔Worker link relationship. A
//     replaced registration (a restarted Worker) mints a new incarnation, so
//     a late reply or command from the previous one cannot be mistaken for
//     the successor's.
//   - `SessionTarget` names one Activation: the address, the durable session
//     id resolved when it was opened, the registration that resolved it, and
//     that registration's Activation generation. Work composed against a
//     target names the Activation it was composed for.
//   - `ObservationId` names one Document observation of one target. Frames and
//     pulls are scoped to it, so two Connections observing the same Session
//     receive independently releasable streams.
//
// The wire still carries attachment generations (`core/protocol/contract.ts`): the Daemon
// mints one per browser attach and stamps outgoing frames. Frames crossing
// this boundary carry no generation, because a Worker serves many attachments
// and must not encode a client's identity.
// ============================================================================

import type {
	DirectoryListing,
	Document,
	Failure,
	FieldValue,
	GitCommit,
	GitDiffFileStat,
	GitHead,
	GitHistoryScope,
	GitRef,
	GitWorktree,
	ImageContent,
	ModelInfo,
	ModelRef,
	PatchOp,
	PinnedModelInfo,
	PinnedModelSelection,
	PrefixCursor,
	ProjectInfo,
	PullRequestItem,
	SessionAddress,
	SessionInfo,
	SessionListCursor,
	SessionLocation,
	SessionOutcome,
	SessionRef,
	SnapshotFile,
	TargetedSessionCommands,
} from "../../core/index.ts";

/** The client-facing Session address. Re-exported from core so callers of the
 * Worker contract reach one declaration rather than restating `projectId` and
 * `stem` beside it. */
export type { SessionAddress };

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** One Daemon↔Worker registration. `incarnation` changes when the serving
 * process run changes; `generation` is never reused within an incarnation. */
export interface WorkerRegistration {
	/** Daemon-assigned id of this registration. Opaque. */
	readonly id: string;
	/** One serving process run. A restart mints a new incarnation. */
	readonly incarnation: string;
	/** The registration's generation within the incarnation. */
	readonly generation: number;
}

/** One Session a caller may command.
 *
 * `sessionId` is the durable identity from pi's Session header: the address
 * alone can outlive an Activation (a close followed by a reopen), so commands
 * name both. `activation` is the registration's generation within
 * `worker.incarnation`; a command whose activation is no longer live is
 * refused rather than retargeted at a successor. `cwd` is identity data the
 * Worker reports for attachment-bound repository reads (the `gitShow` query
 * base), not a runtime handle. */
export interface SessionTarget extends SessionAddress {
	readonly sessionId: string;
	readonly cwd: string;
	readonly worker: WorkerRegistration;
	readonly activation: number;
}

/** Opaque id of one Document observation. */
export type ObservationId = string;

// ---------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------

/** One frame a Worker emits for one observation. The Worker emits what its
 * attachment-generation-free stream contains; the Daemon stamps the browser
 * attachment generation when it forwards the frame.
 *
 * `replace` carries a complete wire-projected Document (lazy fields stripped)
 * and is the observation's first frame. `patch` carries ordered operations
 * already filtered for this observation's demand. `closed` is the terminal
 * frame: the runtime behind the address ended, and nothing more will arrive
 * for this observation. */
export type WorkerObservationFrame =
	| { readonly kind: "replace"; readonly session: SessionRef; readonly document: Document }
	/** `session` is present only on the address-bearing initial-sync delta (a
	 * cursor-validated attach); later live patches carry ops alone. */
	| { readonly kind: "patch"; readonly session?: SessionRef; readonly ops: readonly PatchOp[] }
	| { readonly kind: "closed"; readonly address: SessionAddress };

/** Where a Worker delivers one observation's frames. A synchronous sink: the
 * initial sync reaches it during acquisition, before the observation is
 * returned, so a caller never observes an established stream without its
 * baseline. */
export type WorkerObservationSink = (frame: WorkerObservationFrame) => void;

/** One lazy value read for an observation, plus whether the entry it came
 * from is still live (unsealed): a live value keeps streaming, so later
 * patches on that path stay part of the observation's demand. The shape is the
 * runtime contract's `FieldValue`; the alias keeps this contract's callers
 * reading the Worker's vocabulary. */
export type WorkerPulledValue = FieldValue;

/** One observation's lifetime. Releasing is idempotent and releases nothing
 * else: sibling observations keep delivering and the Session keeps serving
 * commands. Releasing during acquisition is safe — the acquisition completes
 * or is discarded, and no frame is published to a released sink. */
export interface WorkerObservation {
	readonly id: ObservationId;
	readonly target: SessionTarget;
	/** Fetch withheld content. A live value also becomes part of this
	 * observation's demand, so later patches for it are delivered here. */
	pull(requests: readonly PullRequestItem[]): Promise<WorkerPulledValue[]>;
	/** Stop this observation. Idempotent. */
	release(): Promise<void>;
}

/** An observed Session: the target commands address, and the observation the
 * caller receives frames on. */
export interface ObservedSession {
	readonly target: SessionTarget;
	readonly observation: WorkerObservation;
}

export interface ObserveSessionOptions {
	/** The client's cached prefix, or null for a full replace. Validated by
	 * the Worker against the current durable entry list. */
	readonly cursor?: PrefixCursor | null;
	readonly sink: WorkerObservationSink;
}

export interface CreateSessionOptions {
	/** The first prompt's text. Required: a Session with no admitted turn is
	 * never created (ADR 12). */
	readonly text: string;
	readonly images?: ImageContent[];
	/** The Project home's pre-session choices, applied before admission. */
	readonly model?: ModelRef;
	readonly thinkingLevel?: string;
	readonly sink: WorkerObservationSink;
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

/** One page of a Project's Session history. */
export interface SessionPage {
	readonly sessions: SessionInfo[];
	readonly hasMore: boolean;
	readonly nextCursor?: SessionListCursor;
}

/** One Worker's materialized queue slice, with the registration-local version
 * its increments count from. A Daemon installs a slice only while its version
 * is newer than the one it holds, so a late seed can never roll back live
 * deltas (host/runtime.md §Queue publication). */
export interface QueueSnapshot {
	readonly sessions: SessionInfo[];
	readonly version: number;
}

/** The aggregate a Daemon serves verbatim and never recomputes: Project
 * configuration, the model catalogue, and the pinned and visible scopes. */
export interface WorkerInfo {
	readonly projects: ProjectInfo[];
	readonly models: ModelInfo[];
	readonly pinnedModels: PinnedModelInfo[];
	readonly visibleModels: string[];
	readonly thinkingLevels: string[];
}

/** Worker-owned daemon-global settings: the aggregate the Daemon serves
 * verbatim, and the sole writer of the pinned scope. */
export interface WorkerSettings {
	info(): Promise<WorkerInfo>;
	/** Replace the global `enabledModels` scope with this ordered list. The
	 * scope IS the pinned list (ADR 15), so position is meaning; entries the
	 * catalogue cannot resolve are filtered, and the result is announced by a
	 * `pinned_models_changed` event. The event carries no rows: the Daemon
	 * re-reads the aggregate, which is the one place the resolved list (and the
	 * catalogue it sits beside) is assembled for the wire. */
	setPinnedModels(models: PinnedModelSelection[]): Promise<void>;
}

/** The repository read surface. Every call names a Project or an absolute path,
 * never a runtime handle or an attachment: a read needs no Session. */
export interface WorkerRepository {
	/** Project-cwd path completion. */
	listFiles(prefix: string, projectId: string): Promise<Array<{ path: string; isDirectory: boolean }>>;
	readFile(path: string, state?: string, encoding?: "base64"): Promise<SnapshotFile>;
	listDirectory(path: string, state?: string): Promise<DirectoryListing>;
	gitShow(commit: string, cwd: string): Promise<{ output: string; truncated: boolean }>;
	gitBase(directory: string, commit: string): Promise<{ baseline: string }>;
	gitDiff(
		directory: string,
		oldState: string,
		newState: string,
	): Promise<{ files: GitDiffFileStat[]; head: GitHead | null; filesOmitted?: number; untrackedOmitted: number }>;
	/** One page of the repository's commit log (see GitHistoryRequest). */
	gitHistory(
		directory: string,
		options: { scope?: GitHistoryScope; ref?: string; max?: number; skip?: number; withMessage?: boolean },
	): Promise<{ commits: GitCommit[]; hasMore: boolean }>;
	/** The branches, tags, and worktree checkouts of one repository (see
	 * GitRefsRequest). */
	gitRefs(directory: string): Promise<{ refs: GitRef[]; worktrees: GitWorktree[]; head: GitHead | null }>;
	/** What resetting one worktree to one commit would drop (see
	 * GitResetPreviewRequest). */
	gitResetPreview(
		directory: string,
		target: string,
	): Promise<{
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
	/** Move one worktree to a commit (see GitResetRequest). */
	gitReset(
		directory: string,
		target: string,
		options: { clean: boolean; expectedHead: string },
	): Promise<{ head: GitHead | null; cleaned: number }>;
}

/** The environment a Worker owns and a Daemon serves verbatim: Project
 * configuration, the model catalogue, the pinned and visible scopes, and the
 * repository read surface. The Daemon must not read Project files or keep a
 * second model runtime, because a remote Worker's filesystem is not the
 * Daemon's. */
export interface WorkerEnvironment extends WorkerSettings, WorkerRepository {}

/** What a Worker reports when its served state changes. Delivery is the
 * Daemon's job: a Worker never encodes browser frames. */
export type WorkerEvent =
	/** The Worker's queue slice moved: complete changed rows plus removed
	 * addresses, never a snapshot (`listQueue` seeds that). `version` is
	 * registration-local and monotone.
	 *
	 * `origin` is the urgency the Daemon publishes at. `user` is a gesture a
	 * person made — a placement, a Trash, an admitted message — and is published
	 * as soon as a short floor allows, because the row that person just moved
	 * must move on screen. `runtime` is execution state (settle, streaming,
	 * activity, registration) and waits for the publication interval, which is
	 * what bounds the traffic (host/runtime.md §Queue publication). */
	| {
			readonly kind: "queue_changed";
			readonly version: number;
			readonly origin: "user" | "runtime";
			readonly upsert: SessionInfo[];
			readonly remove: SessionAddress[];
	  }
	/** This Project's cached history may be stale (a settlement, rename,
	 * creation, Trash, or placement). The receiver refetches; the Worker sends
	 * no rows. */
	| { readonly kind: "history_changed"; readonly projectId: string }
	/** One execution settled, with how it ended. An occurrence, delivered
	 * immediately and independently of queue publication; the Daemon forwards it
	 * as-is, and only the client decides whether that outcome is news (host/runtime.md §Queue publication). */
	| {
			readonly kind: "session_settled";
			readonly session: SessionRef;
			readonly outcome: SessionOutcome;
			readonly name?: string;
	  }
	/** The global pinned list changed (a `setPinnedModels` mutation). A
	 * trigger, not a value: the Daemon re-reads every registration and states
	 * the resolved aggregate, so a pin can never be announced beside a
	 * catalogue the Worker did not resolve it against. */
	| { readonly kind: "pinned_models_changed" }
	/** The Worker can serve nothing more (its execution scope is terminal).
	 * Emitted once; the Daemon withdraws the registration instead of leaving
	 * Projects that answer every operation with a refusal. The failure is the
	 * one the Daemon forwards to the browser, so a reader learns why from the
	 * same vocabulary a refusal uses. */
	| { readonly kind: "unavailable"; readonly failure: Failure };

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/**
 * Everything the Daemon needs from one serving Worker: the composition of the
 * capabilities that follow, each named for what it owns. A consumer asks for the
 * capability it uses, so a handler that only reads a file cannot reach command
 * admission.
 *
 * Ordering rules a remote implementation must preserve:
 *
 *   - `observeSession`/`createSession` deliver the initial sync to the sink
 *     before they resolve, so a caller that receives the returned
 *     observation has its baseline.
 *   - A command is admitted against the target it names. A command admitted
 *     before its Activation ended completes against the runtime it captured;
 *     one admitted after is rejected, never retargeted.
 *   - `release` (on an observation) and `closeSession` are the only ways a
 *     caller ends delivery; `closeSession` also ends the runtime.
 */
export interface WorkerService
	extends WorkerEnvironment,
		WorkerObservations,
		WorkerSessionCommands,
		WorkerQueries,
		WorkerLifecycle {}

/** Starting one Document observation: resolve-or-activate an address, or create
 * a fresh Session, and hand back the stream plus the target its commands name. */
export interface WorkerObservations {
	/** Resolve-or-activate the address and start one observation. */
	observeSession(address: SessionAddress, options: ObserveSessionOptions): Promise<ObservedSession>;
	/** Create a fresh Session in `projectId`, admit its first prompt, and
	 * start the observation. Nothing is created when admission is refused. */
	createSession(projectId: string, options: CreateSessionOptions): Promise<ObservedSession>;
}

/** The target-addressed commands. Every call names the Activation it was
 * composed for, so a command whose identity ended is refused rather than
 * retargeted at its successor.
 *
 * The verb set, argument order, and result type are the shared command
 * specification's (ADR 26); a placement decides only that a target comes first. */
export interface WorkerSessionCommands extends TargetedSessionCommands<SessionTarget> {}

/** Materialized reads and the placement a Session's row states. */
export interface WorkerQueries {
	/** One page of a Project's history, or one agent-tree directory when
	 * `parentStem` names a spawner (whole and unpaged). */
	listSessions(
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
		parentStem?: string | null,
	): Promise<SessionPage>;
	/** The materialized queue slice: every Inbox and Later Session, ordered
	 * Inbox → Later, then placement stamp descending. Read from materialized
	 * state, so it is a snapshot of the same slice its deltas advance. */
	listQueue(): Promise<QueueSnapshot>;
	/** Place a Session in Inbox, Later, or Archive. Legal on a dormant Session
	 * (a storage write needs no runtime); Archive also ends the runtime. */
	setSessionLocation(address: SessionAddress, location: SessionLocation): Promise<void>;
}

/** The address-addressed lifetime: which registration this is, the two verbs
 * that end an Activation or move its file, the served-state stream, and the
 * terminal drain. */
export interface WorkerLifecycle {
	readonly registration: WorkerRegistration;
	/** Terminate the live Activation for the address: a kill, not an idle
	 * collection. Every observation's terminal frame is delivered before this
	 * resolves. The Session's location is untouched: a stop is not a move. */
	closeSession(address: SessionAddress): Promise<void>;
	/** Kill the live Activation, then move the Session's file into the reserved
	 * trash prefix and drop its location record. */
	trashSession(address: SessionAddress): Promise<void>;
	/** Served-state changes. Returns an unsubscribe. */
	onEvent(listener: (event: WorkerEvent) => void): () => void;
	/** Stop admitting, drain observations and admitted work, dispose every
	 * runtime. Idempotent and joinable. */
	dispose(): Promise<void>;
}
