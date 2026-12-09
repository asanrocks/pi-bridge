// SystemTurnView — the system-prompt turn renders as a read-style card: a
// tinted collapsible row named `System prompt update`, expanding to a details
// card with the changed sections and the prompt text highlighted as markdown.
// The unrecognized-entry fallback shows its source type and raw detail, so an
// entry the projection cannot classify is shown rather than dropped.
//
// Lives under web/ (not test/suite/) because it imports .tsx components;
// root tsc has no --jsx, so it is type-checked by check:bridge-web instead.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import type { SystemTurn } from "../../../../src/model/index.ts";

vi.mock("../../render/markdown.tsx", () => ({
	Markdown: ({ text }: { text: string }) => createElement("div", null, text),
}));

const { SystemTurnView } = await import("./SystemTurnView.tsx");

function render(turn: SystemTurn): string {
	return renderToStaticMarkup(createElement(SystemTurnView, { turn }));
}

describe("SystemTurnView — unrecognized entry fallback", () => {
	test("renders an unrecognized turn with its source type and raw detail", () => {
		const html = render({
			kind: "system",
			type: "unknown",
			entryId: "e1",
			index: 0,
			summary: "context_edit",
			detail: {
				kind: "custom",
				id: "e1",
				parentId: "u1",
				timestamp: "2024-01-01T00:00:00Z",
				isSealed: true,
				ord: 0,
				customType: "context_edit",
				data: { type: "context_edit", targetId: "u1", replacement: null },
			},
		});
		expect(html).toContain("Unrecognized");
		expect(html).toContain("context_edit");
		// The raw entry is dumped, not just its type name.
		expect(html).toContain("targetId");
	});

	test("renders a prompt change as a collapsed read-style card", () => {
		const html = render({
			kind: "system",
			type: "system_prompt",
			entryId: "s1",
			index: 0,
			summary: "tools, rules",
			detail: {
				kind: "message",
				id: "s1",
				parentId: "a1",
				timestamp: "2024-01-01T00:00:00Z",
				isSealed: true,
				ord: 0,
				role: "system",
				content: [],
				sections: { tools: "read, write", rules: "be nice" },
			},
		});
		// Collapsed by default: the row is named, not a list of sections.
		expect(html).toContain("System prompt update");
		expect(html).toContain("Expand System prompt update");
		// The section list and the prompt text live inside the card, not the row.
		expect(html).not.toContain("tools, rules");
		expect(html).not.toContain("read, write");
		expect(html).not.toContain("Unrecognized");
	});

	test("renders a compaction boundary as a collapsed card naming its size", () => {
		const html = render({
			kind: "system",
			type: "compaction",
			entryId: "c1",
			index: 0,
			timestamp: "2024-01-01T00:00:00Z",
			summary: "# Summary\n\n- earlier work",
			tokensBefore: 120_000,
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.012 },
			},
		});
		// Folded by default: the row is the boundary's size, not the summary
		// prose (which would push the tail turn away).
		expect(html).toContain("Context compacted · 120k tokens");
		expect(html).toContain("Expand compaction summary");
		expect(html).not.toContain("earlier work");
	});
});

describe("SystemTurnView — sub-agent mail", () => {
	test("renders like a folded tool row with the sender and kind", () => {
		const html = render({
			kind: "system",
			type: "agent_message",
			entryId: "m1",
			index: 0,
			agentSender: "/root/scout",
			agentKind: "message",
			agentBody: "status?",
		});
		// The row is attributed: short path and envelope kind; the payload stays
		// folded until asked for, like a tool card.
		expect(html).toContain("scout");
		expect(html).toContain("Message");
		expect(html).not.toContain("status?");
		expect(html).toContain("Expand agent message");
		// The address is identity, not a label: it is only in the tooltip.
		expect(html).toContain('title="/root/scout"');
		expect(html).not.toContain(">scout /root");
	});

	test("drops the `root` segment and joins deeper paths", () => {
		const html = render({
			kind: "system",
			type: "agent_message",
			entryId: "m3",
			index: 0,
			agentSender: "/root/a/b",
			agentKind: "final_answer",
			agentBody: "done",
		});
		expect(html).toContain("a / b");
		// The short form dropped an ancestor, so the address stays visible rather
		// than living only in a tooltip.
		expect(html).toContain("/root/a/b");
	});

	test("labels a failed settlement on the row", () => {
		const html = render({
			kind: "system",
			type: "agent_message",
			entryId: "m4",
			index: 0,
			agentSender: "/root/scout",
			agentKind: "final_answer",
			agentOutcome: "errored",
			agentBody: "boom",
		});
		expect(html).toContain("Errored");
		expect(html).not.toContain("Final answer");
	});

	test("falls back to the label when the provenance is missing", () => {
		const html = render({
			kind: "system",
			type: "agent_message",
			entryId: "m2",
			index: 0,
			agentBody: "Message Type: MESSAGE",
		});
		expect(html).toContain("Agent message");
	});
});
