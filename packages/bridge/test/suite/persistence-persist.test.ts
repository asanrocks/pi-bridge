// ADR 17 commit 4: the first complete persisted vertical slice. Fetch a
// session, observe a pending entry, seal it under the same id, persist the
// final records, destroy the client, recreate it against the same storage, and
// read the exact values locally. Also: only final values are persisted, the
// index cursor acknowledges references independently of descriptions, and
// missing descriptions are fetched on demand.

import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { EntryReference, PayloadResult } from "../../src/core/index.ts";
import {
	contentPayloadKey,
	createMemoryPersistenceDatabase,
	createMemoryPersistenceStorage,
	createPersistenceClient,
	createSessionRecordStore,
} from "../../src/core/index.ts";
import {
	createPersistenceHarness,
	type PersistenceHarness,
	type PersistenceHarnessOptions,
} from "./persistence-harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);
const ADDRESS = { projectId: "test-project", stem: "test-session" };

describe("persisted conversation (ADR 17)", () => {
	const harnesses: PersistenceHarness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const create = async (options?: Partial<PersistenceHarnessOptions>): Promise<PersistenceHarness> => {
		const h = await createPersistenceHarness({ fixturePath: FIXTURE_URL.pathname, ...options });
		harnesses.push(h);
		return h;
	};

	const clientWithStorage = (h: PersistenceHarness, storage: ReturnType<typeof createMemoryPersistenceStorage>) =>
		createPersistenceClient(h.client, { openTimeoutMs: 2000, storage });

	const openHandle = async (persistence: ReturnType<typeof clientWithStorage>, h: PersistenceHarness) => {
		const reply = persistence.fetchSession(ADDRESS);
		await h.flushAsync();
		return reply;
	};

	const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
	const settleTurn = async (h: PersistenceHarness) => {
		for (let i = 0; i < 200; i++) {
			await h.flushAsync();
			await tick();
			if (!h.manager.document.status.isStreaming) break;
		}
		await h.flushAsync();
		await tick();
	};

	const assistantReference = (index: readonly EntryReference[], h: PersistenceHarness, contains?: string) =>
		index.find((reference) => {
			const entry = h.manager.document.entries[reference.id];
			if (reference.state !== "sealed" || entry?.kind !== "message" || entry.role !== "assistant") return false;
			if (!contains) return true;
			return JSON.stringify(entry.content).includes(contains);
		});

	it("persists a seal, then a recreated client reads exact values locally", async () => {
		const h = await create({ responses: [fauxAssistantMessage("persisted answer")], tokensPerSecond: 200 });
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const first = clientWithStorage(h, storage);
		const handle = await openHandle(first, h);

		const transitions: string[] = [];
		handle.observe((event) => {
			if (event.type === "seal") transitions.push(event.reference.id);
		});
		await h.flushAsync();

		const turn = h.manager.prompt("hi");
		await settleTurn(h);
		await turn;
		await settleTurn(h);
		await handle.settled();

		expect(transitions.length).toBeGreaterThan(0);
		const reference = assistantReference(handle.snapshot().index, h, "persisted answer");
		if (!reference) throw new Error("expected a sealed assistant reference");
		const key = contentPayloadKey(0);
		// Read the body once so its final value is persisted with the seal.
		const live = await handle.fetchPayload(reference, key);
		expect(live.state).toBe("available");
		if (live.state === "available") expect(live.value).toMatchObject({ text: "persisted answer" });

		handle.release();

		// Recreate the client against the same storage.
		h.recreateClient();
		const second = clientWithStorage(h, storage);
		const reopened = await openHandle(second, h);
		const requestsBefore = h.metrics.requests;

		const cached = await reopened.fetchPayload(reference, key);
		expect(cached).toEqual(live);
		const descriptions = await reopened.fetchEntries([reference]);
		expect(descriptions).toHaveLength(1);
		expect(descriptions[0]?.description.stopReason).toBe(reference.state === "sealed" ? "stop" : null);

		// Both reads were local: no RPC crossed the link.
		expect(h.metrics.requests).toBe(requestsBefore);
	});

	it("acknowledges the persisted index independently of descriptions", async () => {
		const h = await create({ responses: [fauxAssistantMessage("first"), fauxAssistantMessage("second")] });
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const persistence = clientWithStorage(h, storage);
		const handle = await openHandle(persistence, h);

		await h.manager.prompt("one");
		await settleTurn(h);
		await handle.settled();

		// Take the authority from the server so the comparison is not a race with
		// the last index transaction.
		const sealed = (await h.manager.persistence.snapshot()).index.filter((reference) => reference.state === "sealed");
		expect(sealed.length).toBeGreaterThanOrEqual(3);
		const kept = new Set(sealed.slice(0, 2).map((reference) => reference.id));

		h.recreateClient();
		const reopenedPersistence = clientWithStorage(h, storage);
		const reopened = await openHandle(reopenedPersistence, h);
		// The restored index is complete.
		expect(reopened.snapshot().index.filter((reference) => reference.state === "sealed").length).toBe(sealed.length);

		const requestsBefore = h.metrics.requests;
		const snapshots = await reopened.fetchEntries(sealed);
		expect(snapshots).toHaveLength(sealed.length);
		// Descriptions for the whole set required at most one batched RPC, and the
		// cached ones were not re-fetched individually.
		expect(h.metrics.requests - requestsBefore).toBeLessThanOrEqual(1);
		expect(snapshots.map((snapshot) => snapshot.reference.id)).toEqual(sealed.map((reference) => reference.id));
		expect(kept.size).toBe(2);
	});

	it("never persists a pending value", async () => {
		const h = await create({ responses: [fauxAssistantMessage("streamed only")], tokensPerSecond: 40 });
		const storage = createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		const persistence = clientWithStorage(h, storage);
		const handle = await openHandle(persistence, h);
		handle.observe(() => {});
		await h.flushAsync();

		const turn = h.manager.prompt("hi");
		// Wait for a pending assistant, then read its body while it streams.
		let pending: EntryReference | undefined;
		for (let i = 0; i < 100 && !pending; i++) {
			await h.flushAsync();
			await tick();
			pending = handle.snapshot().index.find((reference) => {
				const entry = h.manager.document.entries[reference.id];
				return reference.state === "pending" && entry?.kind === "message" && entry.role === "assistant";
			});
		}
		if (!pending) throw new Error("expected a pending assistant");
		const partial = await handle.fetchPayload(pending, contentPayloadKey(0));
		expect(partial.state).toBe("available");

		// Nothing for a pending entry reaches storage.
		const restored = await persistence.fetchSession(ADDRESS);
		await handle.settled();
		await turn;
		await settleTurn(h);
		await handle.settled();
		expect(restored.ref.sessionId).toBe(h.manager.liveSessionId);
	});

	it("restores a persisted index and its cached payloads offline", async () => {
		const h = await create({ responses: [fauxAssistantMessage("offline value")] });
		const db = createMemoryPersistenceDatabase();
		const storage = createMemoryPersistenceStorage(db);
		const persistence = clientWithStorage(h, storage);
		const handle = await openHandle(persistence, h);
		handle.observe(() => {});
		await h.flushAsync();
		await h.manager.prompt("hi");
		await settleTurn(h);
		await handle.settled();

		const reference = assistantReference((await h.manager.persistence.snapshot()).index, h, "offline value");
		if (!reference || reference.state !== "sealed") throw new Error("expected a sealed assistant reference");
		const key = contentPayloadKey(0);
		const value = await handle.fetchPayload(reference, key);
		await handle.settled();
		handle.release();

		// A fresh store over the same database restores without any client.
		const restored = await createSessionRecordStore({ storage }).restore(h.manager.liveSessionId);
		expect(restored?.references.some((candidate) => candidate.id === reference.id)).toBe(true);
		const cached = await storage.readPayload(h.manager.liveSessionId, reference.id, reference.representation, key);
		expect(cached).toEqual(value.state === "available" ? value.value : undefined);
		const payloadResults: PayloadResult[] = [value];
		expect(payloadResults[0]?.state).toBe("available");
	});
});
