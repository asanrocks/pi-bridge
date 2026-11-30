import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	applyPatch,
	type CacheEntry,
	type CacheEntryRecord,
	cacheRecordsOfDocument,
	computeCursor,
	decodeCacheRecord,
	entryForCache,
	initFromEntries,
	isCacheEntry,
	type PersistedEntry,
	planCacheWrites,
	seedDocument,
} from "../../src/core/index.ts";
import { applyEvent, createDriver } from "./projection-driver.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function se(type: string, overrides: Record<string, unknown> = {}): SessionEntry {
	if (type === "message") {
		return {
			type: "message",
			id: (overrides.id as string) ?? "m1",
			parentId: (overrides.parentId as string) ?? null,
			timestamp: (overrides.timestamp as string) ?? "2024-01-01T00:00:00Z",
			message: {
				role: (overrides.role as string) ?? "user",
				content: (overrides.content as string) ?? "hello",
				timestamp: 0,
			},
		} as SessionEntry;
	}
	return {
		type,
		id: (overrides.id as string) ?? "e1",
		parentId: (overrides.parentId as string) ?? null,
		timestamp: (overrides.timestamp as string) ?? "2024-01-01T00:00:00Z",
		...overrides,
	} as unknown as SessionEntry;
}

function userEntry(id: string, parentId: string | null = null): SessionEntry {
	return se("message", { id, parentId, role: "user", content: `text of ${id}` });
}

function record(sessionId: string, ord: number, entryId: string): CacheEntryRecord {
	return {
		sessionId,
		ord,
		entryId,
		// A real record's entry carries the file position the record keys it
		// under; derivation selects by that position, not by map key order.
		entry: entryForCache({ ...initFromEntries([userEntry(entryId)]).entries[entryId]!, ord } as PersistedEntry),
	};
}

// ---------------------------------------------------------------------------
// computeCursor
// ---------------------------------------------------------------------------

describe("computeCursor", () => {
	it("derives a cursor from a contiguous 0..n-1 prefix", () => {
		const cursor = computeCursor([record("s", 0, "a"), record("s", 1, "b"), record("s", 2, "c")]);
		expect(cursor).toEqual({ sessionId: "s", lastKnownId: "c", entryCount: 3 });
	});

	it("accepts a single record", () => {
		expect(computeCursor([record("s", 0, "a")])).toEqual({
			sessionId: "s",
			lastKnownId: "a",
			entryCount: 1,
		});
	});

	it("rejects empty records", () => {
		expect(computeCursor([])).toBeNull();
	});

	it("rejects a gap", () => {
		expect(computeCursor([record("s", 0, "a"), record("s", 2, "c")])).toBeNull();
	});

	it("rejects duplicates", () => {
		expect(computeCursor([record("s", 0, "a"), record("s", 0, "a2")])).toBeNull();
	});

	it("rejects mixed sessions", () => {
		expect(computeCursor([record("s1", 0, "a"), record("s2", 1, "b")])).toBeNull();
	});

	it("rejects a non-integer or negative ord", () => {
		expect(computeCursor([{ ...record("s", 0, "a"), ord: 1.5 }])).toBeNull();
		expect(computeCursor([{ ...record("s", 0, "a"), ord: -1 }])).toBeNull();
	});

	it("rejects a non-contiguous start", () => {
		expect(computeCursor([record("s", 1, "a"), record("s", 2, "b")])).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// entryForCache
// ---------------------------------------------------------------------------

describe("entryForCache", () => {
	it("strips all lazy values but keeps wire-eager content and ord", () => {
		const doc = initFromEntries([
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2024-01-01T00:00:00Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "secret reasoning", timestamp: 0 },
						{ type: "text", text: "answer", timestamp: 0 },
						{ type: "toolCall", id: "tc1", name: "bash", arguments: { cmd: "ls" }, timestamp: 0 },
					],
					api: "anthropic",
					provider: "anthropic",
					model: "claude",
					stopReason: "stop",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: 0,
				},
			} as unknown as SessionEntry,
		]);
		const entry = doc.entries.a1 as unknown as { ord?: number; content: Array<Record<string, unknown>> };
		expect(entry.ord).toBe(0);

		const cached = entryForCache(doc.entries.a1 as PersistedEntry);
		const c = cached as unknown as { content: Array<Record<string, unknown>>; ord?: number };
		expect(c.content[0]?.thinking).toBeNull();
		expect(c.content[1]?.text).toBe("answer");
		expect(c.content[2]?.arguments).toBeNull();
		expect(c.ord).toBe(0);
	});

	it("strips tool result content and details", () => {
		const doc = initFromEntries([
			{
				type: "message",
				id: "t1",
				parentId: null,
				timestamp: "2024-01-01T00:00:00Z",
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "bash",
					content: [{ type: "text", text: "output" }],
					details: { exitCode: 0 },
					isError: false,
					timestamp: 0,
				},
			} as unknown as SessionEntry,
		]);
		const cached = entryForCache(doc.entries.t1 as PersistedEntry) as unknown as Record<string, unknown>;
		expect(cached.content).toBeNull();
		expect(cached.details).toBeNull();
		expect(cached.isError).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// planCacheWrites
// ---------------------------------------------------------------------------

describe("planCacheWrites", () => {
	it("produces no writes for an unchanged document", () => {
		const doc = initFromEntries([userEntry("a"), userEntry("b")]);
		expect(planCacheWrites("s", doc, doc)).toEqual([]);
	});

	it("writes changed and new committed entries with ord, in ord order", () => {
		const driver = createDriver(initFromEntries([]));
		driver.refresh([userEntry("a"), userEntry("b")]);
		// Seal a new user message: applyEvent opens its live form under the
		// reserved id; the refresh seals it with ord 2.
		const before = driver.document;
		const started = driver.applyEvent({
			type: "message_start",
			entryId: "c",
			message: { role: "user", content: "hi", timestamp: 0 },
		} as unknown as AgentSessionEvent);
		if (!started) throw new Error("expected a patch");
		const sealed = driver.refresh([userEntry("a"), userEntry("b"), userEntry("c")]);
		if (!sealed) throw new Error("expected a patch");
		const after = driver.document;

		const writes = planCacheWrites("s", before, after);
		expect(writes.map((w) => w.entryId)).toEqual(["c"]);
		expect(writes[0]?.ord).toBe(2);
		expect(writes[0]?.sessionId).toBe("s");
		// The write is already cache-projected (lazy-stripped).
		expect((writes[0]?.entry as unknown as Record<string, unknown>).ord).toBe(2);
	});

	it("excludes provisional entries", () => {
		const before = initFromEntries([]);
		const started = applyEvent(before, {
			type: "message_start",
			entryId: "c",
			message: { role: "user", content: "hi", timestamp: 0 },
		} as unknown as AgentSessionEvent);
		if (!started) throw new Error("expected a patch");
		const after = applyPatch(before, started.ops);
		expect(after.entries.c).toBeDefined();
		expect(planCacheWrites("s", before, after)).toEqual([]);
	});

	it("excludes unsealed entries without ord", () => {
		const before = initFromEntries([]);
		const started = applyEvent(before, {
			type: "message_start",
			entryId: "x",
			message: { role: "user", content: "hi", timestamp: 0 },
		} as unknown as AgentSessionEvent);
		if (!started) throw new Error("expected a patch");
		const after = applyPatch(before, started.ops);
		expect(after.entries.x).toBeDefined();
		expect((after.entries.x as { ord?: number }).ord).toBeUndefined();
		expect(planCacheWrites("s", before, after)).toEqual([]);
	});

	it("a lazy-field pull (reference change, identical projection) produces no write", () => {
		// Regression (log3): pull replies fill lazy fields via replace ops on
		// lazy paths; the entry reference changes but entryForCache strips
		// those fields, so the cached record is byte-identical. A 408-request
		// pull wave once rewrote 393 identical records.
		const doc = initFromEntries([
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2024-01-01T00:00:00Z",
				message: {
					role: "assistant",
					content: [{ type: "thinking", thinking: null, timestamp: 0 }],
					api: "anthropic",
					provider: "anthropic",
					model: "claude",
					stopReason: "stop",
					timestamp: 0,
				},
			} as unknown as SessionEntry,
		]);
		const after = applyPatch(doc, [
			{ op: "replace", path: "/entries/a1/content/0/thinking", value: "pulled reasoning" as never },
		]);
		expect(after.entries.a1).not.toBe(doc.entries.a1); // reference changed
		expect(planCacheWrites("s", doc, after)).toEqual([]); // projection identical
	});
});

// ---------------------------------------------------------------------------
// Projection determinism: sealed streaming entry vs file projection
// ---------------------------------------------------------------------------

describe("cache determinism", () => {
	it("a sealed streaming entry projects identically to the file entry", () => {
		// Multi-tab invariant: a tab that lived through the turn caches the
		// streaming-derived sealed entry; a fresh attach caches the file
		// projection. Both must produce the same cache record at (sessionId, ord).
		const driver = createDriver(initFromEntries([]));
		const events: Array<Record<string, unknown>> = [
			{ type: "message_start", entryId: "u1", message: { role: "user", content: "question", timestamp: 0 } },
			{
				type: "message_start",
				entryId: "a1",
				message: { role: "assistant", content: [], api: "anthropic", provider: "anthropic", model: "claude" },
			},
			{ type: "message_update", entryId: "a1", assistantMessageEvent: { type: "text_start", contentIndex: 0 } },
			{
				type: "message_update",
				entryId: "a1",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ans" },
			},
			{
				type: "message_update",
				entryId: "a1",
				assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "answer" },
			},
			{
				type: "message_end",
				entryId: "a1",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "answer" }],
					api: "anthropic",
					provider: "anthropic",
					model: "claude",
					stopReason: "stop",
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: 0,
				},
			},
		];
		for (const event of events) {
			driver.applyEvent(event as unknown as AgentSessionEvent);
		}

		const userFile: SessionEntry = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2024-01-01T00:00:00Z",
			message: { role: "user", content: "question", timestamp: 0 },
		} as SessionEntry;
		const assistantFile: SessionEntry = {
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2024-01-01T00:00:01Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "answer" }],
				api: "anthropic",
				provider: "anthropic",
				model: "claude",
				stopReason: "stop",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: 0,
			},
		} as unknown as SessionEntry;

		driver.refresh([userFile, assistantFile]);
		const doc = driver.document;

		expect(doc.entries.a1).toBeDefined();
		expect(doc.entries.u1).toBeDefined();
		const fromStream = entryForCache(doc.entries.a1 as PersistedEntry);
		const fromFile = entryForCache({ ...initFromEntries([assistantFile]).entries.a1!, ord: 1 } as PersistedEntry);
		expect(fromStream).toEqual(fromFile);
	});
});

// ---------------------------------------------------------------------------
// seedDocument
// ---------------------------------------------------------------------------

describe("seedDocument", () => {
	it("seeds entries in ord order with derived status", () => {
		const name = se("session_info", { id: "n1", name: "my session" });
		const records: CacheEntryRecord[] = [
			record("s", 1, "b"),
			{
				...record("s", 0, "a"),
				entry: entryForCache({ ...initFromEntries([name, userEntry("a")]).entries.a!, ord: 0 } as PersistedEntry),
			},
			{
				...record("s", 2, "n1"),
				entry: entryForCache({ ...initFromEntries([name, userEntry("a")]).entries.n1!, ord: 2 } as PersistedEntry),
			},
		];
		const doc = seedDocument(records);
		expect(Object.keys(doc.entries)).toEqual(["a", "b", "n1"]);
		expect(doc.status.leafId).toBe("n1");
		expect(doc.status.name).toBe("my session");
	});

	it("overlays the status hint without letting undefined fields regress derived values", () => {
		const records = [record("s", 0, "a"), record("s", 1, "b")];
		const derived = seedDocument(records);
		const hinted = seedDocument(records, {
			leafId: "a",
			model: { provider: "anthropic", modelId: "claude" },
			name: undefined,
		});
		expect(hinted.status.leafId).toBe("a");
		expect(hinted.status.model).toEqual({ provider: "anthropic", modelId: "claude" });
		expect(hinted.status.name).toBe(derived.status.name);
	});
});

describe("cache trust boundary", () => {
	it("accepts a record written by the cache policy", () => {
		const records = cacheRecordsOfDocument("s", initFromEntries([userEntry("a")]));
		expect(decodeCacheRecord("s", records[0])).toEqual(records[0]);
	});

	it("rejects a record whose message payload is missing", () => {
		const bare = {
			sessionId: "s",
			ord: 0,
			entryId: "x",
			entry: { id: "x", parentId: null, timestamp: "", kind: "message", isSealed: true, ord: 0 },
		};
		expect(decodeCacheRecord("s", bare)).toBeNull();
	});

	it("drops records whose persisted lifecycle, key, or kind is not trusted", () => {
		const valid = cacheRecordsOfDocument("s", initFromEntries([userEntry("a")]))[0]!;
		const untrusted = [
			{ ...valid, sessionId: "other" },
			{ ...valid, ord: 1 },
			{ ...valid, entry: { ...valid.entry, isSealed: false } },
			{ ...valid, entry: { ...valid.entry, id: "other" } },
			{ ...valid, entry: { ...valid.entry, kind: "bogus" } },
		];
		for (const value of untrusted) expect(decodeCacheRecord("s", value)).toBeNull();
	});

	it("types the cached representation with stripped lazy fields only", () => {
		const cached: CacheEntry = {
			kind: "message",
			id: "m1",
			parentId: null,
			timestamp: "",
			isSealed: true,
			ord: 0,
			role: "assistant",
			content: [{ type: "thinking", thinking: null }],
		};
		expect(isCacheEntry(cached)).toBe(true);

		// @ts-expect-error cached thinking text is stripped
		const filledThinking: CacheEntry = { ...cached, content: [{ type: "thinking", thinking: "secret" }] };
		expect(isCacheEntry(filledThinking)).toBe(false);
	});

	it("accepts absent optional assistant metadata and validates it when present", () => {
		const base = {
			kind: "message",
			id: "m1",
			parentId: null,
			timestamp: "",
			isSealed: true,
			ord: 0,
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
		} satisfies CacheEntry;
		expect(isCacheEntry(base)).toBe(true);

		const full = {
			...base,
			api: "anthropic",
			provider: "anthropic",
			model: "claude",
			stopReason: "stop",
			responseModel: null,
			responseId: null,
			errorMessage: null,
			durationMs: 12,
			sectionNames: ["tools"],
			removedSectionNames: [],
			usage: {
				input: 1,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		expect(isCacheEntry(full)).toBe(true);

		expect(isCacheEntry({ ...base, api: 7 })).toBe(false);
		expect(isCacheEntry({ ...base, usage: { input: 1 } })).toBe(false);
		expect(isCacheEntry({ ...base, content: [{ type: "thinking", thinking: null, thinkingSignature: 7 }] })).toBe(
			false,
		);
	});
});
