// Endpoint-scoped client state (ADR 18).
//
// Two daemons can serve the same Project name and even copied Session files
// with equal durable ids. Everything the client keeps locally is therefore
// scoped by endpoint: the cache key, the observation Mirror, and the draft slot.
// These tests pin that separation where it is cheapest to check — the pure key
// and the in-memory store — so a wrong scope is a failing test rather than a
// contaminated session in a browser.

import { describe, expect, it } from "vitest";
import {
	type CacheEntryRecord,
	cacheRecordsOfDocument,
	InMemoryEntryCacheStore,
	initFromEntries,
} from "../../../../src/core/index.ts";
import { getEntryCache, prepareSwitch } from "./entryCache.ts";
import { cacheScope } from "./scope.ts";

const SESSION_ID = "shared-session-id";

function recordsFor(text: string): CacheEntryRecord[] {
	const doc = initFromEntries([
		{
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
		},
	] as never);
	return cacheRecordsOfDocument(SESSION_ID, doc);
}

describe("cacheScope", () => {
	it("names the daemon, the Project, and the durable id", () => {
		expect(cacheScope("default", "p1", "s1")).not.toBe(cacheScope("bar", "p1", "s1"));
		expect(cacheScope("bar", "p1", "s1")).not.toBe(cacheScope("bar", "p2", "s1"));
		expect(cacheScope("bar", "p1", "s1")).toBe(cacheScope("bar", "p1", "s1"));
	});

	it("keeps equal session ids in different Projects independent", async () => {
		const store = new InMemoryEntryCacheStore();
		// One daemon, two Workers, one copied Session file.
		const first = cacheScope("default", "foo", SESSION_ID);
		const second = cacheScope("default", "bar", SESSION_ID);

		await store.replaceSession(first, recordsFor("foo content"));
		await store.replaceSession(second, recordsFor("bar content"));

		const firstRecords = await store.loadSession(first);
		const secondRecords = await store.loadSession(second);
		expect(firstRecords.records[0]?.entry).not.toBe(secondRecords.records[0]?.entry);
	});

	it("keeps equal session ids on different daemons independent", async () => {
		const store = new InMemoryEntryCacheStore();
		const local = cacheScope("default", "proj", SESSION_ID);
		const remote = cacheScope("bar", "proj", SESSION_ID);

		await store.replaceSession(local, recordsFor("local content"));
		await store.replaceSession(remote, recordsFor("remote content"));

		const localRecords = await store.loadSession(local);
		const remoteRecords = await store.loadSession(remote);
		expect(localRecords.records).toHaveLength(1);
		expect(remoteRecords.records).toHaveLength(1);
		expect(localRecords.records[0]?.entry).not.toBe(remoteRecords.records[0]?.entry);
		// The records still carry the real durable id: prefix validation compares
		// that against the server's answer, so the scope must not leak into it.
		expect(localRecords.records[0]?.sessionId).toBe(SESSION_ID);
		expect(remoteRecords.records[0]?.sessionId).toBe(SESSION_ID);
	});

	it("scopes the cache, so equal ids cannot share records across daemons or Projects", async () => {
		const store = new InMemoryEntryCacheStore();
		const local = cacheScope("default", "proj", SESSION_ID);
		const sibling = cacheScope("default", "other", SESSION_ID);
		const remote = cacheScope("bar", "proj", SESSION_ID);

		await store.replaceSession(local, recordsFor("local"));
		// A seed loaded for another scope is a different record set: the switch
		// reads only the scope it is opening, so one Session's records can never
		// seed another address.
		expect((await store.loadSession(sibling)).records).toHaveLength(0);
		expect((await store.loadSession(remote)).records).toHaveLength(0);
		expect((await store.loadSession(local)).records).toHaveLength(1);
	});

	it("prepares a switch only inside the scope that holds the records", async () => {
		const store = await getEntryCache();
		const scope = cacheScope("default", "prepared", SESSION_ID);
		await store.replaceSession(scope, recordsFor("prepared"));

		const hit = await prepareSwitch("default", scope, SESSION_ID);
		expect(hit.cursor).toMatchObject({ sessionId: SESSION_ID, lastKnownId: "e1", entryCount: 1 });
		expect(hit.seed).not.toBeNull();

		const miss = await prepareSwitch("default", cacheScope("default", "elsewhere", SESSION_ID), SESSION_ID);
		expect(miss.cursor).toBeUndefined();
		expect(miss.seed).toBeNull();
	});
});
