// ADR 17 commit 5: the IndexedDB storage adapter against a real IndexedDB
// implementation (fake-indexeddb), not a memory stand-in. Transaction atomicity,
// compare-and-set across two connections, deletion tombstones, and the degraded
// open path are the properties memory tests cannot establish.

import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import type { Entry, RepresentationFingerprint, SealedEntryReference } from "../../../../src/core/index.ts";
import { contentPayloadKey, createSessionRecordStore, deriveIndex, descriptionOf } from "../../../../src/core/index.ts";
import { createIndexedDbPersistenceStorage } from "./persistenceStorage.ts";

let counter = 0;
const freshName = () => `pi-bridge-records-test-${++counter}`;

function entry(id: string, text: string, ord: number): Entry {
	return {
		id,
		kind: "message",
		role: "user",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		ord,
		content: [{ type: "text", text }],
	};
}

async function sealedOf(sessionId: string, count: number): Promise<SealedEntryReference[]> {
	const entries = Array.from({ length: count }, (_, index) => entry(`e${index}`, `text ${index}`, index));
	const derived = await deriveIndex(sessionId, entries);
	return derived.references.filter((reference): reference is SealedEntryReference => reference.state === "sealed");
}

const ABSENT = (sessionId: string) => ({
	sessionId,
	token: "",
	count: 0,
	prefix: null,
	present: false,
});

describe("IndexedDB persistence storage", () => {
	it("is compare-and-set across two open connections", async () => {
		const name = freshName();
		const a = await createIndexedDbPersistenceStorage({ databaseName: name });
		const b = await createIndexedDbPersistenceStorage({ databaseName: name });
		const refs = await sealedOf("s1", 2);

		const first = await a.writeIndex(ABSENT("s1"), {
			kind: "replace",
			references: [refs[0] as SealedEntryReference],
		});
		expect(first.state).toBe("committed");

		const lost = await b.writeIndex(ABSENT("s1"), { kind: "replace", references: refs });
		expect(lost.state).toBe("conflict");
		if (lost.state === "conflict") expect(lost.winning?.references).toHaveLength(1);
		expect((await a.readIndex("s1"))?.references).toHaveLength(1);
	});

	it("appends, truncates, replaces, and tombstones a deleted index", async () => {
		const name = freshName();
		const storage = await createIndexedDbPersistenceStorage({ databaseName: name });
		const refs = await sealedOf("s1", 4);

		const first = await storage.writeIndex(ABSENT("s1"), {
			kind: "replace",
			references: [refs[0] as SealedEntryReference],
		});
		if (first.state !== "committed") throw new Error("expected a commit");
		const second = await storage.writeIndex(first.head, {
			kind: "append",
			references: [refs[1] as SealedEntryReference],
		});
		if (second.state !== "committed") throw new Error("expected a commit");
		expect((await storage.readIndex("s1"))?.references.map((reference) => reference.id)).toEqual(["e0", "e1"]);

		const truncated = await storage.writeIndex(second.head, { kind: "truncate", count: 1 });
		if (truncated.state !== "committed") throw new Error("expected a commit");
		expect((await storage.readIndex("s1"))?.references.map((reference) => reference.id)).toEqual(["e0"]);

		const deleted = await storage.writeIndex(truncated.head, { kind: "delete" });
		if (deleted.state !== "committed") throw new Error("expected a commit");
		const gone = await storage.readIndex("s1");
		expect(gone?.head.present).toBe(false);
		expect(gone?.references).toEqual([]);

		// The pre-delete token cannot resurrect the index.
		expect((await storage.writeIndex(truncated.head, { kind: "replace", references: refs })).state).toBe("conflict");
		expect((await storage.readIndex("s1"))?.head.present).toBe(false);
	});

	it("publishes nothing when an index transaction aborts", async () => {
		const name = freshName();
		const storage = await createIndexedDbPersistenceStorage({ databaseName: name });
		const refs = await sealedOf("s1", 4);
		const first = await storage.writeIndex(ABSENT("s1"), {
			kind: "replace",
			references: [refs[0] as SealedEntryReference],
		});
		if (first.state !== "committed") throw new Error("expected a commit");

		// The first reference writes, the second is out of order and throws: the
		// transaction aborts, so neither the new reference nor a new head survives.
		await expect(
			storage.writeIndex(first.head, {
				kind: "append",
				references: [refs[1] as SealedEntryReference, refs[3] as SealedEntryReference],
			}),
		).rejects.toThrow(/out of order/);

		const after = await storage.readIndex("s1");
		expect(after?.head.token).toBe(first.head.token);
		expect(after?.references.map((reference) => reference.id)).toEqual(["e0"]);
	});

	it("keeps immutable descriptions and payloads independent of the index", async () => {
		const name = freshName();
		const storage = await createIndexedDbPersistenceStorage({ databaseName: name });
		const refs = await sealedOf("s1", 1);
		const reference = refs[0] as SealedEntryReference;
		const key = contentPayloadKey(0);

		// Writes with no index at all.
		await storage.putPayload({
			sessionId: "s1",
			entryId: reference.id,
			representation: reference.representation,
			key,
			value: null,
		});
		await storage.putDescription({
			sessionId: "s1",
			entryId: reference.id,
			representation: reference.representation,
			description: descriptionOf(entry(reference.id, "x", 0), "sealed", 0, reference.representation),
		});
		expect(await storage.readIndex("s1")).toBeNull();
		// JSON null is a loaded value; an absent key is undefined.
		expect(await storage.readPayload("s1", reference.id, reference.representation, key)).toBeNull();
		expect(await storage.readPayload("s1", reference.id, "other" as RepresentationFingerprint, key)).toBeUndefined();
		expect(await storage.readDescription("s1", reference.id, reference.representation)).not.toBeNull();

		await storage.putPayload({
			sessionId: "s1",
			entryId: reference.id,
			representation: reference.representation,
			key,
			value: { type: "text", text: "body" },
		});
		expect(await storage.readPayload("s1", reference.id, reference.representation, key)).toEqual({
			type: "text",
			text: "body",
		});
		await storage.deletePayload("s1", reference.id, reference.representation, key);
		expect(await storage.readPayload("s1", reference.id, reference.representation, key)).toBeUndefined();
	});

	it("composes with the record store: authorize, seal, then restore", async () => {
		const name = freshName();
		const storage = await createIndexedDbPersistenceStorage({ databaseName: name });
		const store = createSessionRecordStore({ storage });
		const refs = await sealedOf("s1", 2);
		await store.authorize("s1", [refs[0] as SealedEntryReference]);

		const reference = refs[1] as SealedEntryReference;
		expect(
			await store.recordSeal("s1", {
				reference,
				description: descriptionOf(entry(reference.id, "sealed", 1), "sealed", 0, reference.representation),
				values: [{ key: contentPayloadKey(0), value: { type: "text", text: "sealed" } }],
				removedKeys: [],
			}),
		).toBe("committed");

		// A fresh store and a fresh connection restore both records offline.
		const reopened = createSessionRecordStore({
			storage: await createIndexedDbPersistenceStorage({ databaseName: name }),
		});
		const restored = await reopened.restore("s1");
		expect(restored?.references.map((candidate) => candidate.id)).toEqual(["e0", "e1"]);
		expect(restored?.cursor?.entryCount).toBe(2);
		expect(await reopened.readPayload("s1", reference.id, reference.representation, contentPayloadKey(0))).toEqual({
			type: "text",
			text: "sealed",
		});
		expect(await reopened.readDescription("s1", reference.id, reference.representation)).not.toBeNull();
	});

	it("buffers a seal that arrives before authorization and replays it after bootstrap", async () => {
		const name = freshName();
		const storage = await createIndexedDbPersistenceStorage({ databaseName: name });
		const store = createSessionRecordStore({ storage });
		const refs = await sealedOf("s1", 1);
		const reference = refs[0] as SealedEntryReference;

		// A live turn seals while the bootstrap authorization is still in flight:
		// the final records must survive rather than be dropped.
		expect(
			await store.recordSeal("s1", {
				reference,
				description: descriptionOf(entry(reference.id, "early", 0), "sealed", 0, reference.representation),
				values: [{ key: contentPayloadKey(0), value: { type: "text", text: "early" } }],
				removedKeys: [],
			}),
		).toBe("buffered");
		await store.authorize("s1", refs);

		const restored = await store.restore("s1");
		expect(restored?.references.map((candidate) => candidate.id)).toEqual(["e0"]);
		expect(restored?.cursor?.entryCount).toBe(1);
		expect(await store.readPayload("s1", reference.id, reference.representation, contentPayloadKey(0))).toEqual({
			type: "text",
			text: "early",
		});
	});

	it("round-trips a metadata hint and keeps it after reopen", async () => {
		const name = freshName();
		const storage = await createIndexedDbPersistenceStorage({ databaseName: name });
		const hint = {
			ref: { projectId: "p", sessionId: "s1", stem: "s" },
			leafId: "e0",
			name: "session",
			model: { provider: "x", modelId: "y" },
			thinkingLevel: "medium",
			isStreaming: true,
			isCompacting: false,
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: { total: 0 },
				messages: 0,
			},
			contextUsage: null,
			pendingSteer: [],
			recoverableTurn: null,
			freshness: "current" as const,
		};
		expect(await storage.readMetadata("s1")).toBeNull();
		await storage.putMetadata(hint);

		const reopened = await createIndexedDbPersistenceStorage({ databaseName: name });
		expect(await reopened.readMetadata("s1")).toEqual(hint);
		// Rewriting supersedes the hint in place.
		await reopened.putMetadata({ ...hint, name: "renamed", isStreaming: false });
		expect((await reopened.readMetadata("s1"))?.name).toBe("renamed");
	});

	it("reports an unavailable database instead of failing per operation", async () => {
		const broken = {
			open() {
				throw new Error("blocked by policy");
			},
		} as unknown as IDBFactory;
		await expect(createIndexedDbPersistenceStorage({ databaseName: freshName(), indexedDB: broken })).rejects.toThrow(
			/blocked by policy/,
		);
	});
});
