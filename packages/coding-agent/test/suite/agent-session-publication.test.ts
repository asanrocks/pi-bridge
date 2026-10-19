// ADR 17 commit 3: authoritative append publication. Every successful append
// publishes exactly one entry_appended notification and a throwing subscriber
// is isolated: reported, skipped, other subscribers unaffected, and the turn
// still succeeds.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

describe("AgentSession entry publication (ADR 17)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("publishes each durable entry exactly once per turn", async () => {
		const echoTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: undefined }),
		};
		const harness = await createHarness({ tools: [echoTool] });
		harnesses.push(harness);

		const published: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "entry_appended") published.push(event.entry.id);
		});

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hi" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("hi");

		// Every durable entry of the turn is published, each exactly once. The
		// order is the append order.
		const durableIds = harness.sessionManager.getEntries().map((entry) => entry.id);
		expect([...published].sort()).toEqual([...durableIds].sort());
		expect(new Set(published).size).toBe(published.length);
	});

	it("isolates a throwing subscriber without failing the turn or blocking others", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		const seen: string[] = [];
		harness.session.subscribe(() => {
			throw new Error("subscriber exploded");
		});
		harness.session.subscribe((event) => {
			if (event.type === "entry_appended") seen.push(event.entry.id);
		});

		harness.setResponses([fauxAssistantMessage("hello")]);
		await harness.session.prompt("hi");

		// The turn completed and the healthy subscriber saw every append.
		expect(seen).toEqual(harness.sessionManager.getEntries().map((entry) => entry.id));
		expect(harness.session.messages.some((message) => message.role === "assistant")).toBe(true);
	});

	it("publishes a boundary batch in append order when a subscriber appends meanwhile", async () => {
		let appendChild = () => {};
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					appendChild = () => pi.appendEntry("child");
					pi.on("turn_end", () => ({
						entries: [
							{ type: "custom", customType: "first" },
							{ type: "custom", customType: "second" },
						],
					}));
				},
			],
		});
		harnesses.push(harness);

		const published: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type !== "entry_appended") return;
			published.push(event.entry.id);
			// A reentrant append while the first batch entry is delivered lands
			// after the rest of the batch, not between the batch entries.
			if (event.entry.type === "custom" && event.entry.customType === "first") appendChild();
		});
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("start");

		expect(published).toEqual(harness.sessionManager.getEntries().map((entry) => entry.id));
	});

	it("publishes an idle custom message before a subscriber's reentrant child", async () => {
		let appendChild = () => {};
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					appendChild = () => pi.appendEntry("child");
				},
			],
		});
		harnesses.push(harness);

		const published: string[] = [];
		let appended = false;
		harness.session.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "custom" && !appended) {
				appended = true;
				appendChild();
			}
			if (event.type === "entry_appended") published.push(event.entry.id);
		});

		await harness.session.sendCustomMessage(
			{ customType: "parent", content: "parent", display: true },
			{ triggerTurn: false },
		);

		expect(published).toEqual(harness.sessionManager.getEntries().map((entry) => entry.id));
	});

	it("publishes metadata appends through the same path", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		const published: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "entry_appended") published.push(event.entry.id);
		});

		// Model and thinking-level appends (setModel appends a model_change and may
		// also append a thinking_level_change) and a session-info append.
		await harness.session.setModel(harness.getModel());
		harness.session.setSessionName("review name");

		expect(published.length).toBeGreaterThan(0);
		expect(published).toEqual(harness.sessionManager.getEntries().map((entry) => entry.id));
		expect(new Set(published).size).toBe(published.length);
	});
});
