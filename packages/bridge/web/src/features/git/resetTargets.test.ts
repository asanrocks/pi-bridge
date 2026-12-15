// resetTargets — the reset picker's rows: dedupe by commit, refs before
// checkouts, and the commit HEAD is on offered as "current" rather than
// hidden, because a reset to it is how uncommitted work is dropped.

import { describe, expect, test } from "vitest";
import type { GitHead, GitRef, GitWorktree } from "../../../../src/model/index.ts";
import { resetTargets } from "./resetTargets.ts";

const oid = (hex: string) => hex.repeat(40).slice(0, 40);

const head: GitHead = { oid: oid("b"), branch: "main" };

function ref(kind: "branch" | "tag", name: string, oidValue: string): GitRef {
	return { kind, name, ref: `refs/${kind === "branch" ? "heads" : "tags"}/${name}`, oid: oidValue, current: false };
}

function worktree(path: string, oidValue: string | null, current = false, bare = false): GitWorktree {
	return { path, oid: oidValue, branch: null, bare, current };
}

describe("resetTargets", () => {
	test("orders branches, then tags, then checkouts, and dedupes by commit", () => {
		const rows = resetTargets(
			head,
			[ref("branch", "main", oid("b")), ref("branch", "dev", oid("c")), ref("tag", "v1", oid("c"))],
			[worktree("/repo/dev", oid("c")), worktree("/repo/old", oid("a"))],
		);
		expect(rows.map((row) => `${row.kind}:${row.name}`)).toEqual(["branch:main", "branch:dev", "worktree:old"]);
		expect(rows.map((row) => row.oid)).toEqual([oid("b"), oid("c"), oid("a")]);
	});

	test("marks the commit HEAD is on as current", () => {
		const rows = resetTargets(head, [ref("branch", "main", oid("b")), ref("branch", "dev", oid("c"))], []);
		expect(rows.map((row) => row.current)).toEqual([true, false]);
	});

	test("skips a checkout that names no commit or is bare", () => {
		const rows = resetTargets(
			head,
			[],
			[worktree("/repo/empty", null), worktree("/repo/bare", oid("a"), false, true)],
		);
		expect(rows).toEqual([]);
	});
});
