// ADR 17 step 12a: network-free local restore. A browser boot must be able to
// paint the route's session from local records before (or without) the wire:
// restoreSession builds a handle from the persisted index plus the metadata
// hint, localView returns everything held locally, and buildSessionDocument
// turns it into the read-only Document. No request may cross the link.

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
import { buildSessionDocument, projectionReadiness } from "../../src/viewmodel/projection.ts";

const SESSION_ID = "s1";
const ADDRESS = { projectId: "test-project", stem: "test-session" };
const SESSION_REF = { projectId: ADDRESS.projectId, sessionId: SESSION_ID, stem: ADDRESS.stem };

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

async function sealedRefs(texts: readonly string[]): Promise<SealedEntryReference[]> {
	const derived = await deriveIndex(
		SESSION_ID,
		texts.map((text, index) => entry(`e${index}`, text, index)),
	);
	return derived.references.filter((reference): reference is SealedEntryReference => reference.state === "sealed");
}

function metadata() {
	return {
		ref: SESSION_REF,
		leafId: "e0",
		name: "offline session",
		model: { provider: "test", modelId: "test-model" },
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
}

/** A client whose every wire call fails: proves the local path never touches it. */
function offlineClient(calls: string[]): BridgeClient {
	const fail = (name: string) => async () => {
		calls.push(name);
		throw new Error("offline");
	};
	return {
		addPushListener: () => () => {},
		addDisconnectListener: () => () => {},
		fetchSession: fail("fetchSession"),
		fetchEntries: fail("fetchEntries"),
		fetchPayload: fail("fetchPayload"),
		observe: fail("observe"),
		unobserve: async () => {
			calls.push("unobserve");
			return { ok: true };
		},
		detach: async () => ({ ok: true }),
		openSession: fail("openSession"),
		watchPayload: fail("watchPayload"),
		unwatchPayload: async () => ({ ok: true }),
		resolveCreation: fail("resolveCreation"),
		newSession: fail("newSession"),
	} as unknown as BridgeClient;
}

async function seedStorage(): Promise<ReturnType<typeof createMemoryPersistenceStorage>> {
	const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
	const store = createSessionRecordStore({ storage });
	const refs = await sealedRefs(["first", "second"]);
	await store.authorize(SESSION_ID, refs);
	for (let i = 0; i < refs.length; i++) {
		const reference = refs[i] as SealedEntryReference;
		await store.recordDescription(
			SESSION_ID,
			reference,
			descriptionOf(entry(reference.id, `text ${i}`, i), "sealed", 0, reference.representation),
		);
		await store.putPayload(SESSION_ID, reference.id, reference.representation, contentPayloadKey(0), {
			type: "text",
			text: `text ${i}`,
		});
	}
	await storage.putMetadata(metadata());
	return storage;
}

describe("local restore (ADR 17)", () => {
	it("builds a cached, renderable Document with no network access", async () => {
		const storage = await seedStorage();
		const addressIndex = createMemoryAddressIndex();
		await addressIndex.set(ADDRESS, SESSION_ID);
		const calls: string[] = [];
		const persistence = createPersistenceClient(offlineClient(calls), { storage, addressIndex });

		const handle = await persistence.restoreSession(ADDRESS);
		expect(handle).not.toBeNull();
		if (!handle) return;
		expect(handle.ref.sessionId).toBe(SESSION_ID);
		expect(handle.snapshot().metadata.freshness).toBe("cached");
		expect(handle.snapshot().index).toHaveLength(2);

		const view = await handle.localView();
		expect(view.metadata.name).toBe("offline session");
		expect(view.descriptions.size).toBe(2);
		expect(view.descriptions.get("e0")?.state).toBe("available");
		expect(view.payloads.size).toBe(2);

		// The projection layer turns the local view into the read-only Document.
		expect(projectionReadiness("transcript", { index: view.index, descriptions: view.descriptions })).toEqual({
			state: "ready",
			missing: [],
			failed: [],
		});
		const result = buildSessionDocument({
			metadata: view.metadata,
			index: view.index,
			descriptions: view.descriptions,
			payloads: view.payloads,
		});
		expect(result.missingPayloads).toEqual([]);
		expect(result.document?.entries.e0).toMatchObject({
			kind: "message",
			content: [{ type: "text", text: "text 0" }],
		});
		expect(result.document?.status.name).toBe("offline session");

		// Nothing crossed the link.
		expect(calls).toEqual([]);
	});

	it("returns null without a remembered address or a metadata hint", async () => {
		const storage = await seedStorage();
		const calls: string[] = [];

		// No address-index entry: nothing to restore.
		const withoutAddress = createPersistenceClient(offlineClient(calls), {
			storage,
			addressIndex: createMemoryAddressIndex(),
		});
		expect(await withoutAddress.restoreSession(ADDRESS)).toBeNull();

		// Address remembered but no hint stored: no renderable Document exists, so
		// the wire path is required.
		const bare = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const bareStore = createSessionRecordStore({ storage: bare });
		const refs = await sealedRefs(["only"]);
		await bareStore.authorize(SESSION_ID, refs);
		const addressIndex = createMemoryAddressIndex();
		await addressIndex.set(ADDRESS, SESSION_ID);
		const withoutHint = createPersistenceClient(offlineClient(calls), { storage: bare, addressIndex });
		expect(await withoutHint.restoreSession(ADDRESS)).toBeNull();
		expect(calls).toEqual([]);
	});

	it("serves a cached payload and never constructs one from nothing", async () => {
		const storage = await seedStorage();
		const addressIndex = createMemoryAddressIndex();
		await addressIndex.set(ADDRESS, SESSION_ID);
		const calls: string[] = [];
		const persistence = createPersistenceClient(offlineClient(calls), { storage, addressIndex });
		const handle = await persistence.restoreSession(ADDRESS);
		if (!handle) throw new Error("expected a restored handle");
		const reference = handle.snapshot().index[0] as EntryReference;

		const cached = await handle.fetchPayload(reference, contentPayloadKey(0));
		expect(cached.state).toBe("available");
		// A key with nothing stored reports the retrieval failure instead of a
		// fabricated body.
		const absent = await handle.fetchPayload(reference, contentPayloadKey(9));
		expect(absent.state).toBe("failed");
		// The stored body was served locally; the absent key did reach for the wire.
		expect(calls).toEqual(["fetchPayload"]);
	});

	it("writes the metadata hint when the wire path answers", async () => {
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const addressIndex = createMemoryAddressIndex();
		const calls: string[] = [];
		const client = offlineClient(calls);
		(client as unknown as { fetchSession: unknown }).fetchSession = async () => ({
			ok: true,
			session: SESSION_REF,
			metadata: metadata(),
			index: [],
			version: 1,
		});
		const persistence = createPersistenceClient(client, { storage, addressIndex });

		await persistence.fetchSession(ADDRESS);
		// The hint lands asynchronously but before the next await boundary here.
		await Promise.resolve();
		expect((await storage.readMetadata(SESSION_ID))?.name).toBe("offline session");
		// A later restore now succeeds from local records alone.
		const refStore = createSessionRecordStore({ storage });
		const refs = await sealedRefs(["only"]);
		await refStore.authorize(SESSION_ID, refs);
		expect(await persistence.restoreSession(ADDRESS)).not.toBeNull();
	});
});
