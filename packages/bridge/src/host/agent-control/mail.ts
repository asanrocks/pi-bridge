// ============================================================================
// Agent mail — the inter-agent envelope, the settlement payload it carries, and
// the submission id that pairs acceptance with arrival.
//
// Codex's `InterAgentCommunication` body is the text the recipient's model
// reads; the structured details ride beside it so the transcript classifies a
// row by data rather than by parsing the body. One agent-message custom type
// covers `MESSAGE`, `NEW_TASK`, and `FINAL_ANSWER`; the envelope kind travels
// in the details.
//
// A `FINAL_ANSWER` reports a settlement, so the status vocabulary and the rule
// that truncates a failure live here too: a failing child cannot flood its
// parent's context.
// ============================================================================

import { randomUUID } from "node:crypto";
import type { AgentMessageDetails, AgentMessageKind, SessionOutcome } from "../../core/index.ts";
import { AGENT_MESSAGE_CUSTOM_TYPE } from "../../core/index.ts";
import type { AgentMessageFragment, AgentStatus } from "./contract.ts";

/** Codex's envelope kinds. The body spells them in upper case, because that is
 * the grammar the model was trained to read. */
export type AgentMailType = "MESSAGE" | "NEW_TASK" | "FINAL_ANSWER";

const FRAGMENT_KIND: Record<AgentMailType, AgentMessageKind> = {
	MESSAGE: "message",
	NEW_TASK: "new_task",
	FINAL_ANSWER: "final_answer",
};

/** Codex truncates an errored child's payload at ~900 tokens before forwarding
 * it. Bridge has no tokenizer; four characters per token is the bound the rest
 * of this module assumes. */
const ERROR_MAX_CHARS = 3_600;

/** Codex's `InterAgentCommunication` body as the recipient's model reads it. */
export function interAgentBody(type: AgentMailType, recipient: string, sender: string, payload: string): string {
	return `Message Type: ${type}\nTask name: ${recipient}\nSender: ${sender}\nPayload:\n${payload}`;
}

/** One outgoing agent message: the recipient's rendered body, the provenance its
 * transcript carries, and the submission id the sender's tool result repeats. */
export function mailEnvelope(
	type: AgentMailType,
	recipient: string,
	sender: string,
	payload: string,
	outcome?: "completed" | "errored",
): AgentMessageFragment {
	return {
		kind: "agent_message",
		customType: AGENT_MESSAGE_CUSTOM_TYPE,
		content: interAgentBody(type, recipient, sender, payload),
		details: {
			bridge: "agent_message",
			kind: FRAGMENT_KIND[type],
			sender,
			recipient,
			submissionId: randomUUID(),
			...(outcome === undefined ? {} : { outcome }),
		} satisfies AgentMessageDetails,
	};
}

/** Codex's status names the payload of a settled turn; the payload is the only
 * part of a status the model can branch on. Exported because the Worker reports
 * the root's status from the same rule. */
export const settledStatus = (outcome: SessionOutcome, message: string | undefined): AgentStatus => {
	if (outcome === "aborted") return "interrupted";
	return outcome === "completed" ? { completed: message ?? null } : { errored: message ?? "Agent errored" };
};

/** The payload half of a `FINAL_ANSWER`, as Codex words it. Interrupted is
 * absent: an interrupted turn is not a result. */
export function statusPayload(status: AgentStatus): string | undefined {
	if (typeof status === "string") return status === "shutdown" ? "Agent shut down." : undefined;
	return "completed" in status
		? (status.completed ?? "")
		: `Agent errored: ${truncateMiddle(status.errored, ERROR_MAX_CHARS)}\n\nThis agent's turn failed. If you still need this agent, use the available collaboration tools to give it another task.`;
}

/** Codex's middle cut with its marker, so a long failure keeps both ends. */
function truncateMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const keep = maxChars - 1;
	const head = Math.ceil(keep / 2);
	const tail = keep - head;
	return `${text.slice(0, head)}…${text.length - keep} chars truncated…${text.slice(text.length - tail)}`;
}
