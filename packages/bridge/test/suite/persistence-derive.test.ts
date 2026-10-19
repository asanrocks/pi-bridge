// ADR 17 commit 7: persistence derivation. Content revisions (representation
// and cumulative prefix fingerprints), references, layout/payload keys, and
// descriptions are pure functions over an Entry; the fingerprint is
// deterministic, excludes `ord`, and reacts to any content change.

import { describe, expect, it } from "vitest";
import type {
	Entry,
	EntryReference,
	MessageEntry,
	PendingEntryReference,
	ToolResultEntry,
} from "../../src/core/index.ts";
import {
	canonicalJson,
	contentPayloadKey,
	deriveIndex,
	descriptionOf,
	layoutOf,
	payloadAt,
	payloadKeysOf,
	pendingReference,
	prefixFingerprint,
	representationFingerprint,
	representationJson,
	sealedReference,
	TOOL_RESULT_CONTENT_PAYLOAD_KEY,
	TOOL_RESULT_DETAILS_PAYLOAD_KEY,
} from "../../src/core/index.ts";

function assistant(over?: Partial<MessageEntry>): MessageEntry {
	return {
		id: "asst-1",
		parentId: "user-1",
		timestamp: "2026-01-01T00:00:02.000Z",
		kind: "message",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "plan" },
			{ type: "text", text: "hello" },
			{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "/a" } },
		],
		stopReason: "toolUse",
		...over,
	};
}

function toolResult(over?: Partial<ToolResultEntry>): ToolResultEntry {
	return {
		id: "tr-1",
		parentId: "asst-1",
		timestamp: "2026-01-01T00:00:03.000Z",
		kind: "tool_result",
		toolCallId: "tc-1",
		toolName: "read",
		content: [{ type: "text", text: "file contents" }],
		details: { path: "/a", lines: 3 },
		isError: false,
		...over,
	};
}

describe("canonical JSON and representation fingerprints", () => {
	it("sorts object keys recursively and preserves array order", () => {
		expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
		expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]");
	});

	it("excludes ord from the representation", () => {
		const a = assistant({ ord: 0 });
		const b = assistant({ ord: 42 });
		expect(representationJson(a)).toBe(representationJson(b));
	});

	it("is stable for equal content and sensitive to content changes", async () => {
		const first = await representationFingerprint(assistant());
		const second = await representationFingerprint(assistant());
		expect(first).toBe(second);

		const changed = await representationFingerprint(assistant({ content: [{ type: "text", text: "hello!" }] }));
		expect(changed).not.toBe(first);
	});

	it("covers deferred payload slots", () => {
		const withDetails = representationJson(toolResult());
		const withoutDetails = representationJson(toolResult({ details: null }));
		expect(withDetails).not.toBe(withoutDetails);
	});
});

describe("cumulative prefix fingerprints", () => {
	it("reproduces an unchanged chain and reacts to any link", async () => {
		const a = assistant();
		const b = toolResult();
		const ra = await representationFingerprint(a);
		const rb = await representationFingerprint(b);
		const p1 = await prefixFingerprint("sess-1", null, 0, a.id, ra);
		const p2 = await prefixFingerprint("sess-1", p1, 1, b.id, rb);
		expect(await prefixFingerprint("sess-1", null, 0, a.id, ra)).toBe(p1);
		expect(await prefixFingerprint("sess-1", p1, 1, b.id, rb)).toBe(p2);

		// A changed earlier representation changes the later prefix.
		const raChanged = await representationFingerprint(assistant({ content: [{ type: "text", text: "different" }] }));
		const p1Changed = await prefixFingerprint("sess-1", null, 0, a.id, raChanged);
		expect(p1Changed).not.toBe(p1);
		const p2Changed = await prefixFingerprint("sess-1", p1Changed, 1, b.id, rb);
		expect(p2Changed).not.toBe(p2);
	});
});

describe("references, layout, and descriptions", () => {
	it("derives pending and sealed references", () => {
		const entry = assistant({ timestamp: null as unknown as string });
		const pending: PendingEntryReference = pendingReference(entry, 3);
		expect(pending.state).toBe("pending");
		expect(pending.revision).toBe(3);
		expect(pending.timestamp).toBeNull();

		const sealed = sealedReference(assistant(), 2, "a".repeat(64) as never, "b".repeat(64) as never);
		expect(sealed.state).toBe("sealed");
		expect(sealed.ord).toBe(2);
		expect(sealed.parentId).toBe("user-1");
	});

	it("lists content layout and payload keys per kind", () => {
		expect(layoutOf(assistant()).map((b) => b.type)).toEqual(["thinking", "text", "toolCall"]);
		expect(payloadKeysOf(assistant())).toEqual(["block:0", "block:1", "block:2"]);

		expect(layoutOf(toolResult())).toEqual([{ key: "content", type: "text" }]);
		expect(payloadKeysOf(toolResult())).toEqual(["content", "details"]);
		expect(payloadAt(toolResult(), TOOL_RESULT_CONTENT_PAYLOAD_KEY)).toEqual([
			{ type: "text", text: "file contents" },
		]);
		expect(payloadAt(toolResult(), TOOL_RESULT_DETAILS_PAYLOAD_KEY)).toEqual({ path: "/a", lines: 3 });
	});

	it("resolves positional block payloads", () => {
		expect(payloadAt(assistant(), contentPayloadKey(1))).toEqual({ type: "text", text: "hello" });
		expect(payloadAt(assistant(), contentPayloadKey(9))).toBeUndefined();
	});

	it("describes assistant recovery facts without bodies", () => {
		const description = descriptionOf(assistant(), "sealed", 0, "a".repeat(64) as never);
		expect(description.kind).toBe("message");
		expect(description.hasText).toBe(true);
		expect(description.stopReason).toBe("toolUse");
		expect(description.toolCalls).toEqual([{ id: "tc-1", name: "read" }]);
		expect(description.preview).toBe("hello");
		expect(description.representation).toBe("a".repeat(64));
	});

	it("clamps history previews to one line and 80 characters", () => {
		const long = "x".repeat(200);
		const entry: Entry = {
			id: "u-1",
			parentId: null,
			timestamp: "t",
			kind: "message",
			role: "user",
			content: [{ type: "text", text: `${long}\nsecond line` }],
		};
		const description = descriptionOf(entry, "sealed", 0, null);
		expect(description.preview).toBe("x".repeat(80));
	});

	it("derives an ordered sealed index plus pending references", async () => {
		const sealedA = assistant({ id: "a", ord: 0 });
		const sealedB = toolResult({ id: "b", ord: 1 });
		const pending = assistant({ id: "pending:message", parentId: "b", timestamp: null as unknown as string });
		const index = await deriveIndex("sess-1", [sealedB, pending, sealedA]);
		const refs = index.references;
		expect(refs.map((r) => [r.id, r.state])).toEqual([
			["a", "sealed"],
			["b", "sealed"],
			["pending:message", "pending"],
		]);
		const sealed = refs.filter((r) => r.state === "sealed");
		const prefixOf = (reference: EntryReference): string | undefined =>
			reference.state === "sealed" ? reference.prefix : undefined;
		expect(sealed[0]?.ord).toBe(0);
		expect(sealed[1]?.ord).toBe(1);
		expect(prefixOf(sealed[0] as EntryReference)).not.toBe(prefixOf(sealed[1] as EntryReference));
		expect(index.representations.get("a")).toBe(sealed[0]?.state === "sealed" ? sealed[0].representation : undefined);

		// Reproducible for unchanged content; a change moves the later prefix.
		const again = await deriveIndex("sess-1", [sealedA, sealedB]);
		expect(again.references.map(prefixOf)).toEqual(sealed.map((r) => prefixOf(r as EntryReference)));
		const changed = await deriveIndex("sess-1", [
			assistant({ id: "a", ord: 0, content: [{ type: "text", text: "x" }] }),
			sealedB,
		]);
		expect(prefixOf(changed.references[1] as EntryReference)).not.toBe(prefixOf(sealed[1] as EntryReference));
	});

	it("describes tool linkage and default kind kinds", () => {
		expect(descriptionOf(toolResult(), "sealed", 0, null).toolResult).toEqual({
			toolCallId: "tc-1",
			toolName: "read",
			isError: false,
		});
		const label: Entry = { id: "l-1", parentId: null, timestamp: "t", kind: "label", targetId: "u-1", label: "mine" };
		expect(descriptionOf(label, "sealed", 0, null).label).toBe("mine");
		const custom: Entry = {
			id: "c-1",
			parentId: null,
			timestamp: "t",
			kind: "custom",
			customType: "note",
			data: null,
		};
		expect(descriptionOf(custom, "sealed", 0, null).sourceType).toBe("note");
	});
});
