// ============================================================================
// Repository reads — the component's public value types.
//
// The read surface returns wire values: one path completion, the `git show`
// body, and the diff directive. They are declared here so a caller names the
// component's types instead of restating their shapes, and so a change to a
// result is one edit. Snapshot content and directory listings are core wire
// types (`SnapshotFile`, `DirectoryListing`), not this component's own.
// ============================================================================

import type { GitDiffFileStat } from "../../core/index.ts";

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

/** One review directive: the changed files, how many the cap left out, and
 * how many untracked files it left out. */
export interface GitDiffDirective {
	readonly files: GitDiffFileStat[];
	readonly filesOmitted?: number;
	readonly untrackedOmitted: number;
}
