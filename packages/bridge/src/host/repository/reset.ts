// ============================================================================
// Reset — the one write on the repository surface. A reset moves a worktree to
// another commit, always dropping the index (the hard form), and optionally
// removes untracked files.
//
// Three decisions shape this module:
//
//   - The object is the worktree, not the Project cwd. The pane reads a
//     directory, but `git reset --hard` and `git clean -fd` rewrite a checkout,
//     so both spawns run at `--show-toplevel` and every path and count is
//     whole-tree. A brief scoped to a subdirectory would understate what the
//     reset drops.
//   - The preview is a separate read from the write, and the write is held to
//     it: the caller sends back the HEAD it was shown, so a worktree that moved
//     between preview and confirm is refused instead of silently discarding
//     work the reader never saw. There is no backup ref by decision: recovery
//     belongs to the ref surface, so this guard is the only protection.
//   - Nothing is claimed that was not read. `leaving` counts what the branch
//     loses; `unreachable` counts the subset no other ref or checkout reaches,
//     because "leaves this branch" and "leaves the repository" are different
//     losses and the dialog must not inflate the second into the first.
//
// `git clean -fd` deliberately omits `-x`: ignored files are not the reset's to
// remove. Submodules are left out of both lists (`--ignore-submodules=all`):
// `git reset --hard` updates the gitlink but never rewrites a submodule's
// checkout, so counting one as a changed or lost path would overstate the reset.
// ============================================================================

import { isAbsolute } from "node:path";
import { FailureError, failure, type GitRefsSnapshot } from "../../core/index.ts";
import { MAX_GIT_REFS_BYTES, MAX_GIT_SHOW_BYTES, MAX_GIT_WORKTREE_BYTES } from "./caps.ts";
import type { GitResetPreview, GitResetResult, ResetPathSample } from "./contract.ts";
import { execGitCapped, readGitHead } from "./git.ts";
import { runGitRefs } from "./history.ts";
import { isObjectId } from "./state.ts";

/** Byte cap on the reset's list reads (`status`, `diff --name-only`,
 * `rev-list`). A reset whose inputs exceed it is refused: a truncated list
 * cannot be counted, and an uncounted brief is a lie about what is dropped. */
const MAX_RESET_LIST_BYTES = 4 * 1024 * 1024;

/** Paths one sample carries. The dialog names a few and prints the count; the
 * cap keeps a pathological dirty tree from crossing the wire. */
const MAX_RESET_PATHS = 50;

/** Commit subjects one preview carries, newest first. */
const MAX_RESET_SUBJECTS = 10;

/** Refs one reachability query may name. A repository past this reports
 * `unreachable` as 0 rather than as a truncated answer: the count exists to
 * separate "leaves this branch" from "leaves every ref", and an overstated loss
 * would make the dialog lie about a commit that another ref still holds. */
const MAX_RESET_ROOTS = 512;

/** Worktree lifetimes. A hard reset rewrites every file that differs and a
 * clean walks the untracked set, so a slow disk is not a hang; reads keep the
 * shared five seconds. */
const GIT_RESET_WRITE_TIMEOUT_MS = 20_000;

function assertDirectory(directory: string): void {
	if (!isAbsolute(directory) || directory.includes("\0"))
		throw new FailureError(failure("invalid", "Invalid directory"));
}

/** The checkout root of `directory`. Every spawn in this module runs there, so
 * a Project cwd inside the worktree resets the whole worktree rather than its
 * own subtree. */
async function worktreeRoot(directory: string): Promise<string> {
	const root = await execGitCapped(["rev-parse", "--show-toplevel"], directory, MAX_GIT_WORKTREE_BYTES);
	return root.output.trim();
}

/** The full oid the target names, or a refusal: the wire carries an object id,
 * so a value that is not one is the sender's error. */
async function resolveTarget(directory: string, target: string): Promise<string> {
	if (!isObjectId(target)) throw new FailureError(failure("invalid", "Invalid commit id"));
	const resolved = await execGitCapped(
		["rev-parse", "--verify", "--quiet", `${target}^{commit}`],
		directory,
		MAX_GIT_SHOW_BYTES,
		[0, 1],
	);
	const oid = resolved.output.trim();
	if (oid === "") throw new FailureError(failure("invalid", "Unknown commit"));
	return oid;
}

/** `git diff --name-status -z <target>` as the files fact. The comparison runs
 * target → worktree, so the letters describe what the *worktree* holds against
 * the destination: `A` is a path the reset removes, `D` one it writes back,
 * everything else a path it rewrites. Rename records carry the source and the
 * destination, and the worktree-side name is the one to show. */
function changedFiles(listing: { output: string; truncated: boolean }): {
	paths: string[];
	changing: number;
	updated: number;
	removed: number;
	restored: number;
} {
	if (listing.truncated) throw new Error("Too many changes to list");
	const tokens = listing.output.split("\0");
	const paths: string[] = [];
	let updated = 0;
	let removed = 0;
	let restored = 0;
	for (let i = 0; i < tokens.length; i++) {
		const status = tokens[i];
		if (status === undefined || status === "") continue;
		const letter = status.charAt(0);
		if (letter === "R" || letter === "C") i++; // source path, then its destination
		const path = tokens[++i];
		if (path === undefined || path === "") continue;
		paths.push(path);
		if (letter === "A") removed++;
		else if (letter === "D") restored++;
		else updated++;
	}
	return { paths: paths.slice(0, MAX_RESET_PATHS), changing: paths.length, updated, removed, restored };
}

/** The same sample for an already-split path list. */
function pathSampleList(paths: string[]): ResetPathSample {
	return { paths: paths.slice(0, MAX_RESET_PATHS), count: paths.length };
}

/** The status pairs git prints for an unmerged path. Not derivable from one
 * letter: `AA` (both added) carries no `U`, and counting it by column would
 * report one conflicted file as both staged and unstaged. */
const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/** Split `git status --porcelain=v1 -z` into the three populations a reset
 * discards. The index and the worktree sides are separate columns, so a path
 * can be both staged and unstaged; an unmerged path is counted on the worktree
 * side once, because it is one file to lose, not two. Untracked directories
 * arrive as their own record (`dir/`), which is what `clean` removes. */
function splitStatus(listing: { output: string; truncated: boolean }): {
	staged: string[];
	unstaged: string[];
	untracked: string[];
} {
	if (listing.truncated) throw new Error("Too many changes to list");
	const tokens = listing.output.split("\0");
	const staged: string[] = [];
	const unstaged: string[] = [];
	const untracked: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const record = tokens[i]!;
		if (record.length < 4) continue;
		const index = record.charAt(0);
		const worktree = record.charAt(1);
		const path = record.slice(3);
		// A rename/copy record carries the source path as the next token.
		if (index === "R" || index === "C") i++;
		if (index === "?" && worktree === "?") {
			untracked.push(path);
			continue;
		}
		if (UNMERGED.has(index + worktree)) {
			unstaged.push(path);
			continue;
		}
		if (index !== " ") staged.push(path);
		if (worktree !== " ") unstaged.push(path);
	}
	return { staged, unstaged, untracked };
}

/** The subject of one commit, for the dialog's `To` line. */
async function targetSubject(directory: string, oid: string): Promise<string> {
	const log = await execGitCapped(["log", "-1", "--format=%s", oid], directory, MAX_GIT_SHOW_BYTES);
	return log.output.replace(/\n$/, "");
}

/** Every commit a ref names, except the branch being moved: annotated tags
 * report their peeled commit, so a tag naming a commit is a real root. Read
 * structurally with `for-each-ref` rather than as `rev-list --all
 * --exclude=<branch>`, whose exclusion did not hold on the git we target. */
async function otherRefOids(directory: string, branch: string | null): Promise<string[]> {
	const listing = await execGitCapped(
		["for-each-ref", "--format=%(refname)%00%(objectname)%00%(*objectname)"],
		directory,
		MAX_GIT_REFS_BYTES,
	);
	if (listing.truncated) throw new Error("Too many refs to list");
	const oids: string[] = [];
	for (const line of listing.output.split("\n")) {
		const [ref, oid, peeled] = line.split("\0");
		if (ref === undefined || oid === undefined) continue;
		if (branch !== null && ref === `refs/heads/${branch}`) continue;
		oids.push(peeled !== undefined && peeled !== "" ? peeled : oid);
	}
	return oids;
}

/** The roots other than HEAD that keep a commit reachable: every ref except
 * the branch being moved, plus the committed HEAD of every other checkout (a
 * detached linked worktree's commit has no ref naming it). Null when the
 * repository has more refs than the query may name: then the caller claims no
 * `unreachable` count instead of an overstated one. */
async function reachableRoots(
	directory: string,
	refs: GitRefsSnapshot,
	current: string,
	branch: string | null,
): Promise<string[] | null> {
	const refOids = await otherRefOids(directory, branch);
	const checkoutOids = refs.worktrees
		.filter((worktree) => !worktree.current)
		.map((worktree) => worktree.oid)
		.filter((oid): oid is string => oid !== null && oid !== current);
	const roots = [...refOids, ...checkoutOids];
	return roots.length > MAX_RESET_ROOTS ? null : roots;
}

/** What a reset to `target` would change. Throws on an invalid directory or
 * commit, a spawn failure, and any list too large to count. */
export async function runGitResetPreview(directory: string, target: string): Promise<GitResetPreview> {
	assertDirectory(directory);
	const root = await worktreeRoot(directory);
	const refs = await runGitRefs(root);
	const head = refs.head;
	// The destination is resolved first: every later read names its oid, so a
	// ref that moves between the spawns cannot split the brief across commits.
	const resolved = await resolveTarget(root, target);
	const [status, changing] = await Promise.all([
		execGitCapped(["status", "--porcelain=v1", "-z", "--ignore-submodules=all"], root, MAX_RESET_LIST_BYTES),
		execGitCapped(
			["diff", "--name-status", "-z", "--no-relative", "--ignore-submodules=all", resolved],
			root,
			MAX_RESET_LIST_BYTES,
		),
	]);
	// An unborn HEAD has no commits to lose; the reset still adopts `target`.
	let leaving = 0;
	let subjects: string[] = [];
	let unreachable = 0;
	if (head !== null) {
		const [counted, listed] = await Promise.all([
			execGitCapped(["rev-list", "--count", `${resolved}..HEAD`], root, MAX_GIT_SHOW_BYTES),
			execGitCapped(
				["log", "--format=%s", "-n", String(MAX_RESET_SUBJECTS), `${resolved}..HEAD`],
				root,
				MAX_GIT_SHOW_BYTES,
			),
		]);
		leaving = Number(counted.output.trim()) || 0;
		subjects = listed.output
			.split("\n")
			.filter((subject) => subject !== "")
			.slice(0, MAX_RESET_SUBJECTS);
		if (leaving > 0) {
			// A commit the branch drops stays reachable if any other ref or
			// checkout names its history, so only the remainder leaves the
			// repository's refs. No root at all means every dropped commit
			// leaves; a capped root list means the count is not taken.
			const roots = await reachableRoots(root, refs, resolved, head.branch);
			if (roots === null) {
				unreachable = 0;
			} else if (roots.length === 0) {
				unreachable = leaving;
			} else {
				const unreachableCount = await execGitCapped(
					["rev-list", "--count", `${resolved}..HEAD`, "--not", ...roots],
					root,
					MAX_GIT_SHOW_BYTES,
				);
				unreachable = Number(unreachableCount.output.trim()) || 0;
			}
		}
	}
	const dirty = splitStatus(status);
	const changed = changedFiles(changing);
	return {
		head,
		target: { oid: resolved, subject: await targetSubject(root, resolved) },
		commits: { leaving, unreachable, subjects },
		files: changed,
		uncommitted: {
			staged: pathSampleList(dirty.staged),
			unstaged: pathSampleList(dirty.unstaged),
			untracked: pathSampleList(dirty.untracked),
		},
	};
}

/** Move the worktree to `target`, dropping the index and (when `clean`)
 * untracked files. Refuses when the worktree's HEAD is not the `expectedHead`
 * the caller previewed. Returns the new HEAD and the number of untracked paths
 * the clean removed. */
export async function runGitReset(
	directory: string,
	target: string,
	options: { clean: boolean; expectedHead: string },
): Promise<GitResetResult> {
	assertDirectory(directory);
	const root = await worktreeRoot(directory);
	const resolved = await resolveTarget(root, target);
	const before = await readGitHead(root);
	if (before?.oid !== options.expectedHead) {
		throw new FailureError(failure("invalid", "The worktree moved since this preview"));
	}
	await execGitCapped(["reset", "--hard", resolved], root, MAX_GIT_SHOW_BYTES, [0], GIT_RESET_WRITE_TIMEOUT_MS);
	let cleaned = 0;
	if (options.clean) {
		// `-fd`, never `-x`: ignored files are not the reset's to remove. The
		// paths it removed are the reply's count, so the pane can say how many.
		const cleanedPaths = await execGitCapped(
			["clean", "-fd"],
			root,
			MAX_RESET_LIST_BYTES,
			[0],
			GIT_RESET_WRITE_TIMEOUT_MS,
		);
		cleaned = cleanedPaths.output.split("\n").filter((line) => line.startsWith("Removing ")).length;
	}
	return { head: await readGitHead(root), cleaned };
}
