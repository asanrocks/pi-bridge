// ADR 17 commit 3: portable reads, coherent observation, and live payload
// watches over production serialization. These tests pin what the browser
// slice depends on: reads resolve without attaching, observation registers
// atomically with a version-tagged snapshot, a seal between fetch and
// registration is visible in that snapshot, a pending watch streams until its
// terminal seal, two owners share one host watch, and a one-shot read never
// subscribes.

import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { EntryReference, PayloadResult } from "../../src/core/index.ts";
import { applyIndexOps, contentPayloadKey, createPersistenceClient } from "../../src/core/index.ts";
import {
	createPersistenceHarness,
	type PersistenceHarness,
	type PersistenceHarnessOptions,
} from "./persistence-harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);

describe("portable persistence client (ADR 17)", () => {
	const harnesses: PersistenceHarness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const create = async (options?: Partial<PersistenceHarnessOptions>): Promise<PersistenceHarness> => {
		const h = await createPersistenceHarness({ fixturePath: FIXTURE_URL.pathname, ...options });
		harnesses.push(h);
		return h;
	};

	const address = { projectId: "test-project", stem: "test-session" };

	const openHandle = async (h: PersistenceHarness) => {
		const persistence = createPersistenceClient(h.client);
		const reply = persistence.fetchSession(address);
		await h.flushAsync();
		const handle = await reply;
		return { persistence, handle };
	};

	const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

	const assistantReferenceOf = (index: readonly EntryReference[], h: PersistenceHarness) =>
		index.find((reference) => {
			const entry = h.manager.document.entries[reference.id];
			return reference.state === "sealed" && entry?.kind === "message" && entry.role === "assistant";
		});

	it("reads a session without attaching the connection", async () => {
		const h = await create();
		const { handle } = await openHandle(h);
		expect(handle.ref.sessionId).toBe(h.manager.liveSessionId);
		// fetchSession resolved and answered; nothing was attached.
		expect(h.connection.attachedManager).toBeNull();
		expect(handle.snapshot().index.length).toBeGreaterThan(0);
	});

	it("observes one coherent snapshot, then version-ordered changes", async () => {
		const h = await create({ responses: [fauxAssistantMessage("observed")] });
		const { handle } = await openHandle(h);
		const events: string[] = [];
		let latestIndex: readonly EntryReference[] = handle.snapshot().index;
		handle.observe((event) => {
			events.push(event.type);
			if (event.type === "snapshot") latestIndex = event.snapshot.index;
			if (event.type === "index") latestIndex = event.index;
			if (event.type === "index_delta") latestIndex = applyIndexOps(latestIndex, event.ops);
		});
		await h.flushAsync();
		expect(events[0]).toBe("snapshot");

		await h.manager.prompt("hi");
		await h.flushAsync();
		await tick();
		await h.flushAsync();
		await tick();

		expect(events).toContain("index");
		expect(assistantReferenceOf(latestIndex, h)).toBeDefined();
		// Every sealed reference carries its content revision.
		const sealed = latestIndex.filter((reference) => reference.state === "sealed");
		expect(sealed.every((reference) => reference.state === "sealed" && reference.representation.length > 0)).toBe(
			true,
		);
	});

	it("shows a seal that happened between fetch and observe in the snapshot", async () => {
		const h = await create({ responses: [fauxAssistantMessage("between")] });
		const { handle } = await openHandle(h);
		// The turn completes before observation registers.
		await h.manager.prompt("hi");
		await h.manager.persistence.drain();

		const snapshots: Array<readonly EntryReference[]> = [];
		handle.observe((event) => {
			if (event.type === "snapshot") snapshots.push(event.snapshot.index);
		});
		await h.flushAsync();
		expect(snapshots).toHaveLength(1);
		const index = snapshots[0] as readonly EntryReference[];
		expect(index.every((reference) => reference.state !== "pending")).toBe(true);
		expect(assistantReferenceOf(index, h)).toBeDefined();
	});

	it("streams a pending payload watch until its seal terminates it", async () => {
		const h = await create({ responses: [fauxAssistantMessage("streamed text")], tokensPerSecond: 60 });
		const { handle } = await openHandle(h);
		// Observe so the handle's index tracks the pending revision.
		handle.observe(() => {});
		await h.flushAsync();
		await tick();

		const observed: PayloadResult[] = [];
		const pendingAssistant = () =>
			handle.snapshot().index.find((reference) => {
				const entry = h.manager.document.entries[reference.id];
				return reference.state === "pending" && entry?.kind === "message" && entry.role === "assistant";
			});

		const turn = h.manager.prompt("hi");
		// Wait for the pending assistant to exist, then watch its first block.
		let reference: EntryReference | undefined;
		for (let i = 0; i < 50 && !reference; i++) {
			await h.flushAsync();
			await tick();
			reference = pendingAssistant();
		}
		if (!reference) throw new Error("expected a pending assistant entry");
		const release = handle.watchPayload(reference, contentPayloadKey(0), (result) => observed.push(result));

		// Drive the turn to completion while draining the link.
		for (let i = 0; i < 200; i++) {
			await h.flushAsync();
			await tick();
			if (!h.manager.document.status.isStreaming && observed.some((r) => r.state === "available")) break;
		}
		await turn;
		await h.flushAsync();
		await tick();
		await h.flushAsync();
		await tick();

		const available = observed.filter((result) => result.state === "available");
		expect(available.length).toBeGreaterThanOrEqual(1);
		// The watch ended: the released callback is idempotent, and further
		// results are ignored.
		const before = observed.length;
		release();
		await h.flushAsync();
		expect(observed.length).toBe(before);
	});

	it("isolates a throwing observation listener from the others", async () => {
		const h = await create({ responses: [fauxAssistantMessage("resilient")] });
		const { handle } = await openHandle(h);
		const events: string[] = [];
		handle.observe(() => {
			throw new Error("boom");
		});
		handle.observe((event) => events.push(event.type));
		await h.flushAsync();
		expect(events[0]).toBe("snapshot");

		await h.manager.prompt("hi");
		for (let i = 0; i < 20; i++) {
			await h.flushAsync();
			await tick();
		}
		// The healthy listener kept receiving through the throwing one.
		expect(events).toContain("index");
		expect(handle.snapshot().metadata.freshness).toBe("current");
	});

	it("shares one host watch between two owners", async () => {
		const h = await create({ responses: [fauxAssistantMessage("shared")] });
		await h.manager.prompt("hi");
		await h.manager.persistence.drain();
		const { persistence, handle } = await openHandle(h);
		const second = await persistence.fetchSession(address);
		const reference = assistantReferenceOf(handle.snapshot().index, h);
		if (!reference) throw new Error("expected a sealed assistant reference");
		const key = contentPayloadKey(0);

		const a: PayloadResult[] = [];
		const b: PayloadResult[] = [];
		const releaseA = handle.watchPayload(reference, key, (result) => a.push(result));
		const releaseB = second.watchPayload(reference, key, (result) => b.push(result));
		const requestsBefore = h.metrics.requests;
		await h.flushAsync();
		await tick();

		// One host watch for both owners.
		expect(h.metrics.requests).toBe(requestsBefore + 1);
		expect(a).toHaveLength(1);
		expect(b).toHaveLength(1);
		expect(a[0]?.state).toBe("available");

		// A one-shot read of the same slot never subscribes.
		const oneShot = await handle.fetchPayload(reference, key);
		expect(oneShot.state).toBe("available");

		releaseA();
		releaseB();
	});

	it("re-acquires retained watch demand on resume; a released owner is not re-acquired", async () => {
		const h = await create({ responses: [fauxAssistantMessage("retained demand")], tokensPerSecond: 30 });
		const { persistence, handle } = await openHandle(h);
		handle.observe(() => {});
		await h.flushAsync();
		await tick();
		const selecting = persistence.selectSession(handle);
		await h.flushAsync();
		await selecting;

		// A second handle to switch to (the same session in this harness; the
		// suspension mechanics are what is under test).
		const other = await persistence.fetchSession(address);
		await h.flushAsync();

		const observedA: PayloadResult[] = [];
		const observedB: PayloadResult[] = [];
		const pendingAssistant = () =>
			handle.snapshot().index.find((reference) => {
				const entry = h.manager.document.entries[reference.id];
				return reference.state === "pending" && entry?.kind === "message" && entry.role === "assistant";
			});

		const turn = h.manager.prompt("hi");
		let reference: EntryReference | undefined;
		for (let i = 0; i < 50 && !reference; i++) {
			await h.flushAsync();
			await tick();
			reference = pendingAssistant();
		}
		if (!reference) throw new Error("expected a pending assistant entry");
		const key = contentPayloadKey(0);
		handle.watchPayload(reference, key, (result) => observedA.push(result));
		const releaseB = handle.watchPayload(reference, key, (result) => observedB.push(result));
		await h.flushAsync();
		await tick();
		expect(observedA.length).toBeGreaterThanOrEqual(1);
		expect(observedB.length).toBeGreaterThanOrEqual(1);

		// Switching away suspends the handle while the entry is still pending,
		// retaining both owners' demand; one owner gives up while suspended.
		const switching = persistence.selectSession(other);
		await h.flushAsync();
		await switching;
		expect(handle.snapshot().metadata.freshness).toBe("suspended");
		releaseB();
		const counts = { a: observedA.length, b: observedB.length };

		// Selecting back resumes under a fresh boundary: the still-pending entry's
		// demand is re-acquired live for the remaining owner only.
		const back = persistence.selectSession(handle);
		await h.flushAsync();
		await back;
		for (let i = 0; i < 20; i++) {
			await h.flushAsync();
			await tick();
		}
		expect(observedA.length).toBeGreaterThan(counts.a);
		expect(observedB.length).toBe(counts.b);
		expect(handle.snapshot().metadata.freshness).toBe("current");

		for (let i = 0; i < 200; i++) {
			await h.flushAsync();
			await tick();
			if (!h.manager.document.status.isStreaming) break;
		}
		await turn;
	});

	it("resolves demand for an entry that sealed while suspended to its final value", async () => {
		const h = await create({ responses: [fauxAssistantMessage("sealed away")], tokensPerSecond: 60 });
		const { persistence, handle } = await openHandle(h);
		handle.observe(() => {});
		await h.flushAsync();
		await tick();
		const selecting = persistence.selectSession(handle);
		await h.flushAsync();
		await selecting;
		const other = await persistence.fetchSession(address);
		await h.flushAsync();

		const observed: PayloadResult[] = [];
		const pendingAssistant = () =>
			handle.snapshot().index.find((reference) => {
				const entry = h.manager.document.entries[reference.id];
				return reference.state === "pending" && entry?.kind === "message" && entry.role === "assistant";
			});

		const turn = h.manager.prompt("hi");
		let reference: EntryReference | undefined;
		for (let i = 0; i < 50 && !reference; i++) {
			await h.flushAsync();
			await tick();
			reference = pendingAssistant();
		}
		if (!reference) throw new Error("expected a pending assistant entry");
		handle.watchPayload(reference, contentPayloadKey(0), (result) => observed.push(result));
		await h.flushAsync();
		await tick();
		expect(observed.length).toBeGreaterThanOrEqual(1);

		// Suspend, let the entry seal while coverage is down.
		const switching = persistence.selectSession(other);
		await h.flushAsync();
		await switching;
		for (let i = 0; i < 200; i++) {
			await h.flushAsync();
			await tick();
			if (!h.manager.document.status.isStreaming) break;
		}
		await turn;
		await h.flushAsync();
		await tick();

		// ADR 17 stable ids: the entry sealed under the SAME id while coverage
		// was suspended, so the retained demand resolves directly to its final
		// value — never a resurrected partial, and never a removal.
		const back = persistence.selectSession(handle);
		await h.flushAsync();
		await back;
		await h.flushAsync();
		await tick();
		const finalResult = observed[observed.length - 1] as PayloadResult;
		expect(finalResult.state).toBe("available");
		if (finalResult.state === "available") {
			expect(finalResult.value).toEqual({ type: "text", text: "sealed away" });
		}
		expect(handle.snapshot().metadata.freshness).toBe("current");
	});

	it("delivers live session metadata: streaming flip, rename, and leaf move", async () => {
		const h = await create({ responses: [fauxAssistantMessage("metadata answer")], tokensPerSecond: 60 });
		const { handle } = await openHandle(h);
		const metadataEvents: Array<Record<string, unknown>> = [];
		handle.observe((event) => {
			if (event.type === "metadata") metadataEvents.push(event.metadata as unknown as Record<string, unknown>);
		});
		await h.flushAsync();

		// A turn flips isStreaming live: at least one mid-run metadata change
		// carries true, and the settled tail carries false.
		await h.manager.prompt("hi");
		await h.flushAsync();
		await tick();
		await h.flushAsync();
		expect(metadataEvents.some((m) => m.isStreaming === true)).toBe(true);
		expect(metadataEvents.at(-1)?.isStreaming).toBe(false);

		// A rename is a metadata-only change (no index change).
		const before = metadataEvents.length;
		await h.manager.renameSession("renamed live");
		await h.flushAsync();
		await tick();
		await h.flushAsync();
		expect(metadataEvents.length).toBeGreaterThan(before);
		expect(metadataEvents.at(-1)?.name).toBe("renamed live");

		// A leaf move (branch) publishes the new leaf without an index change.
		const leafTarget = handle.snapshot().index.find((reference) => {
			const entry = h.manager.document.entries[reference.id];
			return entry?.kind === "message" && entry.role === "user";
		});
		expect(leafTarget).toBeDefined();
		await h.manager.navigate(leafTarget?.id ?? null);
		await h.flushAsync();
		await tick();
		await h.flushAsync();
		expect(metadataEvents.at(-1)?.leafId).toBe(leafTarget?.id);
	});
});
