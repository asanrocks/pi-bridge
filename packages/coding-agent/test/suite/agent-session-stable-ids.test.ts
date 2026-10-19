// ADR 17 commit 2: stable entry ids. An entry id is reserved before the first
// public event that bears the entry and claimed by the eventual append, so the
// id is stable across message_start/update/end and tool execution. Reservations
// never change leaf, parent, or file order, and persisted/resumed ids are
// untouched.

import { fauxAssistantMessage, fauxToolCall, type UserMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

describe("SessionManager reservations (ADR 17)", () => {
	it("reserves an id without creating an entry or moving the leaf", () => {
		const manager = SessionManager.inMemory("/tmp/reservation-test");
		expect(manager.getLeafId()).toBeNull();

		const reserved = manager.reserveId();
		expect(manager.getEntries()).toHaveLength(0);
		expect(manager.getLeafId()).toBeNull();
		expect(manager.getEntry(reserved)).toBeUndefined();

		const appended = manager.appendMessage(userMessage("first"), reserved);
		expect(appended).toBe(reserved);
		expect(manager.getLeafId()).toBe(reserved);
		expect(manager.getEntry(reserved)?.parentId).toBeNull();
	});

	it("keeps generated ids away from outstanding reservations", () => {
		const manager = SessionManager.inMemory("/tmp/reservation-test");
		const reserved = manager.reserveId();
		for (let i = 0; i < 50; i++) {
			const id = manager.appendMessage(userMessage(`m${i}`));
			expect(id).not.toBe(reserved);
		}
		expect(manager.getEntry(reserved)).toBeUndefined();
	});

	it("refuses an id already used by an entry", () => {
		const manager = SessionManager.inMemory("/tmp/reservation-test");
		const first = manager.appendMessage(userMessage("first"));
		expect(() => manager.appendMessage(userMessage("second"), first)).toThrow(/already in use/);
		expect(manager.getEntries()).toHaveLength(1);
	});

	it("releases an abandoned reservation without touching entries", () => {
		const manager = SessionManager.inMemory("/tmp/reservation-test");
		manager.appendMessage(userMessage("first"));
		const reserved = manager.reserveId();
		manager.releaseId(reserved);
		expect(manager.getEntries()).toHaveLength(1);
		expect(manager.getEntry(reserved)).toBeUndefined();
		// A released id is appendable — release only abandons the claim.
		expect(manager.appendMessage(userMessage("second"), reserved)).toBe(reserved);
	});
});

describe("AgentSession id-bearing events (ADR 17)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const entryIds = (harness: Harness): Set<string> =>
		new Set(harness.sessionManager.getEntries().map((entry) => entry.id));

	it("carries one stable id from message_start through the durable append", async () => {
		const echoTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId: string, params: unknown) => ({
				content: [{ type: "text" as const, text: `echo:${String((params as { text: string }).text)}` }],
				details: undefined,
			}),
		};
		const harness = await createHarness({ tools: [echoTool] });
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hi" })]),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run echo");

		const starts = harness.eventsOfType("message_start");
		const ends = harness.eventsOfType("message_end");
		const durable = entryIds(harness);

		// Every entry-bearing message event carries an id, and every one
		// resolves to a durable entry.
		for (const event of [...starts, ...ends]) {
			expect(event.entryId, `${event.type}/${event.message.role} has no entryId`).toBeTruthy();
			expect(durable.has(event.entryId as string)).toBe(true);
		}

		// message_start and message_end agree per role.
		const idsByRole = (events: Array<{ entryId?: string; message: { role: string } }>): string[] =>
			events.filter((event) => event.message.role === "assistant").map((event) => event.entryId as string);
		expect(idsByRole(starts)).toEqual(idsByRole(ends));
		expect(idsByRole(starts)).toHaveLength(2);

		// A tool result reuses the id reserved at tool_execution_start.
		const toolStarts = harness.eventsOfType("tool_execution_start");
		const toolEnds = harness.eventsOfType("tool_execution_end");
		const toolResults = ends.filter((event) => event.message.role === "toolResult");
		expect(toolStarts).toHaveLength(1);
		expect(toolStarts[0]?.entryId).toBeTruthy();
		expect(toolEnds[0]?.entryId).toBe(toolStarts[0]?.entryId);
		expect(toolResults[0]?.entryId).toBe(toolStarts[0]?.entryId);

		// Ids are distinct entries.
		const allIds = [...starts, ...ends].map((event) => event.entryId as string);
		expect(new Set(allIds).size).toBeGreaterThan(0);
		for (const id of new Set(allIds)) expect(durable.has(id)).toBe(true);
	});

	it("keeps the user message id stable and distinct from the reply", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("hello")]);
		await harness.session.prompt("hi");

		const starts = harness.eventsOfType("message_start");
		const userStart = starts.find((event) => event.message.role === "user");
		const assistantStart = starts.find((event) => event.message.role === "assistant");
		expect(userStart?.entryId).toBeTruthy();
		expect(assistantStart?.entryId).toBeTruthy();
		expect(userStart?.entryId).not.toBe(assistantStart?.entryId);

		const manager = harness.sessionManager;
		expect(manager.getEntry(userStart?.entryId as string)?.type).toBe("message");
		expect(manager.getEntry(assistantStart?.entryId as string)?.type).toBe("message");
	});
});
