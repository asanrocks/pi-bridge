// ============================================================================
// ViewModel key/navigation/phase unit tests — the pure seams the web client
// hooks (useViewModel, useKeyboardRing) are built on. Pure tests — no store,
// no DOM.
// ============================================================================

import { describe, expect, it } from "vitest";
import type { Document } from "../../src/core/document/contract.ts";
import {
	computeViewModel,
	leafStreamingKey,
	leafTextKey,
	liveActivityPhase,
	nextFocusedTurnKey,
	viewModelCacheKey,
} from "../../src/viewmodel/index.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function doc(overrides: Partial<Document["status"]> = {}): Document {
	return {
		status: {
			leafId: null,
			name: "",
			model: { provider: "p", modelId: "m" },
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
			contextUsage: null,
			pendingSteer: [],
			...overrides,
		},
		entries: {},
	};
}

function vmOf(entries: Document["entries"], leafId: string | null): ReturnType<typeof computeViewModel> {
	return computeViewModel({ document: { ...doc(), entries, status: { ...doc().status, leafId } }, models: [] });
}

// ---------------------------------------------------------------------------
// viewModelCacheKey — must contain every input that affects the projection
// (a missing field = stale VM; an extra field = needless recompute)
// ---------------------------------------------------------------------------

describe("viewModelCacheKey", () => {
	it("changes when a projected status field changes", () => {
		const base = viewModelCacheKey(doc(), "stem", 0);
		expect(viewModelCacheKey(doc({ name: "renamed" }), "stem", 0)).not.toBe(base);
		expect(viewModelCacheKey(doc({ model: { provider: "p", modelId: "other" } }), "stem", 0)).not.toBe(base);
		expect(viewModelCacheKey(doc({ thinkingLevel: "high" }), "stem", 0)).not.toBe(base);
		expect(viewModelCacheKey(doc({ isStreaming: true }), "stem", 0)).not.toBe(base);
		expect(viewModelCacheKey(doc({ isCompacting: true }), "stem", 0)).not.toBe(base);
		expect(
			viewModelCacheKey(
				doc({ contextUsage: { tokens: 100, contextWindow: 240, percent: 42, estimated: false } }),
				"stem",
				0,
			),
		).not.toBe(base);
	});

	it("changes when the external inputs change (scope, pullTick, docRevision, modelsKey)", () => {
		const base = viewModelCacheKey(doc(), "stem", 0);
		expect(viewModelCacheKey(doc(), "other-stem", 0)).not.toBe(base);
		expect(viewModelCacheKey(doc(), null, 0)).not.toBe(base);
		expect(viewModelCacheKey(doc(), "stem", 1)).not.toBe(base);
		// A same-id entry-root replacement (sealing in place, an authoritative
		// rewrite) is invisible to the structural key; the revision is the
		// declared input that re-projects.
		expect(viewModelCacheKey(doc(), "stem", 0, undefined, undefined, 1)).not.toBe(base);
		// The catalogue is a projection input (context percentage is computed
		// against each model's context window), so its identity re-projects even
		// over an unchanged document.
		expect(viewModelCacheKey(doc(), "stem", 0, null, "p/m:1000")).not.toBe(base);
		expect(viewModelCacheKey(doc(), "stem", 0, null, "p/m:2000")).not.toBe(
			viewModelCacheKey(doc(), "stem", 0, null, "p/m:1000"),
		);
	});

	it("changes with the document-confirmation flag; undefined defaults to confirmed", () => {
		// The flag gates the ADR 16 recovery derivation: a provisional→confirmed
		// flip must re-project even when every structural input is unchanged — or
		// a cache-seeded broken tail stays recovery-less after the wire confirms
		// the interruption, and the flip back never loses it.
		const base = viewModelCacheKey(doc(), "stem", 0);
		expect(viewModelCacheKey(doc(), "stem", 0, undefined, undefined, 0, false)).not.toBe(base);
		// undefined (a pure-caller default) and true are the same projection.
		expect(viewModelCacheKey(doc(), "stem", 0, undefined, undefined, 0, true)).toBe(base);
	});

	it("changes with the rendered-leaf override (peek); null and undefined share the live key", () => {
		const entries: Document["entries"] = {
			u1: {
				id: "u1",
				parentId: null,
				timestamp: "2024-01-01T00:00:00Z",
				kind: "message",
				role: "user",
				isSealed: true,
				ord: 0,
				content: [],
			},
		};
		const d: Document = { ...doc(), entries, status: { ...doc().status, leafId: "u1" } };
		const live = viewModelCacheKey(d, "stem", 0);
		// A pinned override re-keys even over an unchanged document (peek);
		// returning to live (null) re-keys back to the no-override key.
		expect(viewModelCacheKey(d, "stem", 0, "u1")).not.toBe(live);
		expect(viewModelCacheKey(d, "stem", 0, null)).toBe(live);
		expect(viewModelCacheKey(d, "stem", 0, undefined)).toBe(live);
	});

	it("is stable across fields the projection does not read", () => {
		const base = viewModelCacheKey(doc(), "stem", 0);
		// pendingSteer is not projected (the renderer reads it from the store
		// directly) — flipping it must not re-key the VM.
		expect(viewModelCacheKey(doc({ pendingSteer: ["queued"] }), "stem", 0)).toBe(base);
	});

	it("caps collapsed thinking blocks at empty vs non-empty when expandedActions is provided", () => {
		const makeDoc = (thinking: string): Document => ({
			...doc({ leafId: "a1", isStreaming: true }),
			entries: {
				a1: {
					id: "a1",
					parentId: null,
					timestamp: "1",
					kind: "message",
					role: "assistant",
					content: [{ type: "thinking", thinking }],
				} as unknown as Document["entries"][string],
			},
		});
		const collapsed = new Set<string>();
		const expanded = new Set<string>(["a1:b0"]);

		// Empty → non-empty transitions once while collapsed; further deltas stay stable.
		const dEmpty = makeDoc("");
		const dShort = makeDoc("first line");
		const dLong = makeDoc("first line\nsecond line\nthird line");

		expect(leafStreamingKey(dEmpty, null, collapsed)).toBe("k0");
		expect(leafStreamingKey(dShort, null, collapsed)).toBe("k1");
		expect(leafStreamingKey(dLong, null, collapsed)).toBe("k1");
		expect(viewModelCacheKey(dShort, "stem", 0, null, "", 0, true, collapsed)).toBe(
			viewModelCacheKey(dLong, "stem", 0, null, "", 0, true, collapsed),
		);

		// When expanded, every delta advances the streaming key and cache key.
		expect(leafStreamingKey(dShort, null, expanded)).toBe(`k${"first line".length}`);
		expect(leafStreamingKey(dLong, null, expanded)).toBe(`k${"first line\nsecond line\nthird line".length}`);
		expect(viewModelCacheKey(dShort, "stem", 0, null, "", 0, true, expanded)).not.toBe(
			viewModelCacheKey(dLong, "stem", 0, null, "", 0, true, expanded),
		);
	});
});

// ---------------------------------------------------------------------------
// leafTextKey — the jump-to-bottom notifier's "new content" signal
// ---------------------------------------------------------------------------

describe("leafTextKey", () => {
	function docOf(entries: Document["entries"], leafId: string | null): Document {
		return { ...doc(), entries, status: { ...doc().status, leafId } };
	}

	const entry = (over: Record<string, unknown>): Document["entries"][string] =>
		({
			id: "x",
			parentId: null,
			timestamp: "1",
			kind: "message",
			role: "assistant",
			content: [],
			...over,
		}) as unknown as Document["entries"][string];

	it("counts only text blocks, walking leaf->root", () => {
		const entries = {
			u1: entry({ id: "u1", role: "user", content: [{ type: "text", text: "hi" }] }),
			a1: entry({
				id: "a1",
				parentId: "u1",
				content: [
					{ type: "thinking", thinking: "hmm", signature: "s" },
					{ type: "text", text: "yo" },
					{ type: "toolCall", id: "t", name: "bash", arguments: null },
				],
			}),
		} as Document["entries"];
		expect(leafTextKey(docOf(entries, "a1"))).toBe("a1:2|u1:2");
	});

	it("is unchanged by thinking/tool growth", () => {
		const before = {
			a1: entry({
				id: "a1",
				content: [
					{ type: "text", text: "yo" },
					{ type: "thinking", thinking: "hmm", signature: "s" },
				],
			}),
		} as Document["entries"];
		const after = {
			a1: entry({
				id: "a1",
				content: [
					{ type: "text", text: "yo" },
					{ type: "thinking", thinking: "hmm hmm hmm", signature: "s" },
					{ type: "toolCall", id: "t", name: "bash", arguments: null },
				],
			}),
		} as Document["entries"];
		expect(leafTextKey(docOf(after, "a1"))).toBe(leafTextKey(docOf(before, "a1")));
	});

	it("changes on text growth and on a new user message", () => {
		const before = {
			a1: entry({ id: "a1", content: [{ type: "text", text: "yo" }] }),
		} as Document["entries"];
		const grown = {
			a1: entry({ id: "a1", content: [{ type: "text", text: "yo yo" }] }),
		} as Document["entries"];
		expect(leafTextKey(docOf(grown, "a1"))).not.toBe(leafTextKey(docOf(before, "a1")));

		const withUser = {
			...before,
			u1: entry({ id: "u1", parentId: "a1", role: "user", content: [{ type: "text", text: "?" }] }),
		} as Document["entries"];
		expect(leafTextKey(docOf(withUser, "u1"))).not.toBe(leafTextKey(docOf(before, "a1")));
	});
});

// ---------------------------------------------------------------------------
// nextFocusedTurnKey — j/k action navigation
// ---------------------------------------------------------------------------

describe("nextFocusedTurnKey", () => {
	// user -> assistant -> user -> assistant
	const entries: Document["entries"] = {
		u1: {
			id: "u1",
			parentId: null,
			timestamp: "1",
			kind: "message",
			role: "user",
			content: [{ type: "text", text: "hi" }],
		},
		a1: {
			id: "a1",
			parentId: "u1",
			timestamp: "2",
			kind: "message",
			role: "assistant",
			content: [{ type: "text", text: "yo" }],
		},
		u2: {
			id: "u2",
			parentId: "a1",
			timestamp: "3",
			kind: "message",
			role: "user",
			content: [{ type: "text", text: "?" }],
		},
		a2: {
			id: "a2",
			parentId: "u2",
			timestamp: "4",
			kind: "message",
			role: "assistant",
			content: [{ type: "text", text: "!" }],
		},
	} as unknown as Document["entries"];
	const vm = vmOf(entries, "a2");

	it("advances by turn key identity", () => {
		expect(nextFocusedTurnKey(vm.turns, "u2", "prev", () => 0)).toBe("a1");
		expect(nextFocusedTurnKey(vm.turns, "a1", "next", () => 0)).toBe("u2");
	});

	it("clamps at both ends", () => {
		expect(nextFocusedTurnKey(vm.turns, "u1", "prev", () => 0)).toBe("u1");
		expect(nextFocusedTurnKey(vm.turns, "a2", "next", () => 0)).toBe("a2");
	});

	it("falls back to the lazy index when the focus is stale or missing", () => {
		let called = 0;
		// fallback index 1 + next → nav[2] ("u2")
		expect(
			nextFocusedTurnKey(vm.turns, null, "next", () => {
				called++;
				return 1;
			}),
		).toBe("u2");
		expect(called).toBe(1); // fallback is paid only when needed
		expect(
			nextFocusedTurnKey(vm.turns, "u1", "next", () => {
				called++;
				return 99;
			}),
		).toBe("a1");
		expect(called).toBe(1); // focused turn found — fallback not invoked
	});

	it("returns null for an empty list", () => {
		expect(nextFocusedTurnKey([], null, "next", () => 0)).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// liveActivityPhase — what the streaming turn is doing
// ---------------------------------------------------------------------------

describe("liveActivityPhase", () => {
	function assistantVm(
		blocks: unknown[],
		extraEntries: Document["entries"] = {},
		leafId = "a1",
	): ReturnType<typeof computeViewModel> {
		const entries: Document["entries"] = {
			u1: {
				id: "u1",
				parentId: null,
				timestamp: "1",
				kind: "message",
				role: "user",
				content: [{ type: "text", text: "hi" }],
			},
			a1: {
				id: "a1",
				parentId: "u1",
				timestamp: "2",
				kind: "message",
				role: "assistant",
				content: blocks,
			},
			...extraEntries,
		} as unknown as Document["entries"];
		return vmOf(entries, leafId);
	}

	it("returns text when the last turn is a user turn or the list is empty", () => {
		const userLeaf = vmOf(
			{
				u1: {
					id: "u1",
					parentId: null,
					timestamp: "1",
					kind: "message",
					role: "user",
					content: [{ type: "text", text: "hi" }],
				},
			} as unknown as Document["entries"],
			"u1",
		);
		expect(liveActivityPhase(userLeaf)).toBe("text");
		expect(
			liveActivityPhase({
				turns: [],
				leafEntryId: null,
				forkPointId: null,
				pathKey: "",
				streamingKey: "",
				textKey: "",
			}),
		).toBe("text");
	});

	it("walks backwards to the latest block with a live signal", () => {
		// live tool last (dispatched, no result yet)
		expect(
			liveActivityPhase(
				assistantVm([
					{ type: "text", text: "running" },
					{ type: "toolCall", id: "t1", name: "bash", arguments: null },
				]),
			),
		).toBe("tool");
		// finished tool (durable result entry attached) skipped → text
		expect(
			liveActivityPhase(
				assistantVm(
					[
						{ type: "text", text: "done" },
						{ type: "toolCall", id: "t2", name: "read", arguments: "{}" },
					],
					{
						tr2: {
							kind: "tool_result",
							id: "tr2",
							parentId: "a1",
							timestamp: "3",
							isSealed: true,
							ord: 1,
							toolCallId: "t2",
							toolName: "read",
							content: [{ type: "text", text: "ok" }],
							details: null,
							isError: false,
						},
					},
					"tr2",
				),
			),
		).toBe("text");
		// unredacted thinking
		expect(liveActivityPhase(assistantVm([{ type: "thinking", thinking: "hmm", signature: "s" }]))).toBe("thinking");
	});

	it("falls back to text when every block is done/redacted", () => {
		expect(
			liveActivityPhase(assistantVm([{ type: "thinking", thinking: "hmm", signature: "s", redacted: true }])),
		).toBe("text");
	});
});
