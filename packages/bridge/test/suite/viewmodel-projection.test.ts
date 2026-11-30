// ============================================================================
// Instance-owned ViewModel projection — reuse and invalidation.
//
// The cache key and the previous-ViewModel reuse belong to one projection
// instance. These tests pin the two failure modes: an unchanged input must
// return the same result, and every declared dependency must invalidate it
// without discarding unchanged turn identity.
// ============================================================================

import { describe, expect, it } from "vitest";
import type { Document } from "../../src/core/document/contract.ts";
import type { ModelInfo } from "../../src/core/protocol/contract.ts";
import type { ViewModelProjectionInput } from "../../src/viewmodel/index.ts";
import { createViewModelProjection } from "../../src/viewmodel/index.ts";

function doc(): Document {
	return {
		status: {
			leafId: null,
			name: "",
			model: { provider: "p", modelId: "m" },
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
			contextUsage: null,
			pendingSteer: [],
		},
		entries: {},
	};
}

/** One sealed user message, the smallest document with a turn. */
function userDocument(text = "hello"): Document {
	const document = doc();
	document.entries.u1 = {
		kind: "message",
		id: "u1",
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		isSealed: true,
		ord: 0,
		role: "user",
		content: [{ type: "text", text }],
	};
	document.status.leafId = "u1";
	return document;
}

/** One sealed assistant entry with a thinking block (no text). */
function thinkingDocument(): Document {
	const document = doc();
	document.entries.a1 = {
		kind: "message",
		id: "a1",
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		isSealed: true,
		ord: 0,
		role: "assistant",
		content: [{ type: "thinking", thinking: "considering" }],
	} as Document["entries"][string];
	document.status.leafId = "a1";
	return document;
}

function model(contextWindow = 1000): ModelInfo {
	return { provider: "p", id: "m", name: "M", reasoning: false, contextWindow };
}

function input(overrides: Partial<ViewModelProjectionInput> = {}): ViewModelProjectionInput {
	return {
		document: userDocument(),
		models: [model()],
		revision: 0,
		scope: "stem",
		pullTick: 0,
		viewLeafId: null,
		authoritative: true,
		expandedActions: new Set(),
		...overrides,
	};
}

describe("createViewModelProjection", () => {
	it("returns the same ViewModel for unchanged inputs", () => {
		const projection = createViewModelProjection();
		const base = input();
		const first = projection.project(base);

		expect(projection.project(base)).toBe(first);
		expect(projection.project(input())).toBe(first);
	});

	it("invalidates on a same-id content replacement published as a new revision", () => {
		const projection = createViewModelProjection();
		const first = projection.project(input());
		const replaced = projection.project(input({ document: userDocument("replaced"), revision: 1 }));

		expect(replaced).not.toBe(first);
		expect(replaced.turns[0]).toMatchObject({ kind: "user", text: "replaced" });
	});

	it("invalidates when the model catalogue's context window changes", () => {
		const projection = createViewModelProjection();
		const base = input();
		const first = projection.project(base);
		const next = projection.project({ ...base, models: [model(2000)] });

		expect(next).not.toBe(first);
		// The document did not change, so the turn's identity is reusable.
		expect(next.turns[0]).toBe(first.turns[0]);
	});

	it("invalidates on an authority flip", () => {
		const projection = createViewModelProjection();
		const base = input();
		const first = projection.project(base);
		const next = projection.project({ ...base, authoritative: false });

		expect(next).not.toBe(first);
	});

	it("invalidates on a rendered-leaf override", () => {
		const projection = createViewModelProjection();
		const base = input();
		const first = projection.project(base);
		const next = projection.project({ ...base, viewLeafId: "u1" });

		expect(next).not.toBe(first);
		expect(next.leafEntryId).toBe("u1");
	});

	it("invalidates when an expanded thinking key changes", () => {
		const projection = createViewModelProjection();
		const base = input({ document: thinkingDocument() });
		const collapsed = projection.project(base);
		const expanded = projection.project({ ...base, expandedActions: new Set(["a1:b0"]) });

		expect(expanded).not.toBe(collapsed);
	});

	it("invalidates on scope and pull tick changes while keeping turn identity", () => {
		const projection = createViewModelProjection();
		const base = input();
		const first = projection.project(base);
		const scoped = projection.project({ ...base, scope: "other" });
		const pulled = projection.project({ ...base, pullTick: 1 });

		expect(scoped).not.toBe(first);
		expect(pulled).not.toBe(first);
		expect(scoped.turns[0]).toBe(first.turns[0]);
		expect(pulled.turns[0]).toBe(first.turns[0]);
	});

	it("requires every declared dependency explicitly", () => {
		const projection = createViewModelProjection();
		const { revision: _revision, ...withoutRevision } = input();
		// @ts-expect-error the revision is a declared dependency, not optional
		const incomplete: ViewModelProjectionInput = withoutRevision;

		expect("revision" in incomplete).toBe(false);
		expect(projection.project(input()).turns).toHaveLength(1);
	});

	it("does not re-enumerate an unchanged catalogue on a document-only update", () => {
		let enumerations = 0;
		const catalog = new Proxy([model()], {
			get(target, property, receiver) {
				if (property === "map") enumerations += 1;
				return Reflect.get(target, property, receiver);
			},
		});
		const projection = createViewModelProjection();

		projection.project(input({ models: catalog, document: userDocument("first") }));
		expect(enumerations).toBe(1);

		// Same catalogue reference, new document/revision: the projection
		// re-runs, but the catalogue key is reused by identity.
		projection.project(input({ models: catalog, document: userDocument("second"), revision: 1 }));
		expect(enumerations).toBe(1);

		// A new catalogue reference is a new key.
		const nextCatalog = new Proxy([model(2000)], {
			get(target, property, receiver) {
				if (property === "map") enumerations += 1;
				return Reflect.get(target, property, receiver);
			},
		});
		projection.project(input({ models: nextCatalog, document: userDocument("third"), revision: 2 }));
		expect(enumerations).toBe(2);
	});

	it("keeps independent instances' caches separate", () => {
		const a = createViewModelProjection();
		const b = createViewModelProjection();
		const base = input();
		const first = a.project(base);

		expect(b.project(base)).not.toBe(first);
		expect(a.project(base)).toBe(first);
	});
});
