// The document write constructors: one address and one cast per write, and the
// field/value tie that makes a renamed status field a build error rather than a
// patch nothing reads (ADR 26's derivation rule).

import { describe, expect, it } from "vitest";
import type { Document, Entry } from "../../src/core/document/contract.ts";
import {
	applyPatch,
	applyStatus,
	deriveStatus,
	entryAddOp,
	entryRemoveOp,
	isStatusPath,
	STATUS_PATH,
	statusOp,
} from "../../src/core/document/index.ts";

/** The empty document the model itself derives: no entries, no invented status. */
function emptyDocument(): Document {
	return { status: deriveStatus({}), entries: {} };
}

function liveMessage(id: string): Entry {
	return {
		kind: "message",
		id,
		parentId: null,
		timestamp: "",
		isSealed: false,
		role: "user",
		content: [{ type: "text", text: "hi" }],
	};
}

describe("statusOp", () => {
	it("addresses the field under the status root", () => {
		expect(statusOp("thinkingLevel", "high")).toEqual({
			op: "replace",
			path: `${STATUS_PATH}/thinkingLevel`,
			value: "high",
		});
	});

	it("takes the field's own value type, not any JsonValue", () => {
		// @ts-expect-error a boolean is not a thinking level
		statusOp("thinkingLevel", true);
		// @ts-expect-error the field name is checked against Status
		statusOp("notAStatusField", 1);
		expect(true).toBe(true);
	});

	it("rejects an absent optional field, while keeping that field's own empty form", () => {
		// @ts-expect-error `undefined` is an absent field, not a value to publish
		statusOp("inFlightTools", undefined);
		// @ts-expect-error same for the nullable recovery kind
		statusOp("recoverableTurn", undefined);

		// The valid optional payloads stay accepted: no tools in flight, and a
		// tail that is not recoverable.
		expect(statusOp("inFlightTools", {}).value).toEqual({});
		expect(statusOp("recoverableTurn", null).value).toBeNull();
	});

	it("carries a null leaf as a value, not as an absent path", () => {
		expect(statusOp("leafId", null).value).toBeNull();
	});
});

describe("isStatusPath", () => {
	it("accepts the root and its fields, and nothing that merely shares a prefix", () => {
		expect(isStatusPath(STATUS_PATH)).toBe(true);
		expect(isStatusPath(`${STATUS_PATH}/model`)).toBe(true);
		expect(isStatusPath("/statuses/model")).toBe(false);
		expect(isStatusPath("/entries/abc")).toBe(false);
	});
});

describe("applyStatus", () => {
	it("returns a new root that agrees with the op it was given", () => {
		const before = emptyDocument();
		const op = statusOp("name", "new");
		const after = applyStatus(before, op);

		expect(after).not.toBe(before);
		expect(after.status.name).toBe("new");
		// The same op a client receives describes the same change.
		expect(applyPatch(before, [op])).toEqual(after);
	});
});

describe("entry writes", () => {
	it("addresses an entry root by its id", () => {
		const entry = liveMessage("abc");
		expect(entryAddOp(entry)).toEqual({ op: "add", path: "/entries/abc", value: entry });
		expect(entryRemoveOp("abc")).toEqual({ op: "remove", path: "/entries/abc" });
	});

	it("escapes an id that carries a path separator", () => {
		expect(entryRemoveOp("a/b").path).toBe("/entries/a~1b");
	});

	it("applies as an add and then a remove that restores the empty root", () => {
		const document = emptyDocument();
		const withEntry = applyPatch(document, [entryAddOp(liveMessage("abc"))]);
		expect(withEntry.entries.abc).toBeDefined();
		expect(applyPatch(withEntry, [entryRemoveOp("abc")]).entries).toEqual({});
	});
});
