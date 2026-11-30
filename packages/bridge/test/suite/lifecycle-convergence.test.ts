// ============================================================================
// Lifecycle convergence: live form → seal → late stream → settle → rewrite,
// then cache and initial sync must describe the same entries. The oracle is
// equality between the projection's typed view, the cache record set, and the
// frame a reconnecting client receives.
// ============================================================================

import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	applyPatch,
	buildInitialSync,
	cacheRecordsOfDocument,
	computeCursor,
	createProjectionView,
	initFromEntries,
	isEntrySealed,
	planCacheWrites,
	seedDocument,
	validateCursor,
} from "../../src/core/index.ts";
import { createDriver } from "./projection-driver.ts";

const ts = (i: number) => new Date(1_700_000_000_000 + i * 1000).toISOString();

function userFile(id: string, parentId: string | null, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: ts(0),
		message: { role: "user", content: text, timestamp: 0 },
	} as unknown as SessionEntry;
}

function assistantFile(id: string, parentId: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: ts(1),
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "faux",
			provider: "faux",
			model: "faux-1",
			stopReason: "stop",
			timestamp: 0,
		},
	} as unknown as SessionEntry;
}

const REF = { projectId: "p", sessionId: "s", stem: "2026-01-01_s" };

function startEvent(entryId: string, role: "user" | "assistant", text: string): AgentSessionEvent {
	return {
		type: "message_start",
		entryId,
		message: { role, content: text, timestamp: 0 },
	} as unknown as AgentSessionEvent;
}

function textDelta(entryId: string, index: number, delta: string): AgentSessionEvent {
	return {
		type: "message_update",
		entryId,
		assistantMessageEvent: { type: "text_delta", contentIndex: index, delta },
	} as unknown as AgentSessionEvent;
}

describe("entry lifecycle convergence", () => {
	it("seals a live form in place, ignores a late stream, and settles an abandoned form", () => {
		const driver = createDriver(initFromEntries([]));
		driver.applyEvent(startEvent("u1", "user", "hello"));
		expect(isEntrySealed(driver.document.entries.u1!)).toBe(false);

		driver.refresh([userFile("u1", null, "hello")], "u1");
		expect(isEntrySealed(driver.document.entries.u1!)).toBe(true);
		expect(driver.document.entries.u1?.parentId).toBeNull();

		const sealed = driver.document;
		expect(driver.applyEvent(textDelta("u1", 0, " LATE"))).toBeNull();
		expect(driver.document).toBe(sealed);

		driver.applyEvent(startEvent("a2", "assistant", ""));
		driver.applyEvent(textDelta("a2", 0, "partial"));
		expect(driver.document.entries.a2).toBeDefined();
		driver.settle();
		expect(driver.document.entries.a2).toBeUndefined();
		expect(driver.document.status.leafId).toBe("u1");
	});

	it("keeps the projection view, cache records, and a reconnect frame in agreement", () => {
		const driver = createDriver(initFromEntries([]));
		driver.applyEvent(startEvent("u1", "user", "hello"));
		driver.refresh([userFile("u1", null, "hello")], "u1");
		driver.applyEvent(startEvent("a1", "assistant", ""));
		driver.applyEvent(textDelta("a1", 0, "answer"));

		const midTurn = createProjectionView(driver.document);
		expect(midTurn.persisted.map((e) => e.id)).toEqual(["u1"]);
		expect(midTurn.live.map((e) => e.id)).toEqual(["a1"]);

		const cache = cacheRecordsOfDocument("s", driver.document);
		expect(cache.map((r) => r.entryId)).toEqual(["u1"]);
		const cursor = computeCursor(cache);
		expect(cursor).toEqual({ sessionId: "s", lastKnownId: "u1", entryCount: 1 });
		expect(validateCursor(midTurn.persisted, cursor!, "s")).toBe(true);

		const frame = buildInitialSync(midTurn, REF, cursor);
		if (frame.kind !== "patch") throw new Error("expected a cursor patch");
		const reconnected = applyPatch(seedDocument(cache), frame.ops);
		expect(reconnected.entries.u1?.id).toBe("u1");
		expect(isEntrySealed(reconnected.entries.u1!)).toBe(true);
		expect(reconnected.entries.a1?.id).toBe("a1");
		expect(isEntrySealed(reconnected.entries.a1!)).toBe(false);

		// The persisted suffix arrives at the next refresh; the cached prefix is
		// still exactly the persisted partition and only the new entry is written.
		const before = driver.document;
		driver.refresh([userFile("u1", null, "hello"), assistantFile("a1", "u1", "answer")], "a1");
		const writes = planCacheWrites("s", before, driver.document);
		expect(writes.map((r) => r.entryId)).toEqual(["a1"]);
		const seeded = seedDocument(cacheRecordsOfDocument("s", driver.document));
		expect(seeded.entries.a1?.id).toBe("a1");
	});

	it("removes the old list on a wholesale rewrite before caching or syncing", () => {
		const driver = createDriver(initFromEntries([]));
		driver.refresh([userFile("u1", null, "hello"), assistantFile("a1", "u1", "answer")], "a1");
		driver.rewrite([userFile("u1", null, "hello"), userFile("b2", "u1", "other branch")], "b2");

		const view = createProjectionView(driver.document);
		expect(view.persisted.map((e) => e.id)).toEqual(["u1", "b2"]);
		expect(driver.document.entries.a1).toBeUndefined();

		const cache = cacheRecordsOfDocument("s", driver.document);
		expect(cache.map((r) => r.entryId)).toEqual(["u1", "b2"]);
		const cursor = computeCursor(cache);
		expect(validateCursor(view.persisted, cursor!, "s")).toBe(true);
		const delta = buildInitialSync(view, REF, { sessionId: "s", lastKnownId: "u1", entryCount: 1 });
		if (delta.kind !== "patch") throw new Error("expected a cursor patch");
		const added = delta.ops.filter((op) => op.op === "add").map((op) => op.path);
		expect(added).toEqual(["/entries/b2"]);
	});
});
