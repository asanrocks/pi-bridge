// ============================================================================
// Git stamp extension — the runtime seam and its serialized writer.
//
// A Manager bundles this hidden extension once (host/git-stamps.md). The
// factory binds one Session: each pi boundary enqueues an observation on one
// LifecycleScope, in observation order, and a failure cannot wedge the next.
// The host trigger fires the user_bash_end boundary outside extension events.
// `end()` is the terminal lifetime: admission stops synchronously and resolves
// only after every admitted observation settled, so no `git` spawn starts past
// it and no append reaches a runtime being disposed.
// ============================================================================

import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { GIT_STAMP_CUSTOM_TYPE, type GitStampAnchor } from "../../core/git-stamp.ts";
import { createLifecycleScope } from "../lifecycle-scope.ts";
import type { GitStampDeps, GitStampExtensionBundle, GitStampObserveContext, GitStampTrigger } from "./contract.ts";
import { createGitStampObserver } from "./observation.ts";
import { spawnGit } from "./runner.ts";

/**
 * Build the git-stamp extension factory. `deps` is a test seam: inject
 * `runGit` to fake the repository, `timeoutMs` to shorten the budget.
 */
export function createGitStampExtension(deps: Partial<GitStampDeps> = {}): ExtensionFactory {
	return createGitStampExtensionWithTrigger(deps).factory;
}

/**
 * Build the git-stamp extension factory plus the host-side trigger handle
 * (user_bash_end observations) and terminal lifetime. The Manager keeps the
 * bundle; the factory goes to `resourceLoaderOptions.extensionFactories`.
 */
export function createGitStampExtensionWithTrigger(deps: Partial<GitStampDeps> = {}): GitStampExtensionBundle {
	const runGit = deps.runGit ?? spawnGit;
	const timeoutMs = deps.timeoutMs ?? 500;

	// Set by each factory invocation (initial bind and every session rebind).
	let boundEnqueue: ((anchor: GitStampAnchor, ctx: GitStampObserveContext) => Promise<void>) | null = null;
	// The observation scope of the latest bind — `end` closes it, so the
	// owning Manager's disposal drains queued observations instead of
	// leaving them running past the runtime's lifetime.
	let boundScope: ReturnType<typeof createLifecycleScope> | null = null;
	const trigger: GitStampTrigger = {
		observe(anchor, ctx) {
			// Before the first bind there is no session to observe; observe()
			// never rejects (it recovers), the catch is belt-and-braces.
			boundEnqueue?.(anchor, ctx).catch(() => {});
		},
	};

	const factory: ExtensionFactory = (pi) => {
		// Serialized observations through the shared scope: one at a time, in
		// observation order, and one failure never wedges the next (the scope's
		// chain swallows rejections; the observer itself also recovers).
		const observations = createLifecycleScope();
		const observer = createGitStampObserver({
			runGit,
			timeoutMs,
			append: (data) => pi.appendEntry(GIT_STAMP_CUSTOM_TYPE, data),
		});
		boundScope = observations;
		const enqueue = (anchor: GitStampAnchor, ctx: GitStampObserveContext): Promise<void> =>
			observations.run(() => observer.observe(anchor, ctx));
		boundEnqueue = enqueue;

		// Handlers are awaited by pi. For a prompt this places the stamp (when
		// written) before the user message in the session file. A tool-end
		// stamp lands after the assistant tool-call entry and before the
		// tool-result message is persisted. For turn_end the turn's entries are
		// already persisted, so the stamp is the leaf after the turn.
		pi.on("message_start", async (event, ctx) => {
			if (event.message.role !== "user") return;
			await enqueue("prompt", ctx);
		});
		pi.on("tool_execution_end", async (_event, ctx) => {
			await enqueue("tool_end", ctx);
		});
		pi.on("turn_end", async (_event, ctx) => {
			await enqueue("turn_end", ctx);
		});
	};

	return {
		factory,
		trigger,
		end: () => boundScope?.close() ?? Promise.resolve(),
	};
}
