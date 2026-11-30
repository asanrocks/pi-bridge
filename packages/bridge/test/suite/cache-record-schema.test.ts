// The cache record's runtime schema, checked against the declared projection.
//
// `protocol/cache-record.ts` derives its schema from the wire entry schema by
// intersecting the persisted arm with the stripped fields. This file pins the
// two properties that derivation is for:
//
//   - every kind's declared cache projection is admitted, so the schema cannot
//     drift into refusing a record the policy itself writes;
//   - the forms the projection deliberately excludes (a live entry, a pulled
//     lazy field, an unknown key from another format) are refused.
//
// The fixtures are `satisfies CacheEntry`, so a kind whose TypeScript shape
// changes fails here as a compile error before the runtime assertion matters.

import { describe, expect, it } from "vitest";
import {
	type CacheEntry,
	type CacheEntryRecord,
	decodeCacheRecord,
	decodeCacheRecords,
	isCacheEntry,
} from "../../src/core/index.ts";

const base = {
	id: "e1",
	parentId: null,
	timestamp: "2024-01-01T00:00:00Z",
	isSealed: true,
	ord: 0,
} as const;

const usage = {
	input: 1,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 3,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const;

/** One legal projection per entry kind. Typed as `CacheEntry`, so the fixture
 * and the declaration cannot disagree. */
const projections: Record<string, CacheEntry> = {
	message: {
		...base,
		kind: "message",
		role: "user",
		content: [{ type: "text", text: "hello" }],
	},
	toolResult: {
		...base,
		kind: "tool_result",
		toolCallId: "call-1",
		toolName: "read",
		content: null,
		details: null,
		isError: false,
	},
	bashExecution: {
		...base,
		kind: "bash_execution",
		command: "ls",
		output: "a\nb",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		fullOutputPath: null,
		excludeFromContext: false,
	},
	compaction: {
		...base,
		kind: "compaction",
		summary: "summary",
		firstKeptEntryId: "e0",
		tokensBefore: 12,
		usage,
		details: null,
		fromHook: false,
	},
	branchSummary: {
		...base,
		kind: "branch_summary",
		fromId: "e0",
		summary: "summary",
		details: null,
		fromHook: false,
	},
	modelChange: { ...base, kind: "model_change", provider: "p", modelId: "m" },
	thinkingLevelChange: { ...base, kind: "thinking_level_change", thinkingLevel: "high" },
	label: { ...base, kind: "label", targetId: "e0" },
	sessionInfo: { ...base, kind: "session_info", name: "named" },
	custom: { ...base, kind: "custom", customType: "note", data: { a: 1 } },
	customMessage: {
		...base,
		kind: "custom_message",
		customType: "note",
		content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
		details: null,
		display: true,
	},
	unknown: { ...base, kind: "unknown", sourceType: "future_kind", data: [1, 2] },
	internal: { ...base, kind: "internal", sourceType: "context_edit" },
};

function recordOf(entry: CacheEntry): CacheEntryRecord {
	return { sessionId: "s", ord: entry.ord, entryId: entry.id, entry };
}

describe("cache entry projection", () => {
	it("admits every kind's declared projection", () => {
		for (const [kind, entry] of Object.entries(projections)) {
			expect(isCacheEntry(entry), kind).toBe(true);
		}
	});

	it("refuses the live form of an entry", () => {
		const { ord: _ord, ...live } = projections.message as CacheEntry & { ord: number };
		expect(isCacheEntry({ ...live, isSealed: false })).toBe(false);
	});

	it("refuses a missing position", () => {
		const { ord: _ord, ...noOrd } = projections.message as CacheEntry & { ord: number };
		expect(isCacheEntry(noOrd)).toBe(false);
	});

	it("refuses a pulled thinking block", () => {
		expect(
			isCacheEntry({
				...projections.message,
				content: [{ type: "thinking", thinking: "reasoning" }],
			}),
		).toBe(false);
	});

	it("refuses a pulled tool-call argument object", () => {
		expect(
			isCacheEntry({
				...projections.message,
				content: [{ type: "toolCall", id: "c", name: "read", arguments: { path: "a" } }],
			}),
		).toBe(false);
	});

	it("refuses a filled system-prompt diff", () => {
		expect(isCacheEntry({ ...projections.message, sections: { section: "text" } })).toBe(false);
	});

	it("refuses a key the projection does not declare", () => {
		// The field walk this replaced ignored unknown keys; a row written by
		// another cache format is now dropped instead of half-trusted.
		expect(isCacheEntry({ ...projections.message, fromOlderFormat: true })).toBe(false);
	});

	it("admits the optional assistant metadata when present", () => {
		expect(
			isCacheEntry({
				...projections.message,
				role: "assistant",
				model: "m",
				responseId: null,
				usage,
				durationMs: 12,
			}),
		).toBe(true);
	});

	it("refuses metadata of the wrong kind", () => {
		expect(isCacheEntry({ ...projections.message, api: 7 })).toBe(false);
	});
});

describe("cache record decode", () => {
	it("accepts a record whose keys agree with its entry", () => {
		const record = recordOf(projections.message);
		expect(decodeCacheRecord("s", record)).toEqual(record);
	});

	it("drops a record stored under another session", () => {
		expect(decodeCacheRecord("other", recordOf(projections.message))).toBeNull();
	});

	it("drops a record whose entry id disagrees with its key", () => {
		const record = recordOf(projections.message);
		expect(decodeCacheRecord("s", { ...record, entryId: "e2" })).toBeNull();
	});

	it("drops a record whose entry position disagrees with its key", () => {
		const record = recordOf(projections.message);
		expect(decodeCacheRecord("s", { ...record, ord: 3 })).toBeNull();
	});

	it("drops a record whose position is not a whole number", () => {
		const record = recordOf(projections.message);
		expect(decodeCacheRecord("s", { ...record, ord: 0.5 })).toBeNull();
		expect(decodeCacheRecord("s", { ...record, ord: -1 })).toBeNull();
	});

	it("drops untrusted values without throwing", () => {
		for (const value of [null, undefined, 7, "s", [], {}, { sessionId: "s" }]) {
			expect(decodeCacheRecord("s", value)).toBeNull();
		}
	});

	it("keeps the trustworthy rows of a load", () => {
		const good = recordOf(projections.message);
		const decoded = decodeCacheRecords("s", [good, { sessionId: "s" }, "junk"]);
		expect(decoded).toEqual([good]);
	});
});
