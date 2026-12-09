// AgentMailTurnView — a parent agent's message is a user-like turn in the
// collaboration hue, with the payload rendered as markdown. SSR no effects, so
// the store snapshot is stubbed and Markdown is reduced to its text.
//
// Lives under web/ (not test/suite/) because it imports a .tsx component;
// root tsc has no --jsx, so it is type-checked by check:bridge-web instead.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import type { AgentMailTurn } from "../../../../src/model/index.ts";

const harness = vi.hoisted(() => ({ state: { draft: { kind: "none" } } }));

vi.mock("../../infra/state/react.ts", () => ({
	useStore: (selector: (s: unknown) => unknown) => selector(harness.state),
}));

vi.mock("../viewer/AppMarkdown.tsx", () => ({
	AppMarkdown: ({ text }: { text: string }) => createElement("div", null, text),
}));

const { AgentMailTurnView } = await import("./AgentMailTurnView.tsx");

function render(turn: Partial<AgentMailTurn> = {}): string {
	return renderToStaticMarkup(
		createElement(AgentMailTurnView, {
			turn: {
				kind: "agentMail",
				entryId: "p1",
				index: 0,
				timestamp: "2024-01-01T00:00:00Z",
				sender: "/root",
				mailKind: "new_task",
				body: "**do** the work",
				...turn,
			},
		}),
	);
}

describe("AgentMailTurnView", () => {
	test("renders a user-like purple turn with sender, kind, and markdown body", () => {
		const html = render();
		expect(html).toContain("agentMailMsg");
		expect(html).toContain("root");
		expect(html).toContain("New task");
		expect(html).toContain("**do** the work");
		expect(html).toContain("Agent message");
		expect(html).not.toContain("Message Type:");
	});

	test("labels a failed settlement", () => {
		const html = render({ sender: "/root/lead", mailKind: "final_answer", outcome: "errored" });
		expect(html).toContain("lead");
		expect(html).toContain("Errored");
		expect(html).not.toContain("Final answer");
	});
});
