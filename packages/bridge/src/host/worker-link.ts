// ============================================================================
// Worker link — the Daemon-facing execution contract (ADR 18).
//
// A Daemon never holds a Manager. It routes an explicitly addressed operation
// to the Worker that serves the Project, and every execution concern —
// Document sync, lazy demand, Activation lifetime, files, Git, model
// catalogue — is reached through this interface. The in-process Worker and a
// Worker reached over a socket both implement it, so routing has one shape.
//
// Acquisition is the Worker's: one operation resolves the Session, retains its
// Activation, installs the Manager subscription, and returns a lease that is
// the only handle the caller needs. Commands name their target and are executed
// under a Worker-owned hold, so the Daemon never acquires, addresses, or
// separately releases a Session access.
//
// Lazy filtering belongs to the Worker, not the Daemon: demand is owned by one
// observation, and on a remote Worker the Daemon never sees the canonical
// Document. A worker therefore emits already-filtered frames through a sink,
// and the receiver stamps the observation id it assigned.
// ============================================================================

import type {
	DirectoryListing,
	GitDiffFileStat,
	ImageContent,
	ModelInfo,
	ModelRef,
	ObservationFrame,
	OperationTarget,
	PinnedModelInfo,
	PrefixCursor,
	ProjectInfo,
	PullRequestItem,
	PullResponseItem,
	SessionInfo,
	SessionListCursor,
	SessionRef,
	SnapshotFile,
} from "../core/index.ts";

/**
 * One frame a Worker emits for a single observation. Document frames carry no
 * observation id; the terminal frame also omits it. The Worker serves one
 * Session and knows nothing about the client's observation identity, so the
 * receiver stamps it.
 */
export type { ObservationFrame } from "../core/index.ts";

/** One observation the Daemon asked a Worker to start. */
export interface ObservationRequest {
	/** Address plus the registration the Daemon resolved for it. */
	target: OperationTarget;
	/** Client-owned id; frames and releases name it. */
	observation: string;
	cursor: PrefixCursor | null;
}

/**
 * One observation's lifetime, owned by the Worker. The lease exists before
 * acquisition starts, so `release()` is always meaningful: releasing during
 * acquisition suppresses publication and frees whatever the completion
 * produced.
 */
export interface ObservationLease {
	/** Resolves with the Session reference once initial sync has been handed to
	 * the sink. Rejects when the observation fails or is released before it
	 * becomes live. */
	readonly ready: Promise<SessionRef>;
	/** Fetch withheld content. A provisional path also acquires live demand
	 * for this observation; a committed path is a one-shot read. */
	pull(requests: PullRequestItem[]): Promise<PullResponseItem[]>;
	/** Stop the observation and release all its lazy demand. Idempotent in
	 * every state. */
	release(): void;
}

/**
 * One caller's hold on a live Activation plus the command surface of the
 * Session it addresses. Worker-internal: the Daemon neither acquires nor
 * releases these, because an observation lease and a command each retain what
 * they need for their own lifetime.
 */
export interface SessionAccess {
	readonly ref: SessionRef;
	/** The Session's working directory, for queries the Project scopes. */
	readonly cwd: string;
	/** Attach a Document observation to this access. The initial-sync frame
	 * reaches the sink before this returns. */
	observe(cursor: PrefixCursor | null, sink: (frame: ObservationFrame) => void): ObservationHandle;

	prompt(text: string, images?: ImageContent[]): Promise<void>;
	abort(): Promise<void>;
	discardSteer(): Promise<void>;
	setModel(provider: string, modelId: string): Promise<void>;
	setThinkingLevel(level: string): Promise<void>;
	renameSession(name: string): Promise<void>;
	setLabel(entryId: string, label: string): Promise<void>;
	navigate(entryId: string | null): Promise<void>;
	recoverTurn(): Promise<"retry" | "continue">;

	/** End this hold. The Worker decides whether the Activation now idles out;
	 * a running turn is not cancelled. Idempotent. */
	release(): void;
}

/** One observation attached to a Manager. Its initial sync is delivered before
 * `SessionAccess.observe` returns; the owning `ObservationLease` is what
 * reports readiness and owns cancellation. */
export interface ObservationHandle {
	/** Fetch withheld content. A provisional path also acquires live demand
	 * for this observation; a committed path is a one-shot read. */
	pull(requests: PullRequestItem[]): Promise<PullResponseItem[]>;
	/** Stop the observation and release all its lazy demand. Idempotent. */
	release(): void;
}

/** One page of a Project's Session history. */
export interface SessionPage {
	sessions: SessionInfo[];
	hasMore: boolean;
	nextCursor?: SessionListCursor;
}

/** Daemon-facing capability and catalogue report for one Worker. */
export interface WorkerInfo {
	projects: ProjectInfo[];
	models: ModelInfo[];
	pinnedModels: PinnedModelInfo[];
	visibleModels: string[];
	thinkingLevels: string[];
}

/** What a Worker reports when its served state changes. Delivery is the
 * Daemon's job; a Worker never encodes client frames. */
export type WorkerEvent =
	| { kind: "sessions_changed"; projectId: string; page: SessionPage }
	| { kind: "active_sessions_changed"; sessions: SessionInfo[] }
	| { kind: "pinned_models_changed" }
	/** The Worker's execution scope is poisoned: its claims (storage exclusion,
	 * Session ids) can never be released in place, so it can serve nothing more.
	 * Emitted once. The receiving Daemon withdraws the registration instead of
	 * leaving Projects that answer every operation with a refusal. */
	| { kind: "unavailable"; reason: string };

/**
 * Everything a Daemon needs from a serving Worker. The Daemon owns routing,
 * delivery, and registration; a link owns execution and observation lifetime.
 */
export interface WorkerLink {
	/** Resolve-or-activate the target Session and start one observation. The
	 * Worker retains the Activation for the observation's lifetime; initial
	 * sync reaches `sink` before `ready` resolves. */
	observeSession(request: ObservationRequest, sink: (frame: ObservationFrame) => void): ObservationLease;
	/** Create a fresh Session and admit its first prompt. The caller observes it
	 * with `observeSession`; a refused admission creates nothing. */
	createSession(
		projectId: string,
		text: string,
		options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
	): Promise<SessionRef>;
	closeSession(projectId: string, stem: string): Promise<void>;
	archiveSession(projectId: string, stem: string): Promise<void>;

	/** Session commands. Each names its target and runs under a Worker-owned
	 * hold for the command's whole lifetime, including asynchronous preflight. */
	prompt(target: OperationTarget, text: string, images?: ImageContent[]): Promise<void>;
	abort(target: OperationTarget): Promise<void>;
	discardSteer(target: OperationTarget): Promise<void>;
	setModel(target: OperationTarget, provider: string, modelId: string): Promise<void>;
	setThinkingLevel(target: OperationTarget, level: string): Promise<void>;
	renameSession(target: OperationTarget, name: string): Promise<void>;
	setLabel(target: OperationTarget, entryId: string, label: string): Promise<void>;
	navigate(target: OperationTarget, entryId: string | null): Promise<void>;
	recoverTurn(target: OperationTarget): Promise<"retry" | "continue">;
	/** `git show --stat` for a commit recorded by the target Session's Project. */
	gitShow(target: OperationTarget, commit: string): Promise<{ output: string; truncated: boolean }>;

	listSessions(
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
	): Promise<{ sessions: SessionInfo[]; hasMore: boolean; nextCursor?: SessionListCursor }>;
	listActiveSessions(): Promise<SessionInfo[]>;

	info(): Promise<WorkerInfo>;
	setModelPinned(provider: string, modelId: string, pinned: boolean): Promise<void>;

	listFiles(prefix: string, projectId: string): Promise<Array<{ path: string; isDirectory: boolean }>>;
	readFile(path: string, state?: string): Promise<SnapshotFile>;
	listDirectory(path: string, state?: string): Promise<DirectoryListing>;
	gitBase(directory: string, commit: string): Promise<{ baseline: string }>;
	gitDiff(
		directory: string,
		oldState: string,
		newState: string,
	): Promise<{ files: GitDiffFileStat[]; filesOmitted?: number; untrackedOmitted: number }>;

	/** Served-state changes this Worker reports. Returns an unsubscribe. */
	onEvent(listener: (event: WorkerEvent) => void): () => void;
	dispose(): Promise<void>;
}
