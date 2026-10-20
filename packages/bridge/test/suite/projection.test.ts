// ADR 17 step 11: projection readiness. Every projection declares its
// required descriptions, exposes loading/failed state instead of inventing
// data, and the read-only compat Document decodes from references +
// descriptions + payloads — never from fabricated bodies. The decode round trip
// is proved for every entry kind, so a new entry field cannot silently drop.

import { describe, expect, it } from "vitest";
import type {
	DescriptionAvailability,
	Document,
	Entry,
	EntryReference,
	PayloadKey,
	PayloadResult,
} from "../../src/core/index.ts";
import { contentPayloadKey, deriveIndex, descriptionOf, payloadsOf } from "../../src/core/index.ts";
import { computeViewModel } from "../../src/viewmodel/index.ts";
import {
	buildSessionDocument,
	decodeEntry,
	historyRows,
	type IndexedSession,
	payloadSlot,
	projectionReadiness,
	projectRecovery,
	requiredPayloadKeys,
} from "../../src/viewmodel/projection.ts";
import { UnreadMessageCounter } from "../../web/src/infra/lib/unreadCounter.ts";

const SESSION_ID = "s1";
const BASE = { id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z" };

const usage = {
	input: 1,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 3,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** One representative of every entry kind in the union. */
const ENTRIES: Entry[] = [
	{ ...BASE, kind: "message", role: "user", content: [{ type: "text", text: "hello" }] },
	{
		...BASE,
		kind: "message",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: "answer" },
			{ type: "toolCall", id: "c1", name: "read", arguments: { path: "x" } },
		],
		api: "anthropic",
		provider: "p",
		model: "m",
		responseModel: "m",
		responseId: "r1",
		usage,
		stopReason: "toolUse",
		errorMessage: null,
		durationMs: 42,
	},
	{
		...BASE,
		kind: "message",
		role: "system",
		content: [{ type: "text", text: "diff" }],
		sectionNames: ["a"],
		removedSectionNames: ["b"],
		sections: { a: "text" },
	},
	{
		...BASE,
		kind: "tool_result",
		toolCallId: "c1",
		toolName: "read",
		content: [{ type: "text", text: "ok" }],
		details: { lines: 1 },
		isError: false,
		durationMs: 3,
	},
	{
		...BASE,
		kind: "bash_execution",
		command: "ls",
		output: "a\n",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		fullOutputPath: null,
		excludeFromContext: false,
	},
	{
		...BASE,
		kind: "compaction",
		summary: "summary",
		firstKeptEntryId: "e0",
		tokensBefore: 10,
		details: { kept: 1 },
		fromHook: false,
	},
	{ ...BASE, kind: "branch_summary", summary: "s", fromId: "root", details: {}, fromHook: true },
	{ ...BASE, kind: "model_change", provider: "p", modelId: "m" },
	{ ...BASE, kind: "thinking_level_change", thinkingLevel: "high" },
	{ ...BASE, kind: "label", targetId: "e2", label: "mine" },
	{ ...BASE, kind: "session_info", name: "named" },
	{ ...BASE, kind: "custom", customType: "git-stamp", data: { a: 1 } },
	{
		...BASE,
		kind: "custom_message",
		customType: "x",
		content: [{ type: "text", text: "c" }],
		details: null,
		display: true,
	},
	{ ...BASE, kind: "unknown", sourceType: "weird", data: { z: 1 } },
	{ ...BASE, kind: "internal", sourceType: "usage" },
];

describe("entry decode (ADR 17)", () => {
	it("round-trips every entry kind through description + payloads", async () => {
		for (const entry of ENTRIES) {
			const derived = await deriveIndex(SESSION_ID, [{ ...entry, ord: 0 }]);
			const reference = derived.references[0] as EntryReference;
			if (reference.state !== "sealed") throw new Error("expected a sealed reference");
			const availability: DescriptionAvailability = {
				state: "available",
				description: descriptionOf(entry, "sealed", 0, reference.representation),
			};
			const decoded = decodeEntry(reference, availability, payloadsOf(entry));
			expect(decoded?.missingPayloads).toEqual([]);
			// The reference owns position; everything else must survive exactly.
			expect(decoded?.entry).toEqual({ ...entry, ord: 0 });
		}
	});

	it("reports a body it does not have instead of fabricating it", async () => {
		const entry = ENTRIES[0] as Entry;
		const derived = await deriveIndex(SESSION_ID, [{ ...entry, ord: 0 }]);
		const reference = derived.references[0] as EntryReference;
		if (reference.state !== "sealed") throw new Error("expected a sealed reference");
		const availability: DescriptionAvailability = {
			state: "available",
			description: descriptionOf(entry, "sealed", 0, reference.representation),
		};
		const decoded = decodeEntry(reference, availability, new Map());
		expect(decoded?.missingPayloads).toEqual([contentPayloadKey(0)]);
	});

	it("rejects a description of a different revision", async () => {
		const derived = await deriveIndex(SESSION_ID, [{ ...(ENTRIES[0] as Entry), ord: 0 }]);
		const reference = derived.references[0] as EntryReference;
		if (reference.state !== "sealed") throw new Error("expected a sealed reference");
		const availability: DescriptionAvailability = {
			state: "available",
			description: descriptionOf(ENTRIES[0] as Entry, "sealed", 0, "other" as never),
		};
		expect(decodeEntry(reference, availability, payloadsOf(ENTRIES[0] as Entry))).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

const user = (id: string, parentId: string | null): Entry => ({
	...BASE,
	id,
	parentId,
	kind: "message",
	role: "user",
	content: [{ type: "text", text: `message ${id}` }],
});
const assistant = (id: string, parentId: string | null, stopReason = "stop"): Entry => ({
	...BASE,
	id,
	parentId,
	kind: "message",
	role: "assistant",
	content: [{ type: "text", text: "reply" }],
	stopReason,
});
const label = (id: string, targetId: string, value: string): Entry => ({
	...BASE,
	id,
	parentId: null,
	kind: "label",
	targetId,
	label: value,
});

/** Seal the entries in file order, so the references are sealed and their
 * representations match the descriptions. */
async function sessionOf(entries: Entry[]): Promise<{ session: IndexedSession; leafId: string }> {
	const sealed = entries.map((entry, index) => ({ ...entry, ord: index }));
	const derived = await deriveIndex(SESSION_ID, sealed);
	const descriptions = new Map<string, DescriptionAvailability>();
	const byId = new Map(sealed.map((entry) => [entry.id, entry]));
	for (const reference of derived.references) {
		if (reference.state !== "sealed") continue;
		const entry = byId.get(reference.id);
		if (!entry) continue;
		descriptions.set(reference.id, {
			state: "available",
			description: descriptionOf(entry, "sealed", 0, reference.representation),
		});
	}
	const index: EntryReference[] = derived.references.map((reference) => ({ ...reference }));
	return { session: { index, descriptions }, leafId: entries[entries.length - 1]!.id };
}

describe("projection readiness (ADR 17)", () => {
	it("requires only the on-path descriptions for the transcript", async () => {
		const entries = [user("u1", null), assistant("a1", "u1"), user("u2", "a1"), assistant("a2", "u2")];
		const { session } = await sessionOf(entries);
		// Start from a leaf that renders only the first two entries.
		expect(projectionReadiness("transcript", session, { leafId: "a1" }).state).toBe("ready");

		const withheld: IndexedSession = {
			index: session.index,
			descriptions: new Map([...session.descriptions].filter(([id]) => id !== "a1")),
		};
		const readiness = projectionReadiness("transcript", withheld, { leafId: "a1" });
		expect(readiness.state).toBe("loading");
		expect(readiness.missing).toEqual(["a1"]);

		const failed: IndexedSession = {
			index: session.index,
			descriptions: new Map(session.descriptions).set("a1", { state: "failed", error: "boom" }),
		};
		expect(projectionReadiness("transcript", failed, { leafId: "a1" }).state).toBe("failed");
	});

	it("needs every user and label description for history, including off-path ones", async () => {
		const entries = [user("u1", null), assistant("a1", "u1"), user("u2", "a1"), label("l1", "u1", "mine")];
		const { session } = await sessionOf(entries);
		expect(projectionReadiness("history", session).state).toBe("ready");

		// A label description is required even though labels are off the
		// transcript path: without it, no row may claim a label is absent.
		const withheld: IndexedSession = {
			index: session.index,
			descriptions: new Map([...session.descriptions].filter(([id]) => id !== "l1")),
		};
		expect(projectionReadiness("history", session.index ? withheld : withheld).state).toBe("loading");
		expect(projectionReadiness("history", withheld).missing).toEqual(["l1"]);
	});

	it("builds history rows from descriptions without any payload", async () => {
		const entries = [
			user("u1", null),
			assistant("a1", "u1"),
			user("u2", "a1"),
			label("l1", "u1", "first"),
			label("l2", "u1", "last"),
		];
		const { session } = await sessionOf(entries);
		const { rows, unresolvedLabels } = historyRows(session);
		expect(unresolvedLabels).toEqual([]);
		expect(rows.map((row) => row.id)).toEqual(["u1", "u2"]);
		expect(rows[0]).toMatchObject({
			preview: "message u1",
			previewResolved: true,
			label: "last",
			labelResolved: true,
		});
		// The assistant is not a history row.
		expect(rows.some((row) => row.id === "a1")).toBe(false);

		// Withholding the second label's description must not report an absent
		// label: the row's label value is last-write-wins and unknown.
		const withheld: IndexedSession = {
			index: session.index,
			descriptions: new Map([...session.descriptions].filter(([id]) => id !== "l2")),
		};
		const partial = historyRows(withheld);
		expect(partial.unresolvedLabels).toEqual(["l2"]);
		expect(partial.rows[0]?.labelResolved).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Recovery from description facts
// ---------------------------------------------------------------------------

describe("recovery readiness (ADR 17)", () => {
	it("stays loading while a tail-run description is withheld, and never reports healthy", async () => {
		const entries = [user("u1", null), assistant("a1", "u1", "error")];
		const { session, leafId } = await sessionOf(entries);
		expect(projectRecovery(session, { leafId, isStreaming: false })).toMatchObject({
			state: "ready",
			info: { kind: "failedTurn", entryId: "a1" },
		});

		const withheld: IndexedSession = {
			index: session.index,
			descriptions: new Map([...session.descriptions].filter(([id]) => id !== "a1")),
		};
		const projection = projectRecovery(withheld, { leafId, isStreaming: false });
		// Not "not recoverable": the facts are simply not known yet.
		expect(projection.state).toBe("loading");
		expect(projection.info).toBeNull();
		expect(projection.missing).toEqual(["a1"]);
	});

	it("derives interrupted tools from the description facts alone", async () => {
		const call: Entry = {
			...BASE,
			id: "a1",
			parentId: "u1",
			kind: "message",
			role: "assistant",
			content: [{ type: "toolCall", id: "c9", name: "bash", arguments: {} }],
			stopReason: "toolUse",
		};
		const entries = [user("u1", null), call];
		const { session, leafId } = await sessionOf(entries);
		expect(projectRecovery(session, { leafId, isStreaming: false })).toMatchObject({
			state: "ready",
			info: { kind: "interruptedTools", entryId: "a1" },
		});
	});

	it("reports streaming instead of deriving recovery mid-turn", async () => {
		const entries = [user("u1", null), assistant("a1", "u1", "error")];
		const { session, leafId } = await sessionOf(entries);
		expect(projectRecovery(session, { leafId, isStreaming: true })).toEqual({
			state: "streaming",
			missing: [],
			info: null,
		});
	});
});

// ---------------------------------------------------------------------------
// Read-only compat Document
// ---------------------------------------------------------------------------

const metadata = (leafId: string | null) => ({
	ref: { projectId: "p", sessionId: SESSION_ID, stem: "s" },
	leafId,
	name: "session",
	model: { provider: "x", modelId: "y" },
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
});

describe("read-only session Document (ADR 17)", () => {
	it("is null until every required body is loaded, then decodes exactly", async () => {
		const entries = [user("u1", null), assistant("a1", "u1")];
		const { session, leafId } = await sessionOf(entries);
		const payloads = new Map<string, PayloadResult>();
		for (const entry of entries) {
			for (const [key, value] of payloadsOf(entry)) {
				payloads.set(payloadSlot(entry.id, key as PayloadKey), { state: "available", revision: 0, value });
			}
		}

		// Without bodies the document cannot be produced: no fabricated empty
		// assistant.
		const incomplete = buildSessionDocument({
			metadata: metadata(leafId),
			index: session.index,
			descriptions: session.descriptions,
		});
		expect(incomplete.document).toBeNull();
		expect(incomplete.readiness.state).toBe("loading");
		expect(incomplete.missingPayloads.length).toBeGreaterThan(0);

		const complete = buildSessionDocument({
			metadata: metadata(leafId),
			index: session.index,
			descriptions: session.descriptions,
			payloads,
		});
		expect(complete.readiness.state).toBe("ready");
		expect(complete.missingPayloads).toEqual([]);
		expect(complete.document?.status.leafId).toBe("a1");
		expect(complete.document?.entries.u1).toMatchObject({ kind: "message", role: "user" });
		expect(complete.document?.entries.a1).toMatchObject({ kind: "message", role: "assistant" });
		// The required payload key set is derivable from the description.
		const userDescription = session.descriptions.get("u1");
		if (userDescription?.state !== "available") throw new Error("expected a user description");
		expect(requiredPayloadKeys(userDescription.description)).toEqual([contentPayloadKey(0)]);
	});

	it("excludes an entry whose description is unresolved rather than inventing it", async () => {
		const entries = [user("u1", null), assistant("a1", "u1")];
		const { session, leafId } = await sessionOf(entries);
		const payloads = new Map<string, PayloadResult>();
		for (const entry of entries) {
			for (const [key, value] of payloadsOf(entry)) {
				payloads.set(payloadSlot(entry.id, key as PayloadKey), { state: "available", revision: 0, value });
			}
		}
		const descriptions = new Map(session.descriptions);
		descriptions.set("a1", { state: "failed", error: "gone" });
		const view = buildSessionDocument({ metadata: metadata(leafId), index: session.index, descriptions, payloads });
		// The failed required description blocks the document; it is never an
		// empty assistant.
		expect(view.document).toBeNull();
		expect(view.readiness.state).toBe("failed");
	});
});

// ---------------------------------------------------------------------------
// Decoded block shells — the field-level lazy convention
// ---------------------------------------------------------------------------

describe("decoded block shells (the lazy convention)", () => {
	/** The assistant representative: thinking, text, and toolCall blocks. */
	const assistantEntry = () => ENTRIES[1] as Entry;

	async function decodedShell() {
		const entry = assistantEntry();
		const derived = await deriveIndex(SESSION_ID, [{ ...entry, ord: 0 }]);
		const reference = derived.references[0] as EntryReference;
		if (reference.state !== "sealed") throw new Error("expected a sealed reference");
		const availability: DescriptionAvailability = {
			state: "available",
			description: descriptionOf(entry, "sealed", 0, reference.representation),
		};
		return { reference, availability, decoded: decodeEntry(reference, availability, new Map()) };
	}

	it("decodes unfetched block slots as typed shells with null bodies, never null elements", async () => {
		const { decoded } = await decodedShell();
		// Every body is reported missing — demand still drives the slots.
		expect(decoded?.missingPayloads).toEqual([contentPayloadKey(0), contentPayloadKey(1), contentPayloadKey(2)]);
		// The blocks exist with their types; the bodies are null. A null array
		// element crashed every content consumer (unread counter, ViewModel
		// keys, block VMs) and starved the render-driven demand that loads the
		// body.
		expect((decoded?.entry as { content: unknown[] }).content).toEqual([
			{ type: "thinking", thinking: null },
			{ type: "text", text: null },
			{ type: "toolCall", id: "c1", name: "read", arguments: null },
		]);
	});

	it("rejects an entry whose toolCall slot has no description linkage", async () => {
		const entry = assistantEntry();
		const derived = await deriveIndex(SESSION_ID, [{ ...entry, ord: 0 }]);
		const reference = derived.references[0] as EntryReference;
		if (reference.state !== "sealed") throw new Error("expected a sealed reference");
		const description = descriptionOf(entry, "sealed", 0, reference.representation);
		const broken: DescriptionAvailability = {
			state: "available",
			description: { ...description, toolCalls: undefined },
		};
		expect(decodeEntry(reference, broken, new Map())).toBeNull();
	});

	it("feeds the ViewModel and the unread counter with unfetched bodies", async () => {
		const entries = [user("u1", null), { ...assistantEntry(), id: "a1", parentId: "u1" }];
		const { session, leafId } = await sessionOf(entries);
		// No payloads at all: every block decodes as a shell.
		const view = buildSessionDocument({
			metadata: metadata(leafId),
			index: session.index,
			descriptions: session.descriptions,
			allowMissingPayloads: true,
		});
		expect(view.document).not.toBeNull();

		// The ViewModel projects it without crashing: the assistant turn renders
		// a think action (body pending), a text block, and a tool action.
		const vm = computeViewModel({ document: view.document as Document, models: [] });
		const turn = vm.turns.find((t) => t.kind === "assistant");
		expect(turn).toBeDefined();
		if (turn?.kind !== "assistant") throw new Error("expected an assistant turn");
		expect(turn.blocks.map((b) => b.blockType)).toEqual(["thinking", "text", "tool"]);
		const think = turn.blocks[0];
		if (think?.blockType !== "thinking") throw new Error("expected a think action");
		expect(think.thinking).toBeNull();

		// The unread counter scans every entry (on- and off-path) without
		// crashing and counts the sealed assistant message once.
		const counter = new UnreadMessageCounter();
		counter.switchedSession(SESSION_ID);
		// Baseline without the assistant: the next sync counts it once — its
		// text block is a shell (body unfetched), but the sealed message exists.
		const baseline = { ...view.document?.entries };
		delete baseline.a1;
		counter.rebase(baseline);
		expect(counter.sync(baseline)).toBe(0);
		expect(counter.sync(view.document?.entries ?? {})).toBe(1);
		expect(counter.sync(view.document?.entries ?? {})).toBe(0);
	});
});
