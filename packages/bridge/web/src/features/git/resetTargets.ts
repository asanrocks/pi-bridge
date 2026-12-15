// resetTargets — the picker rows a reset can name, from the pane's one refs
// read. Branches first, then tags, then the checkouts no ref already named,
// deduped by commit: the reset's destination is a commit, so two refs on one
// commit are one choice. The first row that names a commit supplies its label.
//
// A target is the worktree's own current commit too: resetting there moves
// nothing and drops only uncommitted work, which is the "discard the dirt"
// case, so it is offered rather than hidden.

import type { GitHead, GitRef, GitWorktree } from "../../../../src/model/index.ts";
import { worktreeName } from "./gitRefs.ts";

export interface ResetTarget {
	readonly oid: string;
	/** The ref or checkout that names the commit. */
	readonly kind: "branch" | "tag" | "worktree";
	readonly name: string;
	/** The commit HEAD is already on (or the checkout holding it). */
	readonly current: boolean;
}

/** The destination rows for one worktree, in picker order. */
export function resetTargets(
	head: GitHead | null,
	refs: readonly GitRef[],
	worktrees: readonly GitWorktree[],
): ResetTarget[] {
	const rows: ResetTarget[] = [];
	const named = new Set<string>();
	const add = (row: ResetTarget) => {
		if (named.has(row.oid)) return;
		named.add(row.oid);
		rows.push(row);
	};
	for (const ref of refs) {
		add({ oid: ref.oid, kind: ref.kind, name: ref.name, current: head !== null && head.oid === ref.oid });
	}
	for (const worktree of worktrees) {
		// An unborn checkout names no commit; a bare repository has no worktree
		// state to reset.
		if (worktree.oid === null || worktree.bare) continue;
		add({ oid: worktree.oid, kind: "worktree", name: worktreeName(worktree), current: worktree.current });
	}
	return rows;
}
