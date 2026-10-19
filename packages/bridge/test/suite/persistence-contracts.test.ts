// ADR 17 commit 1: the public persistence contracts are pure, browser-safe
// types and helpers. These tests pin the helper semantics and the shape
// invariants later slices rely on (pending vs sealed, payload states, keys).

import { describe, expect, it } from "vitest";
import type {
	EntryDescription,
	EntryReference,
	IndexHead,
	PayloadResult,
	PendingEntryReference,
	SealedEntryReference,
} from "../../src/core/index.ts";
import {
	absentIndexHead,
	contentPayloadKey,
	isPayloadAvailable,
	isPayloadTerminal,
	isSealedReference,
	SYSTEM_SECTIONS_PAYLOAD_KEY,
	TOOL_RESULT_CONTENT_PAYLOAD_KEY,
	TOOL_RESULT_DETAILS_PAYLOAD_KEY,
} from "../../src/core/index.ts";

function pending(overrides?: Partial<PendingEntryReference>): PendingEntryReference {
	return {
		id: "pending:message",
		kind: "message",
		role: "assistant",
		parentId: "user-1",
		timestamp: null,
		state: "pending",
		revision: 3,
		...overrides,
	};
}

function sealed(overrides?: Partial<SealedEntryReference>): SealedEntryReference {
	return {
		id: "entry-1",
		kind: "message",
		role: "user",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		state: "sealed",
		ord: 0,
		representation: "a".repeat(64) as SealedEntryReference["representation"],
		prefix: "b".repeat(64) as SealedEntryReference["prefix"],
		...overrides,
	};
}

describe("persistence contracts: entry references", () => {
	it("distinguishes pending from sealed references", () => {
		const references: EntryReference[] = [pending(), sealed()];
		expect(references.filter(isSealedReference)).toHaveLength(1);
		const [p, s] = references;
		expect(isSealedReference(p)).toBe(false);
		expect(isSealedReference(s)).toBe(true);
		if (isSealedReference(s)) expect(s.ord).toBe(0);
	});

	it("models pending revisions and sealed file positions separately", () => {
		const p = pending({ revision: 7 });
		expect("ord" in p).toBe(false);
		expect(p.timestamp).toBeNull();

		const s = sealed({ ord: 42 });
		expect("revision" in s).toBe(false);
		expect(s.ord).toBe(42);
	});
});

describe("persistence contracts: payload keys and results", () => {
	it("uses positional block keys plus fixed tool/system keys", () => {
		expect(contentPayloadKey(0)).toBe("block:0");
		expect(contentPayloadKey(1)).not.toBe(contentPayloadKey(0));
		expect(TOOL_RESULT_CONTENT_PAYLOAD_KEY).toBe("content");
		expect(TOOL_RESULT_DETAILS_PAYLOAD_KEY).toBe("details");
		expect(SYSTEM_SECTIONS_PAYLOAD_KEY).toBe("sections");
	});

	it("treats empty values as loaded, not unavailable", () => {
		const empty: PayloadResult = { state: "available", revision: 1, value: "" };
		const nullValue: PayloadResult = { state: "available", revision: 1, value: null };
		expect(isPayloadAvailable(empty)).toBe(true);
		expect(isPayloadAvailable(nullValue)).toBe(true);
		expect(isPayloadAvailable({ state: "unavailable", revision: 1 })).toBe(false);
	});

	it("marks terminal states only", () => {
		const results: PayloadResult[] = [
			{ state: "unavailable", revision: 1 },
			{ state: "loading", revision: 1 },
			{ state: "available", revision: 1, value: [] },
			{ state: "failed", revision: 1, error: "boom" },
			{ state: "removed" },
		];
		expect(results.map(isPayloadTerminal)).toEqual([false, false, true, true, true]);
	});
});

describe("persistence contracts: storage heads", () => {
	it("represents initial absence explicitly", () => {
		const head: IndexHead = absentIndexHead("session-1");
		expect(head).toEqual({
			sessionId: "session-1",
			token: "",
			count: 0,
			prefix: null,
			present: false,
		});
	});
});

describe("persistence contracts: descriptions", () => {
	it("carry layout separately from bodies", () => {
		const description: EntryDescription = {
			id: "entry-1",
			kind: "message",
			role: "assistant",
			state: "pending",
			revision: 2,
			representation: null,
			layout: [
				{ key: contentPayloadKey(0), type: "thinking" },
				{ key: contentPayloadKey(1), type: "text" },
			],
			hasText: true,
			stopReason: null,
		};
		expect(description.layout.map((b) => b.type)).toEqual(["thinking", "text"]);
		expect(description.representation).toBeNull();
	});
});
