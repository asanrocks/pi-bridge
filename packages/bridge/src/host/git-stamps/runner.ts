// ============================================================================
// Git runner — the bounded process seam under one stamp observation.
//
// `spawnGit` runs one plumbing command in the Manager cwd with a hard budget:
// timeout and abort resolve as killed before the child's SIGTERM/SIGKILL
// cleanup runs, so the caller distinguishes a spent budget from exit code 1
// (unborn HEAD or detached HEAD, both meaningful). This is the only module in
// the component that reaches `node:child_process`; the writer receives the
// runner as a value.
// ============================================================================

import { spawn } from "node:child_process";
import type { GitRunOptions, GitRunResult } from "./contract.ts";

/**
 * Spawn `git <args>` with a bounded lifetime. Exit code 1 is meaningful for
 * the plumbing commands used here (unborn HEAD / detached HEAD); spawn
 * failures and kills resolve with `code: null` so the caller can tell them
 * apart from exit 1.
 */
export function spawnGit(args: string[], options: GitRunOptions): Promise<GitRunResult> {
	return new Promise((resolve) => {
		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn("git", args, {
				cwd: options.cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch {
			resolve({ code: null, stdout: "", killed: false });
			return;
		}

		let stdout = "";
		let settled = false;
		let killTimer: NodeJS.Timeout | undefined;
		let forceKillTimer: NodeJS.Timeout | undefined;
		const clearKillState = () => {
			if (killTimer) clearTimeout(killTimer);
			if (forceKillTimer) clearTimeout(forceKillTimer);
			killTimer = undefined;
			forceKillTimer = undefined;
			options.signal?.removeEventListener("abort", kill);
		};
		const finish = (code: number | null, killed = false) => {
			if (settled) return;
			settled = true;
			clearKillState();
			resolve({ code, stdout, killed });
		};
		const kill = () => {
			if (settled) return;
			settled = true;
			if (killTimer) clearTimeout(killTimer);
			killTimer = undefined;
			options.signal?.removeEventListener("abort", kill);
			// Resolve first — the budget is spent; the kills are just cleanup.
			resolve({ code: null, stdout, killed: true });
			proc.kill("SIGTERM");
			// Bounded cleanup even if git ignores SIGTERM. The normal close event
			// clears this timer when the child exits after SIGTERM.
			forceKillTimer = setTimeout(() => {
				forceKillTimer = undefined;
				proc.kill("SIGKILL");
			}, 1000);
		};

		proc.on("error", () => finish(null)); // e.g. missing git binary
		proc.stdout?.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		proc.on("close", (code) => {
			if (settled) clearKillState();
			else finish(code);
		});
		if (options.signal) {
			if (options.signal.aborted) kill();
			else options.signal.addEventListener("abort", kill, { once: true });
		}
		if (!settled && options.timeoutMs > 0) killTimer = setTimeout(kill, options.timeoutMs);
	});
}
