// ============================================================================
// Session runtime contract — the public surface of one Session's execution.
//
// A Session runtime owns everything that executes for one addressed Session:
// the pi runtime, command admission, observations of the canonical Document,
// lifecycle notifications, and terminal disposal. Callers address it by
// `(projectId, stem)` through a `SessionRef` and interact only through the
// interfaces below; the pi runtime, the Manager, and the admission machinery
// stay inside this component.
//
// The contract carries behavior, not just values: commands state whether their
// promise means admission or completion, observations are independently
// releasable, `close` is the one disposal path and is joinable, and the
// lifecycle subscriptions are the only way to observe execution boundaries.
// `manager.ts` and `actor.ts` are implementation details; only this module and
// `index.ts` may be imported from outside the component.
// ============================================================================

import type {
	FieldValue,
	ImageContent,
	InitialSyncFrame,
	ModelRef,
	Patch,
	PrefixCursor,
	PullRequestItem,
	SessionActivityInfo,
	SessionOutcome,
	SessionRef,
} from "../../core/index.ts";

// ---------------------------------------------------------------------------
// Observers and lifecycle facts
// ---------------------------------------------------------------------------

/** One attached observer of this runtime's Document: the initial-sync frame at
 * registration, live patches after. A caller never holds the runtime itself. */
export interface SessionObserver {
	onPatch(patch: Patch): void;
	onInitialSync(frame: InitialSyncFrame): void;
}

/** Which settle a runtime reports: the end of one pi turn (an assistant step
 * and the tool results it produced) or of the whole execution.
 *
 * Only the execution carries an outcome: pi reports the stop reason on the
 * turn's message and repeats only the abort flag on settlement, so the run's
 * own end is where finished, stopped, and failed become one fact. */
export type Settlement =
	| { readonly boundary: "turn" }
	| { readonly boundary: "execution"; readonly outcome: SessionOutcome };

/** Presentation of a context fragment: whether the transcript shows it, and
 * the structured provenance the view projects from. Absent for policy briefs,
 * which the model reads and the human does not see. */
export interface ContextMail {
	readonly display: boolean;
	readonly details?: unknown;
}

/** The words a runtime reports for its live phase. Derived from pi's event
 * stream and reconciled against the Document (see `activity()`). */
export type SessionPhase = "idle" | "wait" | "think" | "stream" | "tool" | "compact" | "retry";

/** One runtime's current activity, as the process title and listings read it. */
export interface SessionActivity {
	readonly phase: SessionPhase;
	/** The executing tool's name while `phase === "tool"`. */
	readonly tool: string | null;
	/** Idle, but the tail needs recovery (ADR 16) — an actionable state, not
	 * idleness. */
	readonly recoverable: boolean;
}

/** The registration's authorization identity: the serving run's incarnation
 * plus the registration's generation within it. A command composed against a
 * registration names this pair, so a replaced registration never inherits its
 * predecessor's work. */
export interface ActivationAuthorization {
	readonly incarnation: string;
	readonly generation: number;
}

/** The runtime's lifetime phase. `creating` names the pre-registration window
 * the addressing layer covers; `closing` is set synchronously when `close`
 * begins, and `closed` holds once its drain settled. */
export type SessionLifecyclePhase = "creating" | "live" | "closing" | "closed";

/** Listing facts derived from the canonical Document: the runtime's read
 * surface for the catalog. The catalog never reaches the pi runtime. */
export interface SessionMetadata {
	readonly sessionFile: string;
	readonly createdAt: string;
	readonly name?: string;
	readonly messageCount?: number;
	readonly firstMessageText?: string;
	readonly lastMessageText?: string;
	/** The running row's status text: the agent's own words. */
	readonly lastAgentText?: string;
	readonly lastActivityAt?: string;
	/** The human's and the agent's last message instants. */
	readonly lastUserActivity?: string;
	readonly lastAgentActivity?: string;
	/** The execution's current activity, on a running Session. Its presence is
	 * the row's running fact. */
	readonly activity?: SessionActivityInfo;
}

// ---------------------------------------------------------------------------
// Commands and observations
// ---------------------------------------------------------------------------

/** The commands of one Session runtime. Every caller gets this surface, never
 * the pi runtime.
 *
 * Two admission classes are part of the contract: turns (`prompt`,
 * `recoverTurn`), abort, reads, and context delivery run immediately and are
 * tracked, while `compact`, `renameSession`, `setLabel`, `navigate`,
 * `setModel`, and `setThinkingLevel` serialize as mutations. A command is
 * refused once `close` began. */
export interface RuntimeCommands {
	/** Send a user message and resolve at admission (pi's preflight), not at the
	 * end of the turn. The prompt carries the send's model selection. */
	prompt(text: string, images?: ImageContent[], model?: ModelRef, thinkingLevel?: string): Promise<void>;
	abort(): Promise<void>;
	discardSteer(): Promise<void>;
	compact(customInstructions?: string): Promise<{ tokensBefore: number; estimatedTokensAfter?: number }>;
	renameSession(name: string): Promise<void>;
	setLabel(entryId: string, label: string): Promise<void>;
	navigate(entryId: string | null): Promise<void>;
	recoverTurn(): Promise<"retry" | "continue">;
	/** Apply a model selection to pi's session (a serialized mutation). Not a
	 * wire verb: the prompt carries selections and creation applies them. */
	setModel(provider: string, modelId: string): Promise<void>;
	/** Apply a thinking level (a serialized mutation). */
	setThinkingLevel(level: string): Promise<void>;
	/** Queue a context fragment for the next model request without starting a
	 * turn; while a turn runs it is steered. Delivered immediately and tracked. */
	sendContextMessage(customType: string, content: string, mail?: ContextMail): Promise<void>;
	/** Start a turn with the fragment, or steer the running one. */
	startWithContextMessage(customType: string, content: string, mail?: ContextMail): Promise<void>;
}

/** One registered observation. Releasing it removes that observer and nothing
 * else: commands stay admitted and sibling observations keep delivering. The
 * release is idempotent. */
export interface RuntimeObservation {
	readonly ref: SessionRef;
	release(): Promise<void>;
}

/** One client's handle for one runtime registration. Holding a capability is
 * what keeps the runtime from idling out; releasing it ends admission for this
 * handle and every observation the handle installed, and disposes nothing. */
export interface RuntimeCapability extends RuntimeCommands {
	/** Install one observation. The initial sync is delivered synchronously
	 * during this call, before the observation is returned. */
	observe(observer: SessionObserver, cursor: PrefixCursor | null): RuntimeObservation;
	/** Read lazy values through this registration. */
	pull(requests: readonly PullRequestItem[]): Promise<FieldValue[]>;
	release(): Promise<void>;
}

// ---------------------------------------------------------------------------
// The runtime handle
// ---------------------------------------------------------------------------

/** One live Session runtime. The addressing layer registers one per
 * `(project, stem)` and holds it for the runtime's whole lifetime; commands
 * name the runtime they were composed for and are refused once it closed. */
export interface SessionRuntime {
	/** The address and durable identity this runtime serves. */
	readonly ref: SessionRef;
	/** The pi session id, read live (a session's header owns it). */
	readonly sessionId: string;
	/** Absolute session file path. Allocated at creation, before the first
	 * flush, so it is always present. */
	readonly sessionFile: string;
	readonly cwd: string;
	/** Session header creation timestamp (ISO). */
	readonly createdAt: string;
	readonly phase: SessionLifecyclePhase;
	/** Listing facts derived from the canonical Document. */
	metadata(): SessionMetadata;
	/** What the runtime is doing right now. */
	activity(): SessionActivity;
	/** The registration-scoped command surface. It owns no client liveness, so
	 * holding it does not keep the runtime alive. */
	commands(): RuntimeCommands;
	/** Mint one client handle: liveness plus independently releasable
	 * observations. Every caller must release it. */
	capability(): RuntimeCapability;
	/** Arm idle collection for a registration that never attached a client. */
	armIdle(): void;
	/** One execution-boundary settlement subscription. Returns unsubscribe. */
	onSettled(listener: (settlement: Settlement) => void): () => void;
	/** One end-of-compaction subscription (a context fragment that must survive
	 * the summary is re-sent here). Returns unsubscribe. */
	onCompacted(listener: () => void): () => void;
	/** Text admitted into this Session's turns — a prompt, a steer, or a
	 * follow-up. Returns unsubscribe. */
	onInput(listener: () => void): () => void;
	/** Monotonic count of text admitted, so a waiter can compare a snapshot
	 * taken before it subscribed. */
	inputSequence(): number;
	/** The terminal boundary: stop admission synchronously, dispose the pi
	 * runtime exactly once, drain admitted work, and release every observation.
	 * Idempotent and joinable. */
	close(): Promise<void>;
}

/** The pre-registration half of a runtime. Creation allocates the session file
 * and builds the pi runtime; the addressing layer resolves the address, then
 * binds the registration identity. A builder that never binds must be
 * discarded. */
export interface SessionRuntimeBuilder {
	readonly sessionId: string;
	readonly sessionFile: string;
	readonly cwd: string;
	readonly createdAt: string;
	/** Apply the pre-session model/thinking choices before any turn. */
	applySelection(selection: { readonly model?: ModelRef; readonly thinkingLevel?: string }): Promise<void>;
	/** Bind the registration identity and start the runtime's lifetime. */
	bind(ref: SessionRef, authorization: ActivationAuthorization, hooks?: SessionRuntimeHooks): SessionRuntime;
	/** Dispose a runtime that never bound (a refused or failed creation). */
	discard(): Promise<void>;
}

/** The owning layer's lifecycle hooks: idle policy, and the transitions the
 * catalog and the process title rebroadcast. */
export interface SessionRuntimeHooks {
	readonly idleGcMs?: number;
	readonly unflushedIdleGcMs?: number;
	/** The runtime became idle under the policy. The owner decides collection. */
	readonly onIdle?: () => void;
	readonly onSettled?: (settlement: Settlement) => void;
	readonly onStreamingChange?: () => void;
	readonly onActivityChange?: () => void;
}

/** The value shape a pull resolves to. Re-exported from core so callers of the
 * runtime contract need not reach into the core type list. */
export type { FieldValue };
