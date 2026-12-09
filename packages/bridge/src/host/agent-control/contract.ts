// ============================================================================
// Agent control — the component's public value types.
//
// One physical Session is the unit of work; these tools are one presentation of
// it. Everything durable (the JSONL file, the address, the Document) stays the
// Session's, so a controlled agent is still a normal Session a user can open
// and steer. The types below are the seam: the Worker implements creation,
// delivery, probing, and the path-to-stem mapping, while the control plane owns
// the tree, the tool semantics, and the capacity, wait, and residency policies.
//
// `AgentToolProvider` is the whole of what a Session runtime is given: the
// tools to register, never the records, delivery, or residency decision behind
// them. This file is type-only by contract (the boundary check enforces it): a
// consumer that names these types does not load the tool definitions.
// ============================================================================

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentMessageDetails, SessionOutcome, SessionRef } from "../../core/index.ts";

/** Codex's `AgentStatus` as the model reads it: five bare states plus two
 * payload-carrying states. Compared by shape, never as a plain string. */
export type AgentStatus =
	| "pending_init"
	| "running"
	| "interrupted"
	| "shutdown"
	| "not_found"
	| { readonly completed: string | null }
	| { readonly errored: string };

/** Codex v2's fork choice: `all` inherits the parent transcript, `none` starts
 * fresh. The Worker implements `all` as a real session branch. */
export type ForkTurns = "all" | "none";

/** How a task delivery landed: a new execution started or the running one was
 * steered. `settlementSeq` is the runtime's execution-settlement count at that
 * admission point, so an older settlement can be told apart from a later one. */
export interface AgentTaskAdmission {
	readonly mode: "started" | "steered";
	readonly settlementSeq: number;
}

export interface SpawnAgentRequest {
	readonly taskName: string;
	readonly message: string;
	readonly model?: string;
	readonly reasoningEffort?: string;
	readonly forkTurns: ForkTurns;
}

/** The tree position a spawn inherits. The root is `/root` at depth 0; a child's
 * path is the slash-joined task names below it, so a child of `/root/task1`
 * spawned as `task_3` is canonically `/root/task1/task_3`. */
export interface AgentSpawnContext {
	readonly parent: SessionRef;
	readonly parentId: string;
	readonly rootId: string;
	readonly depth: number;
	/** The spawner's canonical path, which the child reads as its sender. */
	readonly parentPath: string;
	readonly path: string;
	/** Ancestor ids from the first spawned agent down to the parent, so a child
	 * can message any of them and not a Session outside its tree. */
	readonly ancestry: readonly string[];
}

/** What the control plane knows about a target that has no live runtime. A
 * dormant agent is addressed by its canonical path; the Worker turns that back
 * into the file the tree was built from and loads the Session there, so a
 * resume never depends on the caller's process having kept a record. */
export interface AgentResumeContext {
	readonly caller: SessionRef;
	/** The caller's canonical path: its descendants are stored under the caller's
	 * stem with this path's remainder appended, so the Worker owns the mapping. */
	readonly callerPath: string;
	readonly rootId: string;
	readonly path: string;
	readonly parentPath: string;
	readonly depth: number;
	/** The spawner's live id when it has one, else the spawner's canonical path:
	 * the only address a settlement push has for a dormant spawner, which fails
	 * best effort as Codex's does. */
	readonly parentId: string;
	readonly ancestry: readonly string[];
}

/** The settlement a Session's own file already records: the stop reason of its
 * last turn and the text that turn produced. A resumed agent reports this
 * instead of the state the process that ran it lost, so a reload never makes a
 * Session that ran look like one that never started. */
export interface RecordedSettlement {
	readonly outcome: SessionOutcome;
	readonly message?: string;
}

/** One controlled Session, implemented by the Worker. The control plane reads
 * status and liveness through this and never touches the runtime. */
export interface ControlledAgent {
	readonly id: string;
	readonly ref: SessionRef;
	/** Canonical task path, `/root/...`. */
	readonly path: string;
	readonly parentId: string;
	readonly rootId: string;
	readonly depth: number;
	readonly ancestry: readonly string[];
	readonly model?: string;
	/** Whether the runtime is executing (streaming, thinking, or running a tool).
	 * The control plane's liveness signal: a settled turn is the settlement event's
	 * to report, never a flag this layer keeps on its own. */
	isBusy(): boolean;
	/** Start a turn if idle, or steer the running one. */
	prompt(text: string): Promise<void>;
	/** Start a turn whose input is an agent message, or steer the running one —
	 * Codex's `TriggerTurn` delivery. Unlike `prompt`, the input lands as a visible
	 * agent message rather than a user turn: the human never wrote it. */
	startTask(content: string, details: AgentMessageDetails): Promise<AgentTaskAdmission>;
	/** Abort the current turn, keeping the Session. */
	interrupt(): Promise<void>;
	/** Release the control capability and collect the runtime; the file stays. */
	close(): Promise<void>;
	/** The last assistant text in the child's transcript, read from its file. */
	lastMessage(): Promise<string | undefined>;
	/** Which turn the file records before this runtime ran anything: `undefined`
	 * for a Session that never ran, and for a fork whose inherited history is its
	 * parent's. The control plane seeds a reloaded record from it. */
	readonly recordedSettlement?: RecordedSettlement;
	/** This runtime's monotonic execution-settlement count, read at an
	 * admission point so settlement handlers can tell before from after. */
	settlementSequence(): number;
	/** One execution-boundary settlement subscription; the sequence is this
	 * runtime's monotonic execution-settlement count. */
	onSettled(listener: (outcome: SessionOutcome, sequence: number) => void): () => void;
}

/** One queue-only context fragment. A tagged pair rather than a flag: agent
 * mail is part of the human's record and carries structured provenance, and the
 * collaboration brief is policy the model reads but the transcript does not
 * show. */
export type AgentMessageFragment = {
	readonly kind: "agent_message";
	readonly customType: string;
	readonly content: string;
	readonly details: AgentMessageDetails;
};

export type AgentPolicyFragment = {
	readonly kind: "policy";
	readonly customType: string;
	readonly content: string;
};

export type AgentFragment = AgentMessageFragment | AgentPolicyFragment;

export interface AgentControlDeps {
	/** Create and register the Session, then admit its first message. The Worker
	 * owns every failure path and must not leave an orphan runtime. */
	spawn(context: AgentSpawnContext, request: SpawnAgentRequest): Promise<ControlledAgent>;
	/** Load a spawned Session from its durable address when no runtime is live.
	 * Returns `undefined` when the address names no file. A Worker restart, idle
	 * collection, or residency eviction all end the runtime, never the identity. */
	resume(context: AgentResumeContext): Promise<ControlledAgent | undefined>;
	/** The durable address a canonical path names, read from a Session in the same
	 * tree. The Worker owns the path/stem mapping — a child's file is the spawner's
	 * stem plus the path below `/root` — so the control plane asks for an address
	 * instead of deriving storage layout from a canonical path. */
	addressOf(session: SessionRef, sessionPath: string, path: string): AgentAddress;
	/** Queue a fragment into a Session for its next model request without
	 * starting a turn — Codex's mailbox drain, expressed through pi's
	 * `sendCustomMessage`. Rejects when no live Session has that id. The address
	 * lets the Worker load a recipient whose runtime is gone instead of dropping
	 * a result; absent when the caller already resolved a live agent. */
	deliver(agentId: string, fragment: AgentFragment, address?: AgentAddress): Promise<void>;
	/** Observe text admitted into a Session's turn. A blocked `wait_agent` yields
	 * on it, as Codex's wait yields to steered input. */
	watchInput(agentId: string, listener: () => void): () => void;
	/** Monotonic count of text admitted into a Session's turns. A wait snapshots
	 * it before installing its listener, so input admitted in that window is still
	 * observed; the listener alone cannot see the past. */
	inputSequence(agentId: string): number;
	/** Read the status of a Session the control does not own — the tree root,
	 * which has no capability — for `list_agents`. `undefined` when no live
	 * runtime has that id, as Codex omits agents it cannot report on. */
	probe(agentId: string): Promise<AgentStatus | undefined>;
	/** Whether the tree root's own turn is running, read synchronously so the
	 * capacity claim counts the coordinator's turn with its children's. */
	isRootRunning(rootId: string): boolean;
}

/** What the component offers a Session runtime: the tools bound to whichever
 * Session is calling them, and nothing behind them. */
export interface AgentToolProvider {
	toolsFor(parent: () => SessionRef): ToolDefinition[];
}

/** The control plane's Worker-facing handle: the tool provider plus the
 * collection notice, so a runtime the registry closed is no longer served as a
 * live target. A Session runtime receives only `AgentToolProvider`. */
export interface AgentControl extends AgentToolProvider {
	/** The Worker collected this Session's Activation: unload its record's
	 * runtime handle while keeping the identity and settlement for reload. The
	 * binding identifies the collected runtime, so a stale notice cannot clear a
	 * newer runtime attached to the same durable session id. */
	agentCollected(sessionId: string, agent: ControlledAgent | undefined): void;
	/** Replay a journaled task through the record's admission chain so its
	 * pending turn and owed answer are tracked like a tool delivery. The binding
	 * must be the runtime's live controlled handle; without one the task still
	 * runs, untracked. */
	replayTask(
		sessionId: string,
		agent: ControlledAgent | undefined,
		owesAnswer: boolean,
		start: () => Promise<AgentTaskAdmission>,
	): Promise<"started" | "steered">;
}

/** A Session's durable place, for a command that must not depend on a runtime
 * being live: the file the stem names is the identity. */
export interface AgentAddress {
	readonly projectId: string;
	readonly stem: string;
}
