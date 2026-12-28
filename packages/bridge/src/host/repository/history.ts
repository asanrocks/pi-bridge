// ============================================================================
// Repository history — the commit log and the refs that name it, for the
// repository pane.
//
// The log is one bounded `git log` spawn per page, with NUL-separated fields so
// a subject or author name cannot be mistaken for a record boundary. Refs are
// read structurally (`for-each-ref`, peeled tags), never from `--decorate`
// strings, whose spelling user config and git's display rules decide. Worktree
// checkouts are a separate git concept and a separate read (`worktree list`),
// because a checkout is not a ref.
//
// Every cap is reported or refused: a truncated log page or ref list cannot be
// presented as complete, so it throws and the pane says the read is unavailable
// instead of showing a partial history as the whole one.
// ============================================================================

import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
	FailureError,
	failure,
	type GitCommit,
	type GitHistoryPage,
	type GitHistoryScope,
	type GitRef,
	type GitRefsSnapshot,
	type GitWorktree,
} from "../../core/index.ts";
import { MAX_GIT_HISTORY_BYTES, MAX_GIT_REFS_BYTES, MAX_GIT_WORKTREE_BYTES } from "./caps.ts";
import { execGitCapped, readGitHead } from "./git.ts";
import { isObjectId } from "./state.ts";

/** How many commits a direct caller gets when it names no page size. The pane
 * asks explicitly; this only keeps an omitted page from being the whole log. */
const DEFAULT_HISTORY_PAGE = 150;

/** Fixed flags: no color, no signature block, no decoration text (refs are a
 * separate read), UTF-8 output, and topological order so pages are stable for
 * a fixed ref set. A ref that moves between pages can still reorder the tail;
 * the pane appends and never claims the list is atomic. `-z` makes NUL the
 * only record separator, so a field can never be split by a newline. */
const GIT_LOG_FLAGS = [
	"log",
	"--no-color",
	"--no-show-signature",
	"--no-decorate",
	"--topo-order",
	"--encoding=UTF-8",
	"-z",
];

/** One field set per commit, in this order, each terminated by NUL. The
 * committer and its instant travel beside the author's: a rebase or a
 * cherry-pick rewrites one and not the other, and the details panel states
 * both instead of inferring one from the other. */
const GIT_LOG_FORMAT = "--format=%H%x00%P%x00%aI%x00%an%x00%cI%x00%cn%x00%s";

/** The seven-field format plus the full message (`%B`, subject and body). Used
 * only for a one-commit query; a list page must not carry every body. */
const GIT_LOG_FORMAT_MESSAGE = "--format=%H%x00%P%x00%aI%x00%an%x00%cI%x00%cn%x00%s%x00%B";

/** Parse `git log -z --format=<GIT_LOG_FORMAT[_MESSAGE]>`: seven fields per
 * commit, or eight when the message was requested. A trailing empty token is
 * the terminator. Malformed output is a bug (git printing outside its own
 * format), so it is refused rather than silently skipped. */
function parseLog(output: string, withMessage = false): GitCommit[] {
	const fields = withMessage ? 8 : 7;
	const tokens = output.split("\0");
	if (tokens[tokens.length - 1] === "") tokens.pop();
	if (tokens.length % fields !== 0) throw new Error("Unexpected git history output");
	const commits: GitCommit[] = [];
	for (let i = 0; i < tokens.length; i += fields) {
		const oid = tokens[i]!;
		if (!isObjectId(oid)) throw new Error("Unexpected git history output");
		const parents = tokens[i + 1]!;
		commits.push({
			oid,
			parents: parents === "" ? [] : parents.split(" ").filter((parent) => parent !== ""),
			authoredAt: tokens[i + 2]!,
			author: tokens[i + 3]!,
			committedAt: tokens[i + 4]!,
			committer: tokens[i + 5]!,
			subject: tokens[i + 6]!,
			...(withMessage ? { message: tokens[i + 7]! } : {}),
		});
	}
	return commits;
}

/** The roots one history query walks: a named ref (resolved to its commit, so
 * an arbitrary spelling never reaches git's argv), every local branch and tag
 * for the `all` scope, or HEAD alone for the `branch` scope. An unborn HEAD has
 * no commit to walk, and with no refs the result is an empty page rather than a
 * failure. The `--branches --tags` form excludes `refs/stash`, `refs/notes`, and
 * remote-tracking namespaces by construction.
 *
 * A checkout is not a ref, so `all` adds every worktree's HEAD: a linked
 * checkout may be detached, and then neither a branch nor a tag names its
 * commit. Without that root the pane could read the checkout from `gitRefs`
 * but never annotate a node with it. */
async function historyRoots(directory: string, scope: GitHistoryScope, ref: string | undefined): Promise<string[]> {
	if (ref !== undefined) {
		const resolved = await execGitCapped(
			["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
			directory,
			MAX_GIT_HISTORY_BYTES,
			[0, 1],
		);
		const oid = resolved.output.trim();
		if (!isObjectId(oid)) throw new FailureError(failure("invalid", "Unknown git ref"));
		return [oid];
	}
	const head = await readGitHead(directory);
	if (scope === "branch") return head === null ? [] : [head.oid];
	const roots = ["--branches", "--tags"];
	// A detached HEAD is neither a branch nor a tag, so it needs its own root.
	if (head !== null) roots.push(head.oid);
	const worktrees = await readWorktreeOutput(directory);
	for (const worktree of parseWorktrees(worktrees.output, null, worktrees.separator)) {
		if (worktree.oid !== null) roots.push(worktree.oid);
	}
	return roots;
}

/** One page of the commit log under an absolute directory. `skip` walks the
 * same ordered log as the preceding pages; `hasMore` is decided by asking for
 * one record beyond the page, never inferred from a short page. Throws on an
 * invalid directory, an unknown ref, a truncated stream, or a spawn failure. */
export async function runGitHistory(
	directory: string,
	options: { scope?: GitHistoryScope; ref?: string; max?: number; skip?: number; withMessage?: boolean } = {},
): Promise<GitHistoryPage> {
	if (!isAbsolute(directory) || directory.includes("\0")) throw new Error("Invalid directory");
	const max = options.max ?? DEFAULT_HISTORY_PAGE;
	const skip = options.skip ?? 0;
	if (!Number.isInteger(max) || max < 1 || !Number.isInteger(skip) || skip < 0) {
		throw new FailureError(failure("invalid", "Invalid history page"));
	}
	const roots = await historyRoots(directory, options.scope ?? "branch", options.ref);
	if (roots.length === 0) return { commits: [], hasMore: false };
	const withMessage = options.withMessage === true;
	const log = await execGitCapped(
		[
			...GIT_LOG_FLAGS,
			"-n",
			String(max + 1),
			"--skip",
			String(skip),
			withMessage ? GIT_LOG_FORMAT_MESSAGE : GIT_LOG_FORMAT,
			...roots,
		],
		directory,
		MAX_GIT_HISTORY_BYTES,
	);
	if (log.truncated) throw new Error("History page is too large to read");
	const commits = parseLog(log.output, withMessage);
	return { commits: commits.slice(0, max), hasMore: commits.length > max };
}

/** One `for-each-ref` record's fields: the full ref, the object it names, that
 * object's type, and the object an annotated tag peels to. */
function parseRefs(output: string): GitRef[] {
	const refs: GitRef[] = [];
	for (const record of output.split("\n")) {
		if (record === "") continue;
		const [ref, objectId, objectType, peeled] = record.split("\0");
		if (ref === undefined || objectId === undefined || objectType === undefined) {
			throw new Error("Unexpected git ref output");
		}
		const kind = ref.startsWith("refs/heads/") ? "branch" : ref.startsWith("refs/tags/") ? "tag" : null;
		if (kind === null) continue;
		const oid = objectType === "tag" && peeled !== undefined && peeled !== "" ? peeled : objectId;
		if (!isObjectId(oid)) continue;
		refs.push({
			kind,
			name: ref.slice(kind === "branch" ? "refs/heads/".length : "refs/tags/".length),
			ref,
			oid,
			current: false,
		});
	}
	return refs;
}

/** The worktree containing `directory`, resolved through symlinks when the path
 * exists. `git worktree list` prints its own spelling, so both sides go through
 * `realpath` before they are compared; a missing (prunable) path falls back to
 * the literal form. */
function currentWorktreePath(directory: string): string {
	try {
		return realpathSync(directory);
	} catch {
		return directory;
	}
}

/** Git versions without `worktree list -z` reject the switch with an
 * unknown-switch error and print the worktree usage. Other failures (not a
 * repository, timeout) must not trigger a second spawn. */
function isUnknownSwitch(error: unknown): boolean {
	return error instanceof Error && /unknown (?:switch|option)|usage: git worktree/i.test(error.message);
}

/** Run `git worktree list --porcelain`, preferring NUL-separated records where
 * git supports `-z` and falling back to the line-based porcelain output on
 * older git. */
async function readWorktreeOutput(directory: string): Promise<{ output: string; separator: "\0" | "\n" }> {
	const withNul = await execGitCapped(["worktree", "list", "--porcelain", "-z"], directory, MAX_GIT_WORKTREE_BYTES)
		.then((result) => ({ result, separator: "\0" as const }))
		.catch((error: unknown) => {
			if (!isUnknownSwitch(error)) throw error;
			return null;
		});
	const { result, separator } = withNul ?? {
		result: await execGitCapped(["worktree", "list", "--porcelain"], directory, MAX_GIT_WORKTREE_BYTES),
		separator: "\n" as const,
	};
	if (result.truncated) throw new Error("Too many worktrees to list");
	return { output: result.output, separator };
}

/** Parse `git worktree list --porcelain` output: NUL-terminated lines when
 * `-z` is available, otherwise newline-terminated lines with a blank line
 * between records. Only the `worktree` path can contain a newline, so in the
 * line-based form an unrecognized line before the record's first field is a
 * continuation of the path. `HEAD` is absent only for a malformed record; a
 * detached checkout states `detached` instead of a branch, and a bare
 * repository states `bare`. */
function parseWorktrees(output: string, currentPath: string | null, separator: "\0" | "\n"): GitWorktree[] {
	const worktrees: GitWorktree[] = [];
	let record: { path?: string; oid?: string; branch?: string | null; bare?: boolean } = {};
	let pathOpen = false;
	const flush = () => {
		if (record.path === undefined) {
			record = {};
			pathOpen = false;
			return;
		}
		let path = record.path;
		try {
			path = realpathSync(record.path);
		} catch {
			/* A prunable checkout keeps its recorded spelling. */
		}
		worktrees.push({
			path: record.path,
			oid: record.oid !== undefined && isObjectId(record.oid) ? record.oid : null,
			branch: record.branch ?? null,
			bare: record.bare ?? false,
			current: currentPath !== null && path === currentPath,
		});
		record = {};
		pathOpen = false;
	};
	for (const line of output.split(separator)) {
		if (line === "") {
			if (separator === "\n" && pathOpen) {
				record.path = `${record.path!}\n`;
				continue;
			}
			flush();
			continue;
		}
		if (line.startsWith("worktree ")) {
			if (separator === "\n" && pathOpen) {
				record.path = `${record.path!}\n${line}`;
				continue;
			}
			if (record.path !== undefined) flush();
			record.path = line.slice("worktree ".length);
			pathOpen = true;
			continue;
		}
		if (line.startsWith("HEAD ")) {
			record.oid = line.slice("HEAD ".length);
			pathOpen = false;
		} else if (line.startsWith("branch ")) {
			record.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
			pathOpen = false;
		} else if (line === "detached") {
			record.branch = null;
			pathOpen = false;
		} else if (line === "bare") {
			record.bare = true;
			pathOpen = false;
		} else if (
			line === "locked" ||
			line.startsWith("locked ") ||
			line === "prunable" ||
			line.startsWith("prunable ")
		) {
			pathOpen = false;
		} else if (separator === "\n" && pathOpen) {
			record.path = `${record.path!}\n${line}`;
		}
	}
	flush();
	return worktrees;
}

/** The branches, tags, and worktree checkouts of the repository containing an
 * absolute directory. Branch names are short; annotated tags report their
 * peeled commit so the history's rows can join them by oid. Throws on an
 * invalid directory, a truncated ref/worktree list, or a spawn failure. */
export async function runGitRefs(directory: string): Promise<GitRefsSnapshot> {
	if (!isAbsolute(directory) || directory.includes("\0")) throw new Error("Invalid directory");
	const [head, refs, worktrees] = await Promise.all([
		readGitHead(directory),
		execGitCapped(
			[
				"for-each-ref",
				"--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)",
				"refs/heads",
				"refs/tags",
			],
			directory,
			MAX_GIT_REFS_BYTES,
		),
		readWorktreeOutput(directory),
	]);
	if (refs.truncated) throw new Error("Too many refs to list");
	const named = parseRefs(refs.output);
	if (head?.branch != null) {
		for (const entry of named) {
			if (entry.kind === "branch" && entry.name === head.branch) entry.current = true;
		}
	}
	let currentPath: string;
	try {
		const toplevel = await execGitCapped(["rev-parse", "--show-toplevel"], directory, MAX_GIT_WORKTREE_BYTES);
		currentPath = realpathSync(toplevel.output.trim());
	} catch {
		currentPath = currentWorktreePath(directory);
	}
	return { refs: named, worktrees: parseWorktrees(worktrees.output, currentPath, worktrees.separator), head };
}
