// ============================================================================
// gitRefs — pure shaping for the repository pane: which refs and checkouts
// annotate one commit, and how a head or a checkout is labelled.
//
// Refs are annotations on commit rows, never a second list: a branch or tag
// names a node in the graph, and a worktree checkout marks the node it sits
// on. Store-free and DOM-free, so the join rules are unit-testable without a
// repository or a render.
// ============================================================================

import type { GitHead, GitRef, GitWorktree } from "../../../../src/model/index.ts";
import { baseName } from "../../infra/lib/paths.ts";

/** Ref annotations one row may carry before the rest fold behind a count. The
 * pane is narrow and a ref name is long: one name (the checked-out branch
 * first) plus the count is what a row can show without clipping, and the
 * count's hover lists the rest. */
export const MAX_VISIBLE_REFS = 1;

/** What one commit node is annotated with. */
export interface CommitAnnotations {
	refs: GitRef[];
	worktrees: GitWorktree[];
}

/** The first `max` entries and how many were left out. */
export function foldRefs(refs: readonly GitRef[], max = MAX_VISIBLE_REFS): { visible: GitRef[]; hidden: number } {
	return { visible: refs.slice(0, max), hidden: Math.max(0, refs.length - max) };
}

/** Refs and checkouts keyed by the commit they name, so a row's annotation is
 * one lookup. Refs sort checked-out branch first, then branches, then tags, so
 * the one chip a narrow row can show names the worktree's own branch. An
 * unborn checkout names no commit and annotates nothing. */
export function annotateCommits(
	refs: readonly GitRef[],
	worktrees: readonly GitWorktree[],
): Map<string, CommitAnnotations> {
	const byCommit = new Map<string, CommitAnnotations>();
	const at = (oid: string): CommitAnnotations => {
		let annotations = byCommit.get(oid);
		if (annotations === undefined) {
			annotations = { refs: [], worktrees: [] };
			byCommit.set(oid, annotations);
		}
		return annotations;
	};
	for (const ref of refs) at(ref.oid).refs.push(ref);
	for (const worktree of worktrees) {
		if (worktree.oid === null) continue;
		at(worktree.oid).worktrees.push(worktree);
	}
	for (const annotations of byCommit.values()) {
		annotations.refs.sort(
			(a, b) =>
				Number(b.current) - Number(a.current) ||
				Number(a.kind === "tag") - Number(b.kind === "tag") ||
				(a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
		);
	}
	return byCommit;
}

/** "main @ 1a2b3c4d", "detached @ 1a2b3c4d", or "no commits yet". */
export function headLabel(head: GitHead | null): string {
	if (head === null) return "no commits yet";
	return `${head.branch ?? "detached"} @ ${head.oid.slice(0, 8)}`;
}

/** The last path segment, for a checkout named beside its full path in the
 * row's tooltip. */
export function worktreeName(worktree: GitWorktree): string {
	return baseName(worktree.path) || worktree.path;
}
