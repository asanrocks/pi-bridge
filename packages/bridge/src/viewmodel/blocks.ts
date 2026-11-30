// ============================================================================
// blocks — flatten pass: one assistant block descriptor per content unit.
//
// An assistant entry's content becomes display descriptors, tool calls joined to
// their result by `toolCallId`. The reuse half keeps an unchanged descriptor's
// object identity, so a memoized row does not re-render when an unrelated part
// of the Document changes.
// ============================================================================

import type { Content, ToolResultEntry } from "../core/document/contract.ts";
import { isEntrySealed } from "../core/document/index.ts";
import type {
	AgentMessageBlockVM,
	AgentReplyVM,
	AssistantBlockVM,
	TextBlockVM,
	ThinkActionVM,
	ToolActionVM,
	ToolResultSnapshot,
} from "./contract.ts";
import { buildActionSummary } from "./summary.ts";

export function buildBlockVM(
	entryId: string,
	blockIndex: number,
	block: Content,
	isProvisional: boolean,
	toolResultMap: Map<string, ToolResultEntry>,
	agentReplies?: ReadonlyMap<string, readonly AgentReplyVM[]>,
): AssistantBlockVM | null {
	switch (block.type) {
		case "text":
			return { blockType: "text", entryId, blockIndex, text: block.text, isProvisional };
		case "thinking":
			return {
				blockType: "thinking",
				entryId,
				blockIndex,
				thinking: block.thinking,
				isProvisional,
				redacted: block.redacted === true,
			};
		case "toolCall": {
			const resultEntry = toolResultMap.get(block.id) ?? null;
			const result: ToolResultSnapshot | null = resultEntry
				? { entryId: resultEntry.id, isError: resultEntry.isError, durationMs: resultEntry.durationMs ?? null }
				: null;
			let status: ToolActionVM["status"];
			if (resultEntry) {
				// A provisional result entry (pending: prefix) is created at
				// tool_execution_start and lives until tool_execution_end seals
				// it to a durable id — so provisional means the tool is running,
				// not done.
				if (!isEntrySealed(resultEntry)) {
					status = "running";
				} else {
					status = resultEntry.isError ? "error" : "done";
				}
			} else {
				// "running" = arguments present (tool dispatched) but no result yet.
				status = block.arguments !== null ? "running" : "pending";
			}
			const replies = block.name === "spawn_agent" ? agentReplies?.get(`${entryId}:b${blockIndex}`) : undefined;
			return {
				blockType: "tool",
				entryId,
				blockIndex,
				toolName: block.name,
				toolCallId: block.id,
				arguments: block.arguments,
				result,
				summary: buildActionSummary(block),
				status,
				...(replies === undefined ? {} : { agentReplies: replies }),
			};
		}
		case "image":
			// Assistant image output: not a first-class card, but never dropped —
			// render a visible placeholder so the block is accounted for.
			return { blockType: "text", entryId, blockIndex, text: "[image output]", isProvisional };
		default: {
			// Compile-time exhaustiveness: a new Content type fails this
			// assignment. Only wire skew reaches it at runtime.
			const unhandled: never = block;
			return {
				blockType: "text",
				entryId,
				blockIndex,
				text: `[unsupported ${(unhandled as { type?: string }).type ?? "content"} block]`,
				isProvisional,
			};
		}
	}
}

/** Reuse the previous block VM object when all derived fields are unchanged. */
export function reuseBlock(
	prevBlocks: Map<string, AssistantBlockVM>,
	vm: AssistantBlockVM,
	expandedActions?: ReadonlySet<string>,
): AssistantBlockVM {
	const prev = prevBlocks.get(`${vm.entryId}:${vm.blockIndex}`);
	if (!prev || prev.blockType !== vm.blockType) return vm;
	switch (vm.blockType) {
		case "text": {
			const p = prev as TextBlockVM;
			return p.text === vm.text && p.isProvisional === vm.isProvisional ? p : vm;
		}
		case "thinking": {
			const p = prev as ThinkActionVM;
			const isCollapsed = expandedActions !== undefined && !expandedActions.has(`${vm.entryId}:b${vm.blockIndex}`);
			const sameThinking = isCollapsed
				? (p.thinking === null ? 0 : p.thinking.length > 0 ? 2 : 1) ===
					(vm.thinking === null ? 0 : vm.thinking.length > 0 ? 2 : 1)
				: p.thinking === vm.thinking;
			return sameThinking && p.isProvisional === vm.isProvisional && p.redacted === vm.redacted ? p : vm;
		}
		case "tool": {
			const p = prev as ToolActionVM;
			const sameResult =
				p.result === vm.result ||
				(p.result !== null &&
					vm.result !== null &&
					p.result.entryId === vm.result.entryId &&
					p.result.isError === vm.result.isError &&
					p.result.durationMs === vm.result.durationMs);
			return p.toolName === vm.toolName &&
				p.toolCallId === vm.toolCallId &&
				p.arguments === vm.arguments &&
				p.summary === vm.summary &&
				p.status === vm.status &&
				sameResult &&
				sameAgentReplies(p.agentReplies, vm.agentReplies)
				? p
				: vm;
		}
		case "agent": {
			const p = prev as AgentMessageBlockVM;
			return p.kind === vm.kind && p.sender === vm.sender && p.body === vm.body && p.outcome === vm.outcome ? p : vm;
		}
	}
}

/** Element-wise equality for the folded answers, so an unchanged spawn card
 * keeps its VM (and its React memo) across recomputations. */
function sameAgentReplies(a: readonly AgentReplyVM[] | undefined, b: readonly AgentReplyVM[] | undefined): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined || a.length !== b.length) return false;
	return a.every((reply, index) => {
		const other = b[index];
		return (
			other !== undefined &&
			reply.entryId === other.entryId &&
			reply.sender === other.sender &&
			reply.body === other.body &&
			reply.outcome === other.outcome
		);
	});
}
