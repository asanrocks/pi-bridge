// ============================================================================
// Git spawns — the bounded process half of the read surface: `git show`, the
// review base, and the one capped runner every directive uses.
//
// Every spawn has a hard lifetime and a byte cap; a nonzero exit is an error
// unless the caller names the code as a success path. A hanging git cannot
// hold an RPC: the timer kills the child (SIGTERM, then SIGKILL).
// ============================================================================

import { Buffer } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { GitHead } from "../../core/index.ts";
import { MAX_GIT_SHOW_BYTES } from "./caps.ts";
import type { GitShowResult } from "./contract.ts";
import { isObjectId } from "./state.ts";

/** Hard lifetime for one git spawn, so a hanging git (interactive hooks,
 * exotic filters) cannot stall the RPC. */
const GIT_SPAWN_TIMEOUT_MS = 5000;

/** Run `git show --stat --no-color <commit>` in `cwd`. Throws on non-hex
 * commits, spawn failures, timeouts, and exit-nonzero (unreachable commits —
 * rebased/reset away — included), so the Connection converts the message into
 * an `ok:false` reply. */
export async function runGitShow(commit: string, cwd: string): Promise<GitShowResult> {
	if (!isObjectId(commit)) throw new Error("Invalid commit id");
	return new Promise((resolve, reject) => {
		const child = execFile(
			"git",
			["show", "--stat", "--no-color", commit],
			{ cwd, timeout: GIT_SPAWN_TIMEOUT_MS, maxBuffer: MAX_GIT_SHOW_BYTES * 2, windowsHide: true },
			(err, stdout) => {
				if (err) {
					reject(err instanceof Error ? err : new Error(String(err)));
					return;
				}
				const buf = Buffer.from(stdout, "utf8");
				resolve({
					output: buf.subarray(0, MAX_GIT_SHOW_BYTES).toString("utf8"),
					truncated: buf.length > MAX_GIT_SHOW_BYTES,
				});
			},
		);
		// execFile's timeout kills the child; the callback still fires with
		// an error, so no extra bookkeeping is needed.
		void child;
	});
}

/** Run a git command with a bounded lifetime and a byte-capped stdout.
 * Streams (unlike execFile's maxBuffer, which kills with an error), so an
 * oversized diff truncates cleanly instead of failing: once the cap is hit
 * the child is killed and the exit code is no longer meaningful. Other
 * nonzero exits and spawn failures reject, except the codes listed in
 * `allowExitCodes` — `git diff --no-index` exits 1 whenever the paths differ,
 * which is its normal success path. */
export function execGitCapped(
	argv: string[],
	cwd: string,
	cap = MAX_GIT_SHOW_BYTES,
	allowExitCodes: readonly number[] = [0],
	timeoutMs = GIT_SPAWN_TIMEOUT_MS,
): Promise<{ output: string; truncated: boolean }> {
	return execGitBufferCapped(argv, cwd, cap, allowExitCodes, timeoutMs).then(({ output, truncated }) => ({
		output: output.toString("utf8"),
		truncated,
	}));
}

/** The byte-valued sibling of `execGitCapped`, used when a image payload must
 * stay binary until base64 encoding (decoding stdout as UTF-8 would corrupt
 * it). It keeps the same bounded streaming and timeout rules. */
export function execGitBufferCapped(
	argv: string[],
	cwd: string,
	cap = MAX_GIT_SHOW_BYTES,
	allowExitCodes: readonly number[] = [0],
	/** Per-call lifetime: a read streams one directive, while a write (the hard
	 *  reset) rewrites every file that differs, and a slow disk is not a hang. */
	timeoutMs = GIT_SPAWN_TIMEOUT_MS,
): Promise<{ output: Buffer; truncated: boolean }> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", argv, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		const chunks: Buffer[] = [];
		let total = 0;
		let truncated = false;
		let failure: Error | null = null;
		let stderrTail = "";
		let exitCode: number | null = 0;
		let settled = false;
		let forceKillTimer: NodeJS.Timeout | undefined;
		// SIGTERM first, then SIGKILL: a child that ignores the graceful signal
		// must not leave the promise (and the RPC) pending forever.
		const killHard = () => {
			child.kill("SIGTERM");
			forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
		};
		const timer = setTimeout(() => {
			failure = new Error("git timed out");
			killHard();
		}, timeoutMs);
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (forceKillTimer) clearTimeout(forceKillTimer);
			fn();
		};
		child.stdout!.on("data", (chunk: Buffer) => {
			if (truncated || total >= cap) {
				if (!truncated) {
					truncated = true;
					killHard();
				}
				return;
			}
			if (total + chunk.length > cap) {
				chunks.push(chunk.subarray(0, cap - total));
				total = cap;
				truncated = true;
				killHard();
				return;
			}
			chunks.push(chunk);
			total += chunk.length;
		});
		child.stderr!.on("data", (chunk: Buffer) => {
			if (stderrTail.length < 2048) stderrTail += chunk.toString("utf8");
		});
		child.on("error", (err) => {
			failure = err;
			killHard();
		});
		child.on("close", (code) => {
			exitCode = code;
			if (failure) {
				finish(() => reject(failure!));
				return;
			}
			const output = Buffer.concat(chunks);
			if (truncated) finish(() => resolve({ output, truncated: true }));
			else if (exitCode === null || !allowExitCodes.includes(exitCode))
				finish(() => reject(new Error(stderrTail.trim() || `git exited ${exitCode}`)));
			else finish(() => resolve({ output, truncated: false }));
		});
	});
}

/** Read HEAD as the repository sees it: the commit it resolves to and the
 * branch it is attached to (null when detached). Null for an unborn HEAD,
 * which is a value rather than a failure. Two bounded spawns, so the pair is
 * not an atomic snapshot; only a HEAD that moves between them can disagree. */
export async function readGitHead(directory: string): Promise<GitHead | null> {
	const [resolved, symbolic] = await Promise.all([
		execGitCapped(["rev-parse", "--verify", "--quiet", "HEAD"], directory, MAX_GIT_SHOW_BYTES, [0, 1]),
		execGitCapped(["symbolic-ref", "--short", "--quiet", "HEAD"], directory, MAX_GIT_SHOW_BYTES, [0, 1]),
	]);
	const oid = resolved.output.trim();
	if (!isObjectId(oid)) return null;
	const branch = symbolic.output.trim();
	return { oid, branch: branch === "" ? null : branch };
}

/** Resolve the comparison base for reviewing one commit (ADR 14): the first
 * parent, or the repository's empty-tree oid for a root commit. The empty
 * tree is an internal diff base — it is not a commit and never a picker
 * value; clients only see it as the `baseline` of a commit review. Throws on
 * an invalid directory/commit, an unreachable commit, or a spawn failure. */
export async function resolveGitBase(directory: string, commit: string): Promise<{ baseline: string }> {
	if (!isAbsolute(directory) || directory.includes("\0")) throw new Error("Invalid directory");
	if (!isObjectId(commit)) throw new Error("Invalid commit");
	// `^{commit}` distinguishes an unreachable commit (exit 1) from an existing
	// one; `^` then fails only for a root commit, whose base is the empty tree.
	const resolved = await execGitCapped(
		["rev-parse", "--verify", "--quiet", `${commit}^{commit}`],
		directory,
		MAX_GIT_SHOW_BYTES,
		[0, 1],
	);
	if (resolved.output.trim() === "") throw new Error("Unreachable commit");
	const parent = await execGitCapped(
		["rev-parse", "--verify", "--quiet", `${commit}^`],
		directory,
		MAX_GIT_SHOW_BYTES,
		[0, 1],
	);
	const parentOid = parent.output.trim();
	if (parentOid !== "") return { baseline: parentOid };
	// Empty stdin (stdio "ignore") makes hash-object emit the empty tree oid
	// for this repository's hash algorithm — sha1 or sha256, never hardcoded.
	const empty = await execGitCapped(["hash-object", "-t", "tree", "--stdin"], directory);
	return { baseline: empty.output.trim() };
}
