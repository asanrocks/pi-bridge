// The document path grammar: one builder and one parser, and the lazy-field
// classification the wire delivery policy reads. Entry ids are opaque, so a
// path built from an id must survive a round trip even when the id contains
// the grammar's own characters.

import { describe, expect, it } from "vitest";
import {
	applyPatch,
	type Document,
	entryIdOf,
	entryPath,
	filterPatchForSocket,
	getAtPath,
	isContentBlockPath,
	isLazyFieldPath,
	isSubscribedPath,
	LAZY_FIELD_PATTERNS,
	resolveFieldPath,
	setAtPath,
	splitPath,
} from "../../src/core/index.ts";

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

describe("entryPath", () => {
	it("builds the entry root and field paths", () => {
		expect(entryPath("e1")).toBe("/entries/e1");
		expect(entryPath("e1", "content", 0, "thinking")).toBe("/entries/e1/content/0/thinking");
		expect(entryPath("e1", "details")).toBe("/entries/e1/details");
	});

	it("escapes an id the grammar would otherwise split", () => {
		expect(entryPath("a/b")).toBe("/entries/a~1b");
		expect(entryPath("a~b")).toBe("/entries/a~0b");
		expect(entryPath("a~/b", "content")).toBe("/entries/a~0~1b/content");
	});

	it("round trips an escalated id through splitPath", () => {
		const id = "tool/~/call:1";
		expect(splitPath(entryPath(id))).toEqual(["entries", id]);
		expect(splitPath(entryPath(id, "content", 3))).toEqual(["entries", id, "content", "3"]);
	});
});

describe("entryIdOf", () => {
	it("names the entry of a whole-entry path only", () => {
		expect(entryIdOf("/entries/e1")).toBe("e1");
		expect(entryIdOf(entryPath("a/b"))).toBe("a/b");
		expect(entryIdOf("/entries/e1/content/0/text")).toBeNull();
		expect(entryIdOf("/status/leafId")).toBeNull();
		expect(entryIdOf("/entries")).toBeNull();
		expect(entryIdOf("")).toBeNull();
	});
});

describe("isContentBlockPath", () => {
	it("matches one content block and nothing below it", () => {
		expect(isContentBlockPath("/entries/e1/content/0")).toBe(true);
		expect(isContentBlockPath("/entries/e1/content/12")).toBe(true);
		expect(isContentBlockPath("/entries/e1/content/0/text")).toBe(false);
		expect(isContentBlockPath("/entries/e1/content/x")).toBe(false);
		expect(isContentBlockPath("/entries/e1")).toBe(false);
	});
});

describe("splitPath", () => {
	it("treats the root forms as no segments", () => {
		expect(splitPath("")).toEqual([]);
		expect(splitPath("/")).toEqual([]);
		expect(splitPath("/status")).toEqual(["status"]);
		expect(splitPath("status/leafId")).toEqual(["status", "leafId"]);
	});
});

describe("isLazyFieldPath", () => {
	it("matches the listed roots and their object descendants", () => {
		for (const lazy of [
			"/entries/e1/content/0/thinking",
			"/entries/e1/content/0/arguments",
			"/entries/e1/content",
			"/entries/e1/details",
			"/entries/e1/sections",
		]) {
			expect(isLazyFieldPath(lazy)).toBe(true);
		}
		expect(isLazyFieldPath("/entries/e1/content/0/arguments/nested/key")).toBe(true);
		expect(isLazyFieldPath("/entries/e1/details/code")).toBe(true);
		expect(isLazyFieldPath("/entries/e1/content/0/text")).toBe(false);
		expect(isLazyFieldPath("/entries/e1/content/0/thinking/extra")).toBe(false);
		expect(isLazyFieldPath("/status/leafId")).toBe(false);
	});
	it("classifies the roots the delivery policy names", () => {
		expect(LAZY_FIELD_PATTERNS).toHaveLength(5);
	});
});

describe("isSubscribedPath", () => {
	it("matches exactly and by ancestor", () => {
		const subscriptions = new Set(["/entries/e1", "/entries/e1/content/0/arguments"]);
		expect(isSubscribedPath("/entries/e1", subscriptions)).toBe(true);
		expect(isSubscribedPath("/entries/e1/content/0/arguments", subscriptions)).toBe(true);
		expect(isSubscribedPath("/entries/e1/content/0/arguments/deep", subscriptions)).toBe(true);
		expect(isSubscribedPath("/entries/e1/content/0/text", subscriptions)).toBe(true);
		expect(isSubscribedPath("/entries/e2", subscriptions)).toBe(false);
		expect(isSubscribedPath("/entries/e2/content/0/text", subscriptions)).toBe(false);
	});
});

describe("resolveFieldPath", () => {
	it("resolves below the entry prefix", () => {
		const entry = { content: [{ text: "hello" }, { thinking: "hmm" }] };
		expect(resolveFieldPath(entry, "/entries/e1/content/0/text")).toBe("hello");
		expect(resolveFieldPath(entry, "/entries/e1/content/1/thinking")).toBe("hmm");
		expect(resolveFieldPath(entry, "/entries/e1")).toBeUndefined();
		expect(resolveFieldPath(entry, "/entries/e1/content/5/text")).toBeUndefined();
	});
});

describe("paths built for an escaped id", () => {
	it("reads and writes the entry it names", () => {
		const id = "a/b";
		const doc = setAtPath(emptyDoc(), entryPath(id), { kind: "unknown", id, parentId: null, timestamp: "" });
		expect(doc.entries[id]).toBeDefined();
		expect(getAtPath(doc, entryPath(id))).toBe(doc.entries[id]);

		const next = applyPatch(doc, [{ op: "remove", path: entryPath(id) }]);
		expect(next.entries[id]).toBeUndefined();
		expect(next).not.toBe(doc);
	});

	it("delivers a subscribed lazy field of an escaped id", () => {
		const id = "a/b";
		const doc = setAtPath(emptyDoc(), entryPath(id, "details"), { code: "x" });
		const ops = [{ op: "replace" as const, path: entryPath(id, "details"), value: { code: "x" } }];
		expect(filterPatchForSocket(ops, new Set([entryPath(id, "details")]))).toHaveLength(1);
		expect(filterPatchForSocket(ops, new Set([entryPath(id)]))).toHaveLength(1);
		expect(filterPatchForSocket(ops, new Set())).toHaveLength(0);
		expect(getAtPath(doc, entryPath(id, "details"))).toEqual({ code: "x" });
	});
});
