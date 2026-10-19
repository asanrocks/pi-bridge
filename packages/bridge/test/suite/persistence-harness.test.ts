// ADR 17 commit 1: the serialized harness drives the production Manager and
// Connection through a JSON-round-tripped link with controlled delivery. These
// tests pin the harness invariants later slices depend on: initial sync
// crosses the boundary, held frames are not applied, RPCs are accounted,
// client recreation resumes from a cursor, and deferred work is counted.

import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { EntryReference, EntrySnapshot, ObservationEvent, PayloadResult } from "../../src/core/index.ts";
import {
	cacheRecordsOfDocument,
	computeCursor,
	contentPayloadKey,
	createPersistenceClient,
	type PrefixCursor,
} from "../../src/core/index.ts";
import { deepEqual, normalizeForComparison } from "./harness.ts";
import {
	createPersistenceHarness,
	deferred,
	type PersistenceHarness,
	type PersistenceHarnessOptions,
} from "./persistence-harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);

describe("persistence harness: serialized delivery", () => {
	const harnesses: PersistenceHarness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	const create = async (options?: Partial<PersistenceHarnessOptions>): Promise<PersistenceHarness> => {
		const h = await createPersistenceHarness({
			fixturePath: FIXTURE_URL.pathname,
			holdDelivery: true,
			...options,
		});
		harnesses.push(h);
		return h;
	};

	const assertClientInSync = (h: PersistenceHarness, label: string): void => {
		const mirror = normalizeForComparison(h.client.mirror.document);
		const canonical = normalizeForComparison(h.manager.document);
		if (!deepEqual(mirror, canonical)) {
			const ids = new Set([...Object.keys(mirror.entries), ...Object.keys(canonical.entries)]);
			const differing = [...ids].filter((id) => !deepEqual(mirror.entries[id], canonical.entries[id]));
			throw new Error(
				`[${label}] client mirror diverged: entries=${differing.join(",")} statusEqual=${deepEqual(mirror.status, canonical.status)}`,
			);
		}
	};

	it("delivers initial sync only when the held link flushes", async () => {
		const h = await create();
		h.attach();

		expect(h.pendingFrames()).toBe(1);
		expect(Object.keys(h.client.mirror.document.entries)).toHaveLength(0);
		expect(h.metrics.serverToClient).toBe(0);

		h.flush();

		expect(h.pendingFrames()).toBe(0);
		expect(h.metrics.serverToClient).toBe(1);
		expect(h.metrics.copiedBytes).toBeGreaterThan(0);
		expect(Object.keys(h.client.mirror.document.entries).length).toBeGreaterThan(0);
		assertClientInSync(h, "initial sync");
	});

	it("accounts RPC requests and delivers replies through both queues", async () => {
		const h = await create();
		h.attach();
		h.flush();

		const requestsBefore = h.metrics.requests;
		const reply = h.client.getDaemonInfo();
		await h.flushAsync();
		const result = await reply;

		expect(result.ok).toBe(true);
		expect(h.metrics.requests).toBe(requestsBefore + 1);
		expect(h.metrics.clientToServer).toBe(1);
		expect(h.metrics.serverToClient).toBe(2);
	});

	it("holds live patches until flush and then converges", async () => {
		const h = await create({
			responses: [fauxAssistantMessage("held delivery")],
		});
		h.attach();
		h.flush();
		const entriesBefore = Object.keys(h.client.mirror.document.entries).length;

		h.hold();
		await h.manager.prompt("hello");
		expect(h.pendingFrames()).toBeGreaterThan(0);
		expect(Object.keys(h.client.mirror.document.entries)).toHaveLength(entriesBefore);
		expect(h.manager.document.status.isStreaming).toBe(false);

		h.flush();
		expect(h.pendingFrames()).toBe(0);
		assertClientInSync(h, "after held turn");
		expect(Object.keys(h.client.mirror.document.entries).length).toBeGreaterThan(entriesBefore);
	});

	it("recreates a client and resumes from the durable prefix cursor", async () => {
		const h = await create({
			responses: [fauxAssistantMessage("first turn")],
		});
		h.attach();
		h.flush();
		await h.manager.prompt("say something");
		h.flush();
		assertClientInSync(h, "before recreate");

		const records = cacheRecordsOfDocument(h.manager.liveSessionId, h.manager.document);
		const cursor: PrefixCursor | null = computeCursor(records);
		expect(cursor).not.toBeNull();
		if (!cursor) throw new Error("expected a durable prefix cursor");

		const serverToClientBefore = h.metrics.serverToClient;
		h.recreateClient();
		h.seedClient(records);
		h.attach(cursor);
		h.flush();

		expect(h.metrics.serverToClient).toBe(serverToClientBefore + 1);
		assertClientInSync(h, "recreated client with cursor");
	});

	it("derives content revisions over the production document", async () => {
		const h = await create({
			responses: [fauxAssistantMessage("derived")],
		});
		h.attach();
		h.flush();
		await h.manager.prompt("hi");
		h.flush();

		const index = await h.deriveIndex();
		const sealed = index.references.filter((reference) => reference.state === "sealed");
		expect(sealed.length).toBeGreaterThan(0);
		expect(index.references.every((reference) => reference.state !== "pending")).toBe(true);

		// Re-derivation reproduces every prefix for unchanged content.
		const again = await h.deriveIndex();
		expect(again.references.map((reference) => (reference.state === "sealed" ? reference.prefix : null))).toEqual(
			index.references.map((reference) => (reference.state === "sealed" ? reference.prefix : null)),
		);
	});

	it("serves descriptions and payloads over the serialized protocol", async () => {
		const h = await create({
			responses: [fauxAssistantMessage("protocol payload")],
		});
		h.attach();
		h.flush();
		await h.manager.prompt("hi");
		h.flush();

		const assistantEntry = Object.values(h.manager.document.entries).find(
			(entry) =>
				entry.kind === "message" &&
				entry.role === "assistant" &&
				entry.ord !== undefined &&
				entry.content.some((block) => block.type === "text" && block.text.includes("protocol payload")),
		);
		if (!assistantEntry) throw new Error("expected a sealed assistant entry");

		const entriesReply = h.client.fetchEntries([assistantEntry.id]);
		await h.flushAsync();
		const { entries } = (await entriesReply) as unknown as { entries: EntrySnapshot[] };
		expect(entries).toHaveLength(1);
		expect(entries[0]?.reference.state).toBe("sealed");
		expect(entries[0]?.description.hasText).toBe(true);
		expect(entries[0]?.description.layout.map((block) => block.type)).toEqual(["text"]);

		const payloadReply = h.client.fetchPayload(assistantEntry.id, contentPayloadKey(0));
		await h.flushAsync();
		const { result } = (await payloadReply) as unknown as { result: PayloadResult };
		expect(result.state).toBe("available");
		if (result.state === "available") {
			expect(result.value).toEqual({ type: "text", text: "protocol payload" });
		}

		// A key the layout does not contain is removed, not an error.
		const missingReply = h.client.fetchPayload(assistantEntry.id, contentPayloadKey(9));
		await h.flushAsync();
		const missing = (await missingReply) as unknown as { result: PayloadResult };
		expect(missing.result.state).toBe("removed");
	});

	it("shares one payload watch per slot and releases it with the last owner", async () => {
		const h = await create({
			responses: [fauxAssistantMessage("watch me")],
		});
		h.attach();
		h.flush();
		await h.manager.prompt("hi");
		h.flush();

		const assistantEntry = Object.values(h.manager.document.entries).find(
			(entry) =>
				entry.kind === "message" &&
				entry.role === "assistant" &&
				entry.ord !== undefined &&
				entry.content.some((block) => block.type === "text" && block.text.includes("watch me")),
		);
		if (!assistantEntry) throw new Error("expected a sealed assistant entry");
		const key = contentPayloadKey(0);

		// A one-shot fetch creates no watch.
		const oneShot = h.client.fetchPayload(assistantEntry.id, key);
		await h.flushAsync();
		await oneShot;
		expect(h.watchCount()).toBe(0);

		const requestsBefore = h.metrics.requests;
		const a: PayloadResult[] = [];
		const b: PayloadResult[] = [];
		h.watchPayload(assistantEntry.id, key, (r: PayloadResult) => a.push(r));
		h.watchPayload(assistantEntry.id, key, (r: PayloadResult) => b.push(r));
		await h.flushAsync();

		// One shared fetch for both owners; a sealed payload's available value is
		// terminal, so the watch ends after the initial result and a late frame is
		// ignored.
		expect(h.metrics.requests).toBe(requestsBefore + 1);
		expect(a).toHaveLength(1);
		expect(b).toHaveLength(1);
		expect(a[0]?.state).toBe("available");
		expect(h.watchCount()).toBe(0);
		h.deliverPayloadUpdate(assistantEntry.id, key, { state: "available", revision: 2, value: "late" });
		expect(a).toHaveLength(1);
		expect(b).toHaveLength(1);
	});

	it("opens a portable session handle, observes, and reads entries", async () => {
		const h = await create({ responses: [fauxAssistantMessage("client turn")] });
		const persistence = createPersistenceClient(h.client, { openTimeoutMs: 2000 });
		const handlePromise = persistence.fetchSession({ projectId: "test-project", stem: "test-session" });
		await h.flushAsync();
		const handle = await handlePromise;
		const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
		await tick();

		expect(handle.ref.projectId).toBe("test-project");
		expect(handle.snapshot().index.length).toBeGreaterThan(0);

		const events: ObservationEvent[] = [];
		const unsubscribe = handle.observe((event: ObservationEvent) => events.push(event));
		expect(events[0]?.type).toBe("snapshot");

		await h.manager.prompt("hi");
		await h.flushAsync();
		await tick();
		expect(events.some((event) => event.type === "index")).toBe(true);

		const sealed = handle.snapshot().index.filter((reference: EntryReference) => reference.state === "sealed");
		expect(sealed.length).toBeGreaterThan(0);
		const snapshotsPromise = handle.fetchEntries([sealed[sealed.length - 1] as (typeof sealed)[number]]);
		await h.flushAsync();
		expect(await snapshotsPromise).toHaveLength(1);

		unsubscribe();
		handle.release();
	});

	it("counts deferred computation through the harness", async () => {
		const h = await create();
		const gate = deferred<string>();
		let runs = 0;

		const result = h.computed("projection", () => {
			runs++;
			return gate.promise;
		});

		expect(runs).toBe(1);
		expect(h.metrics.diffComputations).toBe(1);
		expect(h.computedLabels()).toEqual(["projection"]);

		const hash = h.hashed("entry-representation", 128, () => "digest");
		expect(hash).toBe("digest");
		expect(h.metrics.hashComputations).toBe(1);
		expect(h.metrics.hashedBytes).toBe(128);

		gate.resolve("done");
		expect(await result).toBe("done");
		expect(runs).toBe(1);
	});
});
