// ============================================================================
// Worker link — the Daemon-facing execution contract.
//
// A Daemon never holds a Manager. It asks the Worker that serves a Project for
// one Session's Document stream and receives a lease; every execution concern —
// Document sync, lazy demand, Activation lifetime, files, Git, model catalogue —
// is reached through this interface. The in-process adapter is the only
// implementation today, so one shape covers both locality cases.
//
// Acquisition is the Worker's: one call resolves the Session, retains its
// Activation, installs the Manager subscription, and returns the lease that is
// the only handle the caller needs. Commands name their address and are executed
// under a Worker-owned hold, so the Daemon never acquires, addresses, or
// separately releases a Session access.
//
// Lazy filtering belongs to the Worker: demand is owned by one observation, so
// a Worker emits already-filtered frames through a sink and the receiver stamps
// whatever identity it needs.
// ============================================================================

import type {
	DirectoryListing,
	GitDiffFileStat,
	ImageContent,
	ModelInfo,
	ModelRef,
	PatchMessage,
	PinnedModelInfo,
	PrefixCursor,
	ProjectInfo,
	PullRequestItem,
	PullResponseItem,
	ReplaceMessage,
	SessionAddress,
	SessionInfo,
	SessionListCursor,
	SessionRef,
	SnapshotFile,
} from "../core/index.ts";

/**
 * One frame a Worker emits for a single observation. Document frames are the
 * wire's ordinary initial-sync and patch frames; `ended` is host-local — this
 * build has one observation per Connection, so a runtime disposal is reported to
 * its owner directly instead of on the wire.
 */
export type ObservationFrame = PatchMessage | ReplaceMessage | { kind: "ended"; reason: string };

/**
 * One observation's lifetime, owned by the Worker. The lease exists before
 * acquisition starts, so `release()` is always meaningful: releasing during
 * acquisition suppresses publication and frees whatever the completion produced.
 */
export interface ObservationLease {
	/** Resolves with the Session reference once initial sync has been handed to
	 * the sink. Rejects when the observation fails or is released before it
	 * becomes live. */
	readonly ready: Promise<SessionRef>;
	/** Fetch withheld content. A provisional path also acquires live demand for
	 * this observation; a committed path is a one-shot read. */
	pull(requests: PullRequestItem[]): Promise<PullResponseItem[]>;
	/** Stop the observation and release all its lazy demand. Idempotent in every
	 * state. */
	release(): void;
}

/**
 * One caller's hold on a live Activation plus the command surface of the Session
 * it addresses. Worker-internal: the Daemon neither acquires nor releases these,
 * because an observation lease and a command each retain what they need for their
 * own lifetime.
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

	/** End this hold. The Worker decides whether the Activation now idles out; a
	 * running turn is not cancelled. Idempotent. */
	release(): void;
}

/** One observation attached to a Manager. Its initial sync is delivered before
 * `SessionAccess.observe` returns; the owning lease is what reports readiness
 * and owns cancellation. */
export interface ObservationHandle {
	/** Fetch withheld content. A provisional path also acquires live demand for
	 * this observation; a committed path is a one-shot read. */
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

/** Daemon-facing capability and catalogue report. */
export interface WorkerInfo {
	projects: ProjectInfo[];
	models: ModelInfo[];
	pinnedModels: PinnedModelInfo[];
	visibleModels: string[];
	thinkingLevels: string[];
}

/** What a Worker reports when its served state changes. Delivery is the Daemon's
 * job; a Worker never encodes client frames. */
export type WorkerEvent =
	| { kind: "sessions_changed"; projectId: string; page: SessionPage }
	| { kind: "active_sessions_changed"; sessions: SessionInfo[] }
	| { kind: "pinned_models_changed" };

/**
 * Everything a Daemon needs from a serving Worker. The Daemon owns routing and
 * delivery; a link owns execution and observation lifetime.
 */
export interface WorkerLink {
	/** Resolve-or-activate the addressed Session and start one observation. The
	 * Worker retains the Activation for the observation's lifetime; initial sync
	 * reaches `sink` before `ready` resolves. */
	observeSession(
		address: SessionAddress,
		cursor: PrefixCursor | null,
		sink: (frame: ObservationFrame) => void,
	): ObservationLease;
	/** Create a fresh Session and admit its first prompt. The caller observes it;
	 * a refused admission creates nothing. */
	createSession(
		projectId: string,
		text: string,
		options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
	): Promise<SessionRef>;
	closeSession(projectId: string, stem: string): Promise<void>;
	archiveSession(projectId: string, stem: string): Promise<void>;

	/** Session commands. Each names its address and runs under a Worker-owned hold
	 * for the command's whole lifetime, including asynchronous preflight. */
	prompt(address: SessionAddress, text: string, images?: ImageContent[]): Promise<void>;
	abort(address: SessionAddress): Promise<void>;
	discardSteer(address: SessionAddress): Promise<void>;
	setModel(address: SessionAddress, provider: string, modelId: string): Promise<void>;
	setThinkingLevel(address: SessionAddress, level: string): Promise<void>;
	renameSession(address: SessionAddress, name: string): Promise<void>;
	setLabel(address: SessionAddress, entryId: string, label: string): Promise<void>;
	navigate(address: SessionAddress, entryId: string | null): Promise<void>;
	recoverTurn(address: SessionAddress): Promise<"retry" | "continue">;
	/** `git show --stat` for a commit recorded by the addressed Session's Project. */
	gitShow(address: SessionAddress, commit: string): Promise<{ output: string; truncated: boolean }>;

	listSessions(projectId: string, max?: number, cursor?: SessionListCursor | null): Promise<SessionPage>;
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
