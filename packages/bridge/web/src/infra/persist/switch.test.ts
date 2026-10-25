// Session-switch cache preparation (ADR 09 §Session switch, ADR 18).
//
// `prepareSwitch` is the sidebar's cache read: it turns a stored prefix into the
// cursor the next `openSession` sends, and seeds that endpoint's candidate so the
// initial-sync delta lands there instead of over the attached session.

import { describe, expect, it } from "vitest";
import { cacheRecordsOfDocument, initFromEntries } from "../../../../src/core/index.ts";
import { promoteSessionCandidate, sessionCandidatePending } from "../net/sessionCandidate.ts";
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
	it("returns the addressed scope's cursor and seeds that endpoint's candidate", async () => {
		const scope = cacheScope("remote", "proj", "sid-a");
		await (await getEntryCache()).replaceSession(scope, records("sid-a"), { name: "cached" });

		const prepared = await prepareSwitch("remote", scope, "sid-a");

		expect(prepared.cursor).toMatchObject({ sessionId: "sid-a", entryCount: 1 });
		expect(prepared.seed).not.toBeNull();
		expect(sessionCandidatePending("remote")).toBe(true);
		// The candidate belongs to that endpoint only.
		expect(sessionCandidatePending("default")).toBe(false);
		expect(promoteSessionCandidate("default", "sid-a", [])).toBeNull();
		expect(sessionCandidatePending("remote")).toBe(true);
	});

	it("produces no cursor for an unknown scope", async () => {
		const prepared = await prepareSwitch("default", cacheScope("default", "proj", "absent"), "absent");
		expect(prepared.cursor).toBeUndefined();
		expect(prepared.seed).toBeNull();
		expect(sessionCandidatePending("default")).toBe(false);
	});
});
