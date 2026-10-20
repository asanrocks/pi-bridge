// conversation controller (ADR 17 step 14) — the browser's conversation-data
// owner. These tests drive the controller with a scriptable handle and
// persistence (the wire integration is covered by the serialized-harness
// suites in test/suite): adoption commits address/id/route, demand fetches
// descriptions plus eager bodies, pull paths map to payload slots, seals
// swap provisional state for final values, and a failed selection never
// adopts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ConversationPersistence,
	Entry,
	EntryReference,
	EntrySnapshot,
	ObservationEvent,
	ObservationSnapshot,
	PayloadKey,
	PayloadResult,
	SelectionResult,
	SelectionState,
	SessionHandle,
	SessionMetadata,
	Unsubscribe,
} from "../../../../src/core/index.ts";
import {
	contentPayloadKey,
	deriveIndex,
	descriptionOf,
	TOOL_RESULT_CONTENT_PAYLOAD_KEY,
} from "../../../../src/core/index.ts";
import { bindPersistence, currentSelectionId, demandPulls, openConversation, selectionFenced } from "./conversation.ts";
import { getStore } from "./store.tsx";

// ---------------------------------------------------------------------------
// Environment stubs: route writes and the republish scheduler.
// ---------------------------------------------------------------------------

const replaceState = vi.fn();
const raf = vi.fn((cb: () => void) => {
	cb();
	return 1;
});

beforeEach(() => {
	(globalThis as { window?: unknown }).window = {
		location: { pathname: "/" },
		history: { replaceState },
	};
	(globalThis as { document?: unknown }).document = { hidden: false };
	(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = raf;
	raf.mockClear();
	replaceState.mockClear();
});

afterEach(() => {
	bindPersistence(null);
});

// ---------------------------------------------------------------------------
// Scriptable handle + persistence
// ---------------------------------------------------------------------------

type MessageEntry = Extract<Entry, { kind: "message" }>;

const SESSION_REF = { projectId: "p", sessionId: "s1", stem: "session-a" };

function metadataOf(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
	return {
		ref: SESSION_REF,
		leafId: null,
		name: "session",
		model: { provider: "test", modelId: "m" },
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
		freshness: "current",
		...overrides,
	};
}

function userEntry(id: string, parentId: string | null, ord: number, text: string): Entry {
	return {
		id,
		kind: "message",
		role: "user",
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		ord,
		content: [{ type: "text", text }],
	} satisfies MessageEntry as Entry;
}

function assistantEntry(id: string, parentId: string | null, ord: number, text: string, thinking?: string): Entry {
	const content: MessageEntry["content"] = [];
	if (thinking !== undefined) content.push({ type: "thinking", thinking });
	content.push({ type: "text", text });
	return {
		id,
		kind: "message",
		role: "assistant",
		parentId,
		timestamp: "2026-01-01T00:00:01.000Z",
		ord,
		content,
	} satisfies MessageEntry as Entry;
}

interface HandleScript {
	entries: readonly Entry[];
	index: readonly EntryReference[];
	metadata: SessionMetadata;
}

/** Real references for a set of entries (deriveIndex is the production
 * derivation). Payload values are derived from the entries themselves. */
async function scriptOf(entries: readonly Entry[]): Promise<HandleScript> {
	const derived = await deriveIndex(SESSION_REF.sessionId, entries);
	return {
		entries,
		index: derived.references,
		metadata: metadataOf({ leafId: derived.references.at(-1)?.id ?? null }),
	};
}

/** The payload value one slot carries: a message block by position, or the
 * fixed tool-result keys. */
function payloadValueOf(entry: Entry, key: PayloadKey | undefined): unknown {
	if (entry.kind === "message" || entry.kind === "custom_message") {
		const match = /^block:(\d+)$/.exec(key ?? "");
		if (!match) return undefined;
		return entry.content?.[Number(match[1])] ?? undefined;
	}
	if (entry.kind === "tool_result") {
		if (key === TOOL_RESULT_CONTENT_PAYLOAD_KEY) return entry.content;
		if (key === ("details" as PayloadKey)) return entry.details;
	}
	return undefined;
}

interface ScriptedHandle extends SessionHandle {
	script: HandleScript;
	listeners: Set<(event: ObservationEvent) => void>;
	emit(event: ObservationEvent): void;
	fetchedEntryIds: string[];
	watched: Array<{ entryId: string; key: PayloadKey | undefined }>;
	payloadReads: Array<{ entryId: string; key: PayloadKey | undefined }>;
}

function makeHandle(script: HandleScript, address = { projectId: "p", stem: "session-a" }): ScriptedHandle {
	const listeners = new Set<(event: ObservationEvent) => void>();
	const handle: ScriptedHandle = {
		script,
		listeners,
		emit(event) {
			for (const listener of [...listeners]) listener(event);
		},
		fetchedEntryIds: [],
		watched: [],
		payloadReads: [],
		address,
		ref: SESSION_REF,
		get released() {
			return false;
		},
		snapshot(): ObservationSnapshot {
			return { metadata: handle.script.metadata, index: handle.script.index };
		},
		async localView() {
			throw new Error("unused");
		},
		async fetchEntries(references) {
			const snapshots: EntrySnapshot[] = [];
			for (const reference of references) {
				handle.fetchedEntryIds.push(reference.id);
				const entry = handle.script.entries.find((candidate) => candidate.id === reference.id);
				if (!entry) continue;
				snapshots.push({
					reference,
					description: descriptionOf(
						entry,
						reference.state === "sealed" ? "sealed" : "pending",
						reference.state === "pending" ? reference.revision : 0,
						reference.state === "sealed" ? reference.representation : null,
					),
				});
			}
			return snapshots;
		},
		async fetchPayloads(requests) {
			const replies = [];
			for (const request of requests) {
				replies.push({
					entryId: request.reference.id,
					key: request.key,
					result: await handle.fetchPayload(request.reference, request.key),
				});
			}
			return replies;
		},
		async fetchPayload(reference, key) {
			handle.payloadReads.push({ entryId: reference.id, key });
			const entry = handle.script.entries.find((candidate) => candidate.id === reference.id);
			if (!entry) return { state: "removed" };
			const value = payloadValueOf(entry, key);
			if (value === undefined) return { state: "removed" };
			return {
				state: "available",
				revision: 0,
				value: value as PayloadResult extends { value: infer V } ? V : never,
			};
		},
		watchPayload(reference, key, listener) {
			handle.watched.push({ entryId: reference.id, key });
			const entry = handle.script.entries.find((candidate) => candidate.id === reference.id);
			const value = entry ? payloadValueOf(entry, key) : undefined;
			if (value !== undefined) listener({ state: "available", revision: 1, value: value as never });
			return () => {};
		},
		observe(listener) {
			listeners.add(listener);
			listener({ type: "snapshot", snapshot: handle.snapshot() });
			return (() => {
				listeners.delete(listener);
			}) as Unsubscribe;
		},
		async resume() {},
		async settled() {},
		release() {},
	};
	return handle;
}

let scriptedHandle: ScriptedHandle | null = null;
let selectionState: SelectionState = { state: "none" };
let selectResult: SelectionResult | null = null;

function makePersistence(): ConversationPersistence {
	const doSelect = async (session: SessionHandle | null): Promise<SelectionResult> => {
		if (selectResult) return selectResult;
		if (session === null) return { state: "detached", previous: scriptedHandle };
		selectionState = { state: "active", session, generation: 1, selectionId: "select-1" };
		return { state: "selected", session, generation: 1 };
	};
	return {
		async fetchSession(address) {
			scriptedHandle = makeHandle(scriptedHandle?.script ?? baseScript, address);
			return scriptedHandle;
		},
		async restoreSession() {
			return null;
		},
		createSession: () => {
			throw new Error("unused");
		},
		async resolveCreation() {
			return { state: "pending" };
		},
		selected: () => scriptedHandle,
		selection: () => selectionState,
		async resolveSelection() {
			return null;
		},
		async selectSession(session) {
			return doSelect(session);
		},
		reserveSelection() {
			let settled = false;
			let resolveEntry!: (value: SelectionResult) => void;
			const entry = new Promise<SelectionResult>((resolve) => {
				resolveEntry = resolve;
			});
			return {
				select(session) {
					if (settled) return Promise.reject(new Error("Selection reservation was already settled"));
					settled = true;
					void doSelect(session).then(resolveEntry, resolveEntry);
					return entry;
				},
				cancel() {
					if (settled) return;
					settled = true;
					resolveEntry({ state: "cancelled", stage: "before_commit", previous: scriptedHandle });
				},
			};
		},
	};
}

const baseScript = await scriptOf([userEntry("u1", null, 0, "hello")]);

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("conversation controller (ADR 17)", () => {
	it("adopts a selection: descriptions and eager bodies decode into the store document", async () => {
		scriptedHandle = makeHandle(
			await scriptOf([userEntry("u1", null, 0, "hello"), assistantEntry("a1", "u1", 1, "response", "let me think")]),
		);
		bindPersistence(makePersistence());

		await openConversation("p", "session-a");
		await flushMicrotasks();

		const store = getStore().getState();
		expect(store.currentProjectId).toBe("p");
		expect(store.currentStem).toBe("session-a");
		expect(store.activeSessionId).toBe("s1");
		// The route was committed for the selected session.
		expect(replaceState).toHaveBeenCalledWith(null, "", "/p/session-a");
		// Every index entry's description was demanded.
		expect(new Set(scriptedHandle?.fetchedEntryIds ?? [])).toEqual(new Set(["u1", "a1"]));
		// The decoded document renders: user and assistant text are eager
		// bodies, so they are present; thinking stays unfetched (lazy).
		const doc = store.document;
		expect(doc.entries.u1?.kind).toBe("message");
		expect((doc.entries.u1 as MessageEntry).content).toEqual([{ type: "text", text: "hello" }]);
		const a1 = doc.entries.a1 as MessageEntry;
		// Unfetched thinking decodes as a typed shell whose body is null (the
		// field-level lazy convention); the eager text body is present.
		expect(a1.content[0]).toEqual({ type: "thinking", thinking: null });
		expect((a1.content[1] as { text: string }).text).toBe("response");
		// The selection identity is exposed for attachment-bound commands.
		expect(currentSelectionId()).toBe("select-1");
		expect(selectionFenced()).toBe(false);
	});

	it("maps pull field paths to payload slots: thinking is watched, results fetched", async () => {
		scriptedHandle = makeHandle(
			await scriptOf([userEntry("u1", null, 0, "hello"), assistantEntry("a1", "u1", 1, "response", "let me think")]),
		);
		bindPersistence(makePersistence());
		await openConversation("p", "session-a");
		await flushMicrotasks();

		// A rendered thinking block declares its lazy demand as a field path;
		// a sealed entry resolves it with a one-shot fetch.
		demandPulls([{ entryId: "a1", fieldPath: "/entries/a1/content/0/thinking" }]);
		await flushMicrotasks();
		expect(scriptedHandle?.payloadReads).toContainEqual({ entryId: "a1", key: contentPayloadKey(0) });
		// The fetched value republished into the document.
		const a1 = getStore().getState().document.entries.a1 as MessageEntry;
		expect((a1.content[0] as { thinking: string | null }).thinking).toBe("let me think");

		// A tool result's content maps to its fixed payload key.
		demandPulls([{ entryId: "u1", fieldPath: "/entries/u1/content" }]);
		expect(scriptedHandle?.payloadReads).toContainEqual({ entryId: "u1", key: TOOL_RESULT_CONTENT_PAYLOAD_KEY });
	});

	it("applies a seal: final description and replacement values replace provisional state", async () => {
		scriptedHandle = makeHandle(await scriptOf([userEntry("u1", null, 0, "hello")]));
		bindPersistence(makePersistence());
		await openConversation("p", "session-a");
		await flushMicrotasks();

		// A pending assistant appears (index + metadata events), is demanded
		// (a live watch), then seals under its durable id while the
		// provisional id vanishes from the index.
		const handle = scriptedHandle;
		if (!handle) throw new Error("no handle");
		const pendingRef: EntryReference = {
			id: "pending:message",
			kind: "message",
			role: "assistant",
			parentId: "u1",
			timestamp: null,
			state: "pending",
			revision: 0,
		};
		const pendingEntry = assistantEntry("pending:message", "u1", 1, "", "");
		handle.script = {
			entries: [...handle.script.entries, pendingEntry],
			index: [...handle.script.index, pendingRef],
			metadata: metadataOf({ leafId: "pending:message", isStreaming: true }),
		};
		handle.emit({ type: "index", index: handle.script.index });
		handle.emit({ type: "metadata", metadata: handle.script.metadata });
		handle.emit({
			type: "availability",
			entryId: "pending:message",
			description: { state: "available", description: descriptionOf(pendingEntry, "pending", 0, null) },
		});
		await flushMicrotasks();
		// The pending text block is eagerly watched (block 0 is thinking, which
		// stays lazy; block 1 is text and is demanded).
		expect(scriptedHandle?.watched).toContainEqual({ entryId: "pending:message", key: contentPayloadKey(1) });

		const sealedEntry = assistantEntry("a1", "u1", 1, "response", "let me think");
		const derived = await deriveIndex("s1", [userEntry("u1", null, 0, "hello"), sealedEntry]);
		const sealedRef = derived.references.find((r) => r.id === "a1");
		if (!sealedRef || sealedRef.state !== "sealed") throw new Error("no sealed reference");
		handle.script = {
			entries: [userEntry("u1", null, 0, "hello"), sealedEntry],
			index: derived.references,
			metadata: metadataOf({ leafId: "a1", isStreaming: false }),
		};
		handle.emit({
			type: "seal",
			reference: sealedRef,
			description: descriptionOf(sealedEntry, "sealed", 0, sealedRef.representation),
			values: [{ entryId: "a1", key: contentPayloadKey(0), value: { type: "thinking", thinking: "let me think" } }],
			removedKeys: [],
		});
		handle.emit({ type: "index", index: derived.references });
		handle.emit({ type: "metadata", metadata: handle.script.metadata });
		await flushMicrotasks();

		const a1 = getStore().getState().document.entries.a1 as MessageEntry;
		// The seal's authoritative replacement landed; the text block was
		// demanded eagerly from the final description.
		expect((a1.content[0] as { thinking: string }).thinking).toBe("let me think");
		expect((a1.content[1] as { text: string }).text).toBe("response");
		// The vanished provisional id left no state behind.
		expect(getStore().getState().document.entries["pending:message"]).toBeUndefined();
	});

	it("does not adopt a failed selection", async () => {
		scriptedHandle = makeHandle(await scriptOf([userEntry("u1", null, 0, "hello")]));
		bindPersistence(makePersistence());
		selectionState = { state: "none" };
		selectResult = { state: "failed", error: "no such session", previous: null };
		try {
			await expect(openConversation("p", "missing")).rejects.toThrow("no such session");
		} finally {
			selectResult = null;
		}
		expect(getStore().getState().currentStem).not.toBe("missing");
		expect(replaceState).not.toHaveBeenCalledWith(null, "", "/p/missing");
	});
});
