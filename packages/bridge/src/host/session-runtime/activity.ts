// ============================================================================
// Runtime activity — what one pi session is doing, from its event stream.
//
// pi reports the phase implicitly, through the shape of its events: a thinking
// delta, a text delta, a tool call being written, a tool running. This owner
// keeps that reading and the two clocks it needs — the phase word (with the tool
// that names it) and the in-flight anchors a client rebases onto its own clock.
// The Manager owns the Document and the fan-out; this owns the interpretation.
//
// The two calls are separated on purpose. `onEvent` mutates the anchors and
// hands the status operations to the caller, who applies them and only then lets
// the phase be published — a listener that reads the Document must not see a
// phase word describing state the Document has not taken yet.
// ============================================================================

import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { PatchOp } from "../../core/index.ts";
import { resolveActivity } from "../process-title.ts";
import type { SessionActivity, SessionPhase } from "./contract.ts";

/** The Document status a session row is reduced against. Passed in rather than
 * read, so this component names no Document field of its own. */
export interface RuntimeActivityStatus {
	readonly streaming: boolean;
	readonly compacting: boolean;
	readonly recoverable: boolean;
}

/** The Document operations one event implies. */
export interface RuntimeActivityPlan {
	/** Status fields the event settles: streaming, compacting, thinking level,
	 * name, and the pending steer queue. */
	readonly statusOps: PatchOp[];
	/** The in-flight anchors after this event, when a tool started or ended. */
	readonly inFlightOps: PatchOp[];
}

export interface RuntimeActivity {
	/** Fold one pi event in. The caller applies the plan before this publishes
	 * the phase word, so a listener reads a Document that agrees with it.
	 * Returns whether the event ended a compaction (whose summary replaced the
	 * history a caller may need to re-inject). */
	onEvent(event: AgentSessionEvent, applyPlan: (plan: RuntimeActivityPlan) => void): boolean;
	/** The anchors a fresh client needs on attach, or null when nothing runs. */
	inFlightOps(): PatchOp[] | null;
	/** True while at least one tool call is in flight. */
	hasRunningTool(): boolean;
	/** The one word a title or a row shows for this session right now. */
	word(status: RuntimeActivityStatus): SessionActivity;
}

export interface RuntimeActivityOptions {
	/** The phase word or its tool changed. */
	readonly onPhaseChange: () => void;
	/** The anchors' clock. A test seam; production takes the monotonic one. */
	readonly now?: () => number;
}

export function createRuntimeActivity(options: RuntimeActivityOptions): RuntimeActivity {
	const now = options.now ?? (() => performance.now());
	let phase: SessionPhase = "idle";
	let phaseTool: string | null = null;
	/** The tool the events last started, kept past the phase word so a settle
	 * that races a running tool cannot erase its name. */
	let activeTool: string | null = null;
	/** toolCallId → monotonic ms at tool_execution_start. A monotonic clock (not
	 * Date.now) keeps a wall-clock adjustment mid-run from skewing the elapsed;
	 * the client rebases it onto its own clock, so a skewed browser clock stays
	 * correct. */
	const inFlightStart = new Map<string, number>();
	/** The name of each in-flight tool, by call id and in start order. Parallel
	 * tool calls share one phase word, so an ending tool must not erase the name
	 * of the sibling that is still running. */
	const inFlightToolName = new Map<string, string>();

	/** The most recently started tool still in flight, or null. Insertion order
	 * is start order, so the last entry is the newest. */
	const latestRunningTool = (): string | null => {
		let name: string | null = null;
		for (const tool of inFlightToolName.values()) name = tool;
		return name;
	};

	const elapsed = (): Record<string, number> => {
		const at = now();
		const out: Record<string, number> = {};
		for (const [id, startedAt] of inFlightStart) out[id] = Math.max(0, at - startedAt);
		return out;
	};

	const setPhase = (next: SessionPhase, tool: string | null): void => {
		if (next === "tool" && tool !== null) activeTool = tool;
		if (next === "tool" && tool === null && phase !== "tool") activeTool = null;
		if (next === phase && tool === phaseTool) return;
		phase = next;
		phaseTool = tool;
		options.onPhaseChange();
	};

	/** The status fields the event settles on its own; the projection owns
	 * everything the entry list carries. */
	const statusOps = (event: AgentSessionEvent): PatchOp[] => {
		switch (event.type) {
			case "agent_start":
				return [{ op: "replace", path: "/status/isStreaming", value: true }];
			case "agent_settled":
				return [{ op: "replace", path: "/status/isStreaming", value: false }];
			case "compaction_start":
				return [{ op: "replace", path: "/status/isCompacting", value: true }];
			case "compaction_end":
				return [{ op: "replace", path: "/status/isCompacting", value: false }];
			case "thinking_level_changed":
				return [{ op: "replace", path: "/status/thinkingLevel", value: event.level }];
			case "session_info_changed":
				return event.name === undefined ? [] : [{ op: "replace", path: "/status/name", value: event.name }];
			case "queue_update":
				// Wire-eager steer state: a client renders pending draft chips.
				// followUp is not surfaced (steer-only MVP).
				return [{ op: "replace", path: "/status/pendingSteer", value: [...event.steering] }];
			default:
				return [];
		}
	};

	/** The anchor operations: a whole-object replace, because a tool call id is
	 * opaque and would need path escaping. */
	const anchorOps = (event: AgentSessionEvent): PatchOp[] => {
		if (event.type === "tool_execution_start") {
			inFlightStart.set(event.toolCallId, now());
			return [{ op: "replace", path: "/status/inFlightTools", value: elapsed() }];
		}
		if (event.type === "tool_execution_end" && inFlightStart.delete(event.toolCallId)) {
			return [{ op: "replace", path: "/status/inFlightTools", value: elapsed() }];
		}
		return [];
	};

	return {
		onEvent(event, applyPlan) {
			const plan: RuntimeActivityPlan = { statusOps: statusOps(event), inFlightOps: anchorOps(event) };
			if (plan.statusOps.length > 0 || plan.inFlightOps.length > 0) applyPlan(plan);

			let compacted = false;
			switch (event.type) {
				case "agent_start":
				case "turn_start":
				case "message_start":
					setPhase("wait", null);
					break;
				case "message_update": {
					const delta = event.assistantMessageEvent.type;
					if (delta.startsWith("thinking")) setPhase("think", null);
					else if (delta.startsWith("text")) setPhase("stream", null);
					else if (delta.startsWith("toolcall")) setPhase("tool", null);
					break;
				}
				case "tool_execution_start":
					inFlightToolName.set(event.toolCallId, event.toolName);
					setPhase("tool", event.toolName);
					break;
				case "tool_execution_end": {
					// With a sibling still running the phase stays `tool` under that
					// tool's name; only the last tool ending returns the run to waiting
					// on the provider (not idle).
					inFlightToolName.delete(event.toolCallId);
					const remaining = latestRunningTool();
					activeTool = remaining;
					setPhase(remaining === null ? "wait" : "tool", remaining);
					break;
				}
				case "compaction_start":
					setPhase("compact", null);
					break;
				case "compaction_end":
					setPhase("wait", null);
					compacted = true;
					break;
				case "auto_retry_start":
					setPhase("retry", null);
					break;
				case "auto_retry_end":
				case "turn_end":
				case "agent_end":
					setPhase("wait", null);
					break;
				case "agent_settled":
					setPhase("idle", null);
					break;
				default:
					break;
			}
			return compacted;
		},

		inFlightOps() {
			if (inFlightStart.size === 0) return null;
			return [{ op: "replace", path: "/status/inFlightTools", value: elapsed() }];
		},

		hasRunningTool: () => inFlightStart.size > 0,

		word(status) {
			return resolveActivity({
				phase,
				tool: activeTool ?? phaseTool,
				streaming: status.streaming,
				compacting: status.compacting,
				toolRunning: inFlightStart.size > 0,
				recoverable: status.recoverable,
			});
		},
	};
}
