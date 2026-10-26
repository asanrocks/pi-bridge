// ============================================================================
// Store unit tests — Zustand store selectors, action purity, expand-key migration.
// Tests drive set({ document: syntheticDoc }) directly — no mirror needed.
// ============================================================================

import { describe, expect, it } from "vitest";
import type { Document, ImageContent } from "../../src/core/types.ts";
import {
	createClientStore,
	type ExpandKeySets,
	migrateExpandKeys,
	selectActiveSessions,
	selectDraftImages,
	selectModels,
	selectPinnedModels,
	selectProjects,
	selectThinkingLevels,
	selectVisibleModels,
} from "../../web/src/infra/state/store.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptyDoc(): Document {
	return {
		status: {
			leafId: null,
			name: "",
			model: { provider: "", modelId: "" },
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			stats: {
				tokens: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
				cost: { total: 0 },
				messages: 0,
			},
			contextUsage: null,
			pendingSteer: [],
		},
		entries: {},
	};
}

function docWithStatus(overrides: Partial<Document["status"]>): Document {
	return {
		status: { ...emptyDoc().status, ...overrides },
		entries: {},
	};
}

// ---------------------------------------------------------------------------
// createClientStore
// ---------------------------------------------------------------------------

describe("createClientStore", () => {
	it("initial state matches expectations", () => {
		const store = createClientStore();
		const state = store.getState();

		expect(state.document).toEqual(emptyDoc());
		expect(state.connection).toEqual({ kind: "connecting" });
		expect(state.currentProjectId).toBeNull();
		expect(state.currentStem).toBeNull();
		expect(selectProjects(state)).toEqual([]);
		expect(selectActiveSessions(state)).toEqual([]);
		expect(state.expandedActionGroups).toEqual(new Set());
		expect(state.expandedActions).toEqual(new Set());
		expect(state.frozenActionGroups).toEqual(new Set());
		expect(state.frozenActions).toEqual(new Set());
		expect(state.loadingPaths).toEqual(new Set());
		expect(selectModels(state)).toEqual([]);
		expect(selectThinkingLevels(state)).toEqual([]);
		expect(state.cardWrap).toBe(true);
		expect(state.cardMarkdown).toBe(true);
	});

	it("card content-view toggles flip", () => {
		const store = createClientStore();
		store.getState().toggleCardWrap();
		expect(store.getState().cardWrap).toBe(false);
		store.getState().toggleCardMarkdown();
		expect(store.getState().cardMarkdown).toBe(false);
		store.getState().toggleCardWrap();
		store.getState().toggleCardMarkdown();
		expect(store.getState().cardWrap).toBe(true);
		expect(store.getState().cardMarkdown).toBe(true);
	});

	it("setConnectionState updates connection state", () => {
		const store = createClientStore();
		store.getState().setConnectionState({ kind: "connected" });
		expect(store.getState().connection).toEqual({ kind: "connected" });

		store.getState().setConnectionState({ kind: "reconnecting", attempt: 1 });
		expect(store.getState().connection).toEqual({ kind: "reconnecting", attempt: 1 });

		store.getState().setConnectionState({ kind: "unreachable", attempt: 5 });
		expect(store.getState().connection).toEqual({ kind: "unreachable", attempt: 5 });

		store.getState().setConnectionState({ kind: "init_failed", error: "boom" });
		expect(store.getState().connection).toEqual({ kind: "init_failed", error: "boom" });
	});

	it("setProjects and setActiveSessions update the routed endpoint's record", () => {
		const store = createClientStore();

		const projects = [
			{ id: "a", cwd: "/a", defaultModel: null, defaultThinkingLevel: null },
			{ id: "b", cwd: "/b", defaultModel: null, defaultThinkingLevel: null },
		];
		store.getState().setProjects("default", projects);
		expect(selectProjects(store.getState())).toEqual(projects);

		const sessions = [
			{
				projectId: "a",
				sessionId: "s1",
				stem: "2024-01-01_s1",
				active: true,
				isStreaming: false,
				timestamp: new Date(0).toISOString(),
			},
		];
		store.getState().setActiveSessions("default", sessions);
		expect(selectActiveSessions(store.getState())).toEqual(sessions);
	});

	it("clearCurrentSession resets to initial state but keeps the registries", () => {
		const store = createClientStore();

		store.getState().setProjects("default", [{ id: "a", cwd: "/a", defaultModel: null, defaultThinkingLevel: null }]);
		store.getState().setCurrentSession("a", "2024-01-01_s1");
		store.getState().toggleActionGroup("e1:0");

		store.getState().clearCurrentSession();

		const state = store.getState();
		expect(state.currentProjectId).toBeNull();
		expect(selectProjects(state)).toEqual([{ id: "a", cwd: "/a", defaultModel: null, defaultThinkingLevel: null }]);
		expect(state.expandedActionGroups).toEqual(new Set());
		expect(state.loadingPaths).toEqual(new Set());
	});

	it("setCatalogue updates the catalogue of the Project on screen only", () => {
		const store = createClientStore();
		const models = [{ provider: "faux", id: "faux-1", name: "Faux 1", reasoning: false }];
		const pinnedModels = [{ provider: "faux", id: "faux-1", name: "Faux 1" }];
		const visibleModels = ["faux/faux-1"];
		store.getState().setCurrentSession("proj", null);
		store.getState().setCatalogue("default", "proj", {
			models,
			thinkingLevels: ["off", "low", "high"],
			pinnedModels,
			visibleModels,
		});
		expect(selectModels(store.getState())).toEqual(models);
		expect(selectThinkingLevels(store.getState())).toEqual(["off", "low", "high"]);
		expect(selectPinnedModels(store.getState())).toEqual(pinnedModels);
		expect(selectVisibleModels(store.getState())).toEqual(visibleModels);

		// A catalogue describes one Project's Worker, so another Project never
		// reads it, and the launcher has no Project to read one for.
		store.getState().setCurrentSession("other", null);
		expect(selectModels(store.getState())).toEqual([]);
		store.getState().setCurrentSession(null, null);
		expect(selectModels(store.getState())).toEqual([]);
	});

	it("applyReplace replaces document root", () => {
		const store = createClientStore();
		const doc = docWithStatus({ name: "test-session" });

		store.getState().applyReplace(doc);
		expect(store.getState().document).toBe(doc); // Same reference (root-flip)
		expect(store.getState().document.status.name).toBe("test-session");
	});

	it("applyReplace changes root reference", () => {
		const store = createClientStore();
		const doc1 = docWithStatus({ name: "first" });
		const doc2 = docWithStatus({ name: "second" });

		store.getState().applyReplace(doc1);
		expect(store.getState().document).toBe(doc1);

		store.getState().applyReplace(doc2);
		expect(store.getState().document).toBe(doc2);
		expect(store.getState().document).not.toBe(doc1);
	});

	it("toggleActionGroup adds to expanded and frozen sets", () => {
		const store = createClientStore();

		store.getState().toggleActionGroup("e1:0");
		expect(store.getState().expandedActionGroups).toEqual(new Set(["e1:0"]));
		expect(store.getState().frozenActionGroups).toEqual(new Set(["e1:0"]));

		// Same key toggles off expanded but stays frozen (permanent)
		store.getState().toggleActionGroup("e1:0");
		expect(store.getState().expandedActionGroups).toEqual(new Set());
		expect(store.getState().frozenActionGroups).toEqual(new Set(["e1:0"]));
	});

	it("toggleActionGroup resets the group's actions to collapsed (header is master toggle)", () => {
		const store = createClientStore();
		const actionKeys = ["e1:b0", "e1:b1", "e1:b2"];

		// Cards expanded independently (user opened two of three).
		store.getState().toggleAction("e1:b0");
		store.getState().toggleAction("e1:b1");
		expect(store.getState().expandedActions).toEqual(new Set(["e1:b0", "e1:b1"]));
		expect(store.getState().frozenActions).toEqual(new Set(["e1:b0", "e1:b1"]));

		// Open the group header — all actions reset to collapsed, so reopening
		// shows descendants collapsed rather than the pre-collapse state.
		store.getState().toggleActionGroup("e1:0", actionKeys);
		expect(store.getState().expandedActions).toEqual(new Set());
		expect(store.getState().frozenActions).toEqual(new Set());
		expect(store.getState().expandedActionGroups).toEqual(new Set(["e1:0"]));

		// Re-expand an action, then collapse the group — same reset on collapse.
		store.getState().toggleAction("e1:b2");
		store.getState().toggleActionGroup("e1:0", actionKeys);
		expect(store.getState().expandedActions).toEqual(new Set());
		expect(store.getState().frozenActions).toEqual(new Set());
		expect(store.getState().expandedActionGroups).toEqual(new Set());
	});

	it("toggleActionGroup without actionKeys leaves action state untouched (legacy)", () => {
		const store = createClientStore();
		store.getState().toggleAction("e1:b0");
		store.getState().toggleActionGroup("e1:0");
		expect(store.getState().expandedActions).toEqual(new Set(["e1:b0"]));
	});

	it("toggleActionGroup opening a single-action group auto-expands the lone action", () => {
		const store = createClientStore();

		// Open a one-action group — the lone action's details auto-expand (a collapsed group
		// with a single element is a wasted click).
		store.getState().toggleActionGroup("e1:0", ["e1:b0"]);
		expect(store.getState().expandedActionGroups).toEqual(new Set(["e1:0"]));
		expect(store.getState().expandedActions).toEqual(new Set(["e1:b0"]));

		// Collapse the group — the lone action resets to collapsed with the rest.
		store.getState().toggleActionGroup("e1:0", ["e1:b0"]);
		expect(store.getState().expandedActions).toEqual(new Set());
	});

	it("toggleAction adds to expanded and frozen sets", () => {
		const store = createClientStore();

		store.getState().toggleAction("e1:b0");
		expect(store.getState().expandedActions).toEqual(new Set(["e1:b0"]));
		expect(store.getState().frozenActions).toEqual(new Set(["e1:b0"]));

		store.getState().toggleAction("e1:b0");
		expect(store.getState().expandedActions).toEqual(new Set());
		expect(store.getState().frozenActions).toEqual(new Set(["e1:b0"]));
	});

	it("setLoadingPaths replaces loading set", () => {
		const store = createClientStore();

		store.getState().setLoadingPaths(new Set(["/entries/e1/content/0/text"]));
		expect(store.getState().loadingPaths).toEqual(new Set(["/entries/e1/content/0/text"]));

		store.getState().setLoadingPaths(new Set());
		expect(store.getState().loadingPaths).toEqual(new Set());
	});

	it("migrateExpandKeys rewrites keys on move", () => {
		const store = createClientStore();

		// Pre-populate expand state with pending keys
		store.getState().toggleActionGroup("pending:message:0");
		store.getState().toggleActionGroup("pending:message:3");
		store.getState().toggleAction("pending:message:b0");
		store.getState().setLoadingPaths(new Set(["/entries/pending:message/content/0/text"]));

		// Also add a key that doesn't match (should be left alone)
		store.getState().toggleActionGroup("other-entry:0");

		// Migrate pending:message → durable-id
		store.getState().migrateExpandKeys("pending:message", "msg_001");

		const state = store.getState();
		expect(state.expandedActionGroups).toEqual(new Set(["msg_001:0", "msg_001:3", "other-entry:0"]));
		expect(state.expandedActions).toEqual(new Set(["msg_001:b0"]));
		expect(state.frozenActionGroups).toEqual(new Set(["msg_001:0", "msg_001:3", "other-entry:0"]));
		expect(state.frozenActions).toEqual(new Set(["msg_001:b0"]));
		expect(state.loadingPaths).toEqual(new Set(["/entries/msg_001/content/0/text"]));
	});

	it("focusedTurnId tracks a provisionally focused turn across the seal (move)", () => {
		const store = createClientStore();
		store.getState().setFocusedTurnId("pending:message");
		store.getState().migrateFocusedTurnId("pending:message", "msg_001");
		expect(store.getState().focusedTurnId).toBe("msg_001");
	});

	it("focusedTurnId tracks a mid-entry sub-turn (turnKey with :b suffix) across the seal", () => {
		// Turn separation: a split entry's trailing-tool turn is keyed
		// entryId:b<index> — the rewrite must preserve the block suffix.
		const store = createClientStore();
		store.getState().setFocusedTurnId("pending:message:b1");
		store.getState().migrateFocusedTurnId("pending:message", "msg_001");
		expect(store.getState().focusedTurnId).toBe("msg_001:b1");
	});

	it("focusedTurnId on an unrelated turn is untouched by a move", () => {
		const store = createClientStore();
		store.getState().setFocusedTurnId("msg_000");
		store.getState().migrateFocusedTurnId("pending:message", "msg_001");
		expect(store.getState().focusedTurnId).toBe("msg_000");
	});
});

// ---------------------------------------------------------------------------
// migrateExpandKeys — pure function tests
// ---------------------------------------------------------------------------

describe("migrateExpandKeys (pure)", () => {
	function emptySets(): ExpandKeySets {
		return {
			expandedActionGroups: new Set(),
			expandedActions: new Set(),
			uncappedDetails: new Set(),
			frozenActionGroups: new Set(),
			frozenActions: new Set(),
			loadingPaths: new Set(),
		};
	}

	it("rewrites action group keys with entryId prefix", () => {
		const result = migrateExpandKeys(
			{
				...emptySets(),
				expandedActionGroups: new Set(["pending:msg:0", "pending:msg:5", "other:1"]),
			},
			"pending:msg",
			"real-001",
		);
		expect(result.expandedActionGroups).toEqual(new Set(["real-001:0", "real-001:5", "other:1"]));
	});

	it("rewrites action keys with entryId:b prefix", () => {
		const result = migrateExpandKeys(
			{
				...emptySets(),
				expandedActions: new Set(["pending:msg:b0", "pending:msg:b3"]),
			},
			"pending:msg",
			"real-001",
		);
		expect(result.expandedActions).toEqual(new Set(["real-001:b0", "real-001:b3"]));
	});

	it("rewrites loading paths with /entries/entryId/ prefix", () => {
		const result = migrateExpandKeys(
			{
				...emptySets(),
				loadingPaths: new Set(["/entries/pending:tool_abc/content/0/text", "/entries/pending:tool_abc/details"]),
			},
			"pending:tool_abc",
			"tool_001",
		);
		expect(result.loadingPaths).toEqual(new Set(["/entries/tool_001/content/0/text", "/entries/tool_001/details"]));
	});

	it("rewrites frozen sets too", () => {
		const result = migrateExpandKeys(
			{
				...emptySets(),
				frozenActionGroups: new Set(["pending:msg:0"]),
				frozenActions: new Set(["pending:msg:b1"]),
			},
			"pending:msg",
			"real",
		);
		expect(result.frozenActionGroups).toEqual(new Set(["real:0"]));
		expect(result.frozenActions).toEqual(new Set(["real:b1"]));
	});

	it("does not touch keys that don't match the old prefix", () => {
		const result = migrateExpandKeys(
			{
				...emptySets(),
				expandedActionGroups: new Set(["other:id:0", "pending:other:0"]),
			},
			"pending:msg",
			"real-001",
		);
		expect(result.expandedActionGroups).toEqual(new Set(["other:id:0", "pending:other:0"]));
	});

	it("handles empty input sets", () => {
		const result = migrateExpandKeys(emptySets(), "old", "new");
		expect(result.expandedActionGroups).toEqual(new Set());
		expect(result.expandedActions).toEqual(new Set());
		expect(result.frozenActionGroups).toEqual(new Set());
		expect(result.frozenActions).toEqual(new Set());
		expect(result.loadingPaths).toEqual(new Set());
	});
});

// ---------------------------------------------------------------------------
// selectDraftImages — snapshot stability. A useStore selector that returns a
// fresh reference per call makes useSyncExternalStore treat every render as
// a change ("getSnapshot should be cached" → max update depth loop).
// Regression: useImageAttachments inlined `?? []` in its selector.
// ---------------------------------------------------------------------------

describe("selectDraftImages", () => {
	it("returns a reference-stable empty list for imageless drafts", () => {
		const store = createClientStore();
		store.getState().setDraftText("hello"); // idle → compose, no images
		const state = store.getState();
		expect(Object.is(selectDraftImages(state), selectDraftImages(state))).toBe(true);
		expect(selectDraftImages(state)).toEqual([]);
		// idle and edit drafts share the same stable empty list
		store.getState().clearDraft();
		expect(Object.is(selectDraftImages(store.getState()), selectDraftImages(state))).toBe(true);
	});

	it("returns the draft's own images array (identity follows the draft)", () => {
		const store = createClientStore();
		const images = [{ type: "image", mimeType: "image/png", data: "aGk=" }] satisfies ImageContent[];
		store.getState().addDraftImages(images);
		const selected = selectDraftImages(store.getState());
		expect(selected).toBe(images);
	});
});
