// ============================================================================
// Git stamps — the component's public entry point.
//
// Outside code imports this module (or `contract.ts` for types) and nothing
// else under `src/host/git-stamps/`. It owns the repository-identity
// observation seam: the bundled extension factory, the serialized observation
// queue, the bounded git runner, stamp creation, and the terminal drain the
// Manager awaits before disposing its runtime. The boundary check enforces
// the door.
// ============================================================================

export type {
	GitRunner,
	GitRunOptions,
	GitRunResult,
	GitStampDeps,
	GitStampExtensionBundle,
	GitStampObserveContext,
	GitStampTrigger,
} from "./contract.ts";
export { createGitStampExtension, createGitStampExtensionWithTrigger } from "./extension.ts";
export { spawnGit } from "./runner.ts";
