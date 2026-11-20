// ============================================================================
// agent-mail — inter-agent mail as the ViewModel shows it.
//
// A custom message whose details carry an agent envelope is conversation the
// human can audit. It is classified by that structured data, never by parsing
// the body, and a child's final answer folds onto the spawn card that created
// it, so it renders inside that card instead of as a row of its own. The join is
// structural: a child's canonical path is its spawner's path plus the task name.
// ============================================================================

import { parseAgentMessageDetails } from "../core/agent-contract.ts";
import type { Entry, JsonValue } from "../core/document/contract.ts";
import type { AgentReplyVM } from "./contract.ts";

/** The text a custom message carries: pi allows string content or blocks, and
 * only text blocks are conversation. */
export function customMessageText(entry: Entry): string {
	if (entry.kind !== "custom_message") return "";
	return (entry.content ?? [])
		.filter((content) => content.type === "text")
		.map((content) => content.text)
		.join("\n");
}

/** Fold each final answer into the spawn card of the child that sent it.
 *
 * The join key is structural: a child's canonical path is its spawner's path
 * plus the task name the spawn was called with, and the envelope's `Sender` is
 * that same string. The spawner's path comes from the mail's own `recipient`, so
 * no Session identity is needed. The spawn's `arguments` are a lazy field: while
 * they are unpulled there is no key, and the answer keeps its own row rather
 * than vanishing. */
export function claimAgentReplies(path: readonly Entry[]): {
	byAction: Map<string, AgentReplyVM[]>;
	claimed: Set<string>;
} {
	const spawns: Array<{ key: string; taskName: string; order: number }> = [];
	const answers: Array<{
		entryId: string;
		sender: string;
		text: string;
		outcome?: "completed" | "errored";
		order: number;
	}> = [];
	let spawnerPath: string | undefined;
	for (let position = 0; position < path.length; position++) {
		const entry = path[position]!;
		if (entry.kind === "message" && entry.role === "assistant") {
			for (let index = 0; index < entry.content.length; index++) {
				const block = entry.content[index];
				if (block?.type !== "toolCall" || block.name !== "spawn_agent" || block.arguments === null) continue;
				if (typeof block.arguments !== "object" || Array.isArray(block.arguments)) continue;
				const taskName = (block.arguments as Record<string, JsonValue>).task_name;
				if (typeof taskName !== "string") continue;
				spawns.push({ key: `${entry.id}:b${index}`, taskName, order: position });
			}
			continue;
		}
		if (entry.kind !== "custom_message" || entry.display !== true) continue;
		const mail = parseAgentMessageDetails(entry.details);
		if (mail === undefined) continue;
		spawnerPath ??= mail.recipient;
		if (mail.kind === "final_answer") {
			answers.push({
				entryId: entry.id,
				sender: mail.sender,
				text: customMessageText(entry),
				...(mail.outcome === undefined ? {} : { outcome: mail.outcome }),
				order: position,
			});
		}
	}
	const byAction = new Map<string, AgentReplyVM[]>();
	const claimed = new Set<string>();
	if (spawnerPath === undefined) return { byAction, claimed };
	for (const answer of answers) {
		// The nearest preceding spawn owns the answer: a task name is reusable once
		// its file is trashed, so the same path can appear twice on one path.
		let spawn: { key: string } | undefined;
		for (let index = spawns.length - 1; index >= 0; index--) {
			const candidate = spawns[index]!;
			if (candidate.order >= answer.order) continue;
			if (`${spawnerPath}/${candidate.taskName}` === answer.sender) {
				spawn = candidate;
				break;
			}
		}
		if (spawn === undefined) continue;
		const reply: AgentReplyVM = {
			entryId: answer.entryId,
			sender: answer.sender,
			text: answer.text,
			...(answer.outcome === undefined ? {} : { outcome: answer.outcome }),
		};
		const replies = byAction.get(spawn.key);
		if (replies === undefined) byAction.set(spawn.key, [reply]);
		else replies.push(reply);
		claimed.add(answer.entryId);
	}
	return { byAction, claimed };
}
