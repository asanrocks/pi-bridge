// Session-switch cache preparation (ADR 09 §Session switch, ADR 18).
//
// `prepareSwitch` is the sidebar's cache read: it turns a stored prefix into the
// cursor the next `openSession` sends and the seed document the new
// observation's Mirror starts from. The previous observation keeps painting
// until that Mirror's initial sync commits, so nothing here touches the view.

import { describe, expect, it } from "vitest";
import { cacheRecordsOfDocument, initFromEntries } from "../../../../src/core/index.ts";
import { getEntryCache, prepareSwitch } from "./entryCache.ts";
import { cacheScope } from "./scope.ts";

function records(sessionId: string) {
	const doc = initFromEntries([
		{
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
		},
	] as never);
	return cacheRecordsOfDocument(sessionId, doc);
}

describe("prepareSwitch", () => {
	it("returns the addressed scope's cursor and seed", async () => {
		const scope = cacheScope("remote", "proj", "sid-a");
		await (await getEntryCache()).replaceSession(scope, records("sid-a"), { name: "cached" });

		const prepared = await prepareSwitch(scope);

		expect(prepared.cursor).toMatchObject({ sessionId: "sid-a", entryCount: 1 });
		expect(prepared.seed).not.toBeNull();
		// The seed is the addressed scope's content, not another daemon's copy.
		expect(prepared.seed?.status.name).toBe("cached");
	});

	it("produces no cursor or seed for an unknown scope", async () => {
		const prepared = await prepareSwitch(cacheScope("default", "proj", "absent"));
		expect(prepared.cursor).toBeUndefined();
		expect(prepared.seed).toBeNull();
	});
});
