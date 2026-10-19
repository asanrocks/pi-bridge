// ADR 17 commit 8: reply validation and authorization ordering at the portable
// client boundary. A payload reply is authoritative for the entry *now*, so a
// value is delivered at the reference the host returns and cached under the
// returned representation, never the requested one. Descriptions must match
// the requested revision before they are accepted or persisted. The local
// baseline is read before the server snapshot, so a stale snapshot cannot
// truncate storage another writer already advanced.

import { describe, expect, it } from "vitest";
import type { BridgeClient, Entry, EntryReference, SealedEntryReference } from "../../src/core/index.ts";
import {
	contentPayloadKey,
	createMemoryAddressIndex,
	createMemoryPersistenceDatabase,
	createMemoryPersistenceStorage,
	createPersistenceClient,
	createSessionRecordStore,
	deriveIndex,
	descriptionOf,
} from "../../src/core/index.ts";

const SESSION_ID = "s1";
const ADDRESS = { projectId: "test-project", stem: "test-session" };
const SESSION_REF = { projectId: ADDRESS.projectId, sessionId: SESSION_ID, stem: ADDRESS.stem };
const KEY = contentPayloadKey(0);

function entry(id: string, text: string, ord: number): Entry {
	return {
		id,
		kind: "message",
		role: "user",
		parentId: ord === 0 ? null : `e${ord - 1}`,
		timestamp: "2026-01-01T00:00:00.000Z",
		ord,
		content: [{ type: "text", text }],
	};
}

async function sealed(texts: readonly string[]): Promise<SealedEntryReference[]> {
	const entries = texts.map((text, index) => entry(`e${index}`, text, index));
	const derived = await deriveIndex(SESSION_ID, entries);
	return derived.references.filter((reference): reference is SealedEntryReference => reference.state === "sealed");
}

function metadata() {
	return {
		ref: SESSION_REF,
		name: "session",
		model: { provider: "test", modelId: "test-model" },
		thinkingLevel: "medium",
		isStreaming: false,
		isCompacting: false,
		stats: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 },
		contextUsage: null,
		pendingSteer: [],
		recoverableTurn: null,
		freshness: "current" as const,
	};
}

interface StubOptions {
	index: readonly EntryReference[];
	entries?: unknown;
	payload?: unknown;
	onFetchSession?: () => void;
}

/** A hand-built BridgeClient whose only real methods are the persistence reads
 * this suite exercises. */
function stubClient(options: StubOptions): BridgeClient {
	return {
		addPushListener: () => () => {},
		addDisconnectListener: () => () => {},
		fetchSession: async () => {
			options.onFetchSession?.();
			return { ok: true, session: SESSION_REF, metadata: metadata(), index: options.index, version: 1 };
		},
		fetchEntries: async () => ({ ok: true, entries: options.entries ?? [] }),
		fetchPayload: async () => ({
			ok: true,
			result: { state: "removed" },
			reference: null,
			...(options.payload as object),
		}),
		observe: async () => ({ ok: false, error: "unused" }),
		unobserve: async () => ({ ok: true }),
		detach: async () => ({ ok: true }),
		openSession: async () => ({ ok: true }),
		watchPayload: async () => ({ ok: false, error: "unused" }),
		unwatchPayload: async () => ({ ok: true }),
	} as unknown as BridgeClient;
}

describe("portable persistence client: reply validation", () => {
	it("delivers a superseded pending revision at the authority's revision, uncached", async () => {
		const refs = await sealed(["alpha", "beta"]);
		const requested: EntryReference = {
			id: "e1",
			kind: "message",
			role: "assistant",
			parentId: null,
			timestamp: null,
			state: "pending",
			revision: 3,
		};
		const authority: EntryReference = { ...requested, revision: 5 };
		const value = { type: "text", text: "newer" };
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const client = createPersistenceClient(
			stubClient({
				index: refs,
				payload: { result: { state: "available", revision: 5, value }, reference: authority },
			}),
			{ storage },
		);
		const handle = await client.fetchSession(ADDRESS);

		const result = await handle.fetchPayload(requested, KEY);
		// The reply is authoritative now; the caller sees the current revision.
		expect(result).toEqual({ state: "available", revision: 5, value });
		// A pending value is never persisted, under any representation.
		expect(
			await storage.readPayload(SESSION_ID, "e1", (refs[0] as SealedEntryReference).representation, KEY),
		).toBeUndefined();
	});

	it("caches a sealed reply under the returned representation, not the requested one", async () => {
		const refs = await sealed(["alpha", "beta"]);
		const requested = refs[0] as SealedEntryReference;
		const authority: SealedEntryReference = { ...requested, representation: refs[1]!.representation };
		const value = { type: "text", text: "authoritative" };
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const client = createPersistenceClient(
			stubClient({
				index: [authority],
				payload: { result: { state: "available", revision: 0, value }, reference: authority },
			}),
			{ storage },
		);
		const handle = await client.fetchSession(ADDRESS);

		const result = await handle.fetchPayload(requested, KEY);
		expect(result.state).toBe("available");
		expect(await storage.readPayload(SESSION_ID, authority.id, authority.representation, KEY)).toEqual(value);
		// The requested fingerprint must not be filled with another revision's value.
		expect(await storage.readPayload(SESSION_ID, requested.id, requested.representation, KEY)).toBeUndefined();
	});

	it("drops a description whose sealed representation differs, and persists only index matches", async () => {
		const refs = await sealed(["alpha", "beta"]);
		const requested = refs[0] as SealedEntryReference;
		const mismatched: SealedEntryReference = { ...requested, representation: refs[1]!.representation };
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const mismatchedDescription = descriptionOf(entry("e0", "alpha", 0), "sealed", 0, mismatched.representation);
		const client = createPersistenceClient(
			stubClient({
				index: refs,
				entries: [{ reference: mismatched, description: mismatchedDescription }],
			}),
			{ storage },
		);
		const handle = await client.fetchSession(ADDRESS);

		const snapshots = await handle.fetchEntries([requested]);
		expect(snapshots).toHaveLength(0);
		expect(await storage.readDescription(SESSION_ID, requested.id, mismatched.representation)).toBeNull();
	});

	it("accepts and persists a matching sealed description", async () => {
		const refs = await sealed(["alpha"]);
		const requested = refs[0] as SealedEntryReference;
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const description = descriptionOf(entry("e0", "alpha", 0), "sealed", 0, requested.representation);
		const client = createPersistenceClient(
			stubClient({ index: refs, entries: [{ reference: requested, description }] }),
			{ storage },
		);
		const handle = await client.fetchSession(ADDRESS);

		const snapshots = await handle.fetchEntries([requested]);
		expect(snapshots).toHaveLength(1);
		expect(await storage.readDescription(SESSION_ID, requested.id, requested.representation)).toEqual(description);
	});

	it("reads the local baseline before the server snapshot and never truncates storage on a stale one", async () => {
		const refs = await sealed(["alpha", "beta", "gamma"]);
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		// Another writer persisted the full three-reference index.
		await createSessionRecordStore({ storage }).authorize(SESSION_ID, refs);

		let fetchCalls = 0;
		const addressIndex = createMemoryAddressIndex();
		// The address index resolves the durable id before the request.
		await addressIndex.set(ADDRESS, SESSION_ID);
		const client = createPersistenceClient(
			stubClient({ index: refs.slice(0, 2), onFetchSession: () => fetchCalls++ }),
			{ storage, addressIndex },
		);

		await client.fetchSession(ADDRESS);
		// The stale snapshot was rejected and revalidated once, then abandoned;
		// storage keeps the newer records instead of being repaired downward.
		expect(fetchCalls).toBe(2);
		const stored = await storage.readIndex(SESSION_ID);
		expect(stored?.head.present).toBe(true);
		expect(stored?.references).toHaveLength(3);
	});
});
