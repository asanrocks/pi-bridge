// ADR 17: incremental payload delivery. A pending body grows by a token per
// update, so re-sending the accumulated value costs the square of its length.
// These tests pin the splice contract: the host sends a delta against the value
// the subscriber already holds, the client reconstructs an exact value, and a
// change that is not a prefix/suffix edit falls back to the whole value.

import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { EntryReference, JsonValue } from "../../src/core/index.ts";
import { canonicalJson, contentPayloadKey, createPersistenceClient } from "../../src/core/index.ts";
import type { PayloadPush } from "../../src/core/types.ts";
import { createConversationPublisher } from "../../src/host/persistence-publisher.ts";
import {
	createPersistenceHarness,
	type PersistenceHarness,
	type PersistenceHarnessOptions,
} from "./persistence-harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);

describe("publisher payload splices", () => {
	it("splices an appended value and refuses a rewrite", () => {
		const p = createConversationPublisher({ sessionId: "s", schedule: null });
		const first = { type: "text", text: "hello" } as unknown as JsonValue;
		const grown = { type: "text", text: "hello world" } as unknown as JsonValue;
		// The first delivery has no baseline, so the whole value must be sent.
		expect(p.recordDelivered("e", contentPayloadKey(0), first)).toBeNull();

		const delta = p.recordDelivered("e", contentPayloadKey(0), grown);
		if (!delta) throw new Error("expected a splice");
		const previous = canonicalJson(first);
		const next = previous.slice(0, delta.at) + delta.insert + previous.slice(delta.at + delta.remove);
		expect(next).toBe(canonicalJson(grown));
		expect(delta.base).toBe(previous.length);
		expect(delta.length).toBe(next.length);
		// The inserted fragment is the new text, not the whole block object.
		expect(delta.insert).toBe(" world");

		// A value that shares almost nothing with its predecessor is sent whole:
		// a same-size splice would be worse than one full delivery.
		const replaced = { content: "x" } as unknown as JsonValue;
		expect(p.recordDelivered("e", contentPayloadKey(0), replaced)).toBeNull();
	});

	it("scopes the baseline per entry and key", () => {
		const p = createConversationPublisher({ sessionId: "s", schedule: null });
		p.recordDelivered("a", contentPayloadKey(0), { text: "one" } as unknown as JsonValue);
		p.recordDelivered("b", contentPayloadKey(0), { text: "two" } as unknown as JsonValue);
		const delta = p.recordDelivered("a", contentPayloadKey(0), { text: "one more" } as unknown as JsonValue);
		expect(delta?.insert).toBe(" more");
	});
});

describe("payload deltas over the serialized link", () => {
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
	const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

	it("streams a growing text block as splices and reconstructs it exactly", async () => {
		const words = Array.from({ length: 120 }, (_, index) => `word${index}`).join(" ");
		const h = await create({ responses: [fauxAssistantMessage(words)], tokensPerSecond: 200 });
		const frames: PayloadPush[] = [];
		h.client.addPushListener((message) => {
			const frame = message as unknown as { kind?: string };
			if (frame.kind === "payload") frames.push(message as unknown as PayloadPush);
		});

		const persistence = createPersistenceClient(h.client);
		const opening = persistence.fetchSession(address);
		await h.flushAsync();
		const handle = await opening;
		handle.observe(() => {});
		await h.flushAsync();
		await tick();

		const pendingAssistant = (): EntryReference | undefined =>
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
		const values: JsonValue[] = [];
		handle.watchPayload(reference, key, (result) => {
			if (result.state === "available") values.push(result.value);
		});

		for (let i = 0; i < 400; i++) {
			await h.flushAsync();
			await tick();
			if (!h.manager.document.status.isStreaming && frames.some((frame) => frame.terminal)) break;
		}
		await turn;
		for (let i = 0; i < 20; i++) {
			await h.flushAsync();
			await tick();
		}

		const finalText = h.manager.document.entries[reference.id];
		if (finalText?.kind !== "message") throw new Error("expected the sealed assistant entry");
		const text = finalText.content[0];
		if (text?.type !== "text" || text.text === null) throw new Error("expected a text block");

		const available = frames.filter((frame) => frame.result?.state === "available" || frame.delta);
		const deltas = frames.filter((frame) => frame.delta !== undefined);
		expect(deltas.length).toBeGreaterThan(2);
		// Every streamed value is a growing prefix of the final text, so the
		// reconstruction never diverges from what the host holds.
		for (const value of values) {
			const candidate = value as { type: string; text: string };
			expect(candidate.type).toBe("text");
			expect(text.text.startsWith(candidate.text)).toBe(true);
		}
		expect(values.at(-1)).toEqual({ type: "text", text: text.text });

		// Cost: a live update is bounded by the envelope, not by the body it
		// carries. A full-value frame reappearing mid-stream (or a frame growing
		// with the accumulated text) is exactly the regression this pins.
		const inserted = deltas.reduce((total, frame) => total + (frame.delta?.insert.length ?? 0), 0);
		expect(inserted).toBeLessThan(text.text.length * 2);
		for (const frame of deltas) {
			expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(600);
		}
		const fullValues = frames.filter((frame) => frame.result?.state === "available" && !frame.delta);
		expect(fullValues).toHaveLength(1);
		expect(available.length).toBeGreaterThan(2);
	});
});
