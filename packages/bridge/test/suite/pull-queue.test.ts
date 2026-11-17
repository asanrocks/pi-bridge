/**
 * planPull + actionPulls unit tests (core/sync.md).
 * The pure batching step, and the per-action derivation of the paths a rendered
 * action needs. The component that drains them (the browser Session component)
 * is tested through its own contract.
 */

import { describe, expect, it } from "vitest";
import type { Document } from "../../src/core/document/contract.ts";
import { DocumentMirror, type PullRequestItem, planPull } from "../../src/core/index.ts";
import type { ThinkActionVM, ToolActionVM } from "../../src/viewmodel/index.ts";
import { actionPulls } from "../../src/viewmodel/index.ts";

// ── planPull (pure batching step) ──────────────────────────────────────────

function emptyMirror(doc?: Document): DocumentMirror {
	return new DocumentMirror(doc);
}

function defaultStatus(): Document["status"] {
	return {
		leafId: null,
		name: "",
		model: { provider: "", modelId: "" },
		thinkingLevel: "off",
		isStreaming: false,
		isCompacting: false,
		stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
		contextUsage: null,
		pendingSteer: [],
	};
}

function makeDoc(overrides: Partial<Document> = {}): Document {
	const doc: Document = { status: defaultStatus(), entries: {} };
	Object.assign(doc, overrides);
	return doc;
}

function pull(item: { entryId: string; fieldPath: string }): PullRequestItem {
	return item;
}

describe("planPull", () => {
	it("deduplicates by fieldPath", () => {
		const mirror = emptyMirror();
		const items = [
			pull({ entryId: "a1", fieldPath: "/entries/a1/content/0/arguments" }),
			pull({ entryId: "a1", fieldPath: "/entries/a1/content/0/arguments" }),
			pull({ entryId: "a1", fieldPath: "/entries/a1/content/1/arguments" }),
		];
		const result = planPull(items, mirror, new Set());
		expect(result).toHaveLength(2);
		expect(result.map((r) => r.fieldPath).sort()).toEqual([
			"/entries/a1/content/0/arguments",
			"/entries/a1/content/1/arguments",
		]);
	});

	it("filters out already-populated fields (needsPull)", () => {
		const doc = makeDoc({
			entries: {
				a1: {
					kind: "message",
					id: "a1",
					parentId: null,
					timestamp: "t",
					isSealed: true,
					ord: 0,
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc1", name: "read", arguments: '{"path":"/x"}' },
						{ type: "toolCall", id: "tc2", name: "write", arguments: null },
					],
				},
			},
		});
		const mirror = emptyMirror(doc);

		const items = [
			pull({ entryId: "a1", fieldPath: "/entries/a1/content/0/arguments" }), // populated
			pull({ entryId: "a1", fieldPath: "/entries/a1/content/1/arguments" }), // null — keep
		];
		const result = planPull(items, mirror, new Set());
		expect(result).toHaveLength(1);
		expect(result[0].fieldPath).toBe("/entries/a1/content/1/arguments");
	});

	it("filters out paths with in-flight pulls (loadingPaths)", () => {
		const doc = makeDoc({
			entries: {
				a1: {
					kind: "message",
					id: "a1",
					parentId: null,
					timestamp: "t",
					isSealed: true,
					ord: 0,
					role: "assistant",
					content: [{ type: "toolCall", id: "tc1", name: "read", arguments: null }],
				},
			},
		});
		const mirror = emptyMirror(doc);

		const items = [pull({ entryId: "a1", fieldPath: "/entries/a1/content/0/arguments" })];
		const result = planPull(items, mirror, new Set(["/entries/a1/content/0/arguments"]));
		expect(result).toHaveLength(0);
	});
});

// ── actionPulls ───────────────────────────────────────────────────────────

function thinkAction(overrides: Partial<ThinkActionVM> = {}): ThinkActionVM {
	return {
		blockType: "thinking",
		entryId: "a1",
		blockIndex: 0,
		thinking: null,
		isProvisional: false,
		redacted: false,
		...overrides,
	};
}

function toolAction(overrides: Partial<ToolActionVM> = {}): ToolActionVM {
	return {
		blockType: "tool",
		entryId: "a1",
		blockIndex: 1,
		toolName: "read",
		toolCallId: "tc1",
		arguments: null,
		result: null,
		summary: "read",
		status: "done",
		...overrides,
	};
}

describe("actionPulls", () => {
	it("think action needs a thinking pull (collapsed or expanded)", () => {
		const h = thinkAction();
		expect(actionPulls(h, false)).toEqual([{ entryId: "a1", fieldPath: "/entries/a1/content/0/thinking" }]);
		expect(actionPulls(h, true)).toEqual([{ entryId: "a1", fieldPath: "/entries/a1/content/0/thinking" }]);
	});

	it("redacted think action needs no pull", () => {
		const h = thinkAction({ redacted: true });
		expect(actionPulls(h, false)).toEqual([]);
	});

	it("tool action needs arguments always, result only when expanded", () => {
		const h = toolAction({ result: { entryId: "tr1", isError: false, durationMs: null } });
		const collapsed = actionPulls(h, false);
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0].fieldPath).toBe("/entries/a1/content/1/arguments");

		const expanded = actionPulls(h, true);
		expect(expanded).toHaveLength(3);
		expect(expanded.map((w) => w.fieldPath).sort()).toEqual(
			["/entries/a1/content/1/arguments", "/entries/tr1/content", "/entries/tr1/details"].sort(),
		);
	});

	it("tool action without result needs arguments even when expanded", () => {
		const h = toolAction();
		expect(actionPulls(h, true)).toEqual([{ entryId: "a1", fieldPath: "/entries/a1/content/1/arguments" }]);
	});
});
