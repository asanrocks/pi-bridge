// ============================================================================
// Agent tools — the Codex MultiAgentV2 surface as pi tool definitions.
//
// This file owns what the model reads and writes: the flat tool names, the
// descriptions the model's policy was trained on, the parameter schemas, the
// Codex parameter rules (a rejected v1 spelling, a legacy fork count, the wait
// clamp), and the shape of each result. The command semantics behind them —
// capacity, the tree, delivery, and wait wakeups — belong to `control.ts`, so a
// change to the surface cannot move a record and a change to the tree cannot
// change a description.
//
// Tool names stay flat. Codex renders its `collaboration` namespace as a
// Responses-API namespace, which pi's tool registry cannot carry; flat names are
// the form Codex itself emits for providers without namespace support.
// ============================================================================

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SessionRef } from "../../core/index.ts";
import type { AgentStatus, ControlledAgent, ForkTurns, SpawnAgentRequest } from "./contract.ts";

/** Why a `wait_agent` call stopped waiting. `aborted` is the turn's stop: a wait
 * that ignored it would keep pi's idle-wait — and the runtime's disposal — behind
 * the deadline. */
export type WaitReason = "mailbox" | "steered" | "aborted" | "timed_out";

/** One row `list_agents` reports: the canonical path and its status. */
export interface AgentListing {
	readonly name: string;
	readonly status: AgentStatus;
}

/** The command semantics the tools call. The control plane implements them;
 * this layer never resolves a target, claims a turn, or writes a record. */
export interface AgentToolOperations {
	/** Resolve the caller's tree position, claim its turn, spawn, register, and
	 * brief the spawner. Rejects without leaving a claim behind. */
	spawn(caller: SessionRef, request: SpawnAgentRequest): Promise<ControlledAgent>;
	/** Queue a `MESSAGE`; returns the submission id the result carries. */
	message(caller: SessionRef, target: string, content: string): Promise<string>;
	/** Deliver a `NEW_TASK` that starts an idle target or steers a running one. */
	followUp(caller: SessionRef, target: string, content: string): Promise<string>;
	/** Block until mail lands, input is steered, the turn is stopped, or the
	 * timeout expires. */
	wait(caller: SessionRef, timeoutMs: number, signal?: AbortSignal): Promise<WaitReason>;
	/** Abort the target's turn and report the status observed before dispatch. */
	interrupt(caller: SessionRef, target: string): Promise<AgentStatus>;
	/** The caller's live tree: the root first, then spawned agents by path. */
	list(caller: SessionRef, pathPrefix: string | undefined): Promise<readonly AgentListing[]>;
}

const MIN_WAIT_MS = 10_000;
const MAX_WAIT_MS = 3_600_000;
const DEFAULT_WAIT_MS = 30_000;

/** The model-facing word for each wake. A table, not a chain: every reason is a
 * distinct fact about the caller's turn, and a missing one must fail the type
 * check rather than fall through to "timed out". */
const WAIT_SUMMARY: Record<WaitReason, string> = {
	mailbox: "Wait completed.",
	steered: "Wait interrupted by new input.",
	aborted: "Wait interrupted by stop.",
	timed_out: "Wait timed out.",
};

/** The tool surface bound to whichever Session is calling. `parent` is read at
 * call time, after registration, so a tool cannot capture a stale address. */
export function createAgentTools(operations: AgentToolOperations, parent: () => SessionRef): ToolDefinition[] {
	return [
		defineTool({
			name: "spawn_agent",
			label: "Spawn agent",
			description:
				'Spawns an agent to work on the specified task. If your current task is `/root/task1` and you spawn_agent with task_name "task_3" the agent will have canonical task name `/root/task1/task_3`.\n' +
				"You are then able to refer to this agent as `task_3` or `/root/task1/task_3` interchangeably. However an agent `/root/task2/task_3` would only be able to communicate with this agent via its canonical name `/root/task1/task_3`.\n" +
				"The spawned agent will have the same tools as you and the ability to spawn its own subagents.\n" +
				"It will be able to send you and other running agents messages, and its final answer will be provided to you when it finishes.\n" +
				"The new agent's canonical task name will be provided to it along with the message.\n\n" +
				'Note that passing `fork_turns="none"` will not pass any surrounding context to the spawned subagent, which may cause the agent to lack the context it needs to complete its task, whereas `fork_turns="all"` will provide the subagent with all surrounding context.',
			parameters: Type.Object({
				task_name: Type.String({
					description: "Task name for the new agent. Use lowercase letters, digits, and underscores.",
				}),
				message: Type.String({ description: "Initial plain-text task for the new agent." }),
				fork_turns: Type.Optional(
					Type.String({
						description:
							"Parent history to inherit. Defaults to `all`; use `none` to start without parent history. Only `all` and `none` are supported.",
					}),
				),
				model: Type.String({
					description:
						"Model the new agent runs on, as `provider/modelId`. Required: pass your own model unless the user, an applicable `AGENTS.md`, or skill instructions name a different one.",
				}),
				reasoning_effort: Type.Optional(
					Type.String({
						description: "Reasoning effort override for the new agent. Omit to inherit the parent effort.",
					}),
				),
			}),
			async execute(_toolCallId, params) {
				const raw = params as Record<string, unknown>;
				// Codex v2 rejects the v1 spelling by name, so a model moving between
				// surfaces learns the new one instead of probing.
				if (raw.fork_context !== undefined) {
					throw new Error("fork_context is not supported in MultiAgentV2; use fork_turns instead");
				}
				// Codex hides `agent_type` when no roles are configured; naming one is
				// the role-resolution failure it reports.
				if (raw.agent_type !== undefined) throw new Error("agent type is currently not available");
				const requested = (params.fork_turns ?? "all").trim().toLowerCase();
				// Codex still accepts a legacy turn count as a full-history fork.
				if (requested !== "all" && requested !== "none" && !/^[1-9]\d*$/.test(requested)) {
					throw new Error("fork_turns must be `none` or `all`");
				}
				const forkTurns: ForkTurns = requested === "none" ? "none" : "all";
				if (params.message.trim() === "") throw new Error("Empty message can't be sent to an agent");
				const agent = await operations.spawn(parent(), {
					taskName: params.task_name,
					message: params.message,
					forkTurns,
					model: params.model,
					...(params.reasoning_effort === undefined ? {} : { reasoningEffort: params.reasoning_effort }),
				});
				return spawnResult(agent);
			},
		}),
		defineTool({
			name: "send_message",
			label: "Send message",
			description:
				"Send a message to an existing agent. The message will be delivered promptly. Does not trigger a new turn.",
			parameters: Type.Object({
				target: Type.String({ description: "Relative or canonical task name to message (from spawn_agent)." }),
				message: Type.String({ description: "Message text to queue on the target agent." }),
			}),
			async execute(_toolCallId, params) {
				if (params.message.trim() === "") throw new Error("Empty message can't be sent to an agent");
				return empty(await operations.message(parent(), params.target, params.message));
			},
		}),
		defineTool({
			name: "followup_task",
			label: "Follow-up task",
			description:
				"Send a follow-up task to an existing non-root target agent and trigger a turn if it is idle. If the target is already running, deliver the task promptly at message boundaries while sampling, or after the pending tool call completes.",
			parameters: Type.Object({
				target: Type.String({
					description: "Agent id or canonical task name to send a follow-up task to (from spawn_agent).",
				}),
				message: Type.String({ description: "Message text to send to the target agent." }),
			}),
			async execute(_toolCallId, params) {
				if (params.message.trim() === "") throw new Error("Empty message can't be sent to an agent");
				return empty(await operations.followUp(parent(), params.target, params.message));
			},
		}),
		defineTool({
			name: "wait_agent",
			label: "Wait for agent",
			description:
				"Wait for a mailbox update from any live agent, including queued messages and final-status notifications. The wait also ends early when new user input is steered into the active turn. Does not return the content; returns either a summary of which agents have updates (if any), an interruption summary for steered input, or a timeout summary if no activity arrives before the deadline.",
			parameters: Type.Object({
				timeout_ms: Type.Optional(
					Type.Number({
						description: `Timeout in milliseconds. Defaults to ${DEFAULT_WAIT_MS}, min ${MIN_WAIT_MS}, max ${MAX_WAIT_MS}.`,
					}),
				),
			}),
			async execute(_toolCallId, params, signal) {
				const requested = params.timeout_ms;
				if (requested !== undefined && requested > MAX_WAIT_MS) {
					throw new Error(`timeout_ms must be at most ${MAX_WAIT_MS}`);
				}
				const timeoutMs = requested === undefined ? DEFAULT_WAIT_MS : Math.max(requested, MIN_WAIT_MS);
				// The tool's own abort signal is the only thing that can end the wait when
				// the user stops the turn: pi's loop awaits this call, and its idle-wait
				// (and the runtime's disposal) waits for that same call to return.
				const reason = await operations.wait(parent(), timeoutMs, signal);
				const summary = WAIT_SUMMARY[reason];
				// Codex reports the clamp it applied inside the message, so a model
				// that asked for a short poll learns why it waited longer.
				const note =
					requested !== undefined && requested < timeoutMs
						? `\n\nRequested timeout of ${requested}ms was clamped to the minimum of ${timeoutMs}ms.`
						: "";
				return text({ message: `${summary}${note}`, timed_out: reason === "timed_out" });
			},
		}),
		defineTool({
			name: "interrupt_agent",
			label: "Interrupt agent",
			description:
				"Interrupt an agent's current turn, if any, and return its previous status. The agent remains available for messages and follow-up tasks.",
			parameters: Type.Object({
				target: Type.String({ description: "Agent id or canonical task name to interrupt (from spawn_agent)." }),
			}),
			async execute(_toolCallId, params) {
				const previousStatus = await operations.interrupt(parent(), params.target);
				return text({ previous_status: previousStatus });
			},
		}),
		defineTool({
			name: "list_agents",
			label: "List agents",
			description: "List live agents in the current root thread tree. Optionally filter by task-path prefix.",
			parameters: Type.Object({
				path_prefix: Type.Optional(
					Type.String({
						description: "Task-path prefix filter without a trailing slash. Omit to list all live agents.",
					}),
				),
			}),
			async execute(_toolCallId, params) {
				const agents = await operations.list(parent(), params.path_prefix);
				return text({
					agents: agents.map((agent) => ({ agent_name: agent.name, agent_status: agent.status })),
				});
			},
		}),
	];
}

/** A spawn's model-facing body is only the canonical path, as Codex hides the
 * rest. The details add the child's Session id and stem — hidden from the model
 * like every `details` field, and what lets the transcript open the row it
 * names. */
function spawnResult(agent: ControlledAgent): AgentToolResult<unknown> {
	return {
		content: [{ type: "text", text: JSON.stringify({ task_name: agent.path }, null, 2) }],
		details: { task_name: agent.path, session_id: agent.id, stem: agent.ref.stem },
	};
}

/** Codex's message tools return an empty body, not `{}`. The submission id
 * rides in the result's details, which the model never sees: acceptance is not
 * arrival, and the recipient's transcript is where arrival shows. */
function empty(submissionId: string): AgentToolResult<unknown> {
	return { content: [], details: { submission_id: submissionId } };
}

function text(value: unknown): AgentToolResult<unknown> {
	return {
		content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
		details: value,
	};
}
