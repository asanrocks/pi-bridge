// ============================================================================
// Git stamps — the component's public value types.
//
// The Session runtime names only this seam: the hidden extension factory it
// bundles, the host trigger it fires at a persisted user-bash boundary, and
// the terminal lifetime it drains before the pi runtime goes. The runner types
// are the injected repository seam, so a test fakes `git` without a process.
// Constructing the process seam itself is the component's (`runner.ts`), and a
// consumer of these types does not load it.
//
// This file is type-only by contract (the boundary check enforces it).
// ============================================================================

import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/** One bounded `git` invocation's environment. */
export interface GitRunOptions {
	cwd: string;
	timeoutMs: number;
	signal?: AbortSignal;
}

/** One bounded `git` invocation's outcome. */
export interface GitRunResult {
	/** Exit code; null when the process could not be spawned or was killed. */
	code: number | null;
	stdout: string;
	/** True when killed by timeout or abort. Always a failed observation. */
	killed: boolean;
}

/** The injected repository seam: one plumbing command, bounded. */
export type GitRunner = (args: string[], options: GitRunOptions) => Promise<GitRunResult>;

/** The context slice an observation needs. Structurally satisfied by pi's
 * ExtensionContext, and by the host Manager for user-bash triggers. */
export interface GitStampObserveContext {
	cwd: string;
	sessionManager: { getBranch(): unknown[] };
	signal?: AbortSignal;
}

/** Host-side handle for queueing observations outside extension events
 * (host/git-stamps.md: the user_bash_end boundary is observed by the host,
 * which sees the persisted `bashExecution` entry via `entry_appended`). */
export interface GitStampTrigger {
	/** Queue an observation into the extension's serialized stream.
	 * Fire-and-forget: the stamp lands when the queued git queries finish,
	 * normally parented to the current leaf (the bash entry). */
	observe(anchor: "user_bash_end", ctx: GitStampObserveContext): void;
}

/** The whole runtime seam: the extension factory to bundle, the host trigger,
 * and the terminal lifetime. The trigger targets whichever session the
 * factory last bound to — each bind (initial and every rebind) creates a new
 * serialized queue, and the trigger is repointed at it. `end` closes that
 * queue's scope: admission stops synchronously and the caller resolves only
 * after every queued observation settled — so no observation outlives the
 * Manager that owns the bundle. */
export interface GitStampExtensionBundle {
	factory: ExtensionFactory;
	trigger: GitStampTrigger;
	/** Terminal: close the bound session's observation scope and drain it.
	 * No-op when the factory never bound (stamps disabled). */
	end(): Promise<void>;
}

/** The writer's injectable seams. */
export interface GitStampDeps {
	/** Git runner. Default: spawn `git` directly (node-only). */
	runGit: GitRunner;
	/** Per-command budget in ms. Default: 500. */
	timeoutMs: number;
}
