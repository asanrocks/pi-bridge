// ============================================================================
// Repository reads — the component's public value types.
//
// The read surface returns wire values: one path completion, the `git show`
// body, and the diff directive. They are declared here so a caller names the
// component's types instead of restating their shapes, and so a change to a
// result is one edit. Snapshot content and directory listings are core wire
// types (`SnapshotFile`, `DirectoryListing`), not this component's own.
// ============================================================================

import type { GitDiffFileStat, GitHead } from "../../core/index.ts";

/** One path-completion candidate: the path in the client's spelling, and
 * whether the directory walk found a directory. */
export interface FileCompletion {
	readonly path: string;
	readonly isDirectory: boolean;
}

/** `git show` output, capped. Truncation is reported, never silent. */
export interface GitShowResult {
	readonly output: string;
	readonly truncated: boolean;
}

/** A bounded sample of paths plus the exact count they were sampled from: a
 * brief that showed only the sample would understate what a reset drops. */
export interface ResetPathSample {
	readonly paths: string[];
	readonly count: number;
}

/** What a reset would do, read before the confirmation dialog is drawn. Every
 * number is a count of something the reset changes; the samples exist so the
 * dialog can name a few of them. */
export interface GitResetPreview {
	/** HEAD at read time: the subject of the reset and the value the write is
	 *  held to (a moved worktree is refused). Null for an unborn HEAD. */
	readonly head: GitHead | null;
	/** The resolved destination commit. */
	readonly target: { readonly oid: string; readonly subject: string };
	readonly commits: {
		/** Commits the branch loses (`target..HEAD`). */
		readonly leaving: number;
		/** Of those, the commits no other ref or worktree checkout reaches: the
		 *  ones that leave the repository's refs rather than merely this branch. */
		readonly unreachable: number;
		/** Newest-first subjects, bounded. */
		readonly subjects: string[];
	};
	/** The tracked paths the reset changes on disk, split by what happens to
	 *  them. Every one of them is recoverable — the target holds the result and
	 * HEAD holds what is replaced — which is why nothing here is a loss. */
	readonly files: {
		/** A bounded sample of the paths, for the dialog to name. */
		readonly paths: string[];
		/** Exact count: `updated + removed + restored`, where a rename counts
		 *  once. */
		readonly changing: number;
		/** Paths whose content the reset replaces (`M`, `T`, `R`, `C`, `U`). */
		readonly updated: number;
		/** Paths the worktree has and the target does not: the reset deletes
		 *  them (`A`). An uncommitted addition is also a loss, counted with the
		 *  uncommitted work. */
		readonly removed: number;
		/** Paths the target has and the worktree does not: the reset writes them
		 *  back (`D`). */
		readonly restored: number;
	};
	/** Uncommitted work the reset discards: staged, unstaged, and (when the
	 *  option is on) untracked. */
	readonly uncommitted: {
		readonly staged: ResetPathSample;
		readonly unstaged: ResetPathSample;
		readonly untracked: ResetPathSample;
	};
}

/** What a completed reset left behind: the new HEAD and how many untracked
 * paths the clean removed. */
export interface GitResetResult {
	readonly head: GitHead | null;
	readonly cleaned: number;
}

/** One review directive: the changed files, how many the cap left out, how
 * many untracked files it left out, and the repository's HEAD at query time
 * (the branch and ref the review's header names). */
export interface GitDiffDirective {
	readonly files: GitDiffFileStat[];
	readonly filesOmitted?: number;
	readonly untrackedOmitted: number;
	/** Null for an unborn HEAD (a repository with no commits yet). */
	readonly head: GitHead | null;
}
