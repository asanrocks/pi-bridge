// gitRefs — the repository pane's pure shaping: the oid → annotations join,
// folding a large ref list, and the head/checkout labels.

import { describe, expect, it } from "vitest";
import type { GitHead, GitRef, GitWorktree } from "../../../../src/model/index.ts";
import { annotateCommits, foldRefs, headLabel, worktreeName } from "./gitRefs.ts";

function ref(overrides: Partial<GitRef> & Pick<GitRef, "kind" | "name" | "oid">): GitRef {
	return {
		ref: overrides.kind === "branch" ? `refs/heads/${overrides.name}` : `refs/tags/${overrides.name}`,
		current: false,
		...overrides,
	};
}

function worktree(overrides: Partial<GitWorktree> & Pick<GitWorktree, "path">): GitWorktree {
	return { oid: "a".repeat(40), branch: null, bare: false, current: false, ...overrides };
}

describe("annotateCommits", () => {
	it("joins several refs and a checkout to one commit, folding in the worktree's branch first", () => {
		const tag = ref({ kind: "tag", name: "v1", oid: "1".repeat(40) });
		const side = ref({ kind: "branch", name: "side", oid: "1".repeat(40) });
		const main = ref({ kind: "branch", name: "main", oid: "1".repeat(40), current: true });
		const checkout = worktree({ path: "/work/pi", branch: "main", oid: "1".repeat(40), current: true });
		const byCommit = annotateCommits([side, tag, main], [checkout]);
		expect(byCommit.get("1".repeat(40))).toEqual({
			refs: [main, side, tag],
			worktrees: [checkout],
		});
		expect(byCommit.get("2".repeat(40))).toBeUndefined();
	});

	it("keeps branches ahead of tags at the same oid and leaves an unborn checkout out", () => {
		const tag = ref({ kind: "tag", name: "v1", oid: "1".repeat(40) });
		const branch = ref({ kind: "branch", name: "main", oid: "1".repeat(40) });
		const unborn = worktree({ path: "/work/pi", oid: null });
		const annotations = annotateCommits([tag, branch], [unborn]);
		expect(annotations.get("1".repeat(40))).toEqual({ refs: [branch, tag], worktrees: [] });
		expect(annotations.size).toBe(1);
	});
});

describe("foldRefs", () => {
	it("reports how many entries the visible slice left out", () => {
		const refs = Array.from({ length: 5 }, (_, i) => ref({ kind: "tag", name: `v${i}`, oid: "a".repeat(40) }));
		expect(foldRefs(refs, 3)).toEqual({ visible: refs.slice(0, 3), hidden: 2 });
		expect(foldRefs(refs.slice(0, 2), 3)).toEqual({ visible: refs.slice(0, 2), hidden: 0 });
	});
});

describe("labels", () => {
	it("names the head branch, a detached head, and an unborn repository", () => {
		const head: GitHead = { oid: "1234567890".repeat(4), branch: "main" };
		expect(headLabel(head)).toBe("main @ 12345678");
		expect(headLabel({ ...head, branch: null })).toBe("detached @ 12345678");
		expect(headLabel(null)).toBe("no commits yet");
	});

	it("names a checkout by its last path segment", () => {
		expect(worktreeName(worktree({ path: "/work/pi" }))).toBe("pi");
		expect(worktreeName(worktree({ path: "/work/pi/" }))).toBe("pi");
		expect(worktreeName(worktree({ path: "/" }))).toBe("/");
	});
});
