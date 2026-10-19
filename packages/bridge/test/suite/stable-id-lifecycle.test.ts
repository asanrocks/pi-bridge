// ADR 17 step 16: the lifecycle published directly under stable ids. A
// pending entry is held under its reserved id from the first public event, the
// authoritative `entry_appended` seals it in place (no move, no rename), the
// wire never carries a seal move, parallel tools seal under their own reserved
// ids, an abandoned attempt never seals, and the persisted record reopens
// under the same id.

import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { EntryReference, Patch } from "../../src/core/index.ts";
import { applyEvent, applyPatch, createPersistenceClient, initFromEntries } from "../../src/core/index.ts";
import { type BridgeHarness, createBridgeHarness } from "./harness.ts";
import {
	createPersistenceHarness,
	type PersistenceHarness,
	type PersistenceHarnessOptions,
} from "./persistence-harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);
const ADDRESS = { projectId: "test-project", stem: "test-session" };

/** A stream that emits a well-formed partial start, then throws: the attempt
 *  is exposed on the wire but never appended. */
function failingStream() {
	const partial = fauxAssistantMessage("partial");
	return {
		async *[Symbol.asyncIterator]() {
			yield { type: "start", partial } as const;
			throw new Error("stream exploded");
		},
		result: async () => {
			throw new Error("stream exploded");
		},
	} as never;
}

const noopTool = {
	name: "noop",
	label: "Noop",
	description: "Does nothing",
	parameters: { type: "object", properties: {} } as never,
	async execute() {
		return { content: [{ type: "text", text: "ok" }], details: {} };
	},
} as never;

describe("stable-id lifecycle (ADR 17)", () => {
	const bridgeHarnesses: BridgeHarness[] = [];
	const persistenceHarnesses: PersistenceHarness[] = [];
	afterEach(() => {
		while (persistenceHarnesses.length > 0) persistenceHarnesses.pop()?.cleanup();
		while (bridgeHarnesses.length > 0) bridgeHarnesses.pop()?.cleanup();
	});

	const openPersistence = async (options?: Partial<PersistenceHarnessOptions>) => {
		const h = await createPersistenceHarness({ fixturePath: FIXTURE_URL.pathname, ...options });
		persistenceHarnesses.push(h);
		return h;
	};

	const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

	/** Drive a prompt to quiescence: flush the serialized link between ticks so
	 *  observation and publication drain alongside the run. */
	const runToSettle = async (h: PersistenceHarness, text: string) => {
		const turn = h.manager.prompt(text);
		for (let i = 0; i < 200; i++) {
			await h.flushAsync();
			await tick();
			if (!h.manager.document.status.isStreaming && !(await pendingTurnActive(h))) break;
		}
		await turn.catch(() => {});
		await h.flushAsync();
		await tick();
		await h.flushAsync();
	};

	/** True while an ord-less entry is in the document (a run still in flight,
	 *  including the compensation window before the seal lands). */
	const pendingTurnActive = async (h: PersistenceHarness) =>
		Object.values(h.manager.document.entries).some((entry) => entry.ord === undefined);

	const sealedReferenceOf = (
		index: readonly EntryReference[],
		h: PersistenceHarness,
		predicate: (entry: never) => boolean,
	) =>
		index.find((reference) => {
			if (reference.state !== "sealed") return false;
			return predicate(h.manager.document.entries[reference.id] as never);
		});

	const isAssistantMessage = (entry: { kind?: string; role?: string }) =>
		entry?.kind === "message" && entry?.role === "assistant";

	it("holds, seals, and reopens an entry under the same id with no seal move on the wire", async () => {
		registerFauxProvider();
		const h = await openPersistence({ responses: [fauxAssistantMessage("stable answer")] });
		const persistence = createPersistenceClient(h.client);
		const opening = persistence.fetchSession(ADDRESS);
		await h.flushAsync();
		const handle = await opening;
		handle.observe(() => {});
		await h.flushAsync();

		// The pending assistant's id, captured the moment it appears, and every
		// move op the wire ever carries (there must be none).
		let pendingAssistantId: string | undefined;
		const moves: Patch["ops"] = [];
		h.manager.onPatch((patch) => {
			for (const op of patch.ops) {
				if (op.op === "move") moves.push(op);
				if (op.op === "add" && /^\/entries\/[^/]+$/.test(op.path)) {
					const value = (op as { value?: { kind?: string; role?: string; ord?: number } }).value;
					if (isAssistantMessage(value ?? {}) && value?.ord === undefined && !pendingAssistantId) {
						pendingAssistantId = op.path.split("/")[2];
					}
				}
			}
		});

		await runToSettle(h, "hi");
		expect(pendingAssistantId).toBeDefined();
		expect(moves).toEqual([]);

		// The sealed reference carries the same id, now with its file position.
		const sealed = handle.snapshot().index.find((reference) => reference.id === (pendingAssistantId as string));
		expect(sealed).toBeDefined();
		expect(sealed?.state).toBe("sealed");
		if (sealed?.state === "sealed") expect(sealed.ord).toBeGreaterThan(0);

		// Reopen over a fresh transport: the same id, sealed.
		const client2 = h.recreateClient();
		const reopenedPersistence = createPersistenceClient(client2);
		const opening2 = reopenedPersistence.fetchSession(ADDRESS);
		await h.flushAsync();
		const handle2 = await opening2;
		const sealed2 = handle2.snapshot().index.find((reference) => reference.id === (pendingAssistantId as string));
		expect(sealed2).toBeDefined();
		expect(sealed2?.state).toBe("sealed");
	});

	it("seals parallel tool results under their own reserved ids", async () => {
		registerFauxProvider();
		const h = await openPersistence({
			responses: [
				fauxAssistantMessage([fauxToolCall("noop", { id: "a" }), fauxToolCall("noop", { id: "b" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			],
			customTools: [noopTool],
		});
		const persistence = createPersistenceClient(h.client);
		const opening = persistence.fetchSession(ADDRESS);
		await h.flushAsync();
		const handle = await opening;
		handle.observe(() => {});
		await h.flushAsync();

		// Every pending tool-result id, in observation order.
		const pendingToolIds: string[] = [];
		h.manager.onPatch((patch) => {
			for (const op of patch.ops) {
				if (op.op === "add" && /^\/entries\/[^/]+$/.test(op.path)) {
					const value = (op as { value?: { kind?: string; ord?: number } }).value;
					if (value?.kind === "tool_result" && value.ord === undefined) {
						pendingToolIds.push(op.path.split("/")[2]);
					}
				}
			}
		});

		await runToSettle(h, "run two");
		expect(new Set(pendingToolIds).size).toBe(2);

		const index = handle.snapshot().index;
		for (const id of pendingToolIds) {
			const reference = index.find((r) => r.id === id);
			expect(reference).toBeDefined();
			expect(reference?.state).toBe("sealed");
		}
		// Both results are in the document under those ids.
		for (const id of pendingToolIds) {
			const entry = h.manager.document.entries[id];
			expect(entry?.kind).toBe("tool_result");
		}
	});

	it("abandons a failed attempt's pending id; the fallback seals under a different id", async () => {
		registerFauxProvider();
		const h = await openPersistence({ streamFn: failingStream });
		const persistence = createPersistenceClient(h.client);
		const opening = persistence.fetchSession(ADDRESS);
		await h.flushAsync();
		const handle = await opening;

		const abandonedIds: string[] = [];
		handle.observe((event) => {
			if (event.type === "abandoned") abandonedIds.push(...event.entryIds);
		});
		await h.flushAsync();

		// The failed attempt's pending assistant id, captured before the
		// abandonment patch removes it.
		let failedPendingId: string | undefined;
		h.manager.onPatch((patch) => {
			for (const op of patch.ops) {
				if (op.op === "add" && /^\/entries\/[^/]+$/.test(op.path)) {
					const value = (op as { value?: { kind?: string; role?: string; ord?: number } }).value;
					if (isAssistantMessage(value ?? {}) && value?.ord === undefined && !failedPendingId) {
						failedPendingId = op.path.split("/")[2];
					}
				}
			}
		});

		await runToSettle(h, "hi");
		expect(failedPendingId).toBeDefined();
		expect(abandonedIds.length).toBeGreaterThan(0);
		expect(abandonedIds).toContain(failedPendingId);

		// The abandoned id is gone from the index and the document, and never
		// seals.
		const index = handle.snapshot().index;
		expect(index.some((reference) => reference.id === failedPendingId)).toBe(false);
		expect(h.manager.document.entries[failedPendingId as string]).toBeUndefined();

		// A later turn seals under a different id.
		h.bridge.faux.setResponses([fauxAssistantMessage("after failure")]);
		await runToSettle(h, "again");
		const sealed = sealedReferenceOf(handle.snapshot().index, h, (entry) => isAssistantMessage(entry));
		expect(sealed).toBeDefined();
		expect(sealed?.id).not.toBe(failedPendingId);
	});

	it("seal replaces a reordered layout with the durable record", async () => {
		// An extension may remove/replace/reorder blocks at message_end: the
		// durable record is the authority, so the seal's whole-entry replace
		// installs the final layout — a positional key that became a different
		// block is replaced, not merged with the streamed value.
		registerFauxProvider();
		const assistantId = "reserved-a1";
		let doc = initFromEntries([]);
		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_start",
				entryId: assistantId,
				message: { role: "assistant", content: [] },
			} as never)?.ops ?? [],
		);
		// Streamed: block 0 is thinking, block 1 is text.
		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_update",
				entryId: assistantId,
				assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
			} as never)?.ops ?? [],
		);
		doc = applyPatch(
			doc,
			applyEvent(doc, {
				type: "message_update",
				entryId: assistantId,
				assistantMessageEvent: { type: "text_start", contentIndex: 1 },
			} as never)?.ops ?? [],
		);
		// The durable record: the extension removed the thinking block and kept
		// only the text — the final layout.
		const durable = {
			type: "entry_appended",
			ord: 3,
			entry: {
				type: "message",
				id: assistantId,
				parentId: "u1",
				timestamp: "t1",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "final text" }],
					stopReason: "stop",
				},
			},
		} as never;
		const seal = applyEvent(doc, durable);
		expect(seal).not.toBeNull();
		doc = applyPatch(doc, seal?.ops ?? []);

		const entry = doc.entries[assistantId] as unknown as {
			ord?: number;
			parentId?: string;
			timestamp?: string;
			content: Array<{ type: string; text?: string }>;
		};
		// Sealed in place: the same id, now with the authoritative parent,
		// timestamp, ord — and the final layout, not the streamed one.
		expect(entry.ord).toBe(3);
		expect(entry.parentId).toBe("u1");
		expect(entry.timestamp).toBe("t1");
		expect(entry.content).toEqual([{ type: "text", text: "final text" }]);
	});

	it("reopens the written session file with the same entry ids", async () => {
		registerFauxProvider();
		const h = await openPersistence({ responses: [fauxAssistantMessage("written answer")] });
		const persistence = createPersistenceClient(h.client);
		const opening = persistence.fetchSession(ADDRESS);
		await h.flushAsync();
		const handle = await opening;
		await runToSettle(h, "hi");
		const liveIds = new Set(handle.snapshot().index.map((reference) => reference.id));

		// Resume the written file through a fresh manager (the harness copies
		// the fixture to its temp cwd, so this exercises the verified reopen).
		const reopened = await createBridgeHarness({
			fixturePath: h.manager.sessionFile,
			responses: [],
		});
		bridgeHarnesses.push(reopened);
		const reopenedIds = new Set(Object.keys(reopened.manager.document.entries));
		for (const id of liveIds) expect(reopenedIds.has(id)).toBe(true);
	});
});
