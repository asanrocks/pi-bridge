// ============================================================================
// Git stamp observation — one repository sample turned into one stamp.
//
// The observer samples HEAD's commit, branch, and subject; compares the
// identity with the last valid stamp on the active Session path; and appends a
// v2 stamp only when that `{commit, branch}` key is new (host/git-stamps.md
// §Observation Boundaries). The sample is bounded and asynchronous, a failed
// identity query writes nothing, and a subject failure never invalidates a
// resolved identity. Ordering and the terminal drain belong to the extension
// seam.
// ============================================================================

import {
	type GitIdentity,
	type GitStampAnchor,
	type GitStampDataV2,
	parseCommitSubject,
	parseGitIdentity,
	parseGitStampEntry,
	sameGitIdentity,
} from "../../core/git-stamp.ts";
import type { GitRunner, GitRunOptions, GitStampObserveContext } from "./contract.ts";

/** The writer's seams: the injected runner and budget, and the extension's
 * append door. */
export interface GitStampObserverOptions {
	runGit: GitRunner;
	timeoutMs: number;
	append(data: GitStampDataV2): void;
}

/** One observation step. It never throws: a failure writes nothing and leaves
 * the caller's serialized queue usable. */
export interface GitStampObserver {
	observe(anchor: GitStampAnchor, ctx: GitStampObserveContext): Promise<void>;
}

/** Build the stateless writer step; the caller supplies the serialized queue. */
export function createGitStampObserver(options: GitStampObserverOptions): GitStampObserver {
	const { runGit, timeoutMs, append } = options;
	return {
		async observe(anchor, ctx) {
			try {
				// Baseline first: the last valid stamp on the active path.
				const baseline = baselineIdentity(ctx);
				const observed = await queryIdentity(runGit, timeoutMs, ctx);
				if (observed === null) return; // observation failure — write nothing
				if (baseline && sameGitIdentity(baseline, observed.identity)) return;
				append({
					v: 2,
					anchor,
					commit: observed.identity.commit,
					branch: observed.identity.branch,
					commitSubject: observed.commitSubject,
				});
			} catch {
				// Observation failure — write nothing, never poison the queue.
			}
		},
	};
}

/** The last valid stamp on the active Session path, leaf to root. No
 * process-local baseline: resume, branch navigation, and forked paths use the
 * same rule. */
function baselineIdentity(ctx: GitStampObserveContext): GitIdentity | null {
	const path = ctx.sessionManager.getBranch();
	for (let i = path.length - 1; i >= 0; i--) {
		// Path items are pi session entries; core keeps the parser's accepted
		// entry shape private, so this cast names the structural value it reads.
		const stamp = parseGitStampEntry(path[i] as Parameters<typeof parseGitStampEntry>[0]);
		if (stamp) return { commit: stamp.commit, branch: stamp.branch };
	}
	return null;
}

/** Run the three plumbing queries together. Exit code 1 is meaningful for
 * rev-parse (unborn HEAD) and symbolic-ref (detached HEAD); kills, spawn
 * failures, and other codes are observation failures. The subject is
 * best-effort and only read when HEAD resolves. */
async function queryIdentity(
	runGit: GitRunner,
	timeoutMs: number,
	ctx: GitStampObserveContext,
): Promise<{ identity: GitIdentity; commitSubject: string | null } | null> {
	const options: GitRunOptions = { cwd: ctx.cwd, timeoutMs };
	if (ctx.signal) options.signal = ctx.signal;
	const [head, symref, subject] = await Promise.all([
		runGit(["rev-parse", "--verify", "--quiet", "HEAD"], options),
		runGit(["symbolic-ref", "--short", "--quiet", "HEAD"], options),
		runGit(["log", "-1", "--format=%s", "--no-decorate", "HEAD"], options),
	]);
	if (head.killed || symref.killed) return null;
	if (head.code !== 0 && head.code !== 1) return null;
	if (symref.code !== 0 && symref.code !== 1) return null;
	const identity = parseGitIdentity(
		head.code === 1 ? null : removeOneLineEnding(head.stdout),
		symref.code === 1 ? null : removeOneLineEnding(symref.stdout),
	);
	if (identity === null) return null;
	const commitSubject =
		identity.commit !== null && subject.code === 0 && !subject.killed
			? parseCommitSubject(removeOneLineEnding(subject.stdout))
			: null;
	return { identity, commitSubject };
}

/** Strip exactly one command line ending; extra output must fail validation. */
function removeOneLineEnding(raw: string): string {
	if (!raw.endsWith("\n")) return raw;
	const withoutLf = raw.slice(0, -1);
	return withoutLf.endsWith("\r") ? withoutLf.slice(0, -1) : withoutLf;
}
