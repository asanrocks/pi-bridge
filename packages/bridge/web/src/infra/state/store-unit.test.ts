// Unit tests for the store's address/detach semantics (ADR 11). A session
// address is `(projectId, stem)`; `clearCurrentSession` is the single teardown
// used by detach, a Project switch, and an open failure. There is no pin flag:
// the URL is the navigation source of truth, so `/launcher` is simply an
// address with no Project.

import { describe, expect, it } from "vitest";
import type { Entry, SessionInfo } from "../../../../src/core/index.ts";
import { backendOf, createClientStore, selectedEndpointId, selectProjects } from "./store.ts";
import { resolveRenderLeafTarget } from "./ui.ts";

/** The endpoint every legacy-shaped call in this file means: the page's own daemon. */
const EP = "default";

function session(stem: string): SessionInfo {
	return {
		projectId: "proj",
		sessionId: `sess-${stem}`,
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

	it("keeps the routed endpoint's Project list and active snapshot", () => {
		const store = createClientStore();
		store.getState().setProjects(EP, [{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null }]);
		store.getState().setActiveSessions(EP, [session("a")]);
		openAndDirty(store);

		store.getState().clearCurrentSession();

		expect(backendOf(store.getState(), EP).projects).toEqual([
			{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null },
		]);
		expect(backendOf(store.getState(), EP).activeSessions).toHaveLength(1);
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

describe("sidebar folder pages", () => {
	it("begin/set cycle commits a ready page and error marks failure", () => {
		const store = createClientStore();
		store.getState().beginSessionPage(EP, "proj");
		expect(backendOf(store.getState(), EP).sessionPages.proj).toEqual({ kind: "loading" });

		store.getState().setSessionPageError(EP, "proj");
		expect(backendOf(store.getState(), EP).sessionPages.proj).toEqual({ kind: "error" });

		store.getState().setSessionPage(EP, "proj", [session("a")], true, { sortTimeMs: 10, stem: "a" });
		expect(backendOf(store.getState(), EP).sessionPages.proj).toEqual({
			kind: "ready",
			sessions: [session("a")],
			hasMore: true,
			nextCursor: { sortTimeMs: 10, stem: "a" },
		});
	});

	it("appendSessionPage keeps headerless rows distinct and upserts them by stem", () => {
		const store = createClientStore();
		// A row whose file header carries no id has no `sessionId`. Keying the merge
		// by it would collapse both rows into one entry and drop the other.
		const headerless = (stem: string): SessionInfo => {
			const row = session(stem);
			delete row.sessionId;
			return row;
		};
		store.getState().setSessionPage(EP, "proj", [headerless("a"), headerless("c")], true, null);
		// A load-more page returns "b" plus a changed "c": "c" updates in place,
		// "b" is appended, and the headerless "a" survives.
		store.getState().appendSessionPage(EP, "proj", [{ ...headerless("c"), name: "renamed" }, headerless("b")], false);

		const page = backendOf(store.getState(), EP).sessionPages.proj;
		expect(page?.kind).toBe("ready");
		if (page?.kind !== "ready") return;
		expect(page.sessions.map((x) => x.stem).sort()).toEqual(["a", "b", "c"]);
		expect(page.sessions.find((x) => x.stem === "c")?.name).toBe("renamed");
	});

	it("appendSessionPage upserts by sessionId and keeps the cursor when omitted", () => {
		const store = createClientStore();
		store.getState().setSessionPage(EP, "proj", [session("a")], true, { sortTimeMs: 10, stem: "a" });
		store.getState().appendSessionPage(EP, "proj", [session("b")], false);

		const page = backendOf(store.getState(), EP).sessionPages.proj;
		expect(page?.kind).toBe("ready");
		if (page?.kind !== "ready") return;
		expect(page.sessions.map((x) => x.stem).sort()).toEqual(["a", "b"]);
		expect(page.hasMore).toBe(false);
		expect(page.nextCursor).toEqual({ sortTimeMs: 10, stem: "a" });
	});

	it("appendSessionPage is a no-op without a ready page", () => {
		const store = createClientStore();
		store.getState().beginSessionPage(EP, "proj");
		store.getState().appendSessionPage(EP, "proj", [session("a")], false);
		expect(backendOf(store.getState(), EP).sessionPages.proj).toEqual({ kind: "loading" });
	});

	it("folder pages are per-Project and reset only wholesale", () => {
		const store = createClientStore();
		store.getState().setSessionPage(EP, "proj", [session("a")], false, null);
		store.getState().setSessionPage(EP, "other", [], false, null);
		expect(Object.keys(backendOf(store.getState(), EP).sessionPages).sort()).toEqual(["other", "proj"]);

		store.getState().resetSessionPages(EP);
		expect(backendOf(store.getState(), EP).sessionPages).toEqual({});
	});

	it("survives clearCurrentSession (pure UI cache, not session state)", () => {
		const store = createClientStore();
		store.getState().setSessionPage(EP, "proj", [session("a")], false, null);
		openAndDirty(store);
		store.getState().clearCurrentSession("proj");
		expect(backendOf(store.getState(), EP).sessionPages.proj?.kind).toBe("ready");
	});
});

describe("setCurrentSession", () => {
	// The browser holds content read from the session being left, so an address
	// change closes it; a same-address re-assert (the initial-sync push after an
	// optimistic open, a reconnect replace) leaves it alone.
	function withOpenBrowser(store: ReturnType<typeof createClientStore>) {
		store.getState().setProjects(EP, [{ id: "proj", cwd: "/repo", defaultModel: null, defaultThinkingLevel: null }]);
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
		store.getState().setProjects(EP, [{ id: "proj", cwd: "/repo", defaultModel: null, defaultThinkingLevel: null }]);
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

describe("endpoint records (ADR 18)", () => {
	it("keeps two daemons' Projects, snapshots and pages apart", () => {
		const store = createClientStore();
		const proj = (id: string) => ({ id, cwd: `/${id}`, defaultModel: null, defaultThinkingLevel: null });
		store.getState().setProjects("default", [proj("alpha")]);
		store.getState().setProjects("remote", [proj("beta")]);
		store.getState().setActiveSessions("default", [session("a")]);
		store.getState().setActiveSessions("remote", []);
		store.getState().setSessionPage("default", "alpha", [session("a")], false, null);
		store.getState().setSessionPage("remote", "beta", [], false, null);

		// Display follows the routed endpoint; each record keeps its own rows.
		expect(selectedEndpointId(store.getState())).toBe("default");
		expect(selectProjects(store.getState()).map((project) => project.id)).toEqual(["alpha"]);
		expect(backendOf(store.getState(), "remote").projects.map((project) => project.id)).toEqual(["beta"]);
		expect(Object.keys(backendOf(store.getState(), "remote").sessionPages)).toEqual(["beta"]);
		expect(backendOf(store.getState(), "default").sessionPages.alpha?.kind).toBe("ready");
		expect(backendOf(store.getState(), "remote").sessionPages.alpha).toBeUndefined();
	});

	it("switching endpoints clears session state and bumps the selection revision", () => {
		const store = createClientStore();
		store
			.getState()
			.setProjects("remote", [{ id: "proj", cwd: "/p", defaultModel: null, defaultThinkingLevel: null }]);
		store.getState().setCurrentSession("proj", "2024-01-01_x");
		store.getState().setActiveSessionId("sess-x");
		const before = store.getState().selectionRevision;

		store.getState().setCurrentEndpoint("remote");

		expect(store.getState().currentEndpointId).toBe("remote");
		expect(store.getState().selectionRevision).toBe(before + 1);
		expect(store.getState().currentStem).toBeNull();
		expect(store.getState().activeSessionId).toBeNull();
		expect(store.getState().document.entries).toEqual({});
		// The routed record is the one the view reads.
		expect(selectProjects(store.getState()).map((project) => project.id)).toEqual(["proj"]);
	});

	it("dropBackend forgets one daemon's record only", () => {
		const store = createClientStore();
		store.getState().setProjects("default", [{ id: "a", cwd: "/a", defaultModel: null, defaultThinkingLevel: null }]);
		store.getState().setProjects("remote", [{ id: "b", cwd: "/b", defaultModel: null, defaultThinkingLevel: null }]);

		store.getState().dropBackend("remote");

		expect(backendOf(store.getState(), "remote").projects).toEqual([]);
		expect(backendOf(store.getState(), "default").projects).toHaveLength(1);
	});
});
