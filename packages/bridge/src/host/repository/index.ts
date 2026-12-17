// ============================================================================
// Repository reads — the component's public entry point.
//
// Outside code imports this module (or `contract.ts` for types) and nothing
// else under `src/host/repository/`. A caller hands an absolute (or
// `~`-rooted) path and a wire state; the component validates both, bounds
// every spawn, and returns wire values. Missing content is a value (`absent`);
// an unusable state or a failed spawn is an error. The boundary check
// enforces the door.
// ============================================================================

export { MAX_DIFF_FILES, MAX_READ_FILE_BYTES, MAX_READ_IMAGE_BYTES, MAX_UNTRACKED_FILES } from "./caps.ts";
export { listFiles } from "./completion.ts";
export { runGitDiff } from "./diff.ts";
export { readGitHead, resolveGitBase, runGitShow } from "./git.ts";
export { runGitHistory, runGitRefs } from "./history.ts";
export { runGitReset, runGitResetPreview } from "./reset.ts";
export { listDirectory, readFileAtSnapshot } from "./snapshot.ts";
