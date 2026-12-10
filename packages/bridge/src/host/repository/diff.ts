// ============================================================================
// Review diff — the directive that answers "which files differ between two
// repository states", with git's statuses and line counts, never patch text.
//
// Two directives run per query: `--numstat` is the authority for which files
// are listed, `--raw` supplies the status letters. A third query resolves HEAD,
// which only names the branch and ref the header shows. Content is fetched per
// file by `readFileAtSnapshot`, so the renderer diffs whole snapshots instead
// of parsing git's patch format.
// ============================================================================

import { isAbsolute, resolve } from "node:path";
import { FailureError, failure, type GitDiffFileStat, type GitDiffFileStatus, type GitHead } from "../../core/index.ts";
import { MAX_DIFF_FILES, MAX_UNTRACKED_COUNT_BYTES, MAX_UNTRACKED_FILES } from "./caps.ts";
import type { GitDiffDirective } from "./contract.ts";
import { execGitCapped } from "./git.ts";
import { countWorktreeAdditions } from "./snapshot.ts";
import { type DiffPair, isObjectId, parseDiffStates } from "./state.ts";

/** Byte cap on each diff directive stream. `MAX_DIFF_FILES` bounds the
 * *returned* list, but a byte-truncated numstat cannot supply an exact
 * `filesOmitted`, so this is a memory guard whose breach is an error rather
 * than a silently partial review. Sized far above a realistic diff: one
 * numstat record is a few dozen bytes, so 16 MiB is hundreds of thousands of
 * changed files. */
const MAX_DIFF_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Byte cap on the untracked listing itself, so a pathological tree cannot
 * stream an unbounded path list through the RPC. */
const MAX_UNTRACKED_LIST_BYTES = 4 * 1024 * 1024;

/** Shared git-diff argv prefix. Fixed flags keep the output deterministic:
 * repo config cannot inject external diff drivers, textconv filters, color
 * codes, or `diff.relative` path rewriting; -M keeps rename detection on
 * regardless of git version. `--relative` (given explicitly, so it overrides
 * `diff.relative` config) makes every path relative to the process cwd — the
 * browser's `absDirectory` — and scopes the directive to that subtree, so
 * changes outside it are not listed. `--literal-pathspecs` is a global
 * option, so it precedes the subcommand. */
const GIT_DIFF_FLAGS = [
	"--literal-pathspecs",
	"diff",
	"--no-color",
	"--no-ext-diff",
	"--no-textconv",
	"--relative",
	"-M",
];

/** The directive argv for one state pair. Three trees make this a matrix
 * rather than a symmetric pair: `--cached` compares against the staged tree,
 * and an index-valued base is the reverse of the canonical commit → index
 * diff. `--relative` (in GIT_DIFF_FLAGS) scopes the result to the cwd subtree
 * and makes every path relative to it. */
function gitDiffArgv(pair: DiffPair, format: "numstat" | "raw"): string[] {
	const argv = [...GIT_DIFF_FLAGS, format === "raw" ? "--raw" : "--numstat", "-z"];
	const base = pair.base;
	if (base.kind === "index") {
		// index → worktree is plain `git diff`; index → head/commit is the
		// reverse of `git diff --cached`.
		if (pair.target.kind === "worktree") return argv;
		if (pair.target.kind === "commit") argv.push("--cached", "-R", pair.target.rev);
		return argv;
	}
	if (base.kind === "commit") {
		if (pair.target.kind === "index") {
			argv.push("--cached", base.rev);
			return argv;
		}
		argv.push(base.rev);
		// "worktree" is expressed by omitting the second revision.
		if (pair.target.kind !== "worktree") argv.push(pair.target.rev);
		return argv;
	}
	return argv;
}

/** One numstat record before the raw directive supplies its status. */
interface NumstatRecord {
	path: string;
	oldPath?: string;
	additions: number;
	deletions: number;
	binary: boolean;
}

/** Parse `git diff --numstat -z` output. Regular records are
 * `adds\tdels\tpath\0`; rename/copy records carry the source in two extra
 * NUL-separated tokens (`adds\tdels\t\0src\0dst\0`). Binary files report
 * `-` counts. Only the first two tabs are separators: a filename may itself
 * contain a tab, and splitting on every tab would truncate it. */
function parseNumstat(output: string): NumstatRecord[] {
	const files: NumstatRecord[] = [];
	const tokens = output.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const record = tokens[i]!;
		const firstTab = record.indexOf("\t");
		const secondTab = firstTab === -1 ? -1 : record.indexOf("\t", firstTab + 1);
		if (secondTab === -1) continue;
		const addsRaw = record.slice(0, firstTab);
		const delsRaw = record.slice(firstTab + 1, secondTab);
		const path = record.slice(secondTab + 1);
		const binary = addsRaw === "-" || delsRaw === "-";
		const additions = binary ? 0 : Number(addsRaw) || 0;
		const deletions = binary ? 0 : Number(delsRaw) || 0;
		if (path === "") {
			// Rename/copy: the empty path announces two more NUL tokens.
			const src = tokens[++i];
			const dst = tokens[++i];
			if (src === undefined || dst === undefined || dst === "") continue;
			files.push({ path: dst, oldPath: src, additions, deletions, binary });
			continue;
		}
		files.push({ path, additions, deletions, binary });
	}
	return files;
}

/** Untracked, non-ignored files as Project-cwd-relative paths, in git's
 * sorted order. Without `--full-name`, `ls-files` reports cwd-relative paths
 * and only paths under cwd — the same base as the tracked numstat
 * (`git diff --relative`). */
async function listUntracked(cwd: string): Promise<string[]> {
	const listing = await execGitCapped(
		["ls-files", "--others", "--exclude-standard", "-z"],
		cwd,
		MAX_UNTRACKED_LIST_BYTES,
	);
	const tokens = listing.output.split("\0").filter((p) => p !== "");
	// A byte-truncated listing can end mid-path: the last token is a fragment.
	if (listing.truncated) tokens.pop();
	return tokens;
}

/** Change kind from git's raw status letter (`--raw`). */
function parseRawStatus(code: string): GitDiffFileStatus {
	switch (code.charAt(0)) {
		case "A":
			return "added";
		case "M":
			return "modified";
		case "D":
			return "deleted";
		case "R":
			return "renamed";
		case "C":
			return "copied";
		case "T":
			return "typechange";
		case "U":
			return "unmerged";
		default:
			return "unknown";
	}
}

/** Parse `git diff --raw -z`: one `:oldmode newmode oldoid newoid status\0`
 * header per path, followed by the path — or, for a rename/copy, the source
 * path first and the destination second. Keyed by destination path. */
function parseRawStatuses(output: string): Map<string, { status: GitDiffFileStatus; oldPath?: string }> {
	const statuses = new Map<string, { status: GitDiffFileStatus; oldPath?: string }>();
	const tokens = output.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const header = tokens[i]!;
		if (!header.startsWith(":")) continue;
		const status = parseRawStatus(header.split(" ")[4] ?? "");
		const first = tokens[++i];
		if (first === undefined || first === "") continue;
		if (status === "renamed" || status === "copied") {
			const destination = tokens[++i];
			if (destination === undefined || destination === "") continue;
			statuses.set(destination, { status, oldPath: first });
			continue;
		}
		statuses.set(first, { status });
	}
	return statuses;
}

/** The repository's HEAD as the directive saw it: the branch the worktree is
 * on (null when detached, which is a value rather than a failure) and the
 * commit it resolved to. Two spawns, both with the empty-state exit code
 * allowed, so an unborn HEAD is `null` instead of an error. */
async function queryHead(cwd: string): Promise<GitHead | null> {
	const [resolved, symbolic] = await Promise.all([
		execGitCapped(["rev-parse", "--verify", "--quiet", "HEAD"], cwd, MAX_DIFF_OUTPUT_BYTES, [0, 1]),
		execGitCapped(["symbolic-ref", "--short", "--quiet", "HEAD"], cwd, MAX_DIFF_OUTPUT_BYTES, [0, 1]),
	]);
	const oid = resolved.output.trim();
	if (!isObjectId(oid)) return null;
	const branch = symbolic.output.trim();
	return { oid, branch: branch === "" ? null : branch };
}

/** The diff *directive*: which files differ between two review states, with
 * git's line counts, statuses, binary flags, and rename pairs — never patch
 * text. Paths are relative to `absDirectory`, so they resolve through
 * `readFileAtSnapshot` like every other path in the protocol. Untracked files
 * belong to a worktree-side diff (git's own diff omits them) and are listed
 * with a counted `+N` when they fit the read cap, without counts otherwise.
 * `head` names the branch and ref the header shows. Throws on invalid states,
 * spawn failures, timeouts, and exit-nonzero (unreachable commits included). */
export async function runGitDiff(oldState: string, newState: string, absDirectory: string): Promise<GitDiffDirective> {
	const pair = parseDiffStates(oldState, newState);
	if (!isAbsolute(absDirectory)) throw new FailureError(failure("invalid", "Invalid directory"));
	// Two directives, two parsers: numstat is the authority for which files are
	// listed (one record per file, so the argv is not byte-capped — the list is
	// exact and only the *returned* slice is capped), and raw supplies the
	// status letters. HEAD is the third, for the header's branch and ref. The
	// worktree can drift between the spawns; the browser does not claim they are
	// one atomic observation.
	const [stat, raw, head] = await Promise.all([
		execGitCapped(gitDiffArgv(pair, "numstat"), absDirectory, MAX_DIFF_OUTPUT_BYTES),
		execGitCapped(gitDiffArgv(pair, "raw"), absDirectory, MAX_DIFF_OUTPUT_BYTES),
		queryHead(absDirectory),
	]);
	// numstat is the file list, so a byte-truncated stream cannot yield an exact
	// `filesOmitted` (the records past the cut are uncountable) and is refused
	// instead of reported as a partial list. Raw is only the status letters: a
	// truncated tail leaves those paths `unknown`, which the renderer already
	// treats as an uncolored row.
	if (stat.truncated) throw new Error("Diff is too large to list");
	const statuses = parseRawStatuses(raw.output);
	const records = parseNumstat(stat.output);
	const files: GitDiffFileStat[] = records.slice(0, MAX_DIFF_FILES).map((record) => ({
		...record,
		status: statuses.get(record.path)?.status ?? "unknown",
	}));
	const filesOmitted = Math.max(0, records.length - MAX_DIFF_FILES);
	let untrackedOmitted = 0;
	if (pair.target.kind === "worktree") {
		const untracked = await listUntracked(absDirectory);
		untrackedOmitted = Math.max(0, untracked.length - MAX_UNTRACKED_FILES);
		// One budget across the listing: an untracked set far larger than a
		// review can show must not turn the directive into an unbounded read.
		let budget = MAX_UNTRACKED_COUNT_BYTES;
		for (const path of untracked.slice(0, MAX_UNTRACKED_FILES)) {
			const counted = countWorktreeAdditions(resolve(absDirectory, path), budget);
			budget -= counted.bytes;
			files.push({
				path,
				status: "added",
				additions: counted.additions ?? 0,
				deletions: 0,
				binary: counted.binary,
				untracked: true,
			});
		}
	}
	if (filesOmitted > 0) return { files, head, filesOmitted, untrackedOmitted };
	return { files, head, untrackedOmitted };
}
