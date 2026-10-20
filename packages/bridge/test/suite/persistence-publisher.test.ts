// ADR 17 commit 2: the host's explicit conversation lifecycle. These tests pin
// the properties later client slices depend on: fingerprints are computed once
// per sealed representation, the prefix chain is extended rather than rebuilt,
// pending revisions advance explicitly, a seal publishes final layout plus
// replacements/removals in one transaction, and delivery is deferred until a
// drain computes the diff against what was actually delivered.

import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type {
	Entry,
	EntryReference,
	JsonValue,
	MessageEntry,
	ObservationChange,
	PayloadKey,
} from "../../src/core/index.ts";
import { applyIndexOps, contentPayloadKey } from "../../src/core/index.ts";
import { createConversationPublisher, type PersistenceTransaction } from "../../src/host/persistence-publisher.ts";
import { createBridgeHarness } from "./harness.ts";

const SESSION_ID = "session-1";

function userEntry(id: string, text: string, ord?: number): MessageEntry {
	return {
		id,
		kind: "message",
		role: "user",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		content: [{ type: "text", text }],
		...(ord === undefined ? {} : { ord }),
	};
}

function assistantEntry(
	id: string,
	blocks: MessageEntry["content"],
	overrides: Partial<MessageEntry> = {},
): MessageEntry {
	return {
		id,
		kind: "message",
		role: "assistant",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		content: blocks,
		stopReason: "endTurn",
		...overrides,
	};
}

function publisher() {
	return createConversationPublisher({ sessionId: SESSION_ID, schedule: null });
}

function collect(p: ReturnType<typeof publisher>): PersistenceTransaction[] {
	const seen: PersistenceTransaction[] = [];
	p.subscribe((transaction) => seen.push(transaction));
	return seen;
}

function types(transaction: PersistenceTransaction): string[] {
	return transaction.changes.map((change) => change.type);
}

describe("conversation publisher: fingerprints", () => {
	it("hashes each sealed representation once and extends the prefix", async () => {
		const p = publisher();
		collect(p);
		const first = [userEntry("a", "one", 0), userEntry("b", "two", 1)];
		p.update(first);
		await p.drain();
		expect(p.stats().representationHashes).toBe(2);
		expect(p.stats().prefixLinks).toBe(2);
		expect(p.stats().prefixRecomputations).toBe(0);

		// An append reuses both cached fingerprints and adds exactly one link.
		p.update([...first, userEntry("c", "three", 2)]);
		await p.drain();
		expect(p.stats().representationHashes).toBe(3);
		expect(p.stats().prefixLinks).toBe(3);
		expect(p.stats().prefixRecomputations).toBe(0);

		const references = await p.references();
		expect(references.filter((reference) => reference.state === "sealed")).toHaveLength(3);
	});

	it("re-extends from the first divergence when history changes under an id", async () => {
		const p = publisher();
		collect(p);
		const original = [userEntry("a", "one", 0), userEntry("b", "two", 1), userEntry("c", "three", 2)];
		p.update(original);
		await p.drain();
		const before = (await p.references())[1];
		if (!before || before.state !== "sealed") throw new Error("expected a sealed reference");

		// Same ids and ordinals, different content: only the tail rehashes.
		const rewritten = [original[0] as Entry, userEntry("b", "changed", 1), original[2] as Entry];
		p.update(rewritten);
		await p.drain();
		const after = (await p.references())[1];
		if (!after || after.state !== "sealed") throw new Error("expected a sealed reference");

		expect(p.stats().prefixRecomputations).toBe(1);
		expect(after.representation).not.toBe(before.representation);
		expect(after.prefix).not.toBe(before.prefix);
		// The unchanged third entry keeps its identity but not its stale prefix.
		expect(p.stats().representationHashes).toBe(4);
	});

	it("reports the index only when membership, order, or a revision changes", async () => {
		const p = publisher();
		const seen = collect(p);
		const entries = [userEntry("a", "one", 0)];
		p.update(entries);
		await p.drain();
		p.update(entries);
		await p.drain();
		p.update(entries);
		await p.drain();
		expect(seen).toHaveLength(1);
		expect(seen[0]?.changes.filter((change) => change.type === "index")).toHaveLength(1);
	});
});

describe("conversation publisher: pending and seal", () => {
	it("advances a pending revision only when the entry object changes", async () => {
		const p = publisher();
		collect(p);
		const start = assistantEntry("pending:message", [{ type: "text", text: "Hel" }]);
		p.update([start]);
		await p.drain();
		expect(await p.references()).toMatchObject([{ id: "pending:message", state: "pending", revision: 0 }]);

		// The same object again is not a change.
		p.update([start]);
		await p.drain();
		expect(await p.references()).toMatchObject([{ id: "pending:message", revision: 0 }]);

		const update = assistantEntry("pending:message", [{ type: "text", text: "Hello" }]);
		p.update([update]);
		await p.drain();
		expect(await p.references()).toMatchObject([{ id: "pending:message", revision: 1 }]);
	});

	it("publishes one atomic seal with final layout, replacement, and removal", async () => {
		const p = publisher();
		const seen = collect(p);
		const pending = assistantEntry("pending:message", [
			{ type: "thinking", thinking: "old thought" },
			{ type: "text", text: "Hello" },
		]);
		p.update([pending]);
		await p.drain();
		// A subscriber asked for both block payloads while pending.
		p.recordDelivered("pending:message", contentPayloadKey(0), { type: "thinking", thinking: "old thought" });
		p.recordDelivered("pending:message", contentPayloadKey(1), { type: "text", text: "Hello" });

		// The extension removed block 0 and reordered the remainder.
		const sealed = assistantEntry("pending:message", [{ type: "text", text: "Hello" }], {
			parentId: null,
			ord: 0,
		});
		p.update([sealed]);
		await p.drain();

		const seal = seen
			.flatMap((transaction) => transaction.changes)
			.find((change): change is Extract<ObservationChange, { type: "seal" }> => change.type === "seal");
		if (!seal) throw new Error("expected a seal change");
		expect(seal.reference.id).toBe("pending:message");
		expect(seal.description.layout.map((block) => block.type)).toEqual(["text"]);
		expect(seal.removedKeys).toEqual([contentPayloadKey(1)]);
		expect(seal.values).toHaveLength(1);
		expect(seal.values[0]).toMatchObject({
			entryId: "pending:message",
			key: contentPayloadKey(0),
			value: { type: "text", text: "Hello" },
		});

		// The pending reference is gone: a seal replaces it, it does not coexist.
		expect(await p.references()).toMatchObject([{ id: "pending:message", state: "sealed", ord: 0 }]);
	});

	it("does not promote an undelivered pending value into a seal replacement", async () => {
		const p = publisher();
		const seen = collect(p);
		p.update([assistantEntry("pending:message", [{ type: "text", text: "Hel" }])]);
		await p.drain();
		// No payload was ever handed out, so nothing needs replacing.
		p.update([assistantEntry("pending:message", [{ type: "text", text: "Hello" }], { ord: 0 })]);
		await p.drain();
		const seal = seen
			.flatMap((transaction) => transaction.changes)
			.find((change): change is Extract<ObservationChange, { type: "seal" }> => change.type === "seal");
		expect(seal?.values).toEqual([]);
		expect(seal?.removedKeys).toEqual([]);
	});
});

describe("conversation publisher: terminal outcomes", () => {
	it("abandons an exposed pending id without publishing a phantom seal", async () => {
		const p = publisher();
		const seen = collect(p);
		p.update([assistantEntry("pending:message", [{ type: "text", text: "partial" }])]);
		await p.drain();
		p.recordDelivered("pending:message", contentPayloadKey(0), { type: "text", text: "partial" });

		p.abandon(["pending:message"]);
		p.update([]);
		await p.drain();

		const changes = seen.flatMap((transaction) => transaction.changes);
		expect(changes.some((change) => change.type === "abandoned")).toBe(true);
		expect(changes.some((change) => change.type === "seal")).toBe(false);
		expect(changes.some((change) => change.type === "availability" && change.description === null)).toBe(false);
		expect(await p.references()).toHaveLength(0);
	});

	it("reports a source failure once and ends pending descriptions", async () => {
		const p = publisher();
		const seen = collect(p);
		p.update([assistantEntry("pending:message", [{ type: "text", text: "partial" }])]);
		await p.drain();

		p.fail("disk full");
		p.update([]);
		await p.drain();
		p.update([]);
		await p.drain();

		const changes = seen.flatMap((transaction) => transaction.changes);
		expect(changes.filter((change) => change.type === "source_failure")).toHaveLength(1);
		expect(changes.some((change) => change.type === "availability" && change.description === null)).toBe(true);
	});

	it("delivers nothing while held, then one coherent transaction", async () => {
		const p = publisher();
		const seen = collect(p);
		const hashesBefore = p.stats().representationHashes;

		p.hold();
		const start = assistantEntry("pending:message", [{ type: "text", text: "H" }]);
		p.update([start]);
		p.update([assistantEntry("pending:message", [{ type: "text", text: "Hello" }])]);
		p.update([assistantEntry("pending:message", [{ type: "text", text: "Hello" }], { ord: 0 })]);
		await p.drain();

		// Nothing was computed while delivery was stalled.
		expect(seen).toHaveLength(0);
		expect(p.stats().representationHashes).toBe(hashesBefore);

		p.release();
		await p.drain();

		expect(seen).toHaveLength(1);
		const changes = seen[0]?.changes ?? [];
		// No intermediate *pending* delivery survived the burst: the subscriber
		// was stalled through start, update, and seal, so it must not be told the
		// entry is pending. The sealed description still arrives (there is no
		// pending baseline to seal against), which is the coherent final state.
		const pendingAvailability = changes.filter(
			(change) =>
				change.type === "availability" &&
				change.description !== null &&
				change.description.state === "available" &&
				change.description.description.state === "pending",
		);
		expect(pendingAvailability).toHaveLength(0);
		expect(types(seen[0] as PersistenceTransaction)).toEqual(["index", "availability"]);
		// The sealed representation was hashed exactly once.
		expect(p.stats().representationHashes).toBe(hashesBefore + 1);
	});
});

describe("conversation publisher through the production Manager", () => {
	const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);
	const harnesses: Array<Awaited<ReturnType<typeof createBridgeHarness>>> = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("publishes pending revisions, one seal, and incremental fingerprints", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("streamed answer"), fauxAssistantMessage("second answer")],
			tokensPerSecond: 400,
		});
		harnesses.push(h);
		const transactions: PersistenceTransaction[] = [];
		h.manager.persistence.subscribe((transaction) => transactions.push(transaction));
		const hashesBefore = h.manager.persistence.stats().representationHashes;
		const sealedBefore = (await h.manager.persistence.references()).filter((r) => r.state === "sealed").length;

		await h.manager.prompt("first");
		await h.manager.persistence.drain();
		const changes = transactions.flatMap((transaction) => transaction.changes);

		// Streaming produced at least one pending availability with an advancing
		// revision, and the turn ended in exactly one seal for that entry.
		const pending = changes.filter(
			(change) =>
				change.type === "availability" &&
				change.description !== null &&
				change.description.state === "available" &&
				change.description.description.state === "pending" &&
				change.description.description.role === "assistant",
		);
		expect(pending.length).toBeGreaterThan(0);
		const revisions = pending.map((change) =>
			change.type === "availability" && change.description?.state === "available"
				? change.description.description.revision
				: -1,
		);
		expect(new Set(revisions).size).toBeGreaterThan(0);
		expect(revisions.every((revision, index) => index === 0 || revision >= (revisions[index - 1] as number))).toBe(
			true,
		);

		const seals = changes.filter(
			(change): change is Extract<ObservationChange, { type: "seal" }> => change.type === "seal",
		);
		const assistantSeals = seals.filter((seal) => seal.description.role === "assistant");
		expect(assistantSeals).toHaveLength(1);
		expect(assistantSeals[0]?.description.state).toBe("sealed");
		expect(assistantSeals[0]?.description.stopReason).toBe("stop");
		// A seal is a real transition from a delivered pending phase. The
		// assistant streamed long enough to be delivered pending, so it seals;
		// the user message may start and seal within one delivery window (ADR 17:
		// the seal is now immediate at its entry_appended), in which case it
		// arrives as an already-sealed availability instead — both are coherent.
		expect(new Set(seals.map((seal) => seal.reference.id)).size).toBe(seals.length);
		const sealedIds = new Set(
			(await h.manager.persistence.references()).filter((r) => r.state === "sealed").map((r) => r.id),
		);
		expect(
			[...sealedIds].some((id) => {
				const entry = h.manager.document.entries[id];
				return entry?.kind === "message" && entry.role === "user";
			}),
		).toBe(true);

		// No subscriber demanded a body, so there was nothing to replace.
		expect(assistantSeals[0]?.values).toEqual([]);
		expect(assistantSeals[0]?.removedKeys).toEqual([]);

		// A second turn appends without rehashing the first turn's history.
		const hashesAfterFirst = h.manager.persistence.stats().representationHashes;
		const sealsAfterFirst = seals.length;
		await h.manager.prompt("second");
		await h.manager.persistence.drain();
		const allSeals = transactions.flatMap((t) => t.changes).filter((c) => c.type === "seal").length;
		// A whole turn can start and seal inside one delivery window, so a sealed
		// entry arrives either as a seal transition or as an already-sealed
		// availability. The count never regresses and every id seals at most once.
		expect(allSeals).toBeGreaterThanOrEqual(sealsAfterFirst);
		expect(
			transactions
				.flatMap((t) => t.changes)
				.filter((c) => c.type === "seal")
				.map((c) => c.reference.id),
		).toHaveLength(
			new Set(
				transactions
					.flatMap((t) => t.changes)
					.filter((c) => c.type === "seal")
					.map((c) => c.reference.id),
			).size,
		);
		const newSealed = (await h.manager.persistence.references()).filter((r) => r.state === "sealed").length;
		expect(newSealed).toBeGreaterThan(sealedBefore + 1);
		// One representation hash per newly sealed entry, never per read.
		expect(h.manager.persistence.stats().representationHashes - hashesAfterFirst).toBeLessThanOrEqual(4);
		expect(h.manager.persistence.stats().representationHashes).toBeGreaterThan(hashesBefore);
		expect(h.manager.persistence.stats().prefixRecomputations).toBe(0);
	});

	it("serves payloads with their pending revision and sealed values", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("payload answer")],
		});
		harnesses.push(h);
		await h.manager.prompt("hi");
		await h.manager.persistence.drain();

		const reference = (await h.manager.persistence.references()).find(
			(candidate) =>
				candidate.state === "sealed" &&
				h.manager.document.entries[candidate.id]?.kind === "message" &&
				JSON.stringify(h.manager.document.entries[candidate.id]).includes("payload answer"),
		);
		if (!reference) throw new Error("expected the sealed assistant reference");
		const reply = await h.manager.persistence.payload(reference.id, contentPayloadKey(0));
		// The reference travels with the value so a client can validate the reply.
		expect(reply.reference?.id).toBe(reference.id);
		expect(reply.result.state).toBe("available");
		if (reply.result.state === "available") {
			expect(reply.result.value).toMatchObject({ type: "text", text: "payload answer" });
		}
		// A key the layout does not contain is removed, not an error.
		expect((await h.manager.persistence.payload(reference.id, contentPayloadKey(9))).result.state).toBe("removed");
		// An unknown entry is removed rather than a throw.
		const gone = await h.manager.persistence.payload("nope");
		expect(gone.result.state).toBe("removed");
		expect(gone.reference).toBeNull();
	});
});

describe("conversation publisher: metadata", () => {
	const ref = { projectId: "p", sessionId: SESSION_ID, stem: "s" };
	const meta = (isStreaming: boolean, name = "session") => ({
		ref,
		leafId: null,
		name,
		model: { provider: "faux", modelId: "faux-1" },
		thinkingLevel: "off",
		isStreaming,
		isCompacting: false,
		stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
		contextUsage: null,
		pendingSteer: [],
		recoverableTurn: null,
		freshness: "current" as const,
	});

	it("delivers a metadata change only when the value changes", async () => {
		const p = publisher();
		const seen = collect(p);
		let current = meta(false);
		p.setMetadataSource(() => current);

		p.refreshMetadata();
		await p.drain();
		// The first drain also announces the (empty) index; metadata rides along.
		expect(seen.flatMap((t) => types(t))).toContain("metadata");

		// An unchanged value publishes nothing.
		p.refreshMetadata();
		await p.drain();
		expect(seen).toHaveLength(1);

		// A status-only change publishes exactly one metadata change — no index.
		current = meta(true);
		p.refreshMetadata();
		await p.drain();
		expect(seen.map(types)).toContainEqual(["metadata"]);
		const last = seen.at(-1)?.changes[0];
		expect(last).toMatchObject({ type: "metadata", metadata: { isStreaming: true } });
	});

	it("collapses a burst of status flips into the final value", async () => {
		const p = publisher();
		const seen = collect(p);
		let current = meta(false);
		p.setMetadataSource(() => current);
		p.refreshMetadata();
		await p.drain();

		// Flip twice with no drain between: one coherent final transaction.
		current = meta(true);
		p.refreshMetadata();
		current = meta(false, "renamed");
		p.refreshMetadata();
		await p.drain();
		expect(seen.at(-1)?.changes).toHaveLength(1);
		expect(seen.at(-1)?.changes[0]).toMatchObject({
			type: "metadata",
			metadata: { isStreaming: false, name: "renamed" },
		});
	});

	it("publishes nothing while no source (or ref) is set", async () => {
		const p = publisher();
		const seen = collect(p);
		p.update([userEntry("a", "one", 0)]);
		await p.drain();
		expect(seen.flatMap((t) => types(t))).not.toContain("metadata");
	});
});

describe("conversation publisher: snapshot ownership and failure isolation", () => {
	const changes = (seen: PersistenceTransaction[]) => seen.flatMap((t) => t.changes as ObservationChange[]);

	it("retains handed payload values against later in-place upstream mutation (ADR 17 regression 6)", async () => {
		const p = publisher();
		const seen = collect(p);
		const details = { lines: 10 };
		type ToolResultEntry = Extract<Entry, { kind: "tool_result" }>;
		const pendingEntry: ToolResultEntry = {
			kind: "tool_result",
			id: "tr1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			toolCallId: "tc1",
			toolName: "read",
			content: null,
			details: details as unknown as ToolResultEntry["details"],
			isError: false,
		};
		p.update([pendingEntry]);
		await p.drain();
		expect(changes(seen).some((c) => c.type === "availability")).toBe(true);

		// A subscriber is handed the pending details object, then the upstream
		// mutates that same object in place. The retained baseline must stay the
		// handed value, so the seal still publishes the authoritative replacement.
		p.recordDelivered("tr1", "details" as PayloadKey, details as unknown as JsonValue);
		details.lines = 20;

		const sealed: ToolResultEntry = { ...pendingEntry, ord: 0 };
		p.update([sealed]);
		await p.drain();

		const seal = changes(seen).find(
			(change): change is Extract<ObservationChange, { type: "seal" }> => change.type === "seal",
		);
		expect(seal).toBeDefined();
		// The replacement carries the final value — the in-place mutation did not
		// make the retained baseline compare equal and suppress it.
		expect(seal?.values).toEqual([{ entryId: "tr1", key: "details", value: { lines: 20 } }]);
	});

	it("isolates a throwing subscriber from abandonment and fallback delivery (ADR 17 regressions 13/15)", async () => {
		const p = publisher();
		const received: string[] = [];
		p.subscribe(() => {
			throw new Error("subscriber blew up");
		});
		p.subscribe((transaction) => {
			for (const change of transaction.changes) {
				received.push(
					change.type === "abandoned"
						? `abandoned:${change.entryIds.join(",")}`
						: change.type === "seal"
							? `seal:${change.reference.id}`
							: change.type,
				);
			}
		});

		const failedPending: Entry = {
			kind: "message",
			id: "a-failed",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			role: "assistant",
			content: [{ type: "text", text: "doomed" }],
		};
		const fallbackPending: Entry = {
			kind: "message",
			id: "b-fallback",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			role: "assistant",
			content: [{ type: "text", text: "recovered" }],
		};
		// Both pending entries are delivered while the throwing subscriber is
		// registered — the healthy subscriber sees both availability changes.
		p.update([failedPending, fallbackPending]);
		await p.drain();
		expect(received.filter((r) => r === "availability")).toHaveLength(2);

		// The attempt fails (abandon A) and the fallback seals, with the whole
		// outcome computed while delivery is held — one coherent transaction.
		p.hold();
		p.abandon(["a-failed"]);
		p.update([{ ...fallbackPending, ord: 0 }]);
		p.release();
		await p.drain();

		// The healthy subscriber received the abandonment and the fallback's seal
		// in one coherent pass; the throwing subscriber broke neither the
		// delivery nor the publisher (a later drain still works).
		const last = received.slice(-3);
		expect(last).toContain("abandoned:a-failed");
		expect(last).toContain("seal:b-fallback");
		p.update([]);
		await p.drain();
		expect(p.stats().transactions).toBeGreaterThan(2);
	});
});

describe("conversation publisher: incremental index", () => {
	const indexChanges = (transaction: PersistenceTransaction | undefined) =>
		(transaction?.changes ?? []).filter((change) => change.type === "index" || change.type === "index_delta");

	it("sends steps, not the index, for a pending revision and a seal", async () => {
		const p = publisher();
		const seen = collect(p);
		const sealed = [userEntry("a", "one", 0), userEntry("b", "two", 1)];
		p.update(sealed);
		await p.drain();
		const initial = indexChanges(seen.at(-1))[0];
		if (!initial || initial.type !== "index") throw new Error("expected a full index change");
		expect(initial.index).toHaveLength(2);

		// One pending assistant, then a content update: the revision bump must be
		// a delta, not the whole history again.
		p.update([...sealed, assistantEntry("p", [{ type: "text", text: "hi" }])]);
		await p.drain();
		p.update([...sealed, assistantEntry("p", [{ type: "text", text: "hi there" }])]);
		await p.drain();
		const bump = indexChanges(seen.at(-1))[0];
		if (!bump || bump.type !== "index_delta") throw new Error("expected an index delta");
		// A content-only advance repeats neither the reference nor the
		// description: one revision bump.
		expect(bump.ops).toHaveLength(1);
		expect(bump.ops[0]?.type).toBe("revision");

		// Applying the deltas to the delivered baseline yields the authoritative
		// index — a delta and its full result are interchangeable.
		let applied: readonly EntryReference[] = initial.index;
		for (const transaction of seen) {
			for (const change of transaction.changes) {
				if (change.type === "index") applied = change.index;
				else if (change.type === "index_delta") applied = applyIndexOps(applied, change.ops);
			}
		}
		expect(applied).toEqual(await p.references());

		// Sealing the pending id repositions it into the sealed region.
		p.update([...sealed, assistantEntry("p", [{ type: "text", text: "hi there" }], { ord: 2 })]);
		await p.drain();
		const seal = indexChanges(seen.at(-1))[0];
		if (!seal || seal.type !== "index_delta") throw new Error("expected an index delta");
		const afterSeal = applyIndexOps(applied, seal.ops);
		expect(afterSeal).toEqual(await p.references());
		expect(afterSeal.every((reference) => reference.state === "sealed")).toBe(true);
	});

	it("keeps a streaming token's index change independent of history size", async () => {
		const p = publisher();
		collect(p);
		const history = Array.from({ length: 200 }, (_, index) => userEntry(`h${index}`, `line ${index}`, index));
		p.update(history);
		await p.drain();
		p.update([...history, assistantEntry("p", [{ type: "text", text: "a" }])]);
		await p.drain();
		const before = p.stats().emittedBytes;
		p.update([...history, assistantEntry("p", [{ type: "text", text: "ab" }])]);
		await p.drain();
		const deltaBytes = p.stats().emittedBytes - before;
		// A revision bump must cost a reference-sized frame, not the 200-entry index.
		expect(deltaBytes).toBeLessThan(JSON.stringify(await p.references()).length / 10);
	});

	it("falls back to the complete index when the sealed prefix changes", async () => {
		const p = publisher();
		const seen = collect(p);
		p.update([userEntry("a", "one", 0), userEntry("b", "two", 1)]);
		await p.drain();
		// A history rewrite keeps the ids but drops one: no delta expresses it.
		p.update([userEntry("a", "one", 0)]);
		await p.drain();
		const change = indexChanges(seen.at(-1))[0];
		if (!change || change.type !== "index") throw new Error("expected a full index change");
		expect(change.index.map((reference) => reference.id)).toEqual(["a"]);
	});
});

describe("applyIndexOps", () => {
	const sealedRef = (id: string, ord: number): EntryReference => ({
		id,
		kind: "message",
		role: "user",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		state: "sealed",
		ord,
		representation: "r" as never,
		prefix: "p" as never,
	});
	const pendingRef = (id: string, revision: number): EntryReference => ({
		id,
		kind: "message",
		role: "assistant",
		parentId: null,
		timestamp: "",
		state: "pending",
		revision,
	});

	it("keeps sealed references in ord order and pending ones after them", () => {
		const index = [sealedRef("a", 0), pendingRef("p", 0)];
		const added = applyIndexOps(index, [{ type: "add", reference: sealedRef("b", 1) }]);
		expect(added.map((reference) => reference.id)).toEqual(["a", "b", "p"]);
		expect(applyIndexOps(added, [{ type: "add", reference: pendingRef("q", 0) }]).map((r) => r.id)).toEqual([
			"a",
			"b",
			"p",
			"q",
		]);
	});

	it("replaces a revision in place and repositions a seal", () => {
		const index = [sealedRef("a", 0), pendingRef("p", 0), pendingRef("q", 0)];
		const bumped = applyIndexOps(index, [{ type: "replace", reference: pendingRef("p", 3) }]);
		expect(bumped.map((reference) => reference.id)).toEqual(["a", "p", "q"]);
		expect(bumped[1]).toMatchObject({ state: "pending", revision: 3 });
		const sealedInPlace = applyIndexOps(bumped, [{ type: "replace", reference: sealedRef("q", 1) }]);
		expect(sealedInPlace.map((reference) => reference.id)).toEqual(["a", "q", "p"]);
	});

	it("removes by id and ignores an unknown id", () => {
		const index = [sealedRef("a", 0), pendingRef("p", 0)];
		expect(applyIndexOps(index, [{ type: "remove", entryId: "p" }]).map((r) => r.id)).toEqual(["a"]);
		expect(applyIndexOps(index, [{ type: "remove", entryId: "zz" }])).toEqual(index);
	});
});
