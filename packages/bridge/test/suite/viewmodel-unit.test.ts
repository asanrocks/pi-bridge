// ============================================================================
// ViewModel unit tests — computeViewModel: flatten + structure pipeline,
// turn collapsing (cross-entry merge), siblings, action summaries,
// move migration (migrateExpandKeys delegated to store tests).
// Pure tests — no mirror, no WebSocket, no transport.
// biome-ignore-all lint/complexity/useLiteralKeys: test fixtures use string-keyed entry names for readability
// ============================================================================

import { describe, expect, it } from "vitest";
import { agentMessageDirection } from "../../src/core/agent-contract.ts";
import type { Document } from "../../src/core/document/contract.ts";
import {
	assignGroupGitChanges,
	beautifyShellCommand,
	computeViewModel,
	kindForTool,
	kindHue,
	latestReplyTurnKey,
	makeActionHeader,
	makeActionSummary,
	newestLeafInSubtree,
	parseProviderError,
	scanShellPieces,
	segmentBlocks,
} from "../../src/viewmodel/index.ts";

// ---------------------------------------------------------------------------
// Helpers — build synthetic Documents
// ---------------------------------------------------------------------------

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

function makeEntry(
	id: string,
	parentId: string | null,
	ts: string,
	kind: string,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return { id, parentId, timestamp: ts, kind, ...extra };
}

function appendEntry(doc: Document, entry: Record<string, unknown>): Document {
	// Fixtures are authoritative unless they say otherwise: the bridge treats an
	// absent lifecycle as no longer valid, so assign the sealed form here.
	const ord = Object.keys(doc.entries).length;
	const next =
		entry.isSealed === false ? entry : { ...entry, isSealed: true, ord: (entry.ord as number | undefined) ?? ord };
	doc.entries[entry.id as string] = next as unknown as Document["entries"][string];
	doc.status.leafId = entry.id as string;
	return doc;
}

// ---------------------------------------------------------------------------
// computeViewModel — empty / basic
// ---------------------------------------------------------------------------

describe("computeViewModel", () => {
	it("returns empty turns list for empty document", () => {
		const doc = emptyDoc();
		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toEqual([]);
		expect(vm.leafEntryId).toBeNull();
	});

	it("projects user → model_change → assistant path as three turns", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(doc, makeEntry("e2", "e1", "2024-01-01T00:01:00Z", "model_change", { provider: "x", modelId: "m" }));
		appendEntry(
			doc,
			makeEntry("e3", "e2", "2024-01-01T00:02:00Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "Hello" }],
				model: "m1",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(3);
		expect(vm.turns[0].kind).toBe("user");
		expect(vm.turns[1].kind).toBe("system");
		if (vm.turns[1].kind === "system") expect(vm.turns[1].type).toBe("model_switch");
		expect(vm.turns[2].kind).toBe("assistant");
		expect(vm.leafEntryId).toBe("e3");
	});

	it("handles provisional entries on path", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		doc.entries["pending:message"] = {
			kind: "message",
			id: "pending:message",
			parentId: "e1",
			timestamp: "",
			role: "assistant",
			content: [{ type: "text", text: "" }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "pending:message";

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2);
		expect(vm.turns[0].kind).toBe("user");
		expect(vm.turns[1].kind).toBe("assistant");
		expect(vm.leafEntryId).toBe("pending:message");
	});

	it("user turns concatenate text content", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", {
				role: "user",
				content: [
					{ type: "text", text: "Hello" },
					{ type: "text", text: "World" },
				],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const u = vm.turns[0];
		expect(u.kind).toBe("user");
		if (u.kind === "user") expect(u.text).toBe("Hello\nWorld");
	});

	it("user turns carry the resolved label; non-user targets are ignored", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", {
				role: "user",
				content: [{ type: "text", text: "Hello" }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("e2", "e1", "2024-01-01T00:00:30Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "Hi" }],
			}),
		);
		// Label on the user message resolves onto the turn; the label on the
		// assistant reply (and the one that clears an unlabeled target) is
		// ignored — user messages are the only labeled surface.
		appendEntry(doc, makeEntry("l1", "e2", "2024-01-01T00:01:00Z", "label", { targetId: "e2", label: "reply-mark" }));
		appendEntry(doc, makeEntry("l2", "l1", "2024-01-01T00:02:00Z", "label", { targetId: "e1", label: "checkpoint" }));

		const vm = computeViewModel({ document: doc, models: [] });
		const u = vm.turns[0];
		expect(u.kind).toBe("user");
		if (u.kind === "user") {
			expect(u.label).toBe("checkpoint");
			const a = vm.turns[1];
			expect(a.kind).toBe("assistant");
			expect((a as { label?: string }).label).toBeUndefined();
		}
	});

	it("user turns extract image attachments and keep text separate", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", {
				role: "user",
				content: [
					{ type: "text", text: "What is this?" },
					{ type: "image", data: "aGk=", mimeType: "image/png" },
				],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const u = vm.turns[0];
		expect(u.kind).toBe("user");
		if (u.kind === "user") {
			expect(u.text).toBe("What is this?");
			expect(u.images).toEqual([{ type: "image", data: "aGk=", mimeType: "image/png" }]);
		}
	});

	it("image-only user turns render with empty text", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", {
				role: "user",
				content: [{ type: "image", data: "aGk=", mimeType: "image/jpeg" }],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const u = vm.turns[0];
		expect(u.kind).toBe("user");
		if (u.kind === "user") {
			expect(u.text).toBe("");
			expect(u.images).toHaveLength(1);
		}
	});

	it("assistant turns get blocks and model/usage", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("e1", null, "2024-01-01T00:01:00Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "Hello world" }],
				model: "claude-sonnet-4-5",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const a = vm.turns[0];
		expect(a.kind).toBe("assistant");
		if (a.kind === "assistant") {
			expect(a.blocks).toHaveLength(1);
			expect(a.blocks[0].blockType).toBe("text");
			expect(a.model).toBe("claude-sonnet-4-5");
			expect(a.usage).toBeDefined();
		}
	});
});

// ---------------------------------------------------------------------------
// Turn structure — consecutive assistant entries merge into one turn;
// text never splits a turn.
// ---------------------------------------------------------------------------

describe("turn separation by text", () => {
	it("merges a multi-response turn into one turn", () => {
		// The canonical multi-response shape: [think,text] [think,text] [tool]
		// entries under one user turn render as ONE assistant turn — text
		// does not split; segmentBlocks renders the interleaving in order.
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:01:00Z", "message", {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hmm" },
					{ type: "text", text: "first" },
				],
			}),
		);
		appendEntry(
			doc,
			makeEntry("a2", "a1", "2024-01-01T00:02:00Z", "message", {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hmm2" },
					{ type: "text", text: "second" },
				],
			}),
		);
		appendEntry(
			doc,
			makeEntry("a3", "a2", "2024-01-01T00:03:00Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a" } }],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2); // user + merged assistant turn
		const assistantTurn = vm.turns[1];
		expect(assistantTurn.kind).toBe("assistant");
		if (assistantTurn.kind === "assistant") {
			expect(assistantTurn.entryId).toBe("a1");
			expect(assistantTurn.turnKey).toBe("a1");
			expect(assistantTurn.blocks.map((b) => b.blockType)).toEqual(["thinking", "text", "thinking", "text", "tool"]);
		}
	});

	it("accumulated tools, a message, and its trailing tools merge into one turn", () => {
		// a1 is tool-only; a2 = [text, toolCall]: everything accumulates into
		// a single merged turn — a1's tool, the message, and a2's trailing tool
		// call render in block order within the turn.
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:01:00Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a" } }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("a2", "a1", "2024-01-01T00:02:00Z", "message", {
				role: "assistant",
				content: [
					{ type: "text", text: "Here's result" },
					{ type: "toolCall", id: "tc2", name: "bash", arguments: { command: "x" } },
				],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2); // user + one merged turn turn
		const assistantTurn = vm.turns[1];
		expect(assistantTurn.kind).toBe("assistant");
		if (assistantTurn.kind === "assistant") {
			expect(assistantTurn.turnKey).toBe("a1");
			expect(assistantTurn.entryId).toBe("a1");
			expect(assistantTurn.blocks.map((b) => b.blockType)).toEqual(["tool", "text", "tool"]);
		}
	});

	it("[think, text, toolCall] stays one turn; segmentBlocks renders the interleaving", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:10Z", "message", {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hmm" },
					{ type: "text", text: "msg" },
					{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "x" } },
				],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2); // user + one merged turn
		const assistantTurn = vm.turns[1];
		if (assistantTurn.kind === "assistant") {
			expect(assistantTurn.turnKey).toBe("a1");
			expect(assistantTurn.entryId).toBe("a1");
			expect(assistantTurn.blocks.map((b) => b.blockType)).toEqual(["thinking", "text", "tool"]);
		}
	});

	it("aborted entry carries stopReason/errorMessage once, on the turn turn", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:10Z", "message", {
				role: "assistant",
				content: [
					{ type: "text", text: "partial" },
					{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "x" } },
				],
				stopReason: "aborted",
				errorMessage: "Operation aborted",
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2); // user + one merged turn
		const assistantTurn = vm.turns[1];
		if (assistantTurn.kind === "assistant") {
			// The turn's last ref is the entry's last block → the anomaly
			// fields attach exactly once.
			expect(assistantTurn.stopReason).toBe("aborted");
			expect(assistantTurn.errorMessage).toBe("Operation aborted");
		}
	});

	it("empty-content error entry produces a turn carrying the error message", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:10Z", "message", {
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage:
					'400: {"code":"InvalidParameter","message":"max_tokens exceeds limit","param":"max_tokens","type":"BadRequest"}',
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2);
		const turn = vm.turns[1];
		if (turn.kind === "assistant") {
			expect(turn.stopReason).toBe("error");
			expect(turn.errorMessage).toBe(
				'400: {"code":"InvalidParameter","message":"max_tokens exceeds limit","param":"max_tokens","type":"BadRequest"}',
			);
			// Structured parse of the "<status>: {json}" error.
			expect(turn.parsedError).toEqual({
				status: 400,
				message: "max_tokens exceeds limit",
				attrs: { code: "InvalidParameter", param: "max_tokens", type: "BadRequest" },
			});
		}
	});

	describe("parseProviderError", () => {
		it("parses '<status>: {json}' into status/message/attrs", () => {
			const parsed = parseProviderError(
				'400: {"code":"InvalidParameter","message":"The parameter `max_tokens` specified in the request are not valid","param":"max_tokens","type":"BadRequest"}',
			);
			expect(parsed.status).toBe(400);
			expect(parsed.message).toBe("The parameter `max_tokens` specified in the request are not valid");
			expect(parsed.attrs).toEqual({
				code: "InvalidParameter",
				param: "max_tokens",
				type: "BadRequest",
			});
		});

		it("parses the provider-prefixed '<prefix> (<status>): {json}' shape", () => {
			const parsed = parseProviderError('DeepSeek (429): {"error":{"message":"rate limited","type":"rate_limit"}}');
			expect(parsed.status).toBe(429);
			expect(parsed.message).toBe("rate limited");
			expect(parsed.attrs).toEqual({ type: "rate_limit" });
		});

		it("falls back to the raw string for a plain message", () => {
			const raw = "Connection reset by peer";
			expect(parseProviderError(raw)).toEqual({ message: raw, attrs: {} });
		});

		it("falls back when the JSON is truncated", () => {
			const raw = '400: {"code":"InvalidParameter","message":"trunc'; // cut off mid-JSON
			expect(parseProviderError(raw)).toEqual({ message: raw, attrs: {} });
		});

		it("handles braces inside JSON string values", () => {
			const parsed = parseProviderError('400: {"message":"expected { count","param":"x"}');
			expect(parsed.status).toBe(400);
			expect(parsed.message).toBe("expected { count");
			expect(parsed.attrs).toEqual({ param: "x" });
		});

		it("ignores trailing non-JSON lines after the object", () => {
			const parsed = parseProviderError('400: {"message":"boom","code":"E"}\nextra provider metadata');
			expect(parsed.status).toBe(400);
			expect(parsed.message).toBe("boom");
			expect(parsed.attrs).toEqual({ code: "E" });
		});

		it("falls back when the JSON lacks a message field", () => {
			const raw = '400: {"code":"NoMessage"}';
			expect(parseProviderError(raw)).toEqual({ message: raw, attrs: {} });
		});
	});
});

// ---------------------------------------------------------------------------
// Cross-entry merge (textless entries)
// ---------------------------------------------------------------------------

describe("cross-entry merge", () => {
	it("merges consecutive textless assistant messages into one AssistantTurn", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:01:00Z", "message", {
				role: "assistant",
				content: [{ type: "thinking", thinking: "hmm" }],
				model: "m1",
			}),
		);
		appendEntry(
			doc,
			makeEntry("a2", "a1", "2024-01-01T00:02:00Z", "message", {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc1", name: "read", arguments: '{"path":"a"}' },
					{ type: "toolCall", id: "tc2", name: "bash", arguments: '{"command":"ls"}' },
				],
				model: "m2",
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2); // user + merged assistant
		const a = vm.turns[1];
		expect(a.kind).toBe("assistant");
		if (a.kind === "assistant") {
			expect(a.blocks).toHaveLength(3);
			expect(a.blocks[0].blockType).toBe("thinking");
			expect(a.blocks[1].blockType).toBe("tool");
			expect(a.blocks[2].blockType).toBe("tool");
			expect(a.model).toBe("m2"); // last entry's model
			expect(a.entryId).toBe("a1"); // first entry id
		}
	});

	// Text-bearing entries merge like textless ones unless an action block
	// follows the text in the same entry — see the dedicated describe block
	// above.

	it("keeps the last sealed timestamp while a later entry streams", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:01:00Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "first" }],
			}),
		);
		doc.entries["pending:a2"] = {
			kind: "message",
			id: "pending:a2",
			parentId: "a1",
			timestamp: "",
			role: "assistant",
			content: [{ type: "text", text: "" }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "pending:a2";

		const vm = computeViewModel({ document: doc, models: [] });
		// user + one merged turn turn (both entries text-final → merged)
		expect(vm.turns).toHaveLength(2);
		const a = vm.turns[1];
		expect(a.kind).toBe("assistant");
		if (a.kind === "assistant") {
			// Display timestamp stays on the last SEALED entry (a1) while the
			// provisional a2 streams — no flicker.
			expect(a.timestamp).toBe("2024-01-01T00:01:00Z");
		}
	});

	// (Text-bearing entries merge into the turn unless an action block
	// follows the text in the same entry — see "turn separation by text".)
	it("tool_result between textless assistant entries does not break the merge", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:01:00Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: '{"path":"a"}' }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("tr1", "a1", "2024-01-01T00:02:00Z", "tool_result", {
				toolCallId: "tc1",
				toolName: "read",
				content: [],
				details: null,
				isError: false,
			}),
		);
		appendEntry(
			doc,
			makeEntry("a2", "tr1", "2024-01-01T00:03:00Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc2", name: "bash", arguments: '{"command":"x"}' }],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		// user + merged assistant (no separate tool_result turn)
		expect(vm.turns).toHaveLength(2);
		const a = vm.turns[1];
		expect(a.kind).toBe("assistant");
		if (a.kind === "assistant") expect(a.blocks).toHaveLength(2);
	});

	it("user message breaks the assistant turn", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:01:00Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("u2", "a1", "2024-01-01T00:02:00Z", "message", {
				role: "user",
				content: [{ type: "text", text: "again" }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("a2", "u2", "2024-01-01T00:03:00Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(4);
		expect(vm.turns[0].kind).toBe("user");
		expect(vm.turns[1].kind).toBe("assistant");
		expect(vm.turns[2].kind).toBe("user");
		expect(vm.turns[3].kind).toBe("assistant");
	});
});

// ---------------------------------------------------------------------------
// System turns
// ---------------------------------------------------------------------------

describe("system turns", () => {
	it("compaction entries produce SystemTurn with summary", () => {
		const doc = emptyDoc();
		const usage = {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		};
		appendEntry(
			doc,
			makeEntry("c1", null, "2024-01-01T00:00:00Z", "compaction", {
				summary: "Compacted context",
				tokensBefore: 120_000,
				usage,
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(1);
		const st = vm.turns[0];
		expect(st.kind).toBe("system");
		if (st.kind === "system") {
			expect(st.type).toBe("compaction");
			expect(st.summary).toBe("Compacted context");
			// The folded card names the boundary's size, its cost, and when it ran.
			expect(st.tokensBefore).toBe(120_000);
			expect(st.usage).toEqual(usage);
			expect(st.timestamp).toBe("2024-01-01T00:00:00Z");
		}
	});

	it("model_change entries produce SystemTurn with switchTo", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("m1", null, "2024-01-01T00:00:00Z", "model_change", { provider: "faux", modelId: "gpt-7" }),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const st = vm.turns[0];
		expect(st.kind).toBe("system");
		if (st.kind === "system") {
			expect(st.type).toBe("model_switch");
			expect(st.switchTo).toEqual({ provider: "faux", modelId: "gpt-7", thinkingLevel: undefined });
		}
	});

	it("merges consecutive model/thinking changes into one turn with the final state", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("t1", null, "2024-01-01T00:00:00Z", "thinking_level_change", { thinkingLevel: "low" }),
		);
		appendEntry(
			doc,
			makeEntry("m1", "t1", "2024-01-01T00:01:00Z", "model_change", {
				provider: "deepseek",
				modelId: "deepseek-v4-pro",
			}),
		);
		appendEntry(
			doc,
			makeEntry("t2", "m1", "2024-01-01T00:02:00Z", "thinking_level_change", { thinkingLevel: "high" }),
		);
		appendEntry(
			doc,
			makeEntry("m2", "t2", "2024-01-01T00:03:00Z", "model_change", {
				provider: "deepseek",
				modelId: "deepseek-v4-flash",
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(1);
		const st = vm.turns[0];
		expect(st.kind).toBe("system");
		if (st.kind === "system") {
			expect(st.type).toBe("model_switch");
			// Last model_change and last thinking_level_change win; the
			// leading "low" is the pre-switch state and is dropped.
			expect(st.switchTo).toEqual({ provider: "deepseek", modelId: "deepseek-v4-flash", thinkingLevel: "high" });
		}
	});

	it("a thinking-only turn produces a switch turn without a model", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("t1", null, "2024-01-01T00:00:00Z", "thinking_level_change", { thinkingLevel: "low" }),
		);
		appendEntry(
			doc,
			makeEntry("t2", "t1", "2024-01-01T00:01:00Z", "thinking_level_change", { thinkingLevel: "high" }),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(1);
		const st = vm.turns[0];
		expect(st.kind).toBe("system");
		if (st.kind === "system") {
			expect(st.type).toBe("model_switch");
			expect(st.switchTo).toEqual({ provider: "", modelId: "", thinkingLevel: "high" });
		}
	});

	it("a model switch without a thinking change omits the level", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("m1", null, "2024-01-01T00:00:00Z", "model_change", {
				provider: "deepseek",
				modelId: "deepseek-v4-flash",
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const st = vm.turns[0];
		expect(st.kind).toBe("system");
		if (st.kind === "system") {
			expect(st.switchTo).toEqual({ provider: "deepseek", modelId: "deepseek-v4-flash", thinkingLevel: undefined });
		}
	});

	it("model/thinking changes before and after a user message stay separate", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("m1", null, "2024-01-01T00:00:00Z", "model_change", {
				provider: "deepseek",
				modelId: "deepseek-v4-pro",
			}),
		);
		appendEntry(doc, makeEntry("u1", "m1", "2024-01-01T00:01:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("m2", "u1", "2024-01-01T00:02:00Z", "model_change", {
				provider: "deepseek",
				modelId: "deepseek-v4-flash",
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(3);
		const kinds = vm.turns.map((t) => (t.kind === "system" ? t.type : t.kind));
		expect(kinds).toEqual(["model_switch", "user", "model_switch"]);
	});
});

// ---------------------------------------------------------------------------
// Agent mail: direction decides the surface, and arrival order is preserved
// ---------------------------------------------------------------------------

describe("agent mail", () => {
	/** One spawn call plus the answers its child sent back. The spawner's own
	 * path is `/root`, so the child's canonical path is `/root/<task>`. */
	function docWithAnswer(
		taskName: string,
		argumentsValue: unknown,
		texts: string[],
		outcomes: Array<"completed" | "errored" | undefined> = [],
	): Document {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:01Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "spawn_agent", arguments: argumentsValue }],
			}),
		);
		let parent = "a1";
		texts.forEach((text, index) => {
			const id = `m${index}`;
			appendEntry(
				doc,
				makeEntry(id, parent, `2024-01-01T00:0${index + 2}:00Z`, "custom_message", {
					customType: "multi_agent.inter_agent_message",
					content: [{ type: "text", text }],
					display: true,
					details: {
						bridge: "agent_message",
						kind: "final_answer",
						sender: `/root/${taskName}`,
						recipient: "/root",
						submissionId: `sub-${index}`,
						...(outcomes[index] === undefined ? {} : { outcome: outcomes[index] }),
					},
				}),
			);
			parent = id;
		});
		return doc;
	}

	function parentMailDoc(sender: string, kind: "message" | "new_task", body: string): Document {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("p1", null, "2024-01-01T00:01:00Z", "custom_message", {
				customType: "multi_agent.inter_agent_message",
				content: [
					{ type: "text", text: `Message Type: X\nTask name: /root/worker\nSender: ${sender}\nPayload:\n${body}` },
				],
				display: true,
				details: {
					bridge: "agent_message",
					kind,
					sender,
					recipient: "/root/worker",
					submissionId: "sub-parent",
				},
			}),
		);
		return doc;
	}

	it("classifies direction by canonical paths", () => {
		expect(agentMessageDirection({ sender: "/root", recipient: "/root/worker" })).toBe("from_parent");
		expect(agentMessageDirection({ sender: "/root/a", recipient: "/root/a/b" })).toBe("from_parent");
		expect(agentMessageDirection({ sender: "/root/worker", recipient: "/root" })).toBe("from_subagent");
		expect(agentMessageDirection({ sender: "/root/a", recipient: "/root/b" })).toBe("from_subagent");
		expect(agentMessageDirection({ sender: "/root/worker" })).toBe("from_subagent");
	});

	it("keeps a final answer chronological in the action list, never folded into the spawn card", () => {
		const doc = docWithAnswer("scout", { task_name: "scout", message: "look" }, ["found it"]);
		appendEntry(
			doc,
			makeEntry("a2", "m0", "2024-01-01T00:04:00Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc2", name: "wait_agent", arguments: {} }],
			}),
		);
		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns.some((turn) => turn.kind === "system" && turn.type === "agent_message")).toBe(false);
		const assistantTurns = vm.turns.filter((turn) => turn.kind === "assistant");
		expect(assistantTurns).toHaveLength(1);
		const assistant = assistantTurns[0];
		if (assistant?.kind !== "assistant") throw new Error("assistant turn not found");
		const spawn = assistant.blocks.find((block) => block.blockType === "tool");
		if (spawn?.blockType !== "tool") throw new Error("spawn action not found");
		expect("agentReplies" in spawn).toBe(false);
		const agent = assistant.blocks.find((block) => block.blockType === "agent");
		if (agent?.blockType !== "agent") throw new Error("agent block not found");
		expect(agent.sender).toBe("/root/scout");
		expect(agent.body).toBe("found it");
		// The answer sits between the spawn and the wait in arrival order, in the
		// same action list and group as the calls around it.
		const seen = assistant.blocks.map((block) =>
			block.blockType === "tool" ? block.toolName : block.blockType === "agent" ? "agent" : block.blockType,
		);
		expect(seen.slice(0, 3)).toEqual(["spawn_agent", "agent", "wait_agent"]);
		const groups = segmentBlocks(assistant.blocks).filter((segment) => segment.kind === "group");
		expect(groups).toHaveLength(1);
	});

	it("carries the settlement outcome onto the chronological answer", () => {
		const doc = docWithAnswer("scout", { task_name: "scout" }, ["boom"], ["errored"]);
		const vm = computeViewModel({ document: doc, models: [] });
		const assistant = vm.turns.find((turn) => turn.kind === "assistant");
		if (assistant?.kind !== "assistant") throw new Error("assistant turn not found");
		const agent = assistant.blocks.find((block) => block.blockType === "agent");
		if (agent?.blockType !== "agent") throw new Error("agent block not found");
		expect(agent.outcome).toBe("errored");
	});

	it("keeps later answers in arrival order", () => {
		const doc = docWithAnswer("scout", { task_name: "scout" }, ["first", "second"]);
		const vm = computeViewModel({ document: doc, models: [] });
		const assistant = vm.turns.find((turn) => turn.kind === "assistant");
		if (assistant?.kind !== "assistant") throw new Error("assistant turn not found");
		const agents = assistant.blocks.filter((block) => block.blockType === "agent");
		expect(agents.map((block) => (block.blockType === "agent" ? block.body : ""))).toEqual(["first", "second"]);
	});

	it("renders parent mail as its own user-like turn at its arrival position", () => {
		const doc = parentMailDoc("/root", "new_task", "do the work");
		appendEntry(
			doc,
			makeEntry("a1", "p1", "2024-01-01T00:02:00Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "working" }],
			}),
		);
		// A message steered into the running turn splits the assistant turn at its
		// arrival position instead of disappearing into a card.
		appendEntry(
			doc,
			makeEntry("p2", "a1", "2024-01-01T00:03:00Z", "custom_message", {
				customType: "multi_agent.inter_agent_message",
				content: [
					{ type: "text", text: "Message Type: MESSAGE\nTask name: /root/worker\nSender: /root\nPayload:\nmore" },
				],
				display: true,
				details: {
					bridge: "agent_message",
					kind: "message",
					sender: "/root",
					recipient: "/root/worker",
					submissionId: "sub-parent-2",
				},
			}),
		);
		appendEntry(
			doc,
			makeEntry("a2", "p2", "2024-01-01T00:04:00Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "done" }],
			}),
		);
		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns.map((turn) => turn.kind)).toEqual(["agentMail", "assistant", "agentMail", "assistant"]);
		const first = vm.turns[0];
		if (first?.kind !== "agentMail") throw new Error("agent mail turn not found");
		expect(first.sender).toBe("/root");
		expect(first.mailKind).toBe("new_task");
		expect(first.body).toBe("do the work");
	});

	it("shows the payload, not the envelope's transport header", () => {
		const envelope = "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/scout\nPayload:\nfound the bug";
		const doc = docWithAnswer("scout", { task_name: "scout", message: "look" }, [envelope]);
		const vm = computeViewModel({ document: doc, models: [] });
		const assistant = vm.turns.find((turn) => turn.kind === "assistant");
		if (assistant?.kind !== "assistant") throw new Error("assistant turn not found");
		const agent = assistant.blocks.find((block) => block.blockType === "agent");
		if (agent?.blockType !== "agent") throw new Error("agent block not found");
		expect(agent.body).toBe("found the bug");
		// A multi-line payload is whole, and a payload containing a header-shaped
		// line is not cut twice: only the first separator counts.
		const multi =
			"Message Type: MESSAGE\nTask name: /root\nSender: /root/scout\nPayload:\nfirst\nSender: not a header";
		const second = docWithAnswer("scout", null, [multi]);
		const vm2 = computeViewModel({ document: second, models: [] });
		const list = vm2.turns.find((turn) => turn.kind === "assistant");
		if (list?.kind !== "assistant") throw new Error("assistant turn not found");
		const block = list.blocks[list.blocks.length - 1];
		if (block?.blockType !== "agent") throw new Error("agent block not found");
		expect(block.body).toBe("first\nSender: not a header");
	});

	it("keeps an answer from an agent this Session did not spawn in the action list", () => {
		const doc = docWithAnswer("stranger", { task_name: "scout" }, ["found it"]);
		const vm = computeViewModel({ document: doc, models: [] });
		const assistant = vm.turns.find((turn) => turn.kind === "assistant");
		if (assistant?.kind !== "assistant") throw new Error("assistant turn not found");
		const agent = assistant.blocks.find((block) => block.blockType === "agent");
		if (agent?.blockType !== "agent") throw new Error("agent block not found");
		expect(agent.sender).toBe("/root/stranger");
	});
});

// ---------------------------------------------------------------------------
// Collaboration hue
// ---------------------------------------------------------------------------

describe("collaboration hue", () => {
	it("routes the agent-control calls and their mail to one purple hue", () => {
		for (const name of [
			"spawn_agent",
			"send_message",
			"followup_task",
			"wait_agent",
			"interrupt_agent",
			"list_agents",
		]) {
			expect(kindHue(kindForTool(name))).toBe("agent");
		}
		// An ordinary tool keeps its own hue: the exchange hue is not a fallback.
		expect(kindHue(kindForTool("read"))).toBe("read");
		expect(kindHue(kindForTool("bash"))).toBe("bash");
	});
});

// ---------------------------------------------------------------------------
// Tool result join + status
// ---------------------------------------------------------------------------

describe("tool result join", () => {
	it("folds tool_result into the matching ToolActionVM result", () => {
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "2024-01-01T00:01:00Z",
			isSealed: true,
			ord: 0,
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "read", arguments: '{"path":"a"}' }],
		} as unknown as Document["entries"][string];
		doc.entries["tr1"] = {
			kind: "tool_result",
			id: "tr1",
			parentId: "a1",
			timestamp: "2024-01-01T00:02:00Z",
			isSealed: true,
			ord: 1,
			toolCallId: "tc1",
			toolName: "read",
			content: [{ type: "text", text: "file contents" }],
			details: null,
			isError: false,
			durationMs: 1234,
		} as unknown as Document["entries"][string];
		doc.status.leafId = "tr1";

		const vm = computeViewModel({ document: doc, models: [] });
		const a = vm.turns[0];
		expect(a.kind).toBe("assistant");
		if (a.kind === "assistant") {
			const h = a.blocks[0];
			expect(h.blockType).toBe("tool");
			if (h.blockType === "tool") {
				expect(h.result).not.toBeNull();
				expect(h.result!.entryId).toBe("tr1");
				expect(h.result!.durationMs).toBe(1234);
				expect(h.status).toBe("done");
			}
		}
	});

	it("tool error status propagates", () => {
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "2024-01-01T00:01:00Z",
			isSealed: true,
			ord: 0,
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: '{"command":"fail"}' }],
		} as unknown as Document["entries"][string];
		doc.entries["tr1"] = {
			kind: "tool_result",
			id: "tr1",
			parentId: "a1",
			timestamp: "2024-01-01T00:02:00Z",
			isSealed: true,
			ord: 1,
			toolCallId: "tc1",
			toolName: "bash",
			content: [],
			details: null,
			isError: true,
		} as unknown as Document["entries"][string];
		doc.status.leafId = "tr1";

		const vm = computeViewModel({ document: doc, models: [] });
		const a = vm.turns[0];
		if (a.kind === "assistant" && a.blocks[0].blockType === "tool") {
			expect(a.blocks[0].status).toBe("error");
		}
	});

	it("tool with arguments but no result shows running", () => {
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "read", arguments: '{"path":"a"}' }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "a1";

		const vm = computeViewModel({ document: doc, models: [] });
		const a = vm.turns[0];
		if (a.kind === "assistant" && a.blocks[0].blockType === "tool") {
			expect(a.blocks[0].status).toBe("running");
		}
	});

	it("tool without arguments shows pending", () => {
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "read", arguments: null }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "a1";

		const vm = computeViewModel({ document: doc, models: [] });
		const a = vm.turns[0];
		if (a.kind === "assistant" && a.blocks[0].blockType === "tool") {
			expect(a.blocks[0].status).toBe("pending");
		}
	});

	it("tool with an unsealed result entry (tool_execution_start) shows running", () => {
		// The result entry's live form is created at tool_execution_start under
		// the id pi reserved for it, and stays unsealed until its persisted form
		// arrives. Execution state follows the seal, not the id's spelling.
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: '{"command":"sleep 5"}' }],
		} as unknown as Document["entries"][string];
		doc.entries["r1"] = {
			kind: "tool_result",
			id: "r1",
			parentId: "a1",
			timestamp: "",
			isSealed: false,
			toolCallId: "tc1",
			toolName: "bash",
			content: [{ type: "text", text: "" }],
			details: null,
			isError: false,
		} as unknown as Document["entries"][string];
		doc.status.leafId = "r1";

		const vm = computeViewModel({ document: doc, models: [] });
		const a = vm.turns[0];
		if (a.kind === "assistant" && a.blocks[0].blockType === "tool") {
			expect(a.blocks[0].status).toBe("running");
			expect(a.blocks[0].result?.entryId).toBe("r1");
		}
	});
});

// ---------------------------------------------------------------------------
// Heading summaries
// ---------------------------------------------------------------------------

describe("tool action summaries", () => {
	function docWithTool(args: Record<string, unknown> | null): Document {
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "2024-01-01T00:01:00Z",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "read", arguments: args }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "a1";
		return doc;
	}

	function summary(args: Record<string, unknown> | null): string {
		const vm = computeViewModel({ document: docWithTool(args), models: [] });
		const h = vm.turns[0];
		if (h.kind === "assistant" && h.blocks[0].blockType === "tool") return h.blocks[0].summary;
		return "";
	}

	it("read shows path", () => {
		expect(summary({ path: "src/main.ts" })).toBe("read: src/main.ts");
	});

	it("edit shows path", () => {
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "edit", arguments: { filePath: "src/foo.ts" } }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "a1";
		const vm = computeViewModel({ document: doc, models: [] });
		const h = vm.turns[0];
		if (h.kind === "assistant" && h.blocks[0].blockType === "tool") {
			expect(h.blocks[0].summary).toBe("edit: src/foo.ts");
		}
	});

	it("bash shows command", () => {
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "npm test" } }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "a1";
		const vm = computeViewModel({ document: doc, models: [] });
		const h = vm.turns[0];
		if (h.kind === "assistant" && h.blocks[0].blockType === "tool") {
			expect(h.blocks[0].summary).toBe("bash: npm test");
		}
	});
});

// ---------------------------------------------------------------------------

describe("user bash turns", () => {
	function docWithBash(): Document {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", {
				role: "user",
				content: [{ type: "text", text: "hi" }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("b1", "u1", "2024-01-01T00:01:00Z", "bash_execution", {
				command: "npm test",
				output: "ok",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				fullOutputPath: null,
				excludeFromContext: false,
			}),
		);
		appendEntry(
			doc,
			makeEntry("u2", "b1", "2024-01-01T00:02:00Z", "message", {
				role: "user",
				content: [{ type: "text", text: "and now?" }],
			}),
		);
		return doc;
	}

	it("bash_execution becomes its own turn between user turns", () => {
		const vm = computeViewModel({ document: docWithBash(), models: [] });
		expect(vm.turns.map((t) => t.kind)).toEqual(["user", "userBash", "user"]);
		const bashTurn = vm.turns[1];
		if (bashTurn.kind !== "userBash") throw new Error("unreachable");
		expect(bashTurn.entryId).toBe("b1");
		expect(bashTurn.command).toBe("npm test");
		expect(bashTurn.output).toBe("ok");
		expect(bashTurn.exitCode).toBe(0);
		expect(bashTurn.excludeFromContext).toBe(false);
	});

	it("failed turn carries exit code and context exclusion", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("b1", null, "2024-01-01T00:00:00Z", "bash_execution", {
				command: "false",
				output: "",
				exitCode: 1,
				cancelled: true,
				truncated: true,
				fullOutputPath: "/tmp/pi-bash1.log",
				excludeFromContext: true,
			}),
		);
		const vm = computeViewModel({ document: doc, models: [] });
		const t = vm.turns[0];
		if (t.kind !== "userBash") throw new Error("unreachable");
		expect(t.exitCode).toBe(1);
		expect(t.cancelled).toBe(true);
		expect(t.truncated).toBe(true);
		expect(t.fullOutputPath).toBe("/tmp/pi-bash1.log");
		expect(t.excludeFromContext).toBe(true);
	});
});

describe("read compact classifications — makeActionSummary", () => {
	it("SKILL.md summarizes as the skill folder", () => {
		expect(makeActionSummary("read", { path: "/home/x/.pi/skills/git-helper/SKILL.md" }, "/repo")).toBe(
			"[skill] git-helper",
		);
		expect(makeActionSummary("read", { path: "skills/foo/SKILL.md" }, "/repo")).toBe("[skill] foo");
	});

	it("skill summary keeps the line range", () => {
		expect(makeActionSummary("read", { path: "skills/foo/SKILL.md", offset: 1, limit: 80 }, "/repo")).toBe(
			"[skill] foo L1-80",
		);
	});

	it("agent resource files summarize as read resource", () => {
		expect(makeActionSummary("read", { path: "AGENTS.md" }, "/repo")).toBe("read resource AGENTS.md");
		expect(makeActionSummary("read", { path: "sub/dir/AGENTS.md" }, "/repo")).toBe("read resource sub/dir/AGENTS.md");
		expect(makeActionSummary("read", { path: "CLAUDE.MD" }, "/repo")).toBe("read resource CLAUDE.MD");
	});

	it("resource outside cwd stays absolute", () => {
		expect(makeActionSummary("read", { path: "/etc/AGENTS.md" }, "/repo")).toBe("read resource /etc/AGENTS.md");
	});

	it("ordinary reads keep the basename summary", () => {
		expect(makeActionSummary("read", { path: "src/main.ts" }, "/repo")).toBe("read: main.ts");
		expect(makeActionSummary("read", { path: "SKILL.md.txt" }, "/repo")).toBe("read: SKILL.md.txt");
	});

	it("no cwd falls back to the basename summary (cannot resolve)", () => {
		expect(makeActionSummary("read", { path: "AGENTS.md" })).toBe("read: AGENTS.md");
	});
});

describe("agent control summaries — makeActionSummary", () => {
	// The card body for these tools is the tool's own JSON result, so the row
	// summary is the readable half: what was done, and to whom.
	it("a spawn names its task name", () => {
		expect(makeActionSummary("spawn_agent", { task_name: "scout", message: "look" })).toBe("spawn: scout");
	});

	it("message tools name their target as a reader reads it, not as an address", () => {
		expect(makeActionSummary("send_message", { target: "/root/lead", message: "x" })).toBe("send_message: lead");
		expect(makeActionSummary("send_message", { target: "/root/a/b", message: "x" })).toBe("send_message: a / b");
		expect(makeActionSummary("followup_task", { target: "lead", message: "x" })).toBe("followup_task: lead");
		expect(makeActionSummary("interrupt_agent", { target: "lead" })).toBe("interrupt_agent: lead");
	});

	it("wait and list name only what was asked", () => {
		// The default timeout lives in the host; the projection never guesses it.
		expect(makeActionSummary("wait_agent", {})).toBe("wait_agent");
		expect(makeActionSummary("wait_agent", { timeout_ms: 120_000 })).toBe("wait_agent: 120s");
		expect(makeActionSummary("list_agents", {})).toBe("list_agents");
		expect(makeActionSummary("list_agents", { path_prefix: "/root/lead" })).toBe("list_agents: lead");
	});
});

describe("tool action header — makeActionHeader", () => {
	// Pure function tests (no document): the header is the full-form
	// counterpart of the abbreviated tinted row summary — cwd-relative full paths
	// with the read line range, the whole bash command.
	it("read shows the full path with line range", () => {
		expect(makeActionHeader("read", { path: "src/main.ts", offset: 12, limit: 80 }, "/repo")).toBe(
			"src/main.ts:12-91",
		);
		expect(makeActionHeader("read", { path: "/repo/src/main.ts", offset: 5 }, "/repo")).toBe("src/main.ts:5");
		expect(makeActionHeader("read", { path: "src/main.ts" })).toBe("src/main.ts");
	});

	it("read honors the filePath alias", () => {
		expect(makeActionHeader("read", { filePath: "src/main.ts" })).toBe("src/main.ts");
	});

	it("paths outside cwd stay absolute", () => {
		expect(makeActionHeader("read", { path: "/etc/hosts" }, "/repo")).toBe("/etc/hosts");
	});

	it("edit and write show the full path", () => {
		expect(makeActionHeader("edit", { path: "packages/bridge/src/cli.ts" }, "/repo")).toBe(
			"packages/bridge/src/cli.ts",
		);
		expect(makeActionHeader("write", { filePath: "packages/bridge/src/cli.ts" }, "/repo")).toBe(
			"packages/bridge/src/cli.ts",
		);
	});

	it("bash shows the whole command, multi-line preserved", () => {
		expect(makeActionHeader("bash", { command: "npm test" })).toBe("npm test");
		expect(makeActionHeader("bash", { command: "cd /tmp\nls -la" })).toBe("cd /tmp\nls -la");
	});

	it("grep header shows pattern, path, glob, limit", () => {
		expect(makeActionHeader("grep", { pattern: "TODO" }, "/repo")).toBe("/TODO/ in .");
		expect(makeActionHeader("grep", { pattern: "TODO", path: "src" }, "/repo")).toBe("/TODO/ in src");
		expect(makeActionHeader("grep", { pattern: "TODO", path: "/repo/src", glob: "*.ts", limit: 50 }, "/repo")).toBe(
			"/TODO/ in src (*.ts) limit 50",
		);
		expect(makeActionHeader("grep", { query: "alt" })).toBe("/alt/ in .");
	});

	it("find header shows pattern, path, limit", () => {
		expect(makeActionHeader("find", { pattern: "*.ts" }, "/repo")).toBe("*.ts in .");
		expect(makeActionHeader("find", { pattern: "*.ts", path: "src", limit: 10 }, "/repo")).toBe(
			"*.ts in src limit 10",
		);
	});

	it("ls header shows path and limit", () => {
		expect(makeActionHeader("ls", {}, "/repo")).toBe("ls .");
		expect(makeActionHeader("ls", { path: "src/web", limit: 100 }, "/repo")).toBe("ls src/web limit 100");
	});

	it("unknown tools fall back to the first string argument, uncapped", () => {
		const long = "x".repeat(200);
		expect(makeActionHeader("todoSearch", { pattern: long })).toBe(long);
	});

	it("returns null while the identifier argument has not streamed", () => {
		expect(makeActionHeader("read", null)).toBeNull();
		expect(makeActionHeader("read", {})).toBeNull();
		expect(makeActionHeader("bash", { command: "" })).toBeNull();
		expect(makeActionHeader("read", { path: "" })).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// segmentBlocks — renderer-owned grouping helper
// ---------------------------------------------------------------------------

describe("segmentBlocks", () => {
	it("splits flat blocks into text + groups of actions", () => {
		const blocks = [
			{ blockType: "text" as const, entryId: "e1", blockIndex: 0, text: "Hi", isProvisional: false },
			{
				blockType: "thinking" as const,
				entryId: "e1",
				blockIndex: 1,
				thinking: "hmm",
				isProvisional: false,
				redacted: false,
			},
			{
				blockType: "tool" as const,
				entryId: "e1",
				blockIndex: 2,
				toolName: "read",
				toolCallId: "tc1",
				arguments: null,
				result: null,
				summary: "read: a",
				status: "done" as const,
			},
			{ blockType: "text" as const, entryId: "e1", blockIndex: 3, text: "Done", isProvisional: false },
		];

		const segs = segmentBlocks(blocks);
		expect(segs).toHaveLength(3);
		expect(segs[0].kind).toBe("text");
		expect(segs[1].kind).toBe("group");
		if (segs[1].kind === "group") {
			expect(segs[1].actions).toHaveLength(2);
			expect(segs[1].key).toBe("e1:1");
		}
		expect(segs[2].kind).toBe("text");
	});

	it("merges consecutive actions into one group with correct key", () => {
		const blocks = [
			{
				blockType: "thinking" as const,
				entryId: "e1",
				blockIndex: 0,
				thinking: null,
				isProvisional: false,
				redacted: false,
			},
			{
				blockType: "tool" as const,
				entryId: "e1",
				blockIndex: 1,
				toolName: "read",
				toolCallId: "tc1",
				arguments: null,
				result: null,
				summary: "read: a",
				status: "pending" as const,
			},
			{
				blockType: "tool" as const,
				entryId: "e2",
				blockIndex: 0,
				toolName: "bash",
				toolCallId: "tc2",
				arguments: null,
				result: null,
				summary: "bash: x",
				status: "pending" as const,
			},
		];

		const segs = segmentBlocks(blocks);
		expect(segs).toHaveLength(1);
		expect(segs[0].kind).toBe("group");
		if (segs[0].kind === "group") {
			expect(segs[0].actions).toHaveLength(3);
			expect(segs[0].key).toBe("e1:0");
		}
	});

	// The renderer carries its previous result into the next call (a per-turn
	// ref): unchanged groups must keep their identity, or every memoized group
	// view re-renders on every streaming delta.
	it("reuses unchanged segments and action lists when given the previous result", () => {
		const text = { blockType: "text" as const, entryId: "e1", blockIndex: 0, text: "Hi", isProvisional: false };
		const think = {
			blockType: "thinking" as const,
			entryId: "e1",
			blockIndex: 1,
			thinking: "hmm",
			isProvisional: false,
			redacted: false,
		};
		const tool = {
			blockType: "tool" as const,
			entryId: "e1",
			blockIndex: 2,
			toolName: "read",
			toolCallId: "tc1",
			arguments: null,
			result: null,
			summary: "read: a",
			status: "pending" as const,
		};
		const first = segmentBlocks([text, think]);

		// Same blocks, extended at the tail (a streaming append): the text
		// segment and the group survive by identity, the group's action array too.
		const second = segmentBlocks([text, think, tool], first);
		expect(second).toHaveLength(2);
		expect(second[0]).toBe(first[0]);
		expect(second[1].kind).toBe("group");
		if (second[1].kind === "group" && first[1].kind === "group") {
			// The group grew, so the segment is new — but its surviving prefix is
			// not: the array is rebuilt only because its length changed.
			expect(second[1]).not.toBe(first[1]);
			expect(second[1].actions).toHaveLength(2);
			expect(second[1].actions[0]).toBe(first[1].actions[0]);
		}

		// A later delta that leaves the same list: everything is reused.
		const third = segmentBlocks([text, think, tool], second);
		expect(third[0]).toBe(second[0]);
		expect(third[1]).toBe(second[1]);
	});

	it("does not reuse a previous grouping that no longer matches", () => {
		const text = { blockType: "text" as const, entryId: "e1", blockIndex: 0, text: "Hi", isProvisional: false };
		const toolA = {
			blockType: "tool" as const,
			entryId: "e1",
			blockIndex: 1,
			toolName: "read",
			toolCallId: "tc1",
			arguments: null,
			result: null,
			summary: "read: a",
			status: "pending" as const,
		};
		const toolB = { ...toolA, blockIndex: 2, toolCallId: "tc2" };
		const first = segmentBlocks([text, toolA]);
		const second = segmentBlocks([text, toolB], first);
		expect(second[0]).toBe(first[0]);
		expect(second[1]).not.toBe(first[1]);
		if (second[1].kind === "group") expect(second[1].key).toBe("e1:2");
	});
});

// ---------------------------------------------------------------------------
// Sibling pager
// ---------------------------------------------------------------------------

describe("sibling pager", () => {
	it("computes siblings for user messages sharing parentId", () => {
		const doc = emptyDoc();
		doc.entries.root = makeEntry("root", null, "2024-01-01T00:00:00Z", "message", {
			role: "user",
			content: [],
		}) as unknown as Document["entries"][string];
		doc.entries["child-a"] = makeEntry("child-a", "root", "2024-01-01T00:01:00Z", "message", {
			role: "user",
			content: [],
		}) as unknown as Document["entries"][string];
		doc.entries["asst-a"] = makeEntry("asst-a", "child-a", "2024-01-01T00:02:00Z", "message", {
			role: "assistant",
			content: [{ type: "text", text: "Reply A" }],
		}) as unknown as Document["entries"][string];
		doc.entries["child-b"] = makeEntry("child-b", "root", "2024-01-01T00:03:00Z", "message", {
			role: "user",
			content: [],
		}) as unknown as Document["entries"][string];
		doc.entries["asst-b"] = makeEntry("asst-b", "child-b", "2024-01-01T00:04:00Z", "message", {
			role: "assistant",
			content: [{ type: "text", text: "Reply B" }],
		}) as unknown as Document["entries"][string];
		doc.status.leafId = "asst-b";

		const vm = computeViewModel({ document: doc, models: [] });
		// root → child-b → asst-b = 3 turns (user, user, assistant)
		expect(vm.turns).toHaveLength(3);

		const childB = vm.turns[1];
		expect(childB.kind).toBe("user");
		if (childB.kind === "user") {
			expect(childB.siblings).toEqual(["child-a", "child-b"]);
			expect(childB.currentSiblingIndex).toBe(1);
		}
	});

	it("single user message has siblings = [itself]", () => {
		const doc = emptyDoc();
		doc.entries.only = makeEntry("only", null, "2024-01-01T00:00:00Z", "message", {
			role: "user",
			content: [],
		}) as unknown as Document["entries"][string];
		doc.status.leafId = "only";

		const vm = computeViewModel({ document: doc, models: [] });
		const u = vm.turns[0];
		if (u.kind === "user") {
			expect(u.siblings).toEqual(["only"]);
			expect(u.currentSiblingIndex).toBe(0);
		}
	});
});

// ---------------------------------------------------------------------------
// Turn context usage — cumulative occupancy + delta
// ---------------------------------------------------------------------------

describe("turn context usage", () => {
	function usageIn(fed: number, output = 100): Record<string, unknown> {
		return {
			input: fed,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: fed + output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
	}

	function ctxDoc(): Document {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:10Z", "message", {
				role: "assistant",
				model: "m1",
				provider: "p",
				content: [{ type: "text", text: "one" }],
				usage: usageIn(25_000),
			}),
		);
		appendEntry(doc, makeEntry("u2", "a1", "2024-01-01T00:01:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a2", "u2", "2024-01-01T00:01:10Z", "message", {
				role: "assistant",
				model: "m1",
				provider: "p",
				content: [{ type: "text", text: "two" }],
				usage: usageIn(52_000),
			}),
		);
		return doc;
	}

	const models = [{ provider: "p", id: "m1", name: "M1", reasoning: false, contextWindow: 100_000 }];

	it("reports cumulative occupancy and a delta above the threshold", () => {
		const vm = computeViewModel({ document: ctxDoc(), models });
		const t1 = vm.turns[1];
		const t2 = vm.turns[3];
		if (t1.kind === "assistant" && t2.kind === "assistant") {
			expect(t1.contextPercent).toBeCloseTo(25, 5);
			expect(t1.contextDeltaPercent).toBeUndefined(); // first reading — no prior
			expect(t2.contextPercent).toBeCloseTo(52, 5);
			expect(t2.contextDeltaPercent).toBeCloseTo(27, 5);
		}
	});

	it("omits the delta below the 1pp threshold; keeps negative (compaction) deltas", () => {
		const doc = ctxDoc();
		// Third turn: small growth (+0.4pp) then a compaction-style drop (−40pp).
		appendEntry(doc, makeEntry("u3", "a2", "2024-01-01T00:02:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a3", "u3", "2024-01-01T00:02:10Z", "message", {
				role: "assistant",
				model: "m1",
				provider: "p",
				content: [{ type: "text", text: "three" }],
				usage: usageIn(52_400),
			}),
		);
		appendEntry(doc, makeEntry("u4", "a3", "2024-01-01T00:03:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a4", "u4", "2024-01-01T00:03:10Z", "message", {
				role: "assistant",
				model: "m1",
				provider: "p",
				content: [{ type: "text", text: "four" }],
				usage: usageIn(12_000),
			}),
		);
		const vm = computeViewModel({ document: doc, models });
		const t3 = vm.turns[5];
		const t4 = vm.turns[7];
		if (t3.kind === "assistant" && t4.kind === "assistant") {
			expect(t3.contextPercent).toBeCloseTo(52.4, 5);
			expect(t3.contextDeltaPercent).toBeUndefined(); // +0.4pp — below threshold
			expect(t4.contextPercent).toBeCloseTo(12, 5);
			expect(t4.contextDeltaPercent).toBeCloseTo(-40.4, 5); // drop always renders
		}
	});

	it("skips invalid usage (aborted stop, all-zero) and breaks the delta chain", () => {
		const doc = ctxDoc();
		appendEntry(doc, makeEntry("u3", "a2", "2024-01-01T00:02:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a3", "u3", "2024-01-01T00:02:10Z", "message", {
				role: "assistant",
				model: "m1",
				provider: "p",
				content: [{ type: "text", text: "aborted" }],
				stopReason: "aborted",
				usage: usageIn(60_000),
			}),
		);
		appendEntry(doc, makeEntry("u4", "a3", "2024-01-01T00:03:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a4", "u4", "2024-01-01T00:03:10Z", "message", {
				role: "assistant",
				model: "m1",
				provider: "p",
				content: [{ type: "text", text: "after" }],
				usage: usageIn(55_000),
			}),
		);
		const vm = computeViewModel({ document: doc, models });
		const t3 = vm.turns[5];
		const t4 = vm.turns[7];
		if (t3.kind === "assistant" && t4.kind === "assistant") {
			expect(t3.contextPercent).toBeUndefined(); // aborted — untrustworthy
			expect(t4.contextPercent).toBeCloseTo(55, 5);
			expect(t4.contextDeltaPercent).toBeUndefined(); // chain broken by the invalid reading
		}
	});

	it("no contextWindow in the model list → no percent; model switch → no delta", () => {
		const vm = computeViewModel({ document: ctxDoc(), models: [] });
		const t1 = vm.turns[1];
		if (t1.kind === "assistant") expect(t1.contextPercent).toBeUndefined();

		// Model switch mid-session: absolute percent under the new model,
		// delta omitted (readings incomparable across contextWindows).
		const models2 = [
			{ provider: "p", id: "m1", name: "M1", reasoning: false, contextWindow: 100_000 },
			{ provider: "p", id: "m2", name: "M2", reasoning: false, contextWindow: 50_000 },
		];
		const doc = ctxDoc();
		appendEntry(doc, makeEntry("u3", "a2", "2024-01-01T00:02:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a3", "u3", "2024-01-01T00:02:10Z", "message", {
				role: "assistant",
				model: "m2",
				provider: "p",
				content: [{ type: "text", text: "switched" }],
				usage: usageIn(30_000),
			}),
		);
		const vm2 = computeViewModel({ document: doc, models: models2 });
		const t3 = vm2.turns[5];
		if (t3.kind === "assistant") {
			expect(t3.contextPercent).toBeCloseTo(60, 5); // 30k of m2's 50k window
			expect(t3.contextDeltaPercent).toBeUndefined(); // not comparable to m1's 52%
		}
	});

	it("one merged turn reports the turn's usage reading once", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:10Z", "message", {
				role: "assistant",
				model: "m1",
				provider: "p",
				content: [
					{ type: "text", text: "msg" },
					{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "x" } },
				],
				usage: usageIn(25_000),
			}),
		);
		const vm = computeViewModel({ document: doc, models });
		expect(vm.turns).toHaveLength(2); // user + one merged turn
		const assistantTurn = vm.turns[1];
		if (assistantTurn.kind === "assistant") {
			expect(assistantTurn.contextPercent).toBeCloseTo(25, 5); // reported exactly once
		}
	});
});
// ---------------------------------------------------------------------------
// Turn timing — the header span estimate: user "thought for", assistant
// "worked for" + tool split, and the anchors the live tick reads.
// ---------------------------------------------------------------------------

describe("turn timing", () => {
	it("omits thoughtForMs on the first user turn (no previous turn)", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		const vm = computeViewModel({ document: doc, models: [] });
		const u = vm.turns[0];
		if (u.kind === "user") expect(u.thoughtForMs).toBeUndefined();
	});

	it("computes thoughtForMs from the previous turn's seal to this send", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:30Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
			}),
		);
		appendEntry(doc, makeEntry("u2", "a1", "2024-01-01T00:01:15Z", "message", { role: "user", content: [] }));
		const vm = computeViewModel({ document: doc, models: [] });
		const u2 = vm.turns[2];
		expect(u2.kind).toBe("user");
		if (u2.kind === "user") expect(u2.thoughtForMs).toBe(45_000);
	});

	it("anchors thoughtForMs on the wall-clock previous assistant across branches (re-edit)", () => {
		// A→B→C→D, then user re-edits A into A0 (a sibling of A, parentId
		// null). A0's leaf path is just [A0] — no on-path predecessor — yet
		// the user's deliberation runs from the last assistant they saw (D,
		// the old branch's leaf), so thought-for = A0 − D.
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("a", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("b", "a", "2024-01-01T00:00:30Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "B" }],
			}),
		);
		appendEntry(doc, makeEntry("c", "b", "2024-01-01T00:01:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("d", "c", "2024-01-01T00:01:20Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "D" }],
			}),
		);
		// The re-edit: A0 is a sibling of A (same parentId null), sent at 00:02:10.
		appendEntry(doc, makeEntry("a0", null, "2024-01-01T00:02:10Z", "message", { role: "user", content: [] }));
		doc.status.leafId = "a0";
		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(1); // only A0 is on the leaf path
		const a0 = vm.turns[0];
		expect(a0.kind).toBe("user");
		// D sealed at 00:01:20; A0 sent at 00:02:10 → 50s.
		if (a0.kind === "user") expect(a0.thoughtForMs).toBe(50_000);
	});

	it("omits thoughtForMs when no assistant has completed before this send (first turn)", () => {
		// A provisional assistant with no sealed predecessor: nothing to anchor on.
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		doc.entries["pending:message"] = {
			kind: "message",
			id: "pending:message",
			parentId: "u1",
			timestamp: "",
			role: "assistant",
			content: [{ type: "text", text: "" }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "pending:message";
		// A second user turn whose only predecessor is the unsealed provisional.
		appendEntry(
			doc,
			makeEntry("u2", "pending:message", "2024-01-01T00:00:20Z", "message", { role: "user", content: [] }),
		);
		const vm = computeViewModel({ document: doc, models: [] });
		const u2 = vm.turns[2];
		if (u2.kind === "user") expect(u2.thoughtForMs).toBeUndefined();
	});

	it("assistant totalMs spans user-send to last seal; toolMs=0 with no tools", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:12Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
			}),
		);
		const vm = computeViewModel({ document: doc, models: [] });
		const a = vm.turns[1];
		expect(a.kind).toBe("assistant");
		if (a.kind === "assistant") {
			expect(a.turnStartedAt).toBe("2024-01-01T00:00:00Z");
			expect(a.totalMs).toBe(12_000);
			expect(a.toolMs).toBe(0);
		}
	});

	it("turn timing across a multi-batch turn (parallel-safe)", () => {
		// Timeline (all sealed):
		//   00:00  user send (t_user)
		//   00:10  asst gen1 seals (toolUse)            → gen1 = 10s
		//   00:16  tool A seals (ran 6s, parallel with B)
		//   00:14  tool B seals (ran 4s, parallel with A)  ← max batch1 = 00:16
		//   00:20  asst gen2 seals (end_turn)           → gen2 = 20-16 = 4s
		// One merged turn [text, toolA, toolB, text]: window 00:00–00:20 →
		// total 20s; toolMs = 20 − (10+4) = 6s (the parallel span, not
		// 6+4=10 — per-batch max, not per-tool sum).
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:10Z", "message", {
				role: "assistant",
				content: [
					{ type: "text", text: "working" },
					{ type: "toolCall", id: "tcA", name: "read", arguments: { path: "a" } },
					{ type: "toolCall", id: "tcB", name: "bash", arguments: { command: "x" } },
				],
			}),
		);
		appendEntry(
			doc,
			makeEntry("trB", "a1", "2024-01-01T00:00:14Z", "tool_result", {
				toolCallId: "tcB",
				toolName: "bash",
				content: [],
				details: null,
				isError: false,
			}),
		);
		appendEntry(
			doc,
			makeEntry("trA", "trB", "2024-01-01T00:00:16Z", "tool_result", {
				toolCallId: "tcA",
				toolName: "read",
				content: [],
				details: null,
				isError: false,
			}),
		);
		appendEntry(
			doc,
			makeEntry("a2", "trA", "2024-01-01T00:00:20Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "done" }],
			}),
		);
		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2); // user + one merged turn turn
		const t1 = vm.turns[1];
		expect(t1.kind).toBe("assistant");
		if (t1.kind === "assistant") {
			expect(t1.turnKey).toBe("a1");
			expect(t1.turnStartedAt).toBe("2024-01-01T00:00:00Z"); // user seal
			expect(t1.totalMs).toBe(20_000); // 00:00 → 00:20
			expect(t1.toolMs).toBe(6_000); // parallel batch max, not the 10s sum
		}
	});

	it("provisional trailing entry leaves totalMs/toolMs undefined (streaming)", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:10Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a" } }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("tr1", "a1", "2024-01-01T00:00:16Z", "tool_result", {
				toolCallId: "tc1",
				toolName: "read",
				content: [],
				details: null,
				isError: false,
			}),
		);
		// Second assistant gen still streaming (provisional, no timestamp).
		doc.entries["pending:message"] = {
			kind: "message",
			id: "pending:message",
			parentId: "tr1",
			timestamp: "",
			role: "assistant",
			content: [{ type: "text", text: "" }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "pending:message";
		const vm = computeViewModel({ document: doc, models: [] });
		// One turn: gen1's tool call accumulated and joined the streaming
		// message's turn. The provisional entry keeps the turn unsealed —
		// totals stay undefined until it seals.
		const streaming = vm.turns[1];
		expect(streaming.kind).toBe("assistant");
		if (streaming.kind === "assistant") {
			expect(streaming.turnKey).toBe("a1");
			expect(streaming.blocks.map((b) => b.blockType)).toEqual(["tool", "text"]);
			expect(streaming.turnStartedAt).toBe("2024-01-01T00:00:00Z");
			expect(streaming.totalMs).toBeUndefined();
			expect(streaming.toolMs).toBeUndefined();
		}
	});
});

// ---------------------------------------------------------------------------
// newestLeafInSubtree
// ---------------------------------------------------------------------------

describe("newestLeafInSubtree", () => {
	it("returns the entryId itself for a leaf", () => {
		const doc = emptyDoc();
		doc.entries.leaf = makeEntry("leaf", "parent", "2024-01-01T00:00:00Z", "message", {
			role: "assistant",
			content: [],
		}) as unknown as Document["entries"][string];
		expect(newestLeafInSubtree("leaf", doc.entries)).toBe("leaf");
	});

	it("finds the newest descendant by timestamp", () => {
		const doc = emptyDoc();
		doc.entries.root = makeEntry("root", null, "2024-01-01T00:00:00Z", "message", {
			role: "user",
			content: [],
		}) as unknown as Document["entries"][string];
		doc.entries["child-a"] = makeEntry("child-a", "root", "2024-01-01T00:01:00Z", "message", {
			role: "assistant",
			content: [],
		}) as unknown as Document["entries"][string];
		doc.entries["child-b"] = makeEntry("child-b", "root", "2024-01-01T00:05:00Z", "message", {
			role: "assistant",
			content: [],
		}) as unknown as Document["entries"][string];
		doc.entries.grandchild = makeEntry("grandchild", "child-b", "2024-01-01T00:06:00Z", "message", {
			role: "assistant",
			content: [],
		}) as unknown as Document["entries"][string];

		expect(newestLeafInSubtree("root", doc.entries)).toBe("grandchild");
	});
});

// ---------------------------------------------------------------------------
// Identity preservation — TurnVM references across recomputations
// ---------------------------------------------------------------------------

describe("identity preservation", () => {
	it("preserves TurnVM reference when entry is structurally identical", () => {
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "2024-01-01T00:01:00Z",
			role: "assistant",
			content: [{ type: "text", text: "Hello" }],
		} as unknown as Document["entries"][string];
		doc.status.leafId = "a1";

		const vm1 = computeViewModel({ document: doc, models: [] });
		const vm2 = computeViewModel({ document: doc, models: [] }, vm1);

		expect(vm2.turns[0]).toBe(vm1.turns[0]);
	});

	it("preserves block VM references when block unchanged", () => {
		const content = [
			{ type: "thinking" as const, thinking: "hmm" },
			{ type: "toolCall" as const, id: "tc1", name: "read", arguments: '{"path":"a"}' },
		];
		const doc = emptyDoc();
		doc.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content,
		} as unknown as Document["entries"][string];
		doc.status.leafId = "a1";

		const vm1 = computeViewModel({ document: doc, models: [] });
		const vm2 = computeViewModel({ document: doc, models: [] }, vm1);

		const a1 = vm1.turns[0];
		const a2 = vm2.turns[0];
		expect(a1.kind).toBe("assistant");
		expect(a2.kind).toBe("assistant");
		if (a1.kind === "assistant" && a2.kind === "assistant") {
			expect(a2.blocks[0]).toBe(a1.blocks[0]);
			expect(a2.blocks[1]).toBe(a1.blocks[1]);
		}
	});

	it("returns new block VM when same-index content changes", () => {
		const doc1 = emptyDoc();
		doc1.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content: [{ type: "thinking", thinking: "hmm" }],
		} as unknown as Document["entries"][string];
		doc1.status.leafId = "a1";

		const vm1 = computeViewModel({ document: doc1, models: [] });

		// New document with a new thinking block at the same index
		const doc2 = emptyDoc();
		doc2.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content: [{ type: "thinking", thinking: "different" }],
		} as unknown as Document["entries"][string];
		doc2.status.leafId = "a1";

		const vm2 = computeViewModel({ document: doc2, models: [] }, vm1);
		const a1 = vm1.turns[0];
		const a2 = vm2.turns[0];
		if (a1.kind === "assistant" && a2.kind === "assistant") {
			expect(a2.blocks[0]).not.toBe(a1.blocks[0]);
		}
	});

	it("reuses collapsed thinking block and turn references across non-empty thinking deltas", () => {
		const doc1 = emptyDoc();
		doc1.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content: [{ type: "thinking", thinking: "line one" }],
		} as unknown as Document["entries"][string];
		doc1.status.leafId = "a1";

		const doc2 = emptyDoc();
		doc2.entries["a1"] = {
			kind: "message",
			id: "a1",
			parentId: null,
			timestamp: "",
			role: "assistant",
			content: [{ type: "thinking", thinking: "line one\nline two" }],
		} as unknown as Document["entries"][string];
		doc2.status.leafId = "a1";

		const collapsed = new Set<string>();
		const vm1 = computeViewModel({ document: doc1, models: [], expandedActions: collapsed });
		const vm2 = computeViewModel({ document: doc2, models: [], expandedActions: collapsed }, vm1);
		expect(vm2.turns[0]).toBe(vm1.turns[0]);

		// Expanding the block makes content changes produce a fresh block reference.
		const expanded = new Set<string>(["a1:b0"]);
		const vm3 = computeViewModel({ document: doc2, models: [], expandedActions: expanded }, vm1);
		expect(vm3.turns[0]).not.toBe(vm1.turns[0]);
	});
});

describe("beautifyShellCommand — elided shell summaries", () => {
	const CWD = "/home/x/inst";

	it("folds a leading cd to a cwd-relative chip", () => {
		const segs = beautifyShellCommand(`cd ${CWD}/and/sub/dir && npm run check`, CWD);
		expect(segs).toEqual([
			{ kind: "elide", label: "cd and/sub/dir", original: `cd ${CWD}/and/sub/dir &&` },
			{ kind: "text", text: " " },
			{ kind: "cmd", text: "npm run" },
			{ kind: "text", text: " check" },
		]);
	});

	it("folds deep absolute paths to the last two segments", () => {
		const segs = beautifyShellCommand(`npm run check ${CWD}/and/sub/dir/to/path.tsx`, CWD);
		expect(segs).toEqual([
			{ kind: "cmd", text: "npm run" },
			{ kind: "text", text: " check " },
			{ kind: "elide", label: "...to/path.tsx", original: `${CWD}/and/sub/dir/to/path.tsx` },
		]);
	});

	it("combines fold rules with command chips", () => {
		const segs = beautifyShellCommand(`cd ${CWD}/sub && npm run check ${CWD}/sub/to/path.tsx`, CWD);
		expect(segs).toEqual([
			{ kind: "elide", label: "cd sub", original: `cd ${CWD}/sub &&` },
			{ kind: "text", text: " " },
			{ kind: "cmd", text: "npm run" },
			{ kind: "text", text: " check " },
			{ kind: "elide", label: "...to/path.tsx", original: `${CWD}/sub/to/path.tsx` },
		]);
	});

	it("leaves short and shallow paths alone", () => {
		expect(beautifyShellCommand("cat /tmp/a.ts", CWD)).toEqual([{ kind: "text", text: "cat /tmp/a.ts" }]);
		expect(beautifyShellCommand("echo hello", CWD)).toEqual([{ kind: "text", text: "echo hello" }]);
	});

	it("cd to the cwd itself folds to a no-op chip", () => {
		expect(beautifyShellCommand(`cd ${CWD} && npm test 2>&1 | tail -4`, CWD)).toEqual([
			{ kind: "elide", label: "cd;", original: `cd ${CWD} &&` },
			{ kind: "text", text: " " },
			{ kind: "cmd", text: "npm test" },
			{ kind: "text", text: " 2>&1 | tail -4" },
		]);
	});

	it("cd outside cwd keeps cd plain and elides the dir prefix", () => {
		// The cd target is an ancestor of the cwd — no cwd-relative form, so
		// "cd"/"&&" stay plain and the deep dir elides to a "…" chip + tail.
		const dir = "/home/hugh/project/agenty/pi";
		const cwd = "/home/hugh/project/agenty/pi/packages/bridge";
		expect(beautifyShellCommand(`cd ${dir} && npm run check`, cwd)).toEqual([
			{ kind: "text", text: "cd " },
			{ kind: "elide", label: "…", original: dir },
			{ kind: "text", text: "agenty/pi && " },
			{ kind: "cmd", text: "npm run" },
			{ kind: "text", text: " check" },
		]);
	});

	it("does not fold a cd outside cwd when eliding gains nothing", () => {
		expect(beautifyShellCommand("cd /tmp && ls", CWD)).toEqual([{ kind: "text", text: "cd /tmp && ls" }]);
		expect(beautifyShellCommand("cd /a/b && ls", CWD)).toEqual([{ kind: "text", text: "cd /a/b && ls" }]);
	});

	it("cd without a chained command is not elided", () => {
		expect(beautifyShellCommand("cd somewhere", CWD)).toEqual([{ kind: "text", text: "cd somewhere" }]);
	});

	it("chips the first command of every chained segment", () => {
		expect(beautifyShellCommand("git commit -m x && git push origin main", CWD)).toEqual([
			{ kind: "cmd", text: "git commit" },
			{ kind: "text", text: " -m x && " },
			{ kind: "cmd", text: "git push" },
			{ kind: "text", text: " origin main" },
		]);
		expect(beautifyShellCommand("cargo build --release | gzip > out.tgz", CWD)).toEqual([
			{ kind: "cmd", text: "cargo build" },
			{ kind: "text", text: " --release | " },
			{ kind: "cmd", text: "gzip" },
			{ kind: "text", text: " > out.tgz" },
		]);
	});

	it("boring commands stay plain", () => {
		expect(beautifyShellCommand("ls -la", CWD)).toEqual([{ kind: "text", text: "ls -la" }]);
		expect(beautifyShellCommand("cat a.ts | rg foo | head -5", CWD)).toEqual([
			{ kind: "text", text: "cat a.ts | rg foo | head -5" },
		]);
		expect(beautifyShellCommand("sed -n 1,5p x.ts && tail -3 y.ts", CWD)).toEqual([
			{ kind: "text", text: "sed -n 1,5p x.ts && tail -3 y.ts" },
		]);
	});

	it("env assignments keep the command expectation alive", () => {
		expect(beautifyShellCommand("FOO=1 npm test", CWD)).toEqual([
			{ kind: "text", text: "FOO=1 " },
			{ kind: "cmd", text: "npm test" },
		]);
		expect(beautifyShellCommand("./scripts/x.sh run", CWD)).toEqual([{ kind: "text", text: "./scripts/x.sh run" }]);
	});

	it("folds ../-prefixed path tokens whole — no dot collision with the label", () => {
		// Regression: the old regex started mid-token at "/node_modules/...",
		// leaving " .." plain text right before the "..." label ("......").
		expect(beautifyShellCommand("node ../../node_modules/vitest/dist/cli.js --run x", CWD)).toEqual([
			{ kind: "cmd", text: "node" },
			{ kind: "text", text: " " },
			{ kind: "elide", label: "...dist/cli.js", original: "../../node_modules/vitest/dist/cli.js" },
			{ kind: "text", text: " --run x" },
		]);
	});

	it("dot-only path tails stay plain", () => {
		expect(beautifyShellCommand("cd ../../a.ts && ls", "/somewhere/else")).toEqual([
			{ kind: "text", text: "cd ../../a.ts && ls" },
		]);
		expect(beautifyShellCommand("ls ../../..", CWD)).toEqual([{ kind: "text", text: "ls ../../.." }]);
	});

	it("paths not at a token boundary stay plain", () => {
		expect(beautifyShellCommand("grep --foo=/a/b/c/d.ts x", CWD)).toEqual([
			{ kind: "text", text: "grep --foo=/a/b/c/d.ts x" },
		]);
	});
});

// ---------------------------------------------------------------------------
// host/git-stamps.md: git identity stamps — fold along the leaf path
// ---------------------------------------------------------------------------

describe("git identity fold", () => {
	const SHA1 = "0123456789abcdef0123456789abcdef01234567";
	const SHA1_B = "fedcba9876543210fedcba9876543210fedcba98";

	function stampEntry(id: string, parentId: string | null, data: unknown): Record<string, unknown> {
		return makeEntry(id, parentId, "2024-01-01T00:00:00Z", "custom", {
			customType: "pi-bridge.git-stamp",
			data,
		});
	}

	function userEntry(id: string, parentId: string | null, ts: string): Record<string, unknown> {
		return makeEntry(id, parentId, ts, "message", { role: "user", content: [{ type: "text", text: id }] });
	}

	function userTurnAt(vm: ReturnType<typeof computeViewModel>, i: number) {
		const users = vm.turns.filter((t) => t.kind === "user");
		const t = users[i];
		if (t?.kind !== "user") throw new Error(`user turn ${i} not found`);
		return t;
	}

	it("prompt stamp before the user message becomes that turn's identity", () => {
		const doc = emptyDoc();
		appendEntry(doc, stampEntry("s1", null, { v: 1, anchor: "prompt", commit: SHA1, branch: "main" }));
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		expect(userTurnAt(vm, 0).gitIdentity).toEqual({ commit: SHA1, branch: "main" });
	});

	it("does not reuse a user turn when its effective identity changes", () => {
		const withoutStamp = emptyDoc();
		appendEntry(withoutStamp, userEntry("u1", null, "2024-01-01T00:00:01Z"));
		const previousVM = computeViewModel({ document: withoutStamp, models: [] });

		const withStamp = emptyDoc();
		appendEntry(withStamp, stampEntry("s1", null, { v: 1, anchor: "prompt", commit: SHA1, branch: "main" }));
		appendEntry(withStamp, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));

		const vm = computeViewModel({ document: withStamp, models: [] }, previousVM);
		expect(userTurnAt(vm, 0).gitIdentity).toEqual({ commit: SHA1, branch: "main" });
		expect(userTurnAt(vm, 0)).not.toBe(userTurnAt(previousVM, 0));
	});

	it("identity carries forward to later turns until a transition", () => {
		const doc = emptyDoc();
		appendEntry(doc, stampEntry("s1", null, { v: 1, anchor: "prompt", commit: SHA1, branch: "main" }));
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));
		appendEntry(doc, stampEntry("s2", "u1", { v: 1, anchor: "turn_end", commit: SHA1, branch: "main" }));
		// Same identity re-stamped is impossible per the writer invariant, but
		// the fold must tolerate it: carried value simply stays.
		appendEntry(doc, userEntry("u2", "s2", "2024-01-01T00:00:02Z"));
		appendEntry(doc, stampEntry("s3", "u2", { v: 1, anchor: "prompt", commit: SHA1_B, branch: "dev" }));
		appendEntry(doc, userEntry("u3", "s3", "2024-01-01T00:00:03Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		expect(userTurnAt(vm, 0).gitIdentity).toEqual({ commit: SHA1, branch: "main" });
		expect(userTurnAt(vm, 1).gitIdentity).toEqual({ commit: SHA1, branch: "main" });
		expect(userTurnAt(vm, 2).gitIdentity).toEqual({ commit: SHA1_B, branch: "dev" });
	});

	it("null commit (unborn) and null branch (detached) fold like any identity", () => {
		const doc = emptyDoc();
		appendEntry(doc, stampEntry("s1", null, { v: 1, anchor: "prompt", commit: null, branch: "main" }));
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));
		appendEntry(doc, stampEntry("s2", "u1", { v: 1, anchor: "turn_end", commit: SHA1, branch: null }));
		appendEntry(doc, userEntry("u2", "s2", "2024-01-01T00:00:02Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		expect(userTurnAt(vm, 0).gitIdentity).toEqual({ commit: null, branch: "main" });
		expect(userTurnAt(vm, 1).gitIdentity).toEqual({ commit: SHA1, branch: null });
	});

	it("unknown versions and malformed payloads never produce turns", () => {
		const doc = emptyDoc();
		appendEntry(doc, stampEntry("s1", null, { v: 3, anchor: "prompt", commit: SHA1, branch: "main" }));
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));
		appendEntry(doc, stampEntry("s2", "u1", { v: 1, anchor: "tool_end", commit: SHA1, branch: "main" }));
		appendEntry(doc, userEntry("u2", "s2", "2024-01-01T00:00:02Z"));
		appendEntry(doc, stampEntry("s3", "u2", null));
		appendEntry(doc, userEntry("u3", "s3", "2024-01-01T00:00:03Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		for (let i = 0; i < 3; i++) expect(userTurnAt(vm, i).gitIdentity).toBeUndefined();
		expect(vm.turns).toHaveLength(3); // invalid stamps never produce turns
	});

	it("no stamps means unknown (undefined), never an error", () => {
		const doc = emptyDoc();
		appendEntry(doc, userEntry("u1", null, "2024-01-01T00:00:01Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		expect(userTurnAt(vm, 0).gitIdentity).toBeUndefined();
	});

	it("fork paths fold from their own stamps only", () => {
		// Root: s1(main@SHA1) → u1 → s2(dev@SHA1_B) → u2 (abandoned branch)
		// Fork from u1: s3(main@SHA1) → u3 — u3 must NOT inherit s2.
		const doc = emptyDoc();
		appendEntry(doc, stampEntry("s1", null, { v: 1, anchor: "prompt", commit: SHA1, branch: "main" }));
		const u1 = userEntry("u1", "s1", "2024-01-01T00:00:01Z");
		appendEntry(doc, u1);
		appendEntry(doc, stampEntry("s2", "u1", { v: 1, anchor: "prompt", commit: SHA1_B, branch: "dev" }));
		appendEntry(doc, userEntry("u2", "s2", "2024-01-01T00:00:02Z"));
		appendEntry(doc, stampEntry("s3", "u1", { v: 1, anchor: "prompt", commit: SHA1, branch: "main" }));
		appendEntry(doc, userEntry("u3", "s3", "2024-01-01T00:00:03Z"));
		doc.status.leafId = "u3"; // active path is the fork, not u2

		const vm = computeViewModel({ document: doc, models: [] });
		expect(userTurnAt(vm, 0).gitIdentity).toEqual({ commit: SHA1, branch: "main" });
		expect(userTurnAt(vm, 1).gitIdentity).toEqual({ commit: SHA1, branch: "main" });
		// Prompt stamps render nothing of their own (the user turn's header chip
		// carries them); u2 and s2 are off-path.
		expect(vm.turns.map((t) => t.kind)).toEqual(["user", "user"]);
	});

	it("prompt stamps render no card; their subject rides the user turn", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			stampEntry("s1", null, {
				v: 2,
				anchor: "prompt",
				commit: SHA1,
				branch: "dev-bridge",
				commitSubject: "feat: x",
			}),
		);
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns.map((t) => t.kind)).toEqual(["user"]);
		const u = userTurnAt(vm, 0);
		expect(u.gitIdentity).toEqual({ commit: SHA1, branch: "dev-bridge" });
		expect(u.gitCommitSubject).toBe("feat: x");
	});

	it("a turn-anchor stamp with no open turn still renders a standalone card", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			stampEntry("s1", null, { v: 2, anchor: "prompt", commit: SHA1, branch: "main", commitSubject: "init" }),
		);
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));
		appendEntry(
			doc,
			stampEntry("s2", "u1", {
				v: 2,
				anchor: "tool_end",
				commit: SHA1_B,
				branch: "main",
				commitSubject: "agent commit",
			}),
		);
		appendEntry(doc, userEntry("u2", "s2", "2024-01-01T00:00:02Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		const changes = vm.turns.filter((t) => t.kind === "gitChange");
		expect(changes).toHaveLength(1);
		expect(changes[0]).toMatchObject({
			entryId: "s2",
			identity: { commit: SHA1_B, branch: "main" },
			commitSubject: "agent commit",
			anchor: "tool_end",
			isInitial: false,
		});
		// Ordered at path position: user, card, user.
		expect(vm.turns.map((t) => t.kind)).toEqual(["user", "gitChange", "user"]);
	});

	it("v1 stamps emit gitChange items without a subject", () => {
		const doc = emptyDoc();
		appendEntry(doc, stampEntry("s1", null, { v: 1, anchor: "turn_end", commit: SHA1, branch: "main" }));
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		const c = vm.turns.find((t) => t.kind === "gitChange");
		expect(c).toMatchObject({
			entryId: "s1",
			commitSubject: null,
			anchor: "turn_end",
			isInitial: true,
		});
	});

	it("a mid-turn stamp folds into the turn: no split, mark positioned after its block", () => {
		// Path: user → assistant(toolCall) → stamp → tool_result → assistant(text)
		const doc = emptyDoc();
		appendEntry(doc, userEntry("u1", null, "2024-01-01T00:00:01Z"));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:02Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "git commit" } }],
			}),
		);
		appendEntry(
			doc,
			stampEntry("s1", "a1", {
				v: 2,
				anchor: "tool_end",
				commit: SHA1_B,
				branch: "main",
				commitSubject: "agent commit",
			}),
		);
		appendEntry(
			doc,
			makeEntry("tr1", "s1", "2024-01-01T00:00:03Z", "tool_result", { toolCallId: "tc1", isError: false }),
		);
		appendEntry(
			doc,
			makeEntry("a2", "tr1", "2024-01-01T00:00:04Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "committed" }],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		// One assistant turn — the turn does not split.
		expect(vm.turns.map((t) => t.kind)).toEqual(["user", "assistant"]);
		const assistantTurn = vm.turns[1];
		if (assistantTurn?.kind !== "assistant") throw new Error("expected assistant");
		expect(assistantTurn.gitChanges).toHaveLength(1);
		expect(assistantTurn.gitChanges![0]).toMatchObject({
			entryId: "s1",
			identity: { commit: SHA1_B, branch: "main" },
			commitSubject: "agent commit",
			anchor: "tool_end",
			isInitial: true,
			afterBlockKey: "a1:b0",
		});
		// The tool result still joins its tool call.
		const action = assistantTurn.blocks[0];
		if (action?.blockType !== "tool") throw new Error("expected tool action");
		expect(action.status).toBe("done");
		expect(action.result).toMatchObject({ entryId: "tr1", isError: false });
	});

	it("a turn_end stamp with an open turn folds as a trailing mark", () => {
		const doc = emptyDoc();
		appendEntry(doc, stampEntry("s0", null, { v: 2, anchor: "prompt", commit: SHA1, branch: "main" }));
		appendEntry(doc, userEntry("u1", "s0", "2024-01-01T00:00:01Z"));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:02Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "done" }],
			}),
		);
		appendEntry(
			doc,
			stampEntry("s1", "a1", {
				v: 2,
				anchor: "turn_end",
				commit: SHA1_B,
				branch: "main",
				commitSubject: "backstop",
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		// The prompt stamp (s0) renders no card; the turn_end stamp folds in.
		expect(vm.turns.map((t) => t.kind)).toEqual(["user", "assistant"]);
		const assistantTurn = vm.turns[1];
		if (assistantTurn?.kind !== "assistant") throw new Error("expected assistant");
		expect(assistantTurn.gitChanges).toHaveLength(1);
		expect(assistantTurn.gitChanges![0]).toMatchObject({
			anchor: "turn_end",
			afterBlockKey: "a1:b0",
			isInitial: false,
		});
	});

	it("assignGroupGitChanges places marks in the owning group", () => {
		const doc = emptyDoc();
		appendEntry(doc, userEntry("u1", null, "2024-01-01T00:00:01Z"));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:02Z", "message", {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc1", name: "edit", arguments: { path: "foo.ts" } },
					{ type: "text", text: "mid" },
					{ type: "toolCall", id: "tc2", name: "read", arguments: { path: "bar.ts" } },
				],
			}),
		);
		const vm = computeViewModel({ document: doc, models: [] });
		const assistantTurn = vm.turns[1];
		if (assistantTurn?.kind !== "assistant") throw new Error("expected assistant");
		const segments = segmentBlocks(assistantTurn.blocks);
		// Two groups (edit action, read action) separated by text.
		expect(segments).toHaveLength(3);
		const { byGroup, unattached } = assignGroupGitChanges(segments, [
			{
				entryId: "s1",
				timestamp: "",
				identity: { commit: SHA1, branch: "main" },
				commitSubject: null,
				anchor: "tool_end",
				isInitial: false,
				afterBlockKey: "a1:b0",
			},
			{
				entryId: "s2",
				timestamp: "",
				identity: { commit: SHA1_B, branch: "main" },
				commitSubject: null,
				anchor: "turn_end",
				isInitial: false,
				afterBlockKey: "a1:b1", // text block → falls to the last group
			},
		]);
		expect(unattached).toHaveLength(0);
		// The action-anchored inline git stamp owns its group; the text-anchored one attaches
		// to the group preceding that text (prefix-stable, see the next test).
		expect(byGroup.get("a1:0")).toHaveLength(2);
		expect(byGroup.get("a1:0")![0]!.entryId).toBe("s1");
		expect(byGroup.get("a1:0")![1]!.entryId).toBe("s2");
		expect(byGroup.get("a1:2")).toBeUndefined();
	});

	it("mark placement is prefix-stable as the turn grows (no group hopping)", () => {
		// A turn_end mark anchors on a closing text block; the group before it
		// must stay its home even after a new group appears later in the turn —
		// hopping groups would remount (and visually flash) the card.
		const doc = emptyDoc();
		appendEntry(doc, userEntry("u1", null, "2024-01-01T00:00:01Z"));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:02Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "x" } }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("a2", "a1", "2024-01-01T00:00:03Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "let me continue" }],
			}),
		);
		appendEntry(
			doc,
			stampEntry("s1", "a2", {
				v: 2,
				anchor: "turn_end",
				commit: SHA1_B,
				branch: "main",
				commitSubject: "c",
			}),
		);

		const markOf = (vm: ReturnType<typeof computeViewModel>) => {
			const assistantTurn = vm.turns.find((t) => t.kind === "assistant");
			if (!assistantTurn || assistantTurn.kind !== "assistant") throw new Error("expected assistant");
			const { byGroup, unattached } = assignGroupGitChanges(
				segmentBlocks(assistantTurn.blocks),
				assistantTurn.gitChanges ?? [],
			);
			expect(unattached).toHaveLength(0);
			return [...byGroup.keys()];
		};

		const vm1 = computeViewModel({ document: doc, models: [] });
		expect(markOf(vm1)).toEqual(["a1:0"]);

		// The turn grows: text, then a new tool group.
		appendEntry(
			doc,
			makeEntry("a3", "s1", "2024-01-01T00:00:04Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "now reading" }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("a4", "a3", "2024-01-01T00:00:05Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc2", name: "bash", arguments: { command: "ls" } }],
			}),
		);
		const vm2 = computeViewModel({ document: doc, models: [] }, vm1);
		expect(markOf(vm2)).toEqual(["a1:0"]);
	});

	it("reuses a group's stamp list when the turn grows past it", () => {
		// Same carry as segmentBlocks: a memoized group view keys on its
		// gitChanges array, so an unchanged group must not get a fresh array when
		// a later group is added.
		const segments = segmentBlocks([
			{
				blockType: "tool" as const,
				entryId: "a1",
				blockIndex: 0,
				toolName: "read",
				toolCallId: "tc1",
				arguments: null,
				result: null,
				summary: "read: x",
				status: "done" as const,
			},
		]);
		const stamp = {
			entryId: "s1",
			timestamp: "",
			identity: { commit: SHA1, branch: "main" },
			commitSubject: null,
			anchor: "tool_end" as const,
			isInitial: false,
			afterBlockKey: "a1:b0",
		};
		const first = assignGroupGitChanges(segments, [stamp]);
		const second = assignGroupGitChanges(segments, [stamp], first);
		expect(second.byGroup.get("a1:0")).toBe(first.byGroup.get("a1:0"));
		expect(second.unattached).toBe(first.unattached);
	});
});

describe("beautifyShellCommand — quote awareness (piece scanner front-end)", () => {
	const CWD = "/home/x/inst";

	it("quoted separators are not command separators", () => {
		// Regression: the regex front-end split rg "foo|bar" into three
		// phantom segments and could chip quoted words.
		expect(beautifyShellCommand('rg "foo|bar" file', CWD)).toEqual([{ kind: "text", text: 'rg "foo|bar" file' }]);
		expect(beautifyShellCommand('echo "a|b" && npm test', CWD)).toEqual([
			{ kind: "text", text: 'echo "a|b" && ' },
			{ kind: "cmd", text: "npm test" },
		]);
		expect(beautifyShellCommand('node "a|git commit"', CWD)).toEqual([
			{ kind: "cmd", text: "node" },
			{ kind: "text", text: ' "a|git commit"' },
		]);
		expect(beautifyShellCommand("sed 's/a|b/c/' x", CWD)).toEqual([{ kind: "text", text: "sed 's/a|b/c/' x" }]);
	});

	it("quoted paths are not elided", () => {
		expect(beautifyShellCommand('git commit -m "fix /a/b/c/d.ts now"', CWD)).toEqual([
			{ kind: "cmd", text: "git commit" },
			{ kind: "text", text: ' -m "fix /a/b/c/d.ts now"' },
		]);
	});

	it("scanner round-trips adversarial strings exactly", () => {
		const cases = [
			'rg "foo|bar" file',
			'sed -e "s/a\\/b/" && echo done',
			"it's 2>&1 | tee 'a;b.log'",
			"a && b || c ; d|e|f",
			"\\ escaped\\ space /x/y/z.ts",
			'unterminated "quote | still one span',
			"",
			"   ",
			"2>&1",
		];
		for (const c of cases) {
			expect(
				scanShellPieces(c)
					.map((p) => p.text)
					.join(""),
			).toBe(c);
		}
	});

	it("scanner classifies pieces", () => {
		expect(scanShellPieces('FOO=1 npm "a|b" | ls')).toEqual([
			{ kind: "word", text: "FOO=1" },
			{ kind: "other", text: " " },
			{ kind: "word", text: "npm" },
			{ kind: "other", text: " " },
			{ kind: "quoted", text: '"a|b"' },
			{ kind: "other", text: " " },
			{ kind: "sep", text: "|" },
			{ kind: "other", text: " " },
			{ kind: "word", text: "ls" },
		]);
	});
});

// ---------------------------------------------------------------------------
// View-leaf override (web peek) — render an off-path branch without moving
// the live leaf; forkPointId marks the divergence.
// ---------------------------------------------------------------------------

describe("computeViewModel view-leaf override", () => {
	function forkedDoc() {
		const doc = emptyDoc();
		appendEntry(
			doc,
			makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", {
				role: "user",
				content: [{ type: "text", text: "root" }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:01:00Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "reply one" }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("u2", "a1", "2024-01-01T00:02:00Z", "message", {
				role: "user",
				content: [{ type: "text", text: "live follow-up" }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("a2", "u2", "2024-01-01T00:03:00Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "live answer" }],
			}),
		);
		// Sibling branch off a1 — not on the live path.
		doc.entries["u2b"] = makeEntry("u2b", "a1", "2024-01-01T00:04:00Z", "message", {
			role: "user",
			content: [{ type: "text", text: "peeked follow-up" }],
		}) as unknown as Document["entries"][string];
		doc.entries["a2b"] = makeEntry("a2b", "u2b", "2024-01-01T00:05:00Z", "message", {
			role: "assistant",
			content: [{ type: "text", text: "peeked answer" }],
		}) as unknown as Document["entries"][string];
		return doc;
	}

	function vmOver(doc: Document, viewLeafId?: string | null) {
		return computeViewModel({ document: doc, models: [], viewLeafId });
	}

	it("follows the live leaf when the override is null/undefined", () => {
		const doc = forkedDoc();
		for (const override of [undefined, null]) {
			const vm = vmOver(doc, override);
			expect(vm.leafEntryId).toBe("a2");
			expect(vm.forkPointId).toBeNull();
			expect(vm.turns.map((t) => t.entryId)).toEqual(["u1", "a1", "u2", "a2"]);
		}
	});

	it("projects the peeked path without touching status.leafId", () => {
		const doc = forkedDoc();
		const vm = vmOver(doc, "a2b");
		expect(doc.status.leafId).toBe("a2"); // live state untouched
		expect(vm.leafEntryId).toBe("a2b");
		expect(vm.turns.map((t) => t.entryId)).toEqual(["u1", "a1", "u2b", "a2b"]);
		// Sibling pager position reflects the rendered path, not the live one.
		const u2b = vm.turns.find((t) => t.entryId === "u2b");
		expect(u2b).toBeDefined();
		expect(u2b?.kind === "user" && u2b.currentSiblingIndex).toBe(1);
	});

	it("reports the fork point as the deepest shared entry", () => {
		const doc = forkedDoc();
		expect(vmOver(doc, "a2b").forkPointId).toBe("a1");
		// A peeked ancestor of the live leaf diverges at itself.
		expect(vmOver(doc, "u2").forkPointId).toBe("u2");
		// The live leaf itself is not a divergence.
		expect(vmOver(doc, "a2").forkPointId).toBeNull();
	});

	it("falls back to the live leaf for an unknown override id", () => {
		const doc = forkedDoc();
		const vm = vmOver(doc, "deleted-entry");
		expect(vm.leafEntryId).toBe("a2");
		expect(vm.forkPointId).toBeNull();
	});

	it("produces a distinct pathKey for the peeked path", () => {
		const doc = forkedDoc();
		expect(vmOver(doc, "a2b").pathKey).not.toBe(vmOver(doc).pathKey);
	});
});

// ---------------------------------------------------------------------------
// Review diff windows (git-stamp timeline)
// ---------------------------------------------------------------------------

describe("review diff windows", () => {
	const SHA_A = "1111111111111111111111111111111111111111";
	const SHA_B = "2222222222222222222222222222222222222222";

	function stampEntry(id: string, parentId: string | null, data: unknown): Record<string, unknown> {
		return makeEntry(id, parentId, "2024-01-01T00:00:00Z", "custom", {
			customType: "pi-bridge.git-stamp",
			data,
		});
	}

	function userEntry(id: string, parentId: string | null, ts: string): Record<string, unknown> {
		return makeEntry(id, parentId, ts, "message", { role: "user", content: [{ type: "text", text: id }] });
	}

	function userTurnAt(vm: ReturnType<typeof computeViewModel>, i: number) {
		const users = vm.turns.filter((t) => t.kind === "user");
		const t = users[i];
		if (t?.kind !== "user") throw new Error(`user turn ${i} not found`);
		return t;
	}

	it("collects the transitions observed during each user turn", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			stampEntry("s1", null, { v: 2, anchor: "prompt", commit: SHA_A, branch: "main", commitSubject: "a" }),
		);
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));
		appendEntry(
			doc,
			stampEntry("s2", "u1", { v: 2, anchor: "turn_end", commit: SHA_B, branch: "main", commitSubject: "b" }),
		);
		appendEntry(doc, userEntry("u2", "s2", "2024-01-01T00:00:02Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		expect(userTurnAt(vm, 0).gitTransitions).toEqual([
			{ entryId: "s2", old: SHA_A, new: SHA_B, subject: "b", timestamp: "2024-01-01T00:00:00Z", anchor: "turn_end" },
		]);
		expect(userTurnAt(vm, 1).gitTransitions).toEqual([]);
	});

	it("omits transitions with an unborn baseline and on paths with no stamps", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			stampEntry("s1", null, { v: 2, anchor: "prompt", commit: null, branch: "main", commitSubject: null }),
		);
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));
		appendEntry(
			doc,
			stampEntry("s2", "u1", { v: 2, anchor: "turn_end", commit: SHA_A, branch: "main", commitSubject: null }),
		);
		appendEntry(doc, userEntry("u2", "s2", "2024-01-01T00:00:02Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		// Unborn baseline: the first non-prompt stamp has no previous commit.
		expect(userTurnAt(vm, 0).gitTransitions).toEqual([]);
		expect(userTurnAt(vm, 1).gitTransitions).toEqual([]);

		// No stamps at all.
		const bare = emptyDoc();
		appendEntry(bare, userEntry("u1", null, "2024-01-01T00:00:01Z"));
		expect(userTurnAt(computeViewModel({ document: bare, models: [] }), 0).gitTransitions).toEqual([]);
	});

	it("skips same-commit stamps and attributes a prompt-observed commit to the turn it closes", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			stampEntry("s1", null, { v: 2, anchor: "prompt", commit: SHA_A, branch: "main", commitSubject: "a" }),
		);
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));
		// Same-commit (branch-only) observation: not a transition.
		appendEntry(
			doc,
			stampEntry("s2", "u1", { v: 2, anchor: "tool_end", commit: SHA_A, branch: "dev", commitSubject: "a" }),
		);
		// A prompt stamp is persisted before the message it labels, so its
		// commit is attributed to the turn it closes (u1).
		appendEntry(
			doc,
			stampEntry("s3", "s2", { v: 2, anchor: "prompt", commit: SHA_B, branch: "dev", commitSubject: "b" }),
		);
		appendEntry(doc, userEntry("u2", "s3", "2024-01-01T00:00:02Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		expect(userTurnAt(vm, 0).gitTransitions).toEqual([
			{ entryId: "s3", old: SHA_A, new: SHA_B, subject: "b", timestamp: "2024-01-01T00:00:00Z", anchor: "prompt" },
		]);
		expect(userTurnAt(vm, 1).gitTransitions).toEqual([]);
	});

	it("attributes inline tool_end/turn_end stamps to the turn they were observed in", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			stampEntry("s1", null, { v: 2, anchor: "prompt", commit: SHA_A, branch: "main", commitSubject: "a" }),
		);
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));
		appendEntry(doc, userEntry("u2", "u1", "2024-01-01T00:00:02Z"));
		appendEntry(
			doc,
			makeEntry("a1", "u2", "2024-01-01T00:00:03Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "working" }],
			}),
		);
		appendEntry(
			doc,
			stampEntry("s2", "a1", { v: 2, anchor: "tool_end", commit: SHA_B, branch: "main", commitSubject: "b" }),
		);
		appendEntry(
			doc,
			stampEntry("s3", "s2", { v: 2, anchor: "turn_end", commit: SHA_B, branch: "main", commitSubject: "b" }),
		);
		appendEntry(doc, userEntry("u3", "s3", "2024-01-01T00:00:04Z"));

		const vm = computeViewModel({ document: doc, models: [] });
		const assistant = vm.turns.find((t) => t.kind === "assistant");
		if (assistant?.kind !== "assistant") throw new Error("assistant turn not found");
		// Both stamps fold inline (the turn was still open); the card carries the
		// identity, the turn's transition list carries the content change.
		expect(assistant.gitChanges).toHaveLength(2);
		expect(assistant.gitChanges![0]!.identity.commit).toBe(SHA_B);
		expect(assistant.gitChanges![1]!.identity.commit).toBe(SHA_B);
		// The same-commit turn_end stamp is not a second transition.
		expect(userTurnAt(vm, 1).gitTransitions).toEqual([
			{ entryId: "s2", old: SHA_A, new: SHA_B, subject: "b", timestamp: "2024-01-01T00:00:00Z", anchor: "tool_end" },
		]);
		expect(userTurnAt(vm, 2).gitTransitions).toEqual([]);
	});

	it("keeps transition identity stable across recomputes and refreshes on change", () => {
		const doc = emptyDoc();
		appendEntry(
			doc,
			stampEntry("s1", null, { v: 2, anchor: "prompt", commit: SHA_A, branch: "main", commitSubject: "a" }),
		);
		appendEntry(doc, userEntry("u1", "s1", "2024-01-01T00:00:01Z"));
		const first = computeViewModel({ document: doc, models: [] });
		const second = computeViewModel({ document: doc, models: [] }, first);
		expect(userTurnAt(second, 0)).toBe(userTurnAt(first, 0));

		// A new stamp adds a transition: fresh turn object.
		appendEntry(
			doc,
			stampEntry("s2", "u1", { v: 2, anchor: "turn_end", commit: SHA_B, branch: "main", commitSubject: "b" }),
		);
		appendEntry(doc, userEntry("u2", "s2", "2024-01-01T00:00:02Z"));
		const third = computeViewModel({ document: doc, models: [] }, second);
		expect(userTurnAt(third, 0)).not.toBe(userTurnAt(second, 0));
		expect(userTurnAt(third, 0).gitTransitions).toHaveLength(1);
		expect(userTurnAt(third, 0).gitTransitions[0]!.new).toBe(SHA_B);
	});
});

// ---------------------------------------------------------------------------
// Unrecognized entries — the fallback turn
// ---------------------------------------------------------------------------

describe("computeViewModel — unrecognized entries", () => {
	function customEntry(
		id: string,
		parentId: string | null,
		customType: string,
		data: unknown,
	): Record<string, unknown> {
		return makeEntry(id, parentId, "2024-01-01T00:00:01Z", "custom", { customType, data });
	}

	it("renders an extension custom entry as an extension turn", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(doc, customEntry("e2", "e1", "rewind-turn", null));

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2);
		const sys = vm.turns[1];
		if (sys?.kind !== "system") throw new Error("system turn not found");
		expect(sys.type).toBe("extension");
		expect(sys.summary).toBe("rewind-turn");
		expect(sys.detail).toBe(doc.entries["e2"]);
	});

	it("keeps a git stamp out of the fallback", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			customEntry("s1", "e1", "pi-bridge.git-stamp", {
				v: 2,
				anchor: "user_bash_end",
				commit: "1111111111111111111111111111111111111111",
				branch: "main",
				commitSubject: "a",
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns.some((t) => t.kind === "system" && t.type === "unknown")).toBe(false);
		expect(vm.turns.some((t) => t.kind === "gitChange")).toBe(true);
	});

	it("reuses the unrecognized turn identity across recomputes", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(doc, customEntry("e2", "e1", "usage", null));

		const first = computeViewModel({ document: doc, models: [] });
		const second = computeViewModel({ document: doc, models: [] }, first);
		expect(second.turns.find((t) => t.kind === "system")).toBe(first.turns.find((t) => t.kind === "system"));
	});

	it("renders a system message as a prompt-change turn naming its sections, never a user turn", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:01Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
			}),
		);
		appendEntry(
			doc,
			makeEntry("s1", "a1", "2024-01-01T00:00:02Z", "message", {
				role: "system",
				content: [],
				sections: { tools: "t", rules: "r", docs: null },
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		// The prompt diff is not a conversation turn: exactly one user turn (no ghost),
		// and the system entry renders as a prompt change naming the changed sections.
		expect(vm.turns.filter((t) => t.kind === "user")).toHaveLength(1);
		const sys = vm.turns.find((t) => t.kind === "system");
		if (sys?.kind !== "system") throw new Error("system turn not found");
		expect(sys.type).toBe("system_prompt");
		expect(sys.summary).toBe("tools, rules · removed: docs");
		expect(sys.detail).toBe(doc.entries["s1"]);
	});

	it("renders a system message with no readable sections without a summary", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(doc, makeEntry("s1", "u1", "2024-01-01T00:00:01Z", "message", { role: "system", content: [] }));

		const vm = computeViewModel({ document: doc, models: [] });
		const sys = vm.turns.find((t) => t.kind === "system");
		if (sys?.kind !== "system") throw new Error("system turn not found");
		expect(sys.type).toBe("system_prompt");
		expect(sys.summary).toBeUndefined();
	});

	it("renders an unknown entry kind as an unrecognized turn", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("e2", "e1", "2024-01-01T00:00:01Z", "unknown", { sourceType: "future_type", data: { x: 1 } }),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const sys = vm.turns.find((t) => t.kind === "system");
		if (sys?.kind !== "system") throw new Error("system turn not found");
		expect(sys.type).toBe("unknown");
		expect(sys.summary).toBe("future_type");
	});

	it("hides a named internal entry", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(doc, makeEntry("e2", "e1", "2024-01-01T00:00:01Z", "internal", { sourceType: "context_edit" }));

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(1);
		expect(vm.turns.some((t) => t.kind === "system")).toBe(false);
	});

	it("classifies agent mail by its details, not by its custom type", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("e2", "e1", "2024-01-01T00:00:01Z", "custom_message", {
				customType: "multi_agent.inter_agent_message",
				content: [{ type: "text", text: "Message Type: FINAL_ANSWER\nSender: /root/scout" }],
				details: {
					bridge: "agent_message",
					kind: "final_answer",
					sender: "/root/scout",
					recipient: "/root",
					submissionId: "sub-1",
				},
				display: true,
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const sys = vm.turns.find((turn) => turn.kind === "system");
		if (sys?.kind !== "system") throw new Error("system turn not found");
		expect(sys.type).toBe("agent_message");
		expect(sys.agentSender).toBe("/root/scout");
		expect(sys.agentKind).toBe("final_answer");
		// The transport header is not the message: the body is derived from the
		// envelope, and a body without a `Payload:` marker is kept whole.
		expect(sys.agentBody).toBe("Message Type: FINAL_ANSWER\nSender: /root/scout");
		expect(sys.summary).toBeUndefined();
	});

	it("does not classify a details payload that is not agent mail", () => {
		// The details come from a file: an unrecognized shape stays an extension
		// message rather than being rendered as traffic.
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("e2", "e1", "2024-01-01T00:00:01Z", "custom_message", {
				customType: "multi_agent.inter_agent_message",
				content: [{ type: "text", text: "heads up" }],
				details: { bridge: "agent_message", kind: "bogus" },
				display: true,
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const sys = vm.turns.find((turn) => turn.kind === "system");
		if (sys?.kind !== "system") throw new Error("system turn not found");
		expect(sys.type).toBe("extension_message");
	});

	it("renders a display-flagged extension message", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("e2", "e1", "2024-01-01T00:00:01Z", "custom_message", {
				customType: "notify",
				content: [{ type: "text", text: "heads up" }],
				details: null,
				display: true,
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const sys = vm.turns.find((t) => t.kind === "system");
		if (sys?.kind !== "system") throw new Error("system turn not found");
		expect(sys.type).toBe("extension_message");
		expect(sys.summary).toBe("heads up");
	});

	it("does not render a non-display extension message", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("e1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("e2", "e1", "2024-01-01T00:00:01Z", "custom_message", {
				customType: "notify",
				content: [{ type: "text", text: "heads up" }],
				details: null,
				display: false,
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(1);
	});

	it("renders an assistant image block as a placeholder, never drops it", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:01Z", "message", {
				role: "assistant",
				content: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const a = vm.turns.find((t) => t.kind === "assistant");
		if (a?.kind !== "assistant") throw new Error("assistant turn not found");
		expect(a.blocks).toHaveLength(1);
		expect(a.blocks[0]?.blockType).toBe("text");
	});
});

// ---------------------------------------------------------------------------
// latestReplyTurnKey — the shared target of every "go to the end" gesture
// (jump button's new-content anchor, G key): the latest assistant turn
// container, tool-only turns included; falls back to the last user/assistant
// turn when the path has no assistant turn yet.
// ---------------------------------------------------------------------------

describe("latestReplyTurnKey", () => {
	it("returns null for empty turns", () => {
		expect(latestReplyTurnKey([])).toBeNull();
	});

	it("falls back to the last user turn when the path has no assistant turn (just sent)", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		const vm = computeViewModel({ document: doc, models: [] });
		expect(latestReplyTurnKey(vm.turns)).toBe("u1");
	});

	it("targets the latest assistant turn, skipping trailing system turns", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:01Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "first" }],
			}),
		);
		appendEntry(doc, makeEntry("u2", "a1", "2024-01-01T00:01:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a2", "u2", "2024-01-01T00:01:01Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "second" }],
			}),
		);
		appendEntry(doc, makeEntry("e5", "a2", "2024-01-01T00:01:02Z", "model_change", { provider: "x", modelId: "m" }));

		const vm = computeViewModel({ document: doc, models: [] });
		// The trailing model_change projects as a system turn — not a reply.
		expect(latestReplyTurnKey(vm.turns)).toBe("a2");
	});

	it("includes tool-only assistant turns (tool results are part of the reply)", () => {
		const doc = emptyDoc();
		appendEntry(doc, makeEntry("u1", null, "2024-01-01T00:00:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a1", "u1", "2024-01-01T00:00:01Z", "message", {
				role: "assistant",
				content: [{ type: "text", text: "words" }],
			}),
		);
		appendEntry(doc, makeEntry("u2", "a1", "2024-01-01T00:01:00Z", "message", { role: "user", content: [] }));
		appendEntry(
			doc,
			makeEntry("a2", "u2", "2024-01-01T00:01:01Z", "message", {
				role: "assistant",
				content: [{ type: "toolCall", toolCallId: "tc1", tool: "bash", arguments: {} }],
			}),
		);

		const vm = computeViewModel({ document: doc, models: [] });
		const last = vm.turns[vm.turns.length - 1];
		if (last?.kind !== "assistant") throw new Error("tool-only assistant turn not projected");
		expect(last.blocks.length).toBeGreaterThan(0);
		expect(last.blocks.every((b) => b.blockType !== "text")).toBe(true);
		expect(latestReplyTurnKey(vm.turns)).toBe("a2");
	});
});

// ---------------------------------------------------------------------------
// Recovery projection (ADR 16) — the tail-run recovery attaches to the turn
// containing the dead entry; the renderer's error row (real or synthetic
// line) is the only recovery surface.
// ---------------------------------------------------------------------------

describe("recovery projection (ADR 16)", () => {
	function userMsg(id: string, parentId: string | null, text: string): Document["entries"][string] {
		return {
			kind: "message",
			id,
			parentId,
			timestamp: "2024-01-01T00:00:00Z",
			role: "user",
			content: [{ type: "text", text }],
		} as unknown as Document["entries"][string];
	}
	function assistantMsg(
		id: string,
		parentId: string | null,
		extra: Record<string, unknown> = {},
	): Document["entries"][string] {
		return {
			kind: "message",
			id,
			parentId,
			timestamp: "2024-01-01T00:01:00Z",
			role: "assistant",
			content: [],
			...extra,
		} as unknown as Document["entries"][string];
	}
	function toolResult(
		id: string,
		parentId: string | null,
		toolCallId: string,
		isError = false,
	): Document["entries"][string] {
		return {
			kind: "tool_result",
			id,
			parentId,
			timestamp: "2024-01-01T00:02:00Z",
			toolCallId,
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			details: null,
			isError,
		} as unknown as Document["entries"][string];
	}

	it("projects failedTurn onto the dead turn with the run's user message as edit target", () => {
		const doc = emptyDoc();
		doc.entries["u1"] = userMsg("u1", null, "hello");
		doc.entries["a1"] = assistantMsg("a1", "u1", { stopReason: "error", errorMessage: "persistent 529" });
		doc.status.leafId = "a1";

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2);
		const a = vm.turns[1]!;
		expect(a.kind).toBe("assistant");
		if (a.kind !== "assistant") return;
		expect(a.stopReason).toBe("error");
		expect(a.recovery).toEqual({ kind: "failedTurn", editTarget: { entryId: "u1", index: 0, text: "hello" } });
	});

	it("projects nothing while the document is streaming — a provisional tail is not a failure", () => {
		const doc = emptyDoc();
		doc.entries["u1"] = userMsg("u1", null, "hello");
		doc.entries["a1"] = assistantMsg("a1", "u1", {
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: '{"command":"ls"}' }],
			stopReason: "toolUse",
		});
		doc.status.leafId = "a1";
		doc.status.isStreaming = true;

		const vm = computeViewModel({ document: doc, models: [] });
		const a = vm.turns[1]!;
		if (a.kind !== "assistant") throw new Error("expected assistant turn");
		expect(a.recovery).toBeUndefined();
	});

	it("projects nothing for a provisional document — an unconfirmed tail is not a claim about the server", () => {
		// A cache seed (core/sync.md) paints the quiesced last-known state: a run
		// that was mid-flight reads as all-answered-tools-with-no-final-
		// assistant — exactly the unfinishedTurn shape. Without the authority
		// gate that tail renders the synthetic interruption line while the
		// initial sync is still in flight.
		const doc = emptyDoc();
		doc.entries["u1"] = userMsg("u1", null, "build");
		doc.entries["a1"] = assistantMsg("a1", "u1", {
			content: [{ type: "toolCall", id: "tc-build", name: "bash", arguments: '{"command":"make"}' }],
			stopReason: "toolUse",
		});
		doc.entries["r1"] = toolResult("r1", "a1", "tc-build");
		doc.status.leafId = "r1";

		const vm = computeViewModel({ document: doc, models: [], authoritative: false });
		for (const t of vm.turns) {
			if (t.kind === "assistant") expect(t.recovery).toBeUndefined();
		}

		// The same document, wire-confirmed: the interrupted run is real, the
		// recovery row returns.
		const confirmed = computeViewModel({ document: doc, models: [], authoritative: true });
		const a = confirmed.turns[1]!;
		if (a.kind !== "assistant") throw new Error("expected assistant turn");
		expect(a.recovery?.kind).toBe("unfinishedTurn");
	});

	it("attaches interruptedTools to the merged turn containing the dangling assistant", () => {
		// Mid-batch abort: the dangling tool-bearing assistant (a1), its one
		// answered result, and the abort marker (a2) merge into one turn —
		// the recovery targets a1, the turn carries a2's aborted stopReason
		// (the real line the buttons dock beside).
		const doc = emptyDoc();
		doc.entries["u1"] = userMsg("u1", null, "list and build");
		doc.entries["a1"] = assistantMsg("a1", "u1", {
			content: [
				{ type: "toolCall", id: "tc-ls", name: "bash", arguments: '{"command":"ls"}' },
				{ type: "toolCall", id: "tc-make", name: "bash", arguments: '{"command":"make"}' },
			],
			stopReason: "toolUse",
		});
		doc.entries["r1"] = toolResult("r1", "a1", "tc-ls");
		doc.entries["a2"] = assistantMsg("a2", "r1", { stopReason: "aborted" });
		doc.status.leafId = "a2";

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(2);
		const a = vm.turns[1]!;
		expect(a.kind).toBe("assistant");
		if (a.kind !== "assistant") return;
		expect(a.entryId).toBe("a1");
		expect(a.stopReason).toBe("aborted");
		expect(a.recovery?.kind).toBe("interruptedTools");
		expect(a.recovery?.editTarget).toEqual({ entryId: "u1", index: 0, text: "list and build" });
	});

	it("attaches unfinishedTurn to the assistant turn even when a bash entry follows it", () => {
		const doc = emptyDoc();
		doc.entries["u1"] = userMsg("u1", null, "build");
		doc.entries["a1"] = assistantMsg("a1", "u1", {
			content: [{ type: "toolCall", id: "tc-build", name: "bash", arguments: '{"command":"make"}' }],
			stopReason: "toolUse",
		});
		doc.entries["r1"] = toolResult("r1", "a1", "tc-build");
		doc.entries["b1"] = {
			kind: "bash_execution",
			id: "b1",
			parentId: "r1",
			timestamp: "2024-01-01T00:03:00Z",
			command: "git status",
			output: "clean",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			fullOutputPath: null,
			excludeFromContext: false,
		} as unknown as Document["entries"][string];
		doc.status.leafId = "b1";

		const vm = computeViewModel({ document: doc, models: [] });
		expect(vm.turns).toHaveLength(3);
		const a = vm.turns[1]!;
		expect(a.kind).toBe("assistant");
		if (a.kind !== "assistant") return;
		expect(a.stopReason).toBe("toolUse");
		expect(a.recovery).toEqual({ kind: "unfinishedTurn", editTarget: { entryId: "u1", index: 0, text: "build" } });
	});

	it("projects nothing for a healthy tail or a failure the conversation moved past", () => {
		const healthy = emptyDoc();
		healthy.entries["u1"] = userMsg("u1", null, "hello");
		healthy.entries["a1"] = assistantMsg("a1", "u1", {
			content: [{ type: "text", text: "done" }],
			stopReason: "stop",
		});
		healthy.status.leafId = "a1";
		const healthyVm = computeViewModel({ document: healthy, models: [] });
		const ha = healthyVm.turns[1]!;
		if (ha.kind !== "assistant") throw new Error("expected assistant turn");
		expect(ha.recovery).toBeUndefined();

		const moved = emptyDoc();
		moved.entries["u1"] = userMsg("u1", null, "hello");
		moved.entries["a1"] = assistantMsg("a1", "u1", { stopReason: "error", errorMessage: "529" });
		moved.entries["u2"] = userMsg("u2", "a1", "try again differently");
		moved.status.leafId = "u2";
		const movedVm = computeViewModel({ document: moved, models: [] });
		for (const t of movedVm.turns) {
			if (t.kind === "assistant") expect(t.recovery).toBeUndefined();
		}
	});
});
