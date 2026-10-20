/**
 * Integration tests for logic paths: user-ordinal matching via
 * applyEvent+reconcile.
 */

import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { applyEvent, applyPatch, type Document, reconcile } from "../../src/core/index.ts";

function emptyDoc(): Document {
	return {
		status: {
			leafId: null,
			name: "",
			model: { provider: "", modelId: "" },
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
			contextUsage: null,
			pendingSteer: [],
		},
		entries: {},
	};
}

describe("user ordinal matching (production applyEvent + reconcile)", () => {
	it("sequential ordinals for concurrent steered user messages", () => {
		let doc = emptyDoc();

		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_start",
				message: { role: "user", content: "msg 1", timestamp: 0 },
			} as unknown as AgentSessionEvent)!.ops,
		);
		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_start",
				message: { role: "user", content: "msg 2", timestamp: 0 },
			} as unknown as AgentSessionEvent)!.ops,
		);
		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_end",
				message: { role: "user", content: "msg 1", timestamp: 0 },
			} as unknown as AgentSessionEvent)!.ops,
		);
		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_end",
				message: { role: "user", content: "msg 2", timestamp: 0 },
			} as unknown as AgentSessionEvent)!.ops,
		);

		expect(doc.entries["pending:user:1"]).toBeDefined();
		expect(doc.entries["pending:user:2"]).toBeDefined();

		const piEntries: SessionEntry[] = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "t",
				message: { role: "user", content: "msg 1", timestamp: 0 },
			} as SessionEntry,
			{
				type: "message",
				id: "u2",
				parentId: null,
				timestamp: "t",
				message: { role: "user", content: "msg 2", timestamp: 0 },
			} as SessionEntry,
		];
		doc = applyPatch(doc, reconcile(doc, piEntries)!.ops);

		expect(doc.entries["pending:user:1"]).toBeUndefined();
		expect(doc.entries["pending:user:2"]).toBeUndefined();
		expect(doc.entries.u1).toBeDefined();
		expect(doc.entries.u2).toBeDefined();
	});

	it("ordinals reset between turns", () => {
		let doc = emptyDoc();

		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_start",
				message: { role: "user", content: "t1-1", timestamp: 0 },
			} as unknown as AgentSessionEvent)!.ops,
		);
		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_start",
				message: { role: "user", content: "t1-2", timestamp: 0 },
			} as unknown as AgentSessionEvent)!.ops,
		);

		const t1Entries: SessionEntry[] = [
			{
				type: "message",
				id: "t1-u1",
				parentId: null,
				timestamp: "t",
				message: { role: "user", content: "t1-1", timestamp: 0 },
			} as SessionEntry,
			{
				type: "message",
				id: "t1-u2",
				parentId: null,
				timestamp: "t",
				message: { role: "user", content: "t1-2", timestamp: 0 },
			} as SessionEntry,
		];
		doc = applyPatch(doc, reconcile(doc, t1Entries)!.ops);
		expect(doc.entries["pending:user:1"]).toBeUndefined();
		expect(doc.entries["pending:user:2"]).toBeUndefined();

		// Turn 2: ordinal resets
		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_start",
				message: { role: "user", content: "t2-1", timestamp: 0 },
			} as unknown as AgentSessionEvent)!.ops,
		);
		expect(doc.entries["pending:user:1"]).toBeDefined();
		expect(doc.entries["pending:user:2"]).toBeUndefined();
	});
});
