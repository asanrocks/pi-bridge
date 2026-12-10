// ============================================================================
// reviewOrder — the review list's order and the scale its histogram bars read.
//
// The directive arrives in git's path order. "Changes" reorders the same list
// by churn (additions + deletions, descending, path as the tie-break) so the
// files that moved most come first, which is the question a review of a large
// change actually asks. The scale is the largest churn in the list: bars are
// only comparable against a shared denominator, so it is computed once for the
// whole list rather than per row.
//
// Pure and store-free (unit-tested): the container owns the fetch and the DOM.
// ============================================================================

import type { GitDiffFileStat } from "../../../../src/model/index.ts";
import type { BrowserTarget } from "../../infra/state/index.ts";

/** The review list's order, as the target carries it. */
export type ReviewSort = NonNullable<BrowserTarget["sort"]>;

/** Everything a file adds or removes. Untracked files carry their whole count
 * as additions (the host counts them), so they rank with added files. */
export function reviewChurn(file: GitDiffFileStat): number {
	return file.additions + file.deletions;
}

/** The sections' order. Path order is the directive's own (git's), so it is
 * passed through; changes sorts a copy by churn, ties by path. */
export function sortReviewFiles(files: readonly GitDiffFileStat[], sort: ReviewSort): readonly GitDiffFileStat[] {
	if (sort === "path") return files;
	return [...files].sort((a, b) => reviewChurn(b) - reviewChurn(a) || a.path.localeCompare(b.path));
}

/** The bars' shared denominator: the largest churn in the list, and 1 when the
 * list is empty or every file is empty, so no width divides by zero. */
export function reviewScale(files: readonly GitDiffFileStat[]): number {
	let max = 0;
	for (const file of files) max = Math.max(max, reviewChurn(file));
	return Math.max(1, max);
}
