// ============================================================================
// pulls — the action → lazy-field mapping components declare while rendering.
// ============================================================================

import { entryPath } from "../core/document/index.ts";
import type { PullRequestItem } from "../core/protocol/contract.ts";
import type { ActionVM } from "./contract.ts";

/**
 * Pending pulls for one rendered action (core/sync.md: components declare pending
 * pulls during render). A visible think action always needs `thinking` (the
 * inline one-line rendering needs it even collapsed); a visible tool action
 * always needs `arguments` (the summary needs it); an expanded tool action
 * additionally needs its linked result content/details.
 */
export function actionPulls(action: ActionVM, expanded: boolean): PullRequestItem[] {
	if (action.blockType === "agent") return [];
	if (action.blockType === "thinking") {
		if (action.redacted) return [];
		return [
			{
				entryId: action.entryId,
				fieldPath: entryPath(action.entryId, "content", action.blockIndex, "thinking"),
			},
		];
	}
	const pending: PullRequestItem[] = [
		{
			entryId: action.entryId,
			fieldPath: entryPath(action.entryId, "content", action.blockIndex, "arguments"),
		},
	];
	if (expanded && action.result) {
		pending.push(...resultPullPaths(action.result.entryId));
	}
	return pending;
}

/** Tool result lazy field paths. */
export function resultPullPaths(resultId: string): PullRequestItem[] {
	return [
		{ entryId: resultId, fieldPath: entryPath(resultId, "content") },
		{ entryId: resultId, fieldPath: entryPath(resultId, "details") },
	];
}
