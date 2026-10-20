// ADR 17 commit 4: the persisted record layer. These tests pin the storage
// contract (compare-and-set with never-reused tokens, append/truncate/replace/
// delete, explicit absence) and the record store that owns a session's sealed
// index, final descriptions, and immutable payloads: bootstrap, consecutive
// appends without revalidation, conflict suspension, membership repair, and
// failure that never advances the cursor.

import { describe, expect, it } from "vitest";
import type {
	Entry,
	PayloadKey,
	PersistenceStorage,
	RepresentationFingerprint,
	RepresentationVersion,
	SealedEntryReference,
} from "../../src/core/index.ts";
import {
	contentPayloadKey,
	createMemoryPersistenceDatabase,
	createMemoryPersistenceStorage,
	createSessionRecordStore,
	deriveIndex,
	descriptionOf,
	REPRESENTATION_VERSION,
} from "../../src/core/index.ts";

const SESSION = "session-1";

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

async function sealedOf(count: number, prefix = "e"): Promise<SealedEntryReference[]> {
	const entries = Array.from({ length: count }, (_, index) => entry(`${prefix}${index}`, `text ${index}`, index));
	const derived = await deriveIndex(SESSION, entries);
	return derived.references.filter((reference): reference is SealedEntryReference => reference.state === "sealed");
}

describe("memory persistence storage: conditional writes", () => {
	it("is compare-and-set across two handles over one database", async () => {
		const db = createMemoryPersistenceDatabase();
		const a = createMemoryPersistenceStorage(db);
		const b = createMemoryPersistenceStorage(db);
		const refs = await sealedOf(2);

		const absent = { sessionId: SESSION, token: "", count: 0, prefix: null, present: false };
		const written = await a.writeIndex(absent, { kind: "replace", references: [refs[0] as SealedEntryReference] });
		expect(written.state).toBe("committed");

		// B still holds the absent head: it must lose without changing anything.
		const lost = await b.writeIndex(absent, { kind: "replace", references: refs });
		expect(lost.state).toBe("conflict");
		if (lost.state === "conflict") {
			expect(lost.winning?.references).toHaveLength(1);
			expect(lost.winning?.head.count).toBe(1);
		}
		expect((await b.readIndex(SESSION))?.references).toHaveLength(1);
	});

	it("appends contiguously, truncates, replaces, and leaves a deletion tombstone", async () => {
		const db = createMemoryPersistenceDatabase();
		const storage = createMemoryPersistenceStorage(db);
		const refs = await sealedOf(4);

		const absent = { sessionId: SESSION, token: "", count: 0, prefix: null, present: false };
		const first = await storage.writeIndex(absent, {
			kind: "replace",
			references: [refs[0] as SealedEntryReference],
		});
		if (first.state !== "committed") throw new Error("expected a commit");

		// A gap is refused (append must stay contiguous).
		await expect(
			storage.writeIndex(first.head, { kind: "append", references: [refs[2] as SealedEntryReference] }),
		).rejects.toThrow(/out of order/);

		const appended = await storage.writeIndex(first.head, {
			kind: "append",
			references: [refs[1] as SealedEntryReference],
		});
		if (appended.state !== "committed") throw new Error("expected a commit");
		expect((await storage.readIndex(SESSION))?.references.map((ref) => ref.id)).toEqual(["e0", "e1"]);

		const truncated = await storage.writeIndex(appended.head, { kind: "truncate", count: 1 });
		if (truncated.state !== "committed") throw new Error("expected a commit");
		expect((await storage.readIndex(SESSION))?.references).toHaveLength(1);

		const deleted = await storage.writeIndex(truncated.head, { kind: "delete" });
		if (deleted.state !== "committed") throw new Error("expected a commit");
		const gone = await storage.readIndex(SESSION);
		expect(gone?.head.present).toBe(false);
		expect(gone?.references).toHaveLength(0);

		// A stale writer holding the pre-delete token cannot recreate the index.
		const stale = await storage.writeIndex(truncated.head, { kind: "replace", references: refs });
		expect(stale.state).toBe("conflict");
		expect((await storage.readIndex(SESSION))?.head.present).toBe(false);
	});

	it("stores metadata hints independently of the index", async () => {
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const store = createSessionRecordStore({ storage });
		expect(await store.readMetadataHint(SESSION)).toBeNull();

		const hint = {
			ref: { projectId: "p", sessionId: SESSION, stem: "s" },
			leafId: "e0",
			name: "session",
			model: { provider: "x", modelId: "y" },
			thinkingLevel: "medium",
			isStreaming: false,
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
		await store.putMetadataHint(hint);
		expect(await store.readMetadataHint(SESSION)).toEqual(hint);

		// A hint is not index membership: the cursor still reports nothing stored.
		expect(await store.restore(SESSION)).toBeNull();
	});

	it("distinguishes an absent payload from a loaded JSON null", async () => {
		const db = createMemoryPersistenceDatabase();
		const storage = createMemoryPersistenceStorage(db);
		const representation = "r1" as RepresentationFingerprint;
		const key = contentPayloadKey(0);
		expect(await storage.readPayload(SESSION, "e0", representation, key)).toBeUndefined();

		await storage.putPayload({ sessionId: SESSION, entryId: "e0", representation, key, value: null });
		expect(await storage.readPayload(SESSION, "e0", representation, key)).toBeNull();

		await storage.deletePayload(SESSION, "e0", representation, key);
		expect(await storage.readPayload(SESSION, "e0", representation, key)).toBeUndefined();
	});
});

describe("session record store", () => {
	const record = (reference: SealedEntryReference, text: string) => ({
		reference,
		description: descriptionOf(entry(reference.id, text, reference.ord), "sealed", 0, reference.representation),
		values: [{ key: contentPayloadKey(0), value: { type: "text" as const, text } }],
		removedKeys: [],
	});

	it("bootstraps a resumed session index and reports a resumable cursor", async () => {
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const store = createSessionRecordStore({ storage });
		const refs = await sealedOf(100);

		await store.authorize(SESSION, refs);
		const restored = await store.restore(SESSION);
		expect(restored?.references).toHaveLength(100);
		expect(restored?.head.count).toBe(100);
		expect(restored?.cursor).toEqual({ sessionId: SESSION, lastKnownId: "e99", entryCount: 100 });
		expect(store.stats().indexWrites).toBe(1);
	});

	it("persists a seal's final description and values, never a removed key", async () => {
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const store = createSessionRecordStore({ storage });
		const refs = await sealedOf(2);
		await store.authorize(SESSION, refs.slice(0, 1));

		const reference = refs[1] as SealedEntryReference;
		const outcome = await store.recordSeal(SESSION, {
			...record(reference, "sealed body"),
			removedKeys: [contentPayloadKey(1)],
		});
		expect(outcome).toBe("committed");

		expect(await store.readDescription(SESSION, reference.id, reference.representation)).not.toBeNull();
		expect(await store.readPayload(SESSION, reference.id, reference.representation, contentPayloadKey(0))).toEqual({
			type: "text",
			text: "sealed body",
		});
		expect(
			await store.readPayload(SESSION, reference.id, reference.representation, contentPayloadKey(1)),
		).toBeUndefined();
		// Consecutive appends extend the authorization the last write returned.
		expect(store.stats().indexRepairs).toBe(1);
		expect(store.head(SESSION)?.count).toBe(2);
	});

	it("suspends index writes on a conflict, buffers seals, and replays after reauthorization", async () => {
		const db = createMemoryPersistenceDatabase();
		const tabA = createSessionRecordStore({ storage: createMemoryPersistenceStorage(db) });
		const tabB = createSessionRecordStore({ storage: createMemoryPersistenceStorage(db) });
		const refs = await sealedOf(3);

		await tabA.authorize(SESSION, refs.slice(0, 1));
		await tabB.authorize(SESSION, refs.slice(0, 1));
		expect(await tabA.recordSeal(SESSION, record(refs[1] as SealedEntryReference, "a"))).toBe("committed");

		// B's queued seal now conflicts: it changes nothing and suspends.
		const conflicted = await tabB.recordSeal(SESSION, record(refs[1] as SealedEntryReference, "b"));
		expect(conflicted).toBe("conflict");
		expect(tabB.isSuspended(SESSION)).toBe(true);
		expect(tabB.head(SESSION)?.count).toBe(2);
		// While suspended, a seal is buffered rather than dropped or written.
		expect(await tabB.recordSeal(SESSION, record(refs[2] as SealedEntryReference, "b2"))).toBe("buffered");
		expect((await tabA.restore(SESSION))?.head.count).toBe(2);

		// A fresh server validation clears the suspension. The stored prefix (2) is
		// still a valid prefix of the confirmed history, so nothing is rewritten,
		// and the buffered seal replays as a contiguous extension.
		await tabB.authorize(SESSION, refs);
		expect(tabB.isSuspended(SESSION)).toBe(false);
		expect(tabB.head(SESSION)?.count).toBe(3);
		expect(tabB.stats().bufferedSeals).toBe(1);

		// The reference the winner already persisted was not rewritten: only its
		// final records were filled (a redundant seal), keeping the winner's index.
		expect((await tabB.restore(SESSION))?.references.map((reference) => reference.id)).toEqual(["e0", "e1", "e2"]);
	});

	it("refuses a snapshot validated before another writer advanced storage", async () => {
		const db = createMemoryPersistenceDatabase();
		const tabA = createSessionRecordStore({ storage: createMemoryPersistenceStorage(db) });
		const tabB = createSessionRecordStore({ storage: createMemoryPersistenceStorage(db) });
		const refs = await sealedOf(3);

		await tabB.authorize(SESSION, refs.slice(0, 1));
		// A's baseline is read before its server snapshot is requested.
		const baseline = await tabA.baseline(SESSION);
		// B appends while A's request is in flight.
		expect(await tabB.recordSeal(SESSION, record(refs[1] as SealedEntryReference, "b"))).toBe("committed");

		const outcome = await tabA.authorize(SESSION, refs.slice(0, 2), baseline);
		expect(outcome).toBe("conflict");
		expect(tabA.isSuspended(SESSION)).toBe(true);
		// Nothing changed and the winner's index survived; A must revalidate.
		expect((await tabA.restore(SESSION))?.head.count).toBe(2);
		const fresh = await tabA.baseline(SESSION);
		expect(await tabA.authorize(SESSION, refs.slice(0, 2), fresh)).toBe("authorized");
	});

	it("does not truncate a stored suffix the confirmed history has not caught up with", async () => {
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const store = createSessionRecordStore({ storage });
		const refs = await sealedOf(3);
		await store.authorize(SESSION, refs);

		// A stale snapshot that is a matching prefix of storage must not repair
		// membership downward: the extra records are newer, not invalid.
		const outcome = await store.authorize(SESSION, refs.slice(0, 2));
		expect(outcome).toBe("conflict");
		expect(store.isSuspended(SESSION)).toBe(true);
		expect((await store.restore(SESSION))?.head.count).toBe(3);
	});

	it("fills final records for a reference already in the persisted prefix", async () => {
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const store = createSessionRecordStore({ storage });
		const refs = await sealedOf(2);
		await store.authorize(SESSION, refs);
		const reference = refs[1] as SealedEntryReference;

		// The reference is already persisted; its body still must land.
		const outcome = await store.recordSeal(SESSION, record(reference, "late body"));
		expect(outcome).toBe("redundant");
		expect(store.stats().redundantSeals).toBe(1);
		expect(await store.readDescription(SESSION, reference.id, reference.representation)).not.toBeNull();
		expect(await store.readPayload(SESSION, reference.id, reference.representation, contentPayloadKey(0))).toEqual({
			type: "text",
			text: "late body",
		});
		expect(store.head(SESSION)?.count).toBe(2);

		// A changed representation under the same ordinal is a real rewrite: it
		// repairs membership instead of being treated as redundant.
		const rewritten = { ...reference, representation: "rewritten" as RepresentationFingerprint };
		expect(await store.recordSeal(SESSION, record(rewritten, "rewritten"))).toBe("committed");
		expect((await store.restore(SESSION))?.references[1]?.representation).toBe("rewritten");
	});

	it("repairs changed content under unchanged ids while keeping matching records", async () => {
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const store = createSessionRecordStore({ storage });
		const first = await sealedOf(3, "a");
		await store.authorize(SESSION, first);
		const kept = first[0] as SealedEntryReference;
		await store.recordDescription(
			SESSION,
			kept,
			descriptionOf(entry(kept.id, "kept", 0), "sealed", 0, kept.representation),
		);

		// Same ids and ordinals, different content: membership is replaced.
		const rewritten = await sealedOf(3, "a");
		const changed = [
			rewritten[0] as SealedEntryReference,
			{ ...(rewritten[1] as SealedEntryReference), representation: "changed" as RepresentationFingerprint },
			rewritten[2] as SealedEntryReference,
		];
		await store.authorize(SESSION, [...changed]);
		expect(store.stats().indexRepairs).toBeGreaterThanOrEqual(2);
		expect((await store.restore(SESSION))?.references[1]?.representation).toBe("changed");

		// The unchanged entry's description still resolves; the changed one does not.
		expect(await store.readDescription(SESSION, kept.id, kept.representation)).not.toBeNull();
		expect(await store.readDescription(SESSION, changed[1]!.id, "changed" as RepresentationFingerprint)).toBeNull();
	});

	it("reports a storage failure without advancing the cursor", async () => {
		const base = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		let fail = false;
		const failing: PersistenceStorage = {
			...base,
			writeIndex: async (expected, mutation) => {
				if (fail) throw new Error("quota exceeded");
				return base.writeIndex(expected, mutation);
			},
		};
		const store = createSessionRecordStore({ storage: failing });
		const refs = await sealedOf(2);
		await store.authorize(SESSION, [refs[0] as SealedEntryReference]);
		const before = store.head(SESSION)?.count ?? 0;
		fail = true;

		expect(await store.recordSeal(SESSION, record(refs[1] as SealedEntryReference, "lost"))).toBe("failed");
		expect(store.head(SESSION)?.count ?? 0).toBe(before);
		expect(store.stats().failedWrites).toBeGreaterThanOrEqual(1);
		// Authorize still succeeds from the intact stored prefix (no write needed).
		await store.authorize(SESSION, refs);
		expect(store.isSuspended(SESSION)).toBe(false);
		expect(store.head(SESSION)?.count).toBe(before);
		expect(REPRESENTATION_VERSION).toBeGreaterThan(0);
	});
});

describe("memory persistence storage: version and bootstrap races (ADR 17 regressions 8/12)", () => {
	it("invalidates only incompatible records when the representation version advances", async () => {
		const entries = [entry("v0", "text 0", 0), entry("v1", "text 1", 1)];
		const v1 = (await deriveIndex(SESSION, entries, 1 as RepresentationVersion)).references.filter(
			(reference): reference is SealedEntryReference => reference.state === "sealed",
		);
		const store = createSessionRecordStore({
			storage: createMemoryPersistenceStorage(createMemoryPersistenceDatabase()),
		});
		await store.authorize(SESSION, v1);
		await store.recordSeal(SESSION, {
			reference: v1[0] as SealedEntryReference,
			description: descriptionOf(entries[0] as Entry, "sealed", 0, (v1[0] as SealedEntryReference).representation),
			values: [{ key: "block:0" as PayloadKey, value: { type: "text", text: "text 0" } }],
			removedKeys: [],
		});

		// Same content, advanced schema: every representation changes, so the
		// stored prefix no longer matches and authorize repairs membership.
		const v2 = (await deriveIndex(SESSION, entries, 2 as RepresentationVersion)).references.filter(
			(reference): reference is SealedEntryReference => reference.state === "sealed",
		);
		expect(v2[0]?.representation).not.toBe(v1[0]?.representation);
		const outcome = await store.authorize(SESSION, v2);
		expect(outcome).not.toBe("conflict");
		const restored = await store.restore(SESSION);
		expect(restored?.references.map((reference) => reference.id)).toEqual(["v0", "v1"]);
		// The v1-keyed description cannot fill a v2 read: it misses by key.
		expect(await store.readDescription(SESSION, "v0", (v2[0] as SealedEntryReference).representation)).toBeNull();
	});

	it("buffers a live seal that arrives before the bootstrap write finishes", async () => {
		const store = createSessionRecordStore({
			storage: createMemoryPersistenceStorage(createMemoryPersistenceDatabase()),
		});
		const entries = [entry("b0", "boot 0", 0), entry("b1", "boot 1", 1)];
		const refs = (await deriveIndex(SESSION, entries)).references.filter(
			(reference): reference is SealedEntryReference => reference.state === "sealed",
		);

		// A live seal lands before any authorize: nothing is written or dropped —
		// it is buffered for replay once the validated chain exists.
		const buffered = await store.recordSeal(SESSION, {
			reference: refs[1] as SealedEntryReference,
			description: descriptionOf(entries[1] as Entry, "sealed", 0, (refs[1] as SealedEntryReference).representation),
			values: [],
			removedKeys: [],
		});
		expect(buffered).toBe("buffered");
		expect(store.head(SESSION)).toBeNull();

		// The bootstrap authorizes the prefix through the buffered entry; the
		// buffered seal replays as part of the same contiguous chain.
		await store.authorize(SESSION, refs);
		expect(store.head(SESSION)?.count).toBe(2);
		const restored = await store.restore(SESSION);
		expect(restored?.references.map((reference) => reference.id)).toEqual(["b0", "b1"]);
	});
});
