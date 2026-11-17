// ============================================================================
// Entry lifecycle, as a type contract and as a runtime guard.
//
// The compile-time assertions are the point: a live form may not carry an
// `ord`, a persisted entry may not omit one, and neither may be manufactured
// by a direct cast. `@ts-expect-error` turns a regression into a build error.
// ============================================================================

import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	applyEvent,
	applyPatch,
	type Document,
	initFromEntries,
	isEntrySealed,
	type LiveEntry,
	type PersistedEntry,
} from "../../src/core/index.ts";

const userFile = {
	type: "message",
	id: "u1",
	parentId: null,
	timestamp: "2026-01-01T00:00:00Z",
	message: { role: "user", content: "hello" },
} as unknown as SessionEntry;

function liveForm(): { document: Document; entry: LiveEntry } {
	const patch = applyEvent(initFromEntries([]), {
		type: "message_start",
		entryId: "live",
		message: { role: "user", content: "hello" },
	} as unknown as AgentSessionEvent);
	if (patch === null) throw new Error("expected a live form");
	const document = applyPatch(initFromEntries([]), patch.ops);
	const entry = document.entries.live;
	if (entry === undefined || isEntrySealed(entry)) throw new Error("expected an unsealed entry");
	return { document, entry };
}

describe("entry lifecycle types", () => {
	it("narrows a persisted entry to a required ord", () => {
		const entry = initFromEntries([userFile]).entries.u1;
		if (entry === undefined) throw new Error("missing fixture");
		expect(isEntrySealed(entry)).toBe(true);
		if (!isEntrySealed(entry)) throw new Error("expected a persisted entry");
		const ord: number = entry.ord;
		expect(ord).toBe(0);
	});

	it("rejects the states the union makes unrepresentable", () => {
		const { entry } = liveForm();
		expect(entry.isSealed).toBe(false);
		expect(entry.ord).toBeUndefined();

		// @ts-expect-error a live form has no file position
		const liveWithOrd: LiveEntry = { ...entry, ord: 0 };
		expect(liveWithOrd.isSealed).toBe(false);

		const persisted: PersistedEntry = initFromEntries([userFile]).entries.u1 as PersistedEntry;
		// @ts-expect-error a persisted entry must carry its file position
		const withoutOrd: PersistedEntry = { ...persisted, ord: undefined };
		expect(withoutOrd.id).toBe("u1");

		// @ts-expect-error a live form cannot be asserted into the persisted lifecycle
		const forged: PersistedEntry = entry as PersistedEntry;
		expect(forged.id).toBe("live");
	});
});
