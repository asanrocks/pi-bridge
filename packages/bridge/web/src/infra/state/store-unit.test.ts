// Unit tests for the store's address/detach semantics (ADR 11). A session
// address is `(projectId, stem)`; `clearCurrentSession` is the single teardown
// used by detach, a Project switch, and an open failure. There is no pin flag:
// the URL is the navigation source of truth, so `/launcher` is simply an
// address with no Project.

import { describe, expect, it } from "vitest";
import type { Entry, SessionInfo } from "../../../../src/core/index.ts";
import { createClientStore, selectActiveSessions, selectProjects, selectSessionPages } from "./store.ts";
import { resolveRenderLeafTarget } from "./ui.ts";

function session(stem: string, sessionId: string | undefined = `sess-${stem}`): SessionInfo {
	return {
		projectId: "proj",
		...(sessionId === undefined ? {} : { sessionId }),
		stem,
		active: false,
		isStreaming: false,
		timestamp: new Date(0).toISOString(),
	};
}

function openAndDirty(store: ReturnType<typeof createClientStore>) {
	store.getState().setCurrentSession("proj", "2024-01-01_x");
	store.getState().setActiveSessionId("sess-a");
	store.getState().setFocusedTurnId("turn-1");
	store.getState().setDraft({ kind: "compose", text: "unsent" });
}

function seedEntry(store: ReturnType<typeof createClientStore>, id: string, parentId: string | null, ord?: number) {
	const doc = store.getState().document;
	store.getState().applyReplace({
		...doc,
		entries: {
			...doc.entries,
			[id]: {
				id,
				parentId,
				timestamp: "2024-01-01T00:00:00Z",
				kind: "message",
				role: "user",
				content: [],
				...(ord !== undefined ? { ord } : {}),
			},
		},
	});
}

describe("clearCurrentSession", () => {
	it("clears the address and all session state", () => {
		const store = createClientStore();
		openAndDirty(store);
		expect(store.getState().currentStem).toBe("2024-01-01_x");

		store.getState().clearCurrentSession();

		const s = store.getState();
		expect(s.currentProjectId).toBeNull();
		expect(s.currentStem).toBeNull();
		expect(s.activeSessionId).toBeNull();
		expect(s.focusedTurnId).toBeNull();
		expect(s.draft).toEqual({ kind: "idle" });
		expect(s.document.entries).toEqual({});
	});

	it("keeps the static Project list and the global active snapshot", () => {
		const store = createClientStore();
		store
			.getState()
			.setProjects("default", [{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null }]);
		store.getState().setActiveSessions("default", [session("a")]);
		openAndDirty(store);

		store.getState().clearCurrentSession();

		expect(selectProjects(store.getState())).toEqual([
			{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null },
		]);
		expect(selectActiveSessions(store.getState())).toHaveLength(1);
	});

	it("resets the alias view (ADR 13)", () => {
		const store = createClientStore();
		store.getState().setAddressViaAlias(true);
		openAndDirty(store);
		expect(store.getState().addressViaAlias).toBe(true);

		store.getState().clearCurrentSession();

		expect(store.getState().addressViaAlias).toBe(false);
	});

	it("lands on the given Project's home when a Project is passed", () => {
		const store = createClientStore();
		openAndDirty(store);

		// Failed-open fallback: drop the session but stay in the Project.
		store.getState().clearCurrentSession("proj");

		const s = store.getState();
		expect(s.currentProjectId).toBe("proj");
		expect(s.currentStem).toBeNull();
		expect(s.activeSessionId).toBeNull();
		expect(s.document.entries).toEqual({});
	});

	it("clears the rendered-leaf override (peek is session-scoped)", () => {
		const store = createClientStore();
		seedEntry(store, "c1", null, 0);
		store.getState().setRenderLeaf("c1");
		expect(store.getState().renderLeafId).toBe("c1");

		store.getState().clearCurrentSession();
		expect(store.getState().renderLeafId).toBeNull();
	});
});

describe("setRenderLeaf (peek pin)", () => {
	it("pins a committed entry and returns to live with null", () => {
		const store = createClientStore();
		seedEntry(store, "c1", null, 0);
		seedEntry(store, "c2", "c1", 1);

		store.getState().setRenderLeaf("c1");
		expect(store.getState().renderLeafId).toBe("c1");
		store.getState().setRenderLeaf(null);
		expect(store.getState().renderLeafId).toBeNull();
	});

	it("clamps an uncommitted (pending) target to its nearest committed ancestor", () => {
		const store = createClientStore();
		seedEntry(store, "c1", null, 0);
		seedEntry(store, "p1", "c1"); // provisional — no ord

		store.getState().setRenderLeaf("p1");
		expect(store.getState().renderLeafId).toBe("c1");
	});

	it("normalizes pinning the live leaf to follow-live", () => {
		const store = createClientStore();
		seedEntry(store, "c1", null, 0);
		store.getState().applyReplace({
			...store.getState().document,
			status: { ...store.getState().document.status, leafId: "c1" },
		});

		store.getState().setRenderLeaf("c1");
		expect(store.getState().renderLeafId).toBeNull();
	});

	it("is a no-op when no committed entry exists in the chain", () => {
		const store = createClientStore();
		seedEntry(store, "p1", null); // provisional root — nothing committed

		store.getState().setRenderLeaf("p1");
		expect(store.getState().renderLeafId).toBeNull();
	});
});

describe("setActiveSessionId × peek pin", () => {
	it("clears the rendered-leaf override when a different session activates", () => {
		const store = createClientStore();
		store.getState().setActiveSessionId("sess-a");
		seedEntry(store, "c1", null, 0);
		store.getState().setRenderLeaf("c1");
		expect(store.getState().renderLeafId).toBe("c1");

		// The pinned id belongs to sess-a's tree; carrying it into sess-b would
		// leave that session diverged (mutation-locked) on a dangling pin.
		store.getState().setActiveSessionId("sess-b");
		expect(store.getState().renderLeafId).toBeNull();
	});

	it("keeps the override when the same session re-activates (reconnect replace)", () => {
		const store = createClientStore();
		store.getState().setActiveSessionId("sess-a");
		seedEntry(store, "c1", null, 0);
		store.getState().setRenderLeaf("c1");

		store.getState().setActiveSessionId("sess-a");
		expect(store.getState().renderLeafId).toBe("c1");
	});
});

describe("resolveRenderLeafTarget", () => {
	function entriesOf(...specs: [id: string, parentId: string | null, ord?: number][]) {
		return Object.fromEntries(
			specs.map(([id, parentId, ord]) => [
				id,
				{
					id,
					parentId,
					timestamp: "2024-01-01T00:00:00Z",
					kind: "message",
					role: "user",
					content: [],
					...(ord !== undefined ? { ord } : {}),
				},
			]),
		) as unknown as Record<string, Entry>;
	}

	it("returns a committed target as-is", () => {
		const entries = entriesOf(["c1", null, 0], ["c2", "c1", 1]);
		expect(resolveRenderLeafTarget(entries, "c2", null)).toBe("c2");
	});

	it("clamps an uncommitted target to its nearest committed ancestor", () => {
		const entries = entriesOf(["c1", null, 0], ["p1", "c1"], ["p2", "p1"]);
		expect(resolveRenderLeafTarget(entries, "p2", null)).toBe("c1");
	});

	it("returns null when the walk reaches the live leaf first", () => {
		const entries = entriesOf(["c1", null, 0], ["p1", "c1"]);
		expect(resolveRenderLeafTarget(entries, "p1", "p1")).toBeNull();
	});

	it("returns undefined when nothing committed exists beneath", () => {
		const entries = entriesOf(["p1", null]);
		expect(resolveRenderLeafTarget(entries, "p1", null)).toBeUndefined();
	});

	it("returns undefined for an unknown id", () => {
		const entries = entriesOf(["c1", null, 0]);
		expect(resolveRenderLeafTarget(entries, "gone", null)).toBeUndefined();
	});
});

describe("endpoint-scoped backend records", () => {
	// Two daemons may serve the same Project name (ADR 18). Their records are
	// independent, and selecting an endpoint decides which one the view renders —
	// it never destroys the other's data.
	function project(id: string) {
		return { id, cwd: `/w/${id}`, defaultModel: null, defaultThinkingLevel: null };
	}

	it("keeps each endpoint's record and renders only the routed one", () => {
		const store = createClientStore();
		store.getState().setProjects("a", [project("proj")]);
		store.getState().setSessionPage("a", "proj", [session("from-a")], false, null, null);
		store.getState().setCurrentEndpoint("a");

		store.getState().setProjects("b", [project("proj"), project("bar")]);
		store.getState().setSessionPage("b", "proj", [session("from-b")], false, null, null);

		// Routed endpoint is still "a".
		expect(selectProjects(store.getState()).map((p) => p.id)).toEqual(["proj"]);
		const aPage = selectSessionPages(store.getState()).proj;
		expect(aPage?.kind === "ready" && aPage.sessions[0]?.stem).toBe("from-a");

		store.getState().setCurrentEndpoint("b");
		expect(selectProjects(store.getState()).map((p) => p.id)).toEqual(["proj", "bar"]);
		const bPage = selectSessionPages(store.getState()).proj;
		expect(bPage?.kind === "ready" && bPage.sessions[0]?.stem).toBe("from-b");

		// Switching back does not refetch or lose anything.
		store.getState().setCurrentEndpoint("a");
		const again = selectSessionPages(store.getState()).proj;
		expect(again?.kind === "ready" && again.sessions[0]?.stem).toBe("from-a");
	});

	it("keeps backend data when the view leaves the endpoint", () => {
		const store = createClientStore();
		store.getState().setCurrentEndpoint("a");
		store.getState().setProjects("a", [project("proj")]);
		store.getState().setActiveSessions("a", [session("live")]);

		// Leaving a Session (or the endpoint) clears session state only.
		store.getState().clearCurrentSession();
		expect(selectProjects(store.getState()).map((p) => p.id)).toEqual(["proj"]);
		expect(selectActiveSessions(store.getState())).toHaveLength(1);
	});

	it("forgets one endpoint's record without touching the others", () => {
		const store = createClientStore();
		store.getState().setProjects("a", [project("a-only")]);
		store.getState().setProjects("b", [project("b-only")]);
		store.getState().dropBackend("a");

		store.getState().setCurrentEndpoint("a");
		expect(selectProjects(store.getState())).toEqual([]);
		store.getState().setCurrentEndpoint("b");
		expect(selectProjects(store.getState()).map((p) => p.id)).toEqual(["b-only"]);
	});
});

describe("sidebar folder pages", () => {
	it("begin/set cycle commits a ready page and error marks failure", () => {
		const store = createClientStore();
		store.getState().beginSessionPage("default", "proj", "inc:0");
		expect(selectSessionPages(store.getState()).proj).toEqual({ kind: "loading", authorization: "inc:0" });

		store.getState().setSessionPageError("default", "proj");
		expect(selectSessionPages(store.getState()).proj).toEqual({ kind: "error" });

		store.getState().setSessionPage("default", "proj", [session("a")], true, { sortTimeMs: 10, stem: "a" }, "inc:1");
		expect(selectSessionPages(store.getState()).proj).toEqual({
			kind: "ready",
			sessions: [session("a")],
			hasMore: true,
			nextCursor: { sortTimeMs: 10, stem: "a" },
			authorization: "inc:1",
		});
	});

	it("appendSessionPage upserts by stem and keeps the cursor when omitted", () => {
		const store = createClientStore();
		store.getState().setSessionPage("default", "proj", [session("a")], true, { sortTimeMs: 10, stem: "a" }, "inc:1");
		store.getState().appendSessionPage("default", "proj", [session("a"), session("b")], false);

		const page = selectSessionPages(store.getState()).proj;
		expect(page?.kind).toBe("ready");
		if (page?.kind !== "ready") return;
		expect(page.sessions.map((x) => x.stem).sort()).toEqual(["a", "b"]);
		expect(page.hasMore).toBe(false);
		expect(page.nextCursor).toEqual({ sortTimeMs: 10, stem: "a" });
		expect(page.authorization).toBe("inc:1");
	});

	it("appendSessionPage keeps rows that have no durable id", () => {
		// A Session whose header is unreadable is listed and addressable by stem,
		// so `sessionId` is optional. Upserting by it would collapse every such row
		// into one entry and drop the rest (ADR 18).
		const store = createClientStore();
		store
			.getState()
			.setSessionPage("default", "proj", [session("a", undefined), session("b", undefined)], true, null, null);
		store.getState().appendSessionPage("default", "proj", [session("c", undefined), session("d", undefined)], false);

		const page = selectSessionPages(store.getState()).proj;
		if (page?.kind !== "ready") throw new Error("expected a ready page");
		expect(page.sessions.map((x) => x.stem).sort()).toEqual(["a", "b", "c", "d"]);
	});

	it("appendSessionPage is a no-op without a ready page", () => {
		const store = createClientStore();
		store.getState().beginSessionPage("default", "proj", null);
		store.getState().appendSessionPage("default", "proj", [session("a")], false);
		expect(selectSessionPages(store.getState()).proj).toEqual({ kind: "loading", authorization: null });
	});

	it("folder pages are per-Project and reset only wholesale", () => {
		const store = createClientStore();
		store.getState().setSessionPage("default", "proj", [session("a")], false, null, null);
		store.getState().setSessionPage("default", "other", [], false, null, null);
		expect(Object.keys(selectSessionPages(store.getState())).sort()).toEqual(["other", "proj"]);

		store.getState().resetSessionPages("default");
		expect(selectSessionPages(store.getState())).toEqual({});
	});

	it("clearSessionPage drops one page and keeps the rest", () => {
		const store = createClientStore();
		store.getState().setSessionPage("default", "proj", [session("a")], false, null, "inc:1");
		store.getState().setSessionPage("default", "other", [], false, null, "inc:1");

		store.getState().clearSessionPage("default", "proj");
		expect(Object.keys(selectSessionPages(store.getState()))).toEqual(["other"]);
	});

	it("survives clearCurrentSession (pure UI cache, not session state)", () => {
		const store = createClientStore();
		store.getState().setSessionPage("default", "proj", [session("a")], false, null, null);
		openAndDirty(store);
		store.getState().clearCurrentSession("proj");
		expect(selectSessionPages(store.getState()).proj?.kind).toBe("ready");
	});
});

describe("setCurrentSession", () => {
	// The browser holds content read from the session being left, so an address
	// change closes it; a same-address re-assert (the initial-sync push after an
	// optimistic open, a reconnect replace) leaves it alone.
	function withOpenBrowser(store: ReturnType<typeof createClientStore>) {
		store
			.getState()
			.setProjects("default", [{ id: "proj", cwd: "/repo", defaultModel: null, defaultThinkingLevel: null }]);
		store.getState().setCurrentSession("proj", "2024-01-01_x");
		store.getState().openFileViewer("src/a.ts");
	}

	it("closes the browser when the address changes", () => {
		const store = createClientStore();
		withOpenBrowser(store);

		store.getState().setCurrentSession("proj", "2024-01-02_y");

		expect(store.getState().browser).toBeNull();
		expect(store.getState().currentStem).toBe("2024-01-02_y");
	});

	it("closes it when the stem is dropped for the Project home", () => {
		const store = createClientStore();
		withOpenBrowser(store);

		store.getState().setCurrentSession("proj", null);

		expect(store.getState().browser).toBeNull();
	});

	it("keeps it open when the same address is re-asserted", () => {
		const store = createClientStore();
		withOpenBrowser(store);

		store.getState().setCurrentSession("proj", "2024-01-01_x");

		// A relative entry-point path is absolute-ized against the Project cwd
		// (ADR 14), and the tree is rooted at that cwd.
		expect(store.getState().browser).toEqual({
			root: "/repo",
			state: "worktree",
			path: "/repo/src/a.ts",
			tree: "all",
			presentation: "file",
		});
	});

	it("opens a review target from a git-stamp window", () => {
		const store = createClientStore();
		withOpenBrowser(store);

		store.getState().openDiffView({ old: "head", new: "worktree" }, "Implement parser");

		expect(store.getState().browser).toEqual({
			root: "/repo",
			state: "worktree",
			baseline: "head",
			tree: "changed",
			presentation: "review",
			origin: "transition",
			label: "Implement parser",
		});
	});
});

describe("adoptBrowserPath", () => {
	function withHomeTarget(store: ReturnType<typeof createClientStore>) {
		store
			.getState()
			.setProjects("default", [{ id: "proj", cwd: "/repo", defaultModel: null, defaultThinkingLevel: null }]);
		store.getState().setCurrentSession("proj", "2024-01-01_x");
		store.getState().openFileViewer("~/notes/todo.md");
	}

	it("rewrites a `~`-rooted target with the absolute path the host resolved", () => {
		const store = createClientStore();
		withHomeTarget(store);
		// The client cannot expand `~` (the host owns HOME), so the target keeps
		// the `~` form and the root stays the requested directory.
		expect(store.getState().browser).toMatchObject({ path: "~/notes/todo.md", root: "~/notes" });

		store.getState().adoptBrowserPath("~/notes/todo.md", "/home/u/notes/todo.md");

		expect(store.getState().browser).toMatchObject({ path: "/home/u/notes/todo.md", root: "~/notes" });
	});

	it("ignores a resolution for a path the target no longer holds", () => {
		const store = createClientStore();
		withHomeTarget(store);

		store.getState().adoptBrowserPath("~/other.md", "/home/u/other.md");

		expect(store.getState().browser).toMatchObject({ path: "~/notes/todo.md" });
	});
});
