// ============================================================================
// ViewModel — the public entry for the pure Document → display projection.
//
// Types are in contract.ts (type-only); implementation modules are private and
// reachable only through this file, enforced by
// scripts/check-bridge-boundaries.mjs. Browser-safe: no DOM, store, transport,
// persistence, or Node imports.
// ============================================================================

export { sessionAccounting } from "./accounting.ts";
export { applyPatchInput, extractApplyPatchPaths, parseApplyPatch } from "./apply-patch.ts";
export type * from "./contract.ts";
export { leafPathKey, leafStreamingKey, leafTextKey, viewModelCacheKey } from "./identity.ts";
export { findNextModel, inheritModelForPath, inheritThinkingLevelForPath, isModelSelected } from "./models.ts";
export {
	assignGroupGitChanges,
	latestReplyTurnKey,
	liveActivityPhase,
	newestLeafInSubtree,
	nextFocusedTurnKey,
	segmentBlocks,
	turnKeyOf,
} from "./navigation.ts";
export { displayAgentPath, displayPath } from "./paths.ts";

export { computeViewModel } from "./projection.ts";
export { parseProviderError } from "./provider-error.ts";
export { actionPulls, resultPullPaths } from "./pulls.ts";
export { beautifyShellCommand, scanShellPieces } from "./shell-command.ts";
export { kindForTool, kindHue, makeActionHeader, makeActionSummary } from "./summary.ts";
export {
	collapseSuperseded,
	computeActiveUserPath,
	computeHistoryTree,
	computeLaneLayout,
	resolveLabels,
} from "./tree.ts";
export { createViewModelProjection } from "./viewModelProjection.ts";
