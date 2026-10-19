// ADR 17 commit 1: the serialized harness drives the production Manager and
// Connection through a JSON-round-tripped link with controlled delivery. These
// tests pin the harness invariants later slices depend on: initial sync
// crosses the boundary, held frames are not applied, RPCs are accounted,
// client recreation resumes from a cursor, and deferred work is counted.

import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { cacheRecordsOfDocument, computeCursor, type PrefixCursor } from "../../src/core/index.ts";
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
