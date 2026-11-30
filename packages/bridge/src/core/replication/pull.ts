// ============================================================================
// Lazy demand — pure batching step for the pull queue (core/sync.md).
//
// Rendered views declare what they need; this step dedupes the declaration
// against the replica (fields already filled) and the pulls in flight. It
// issues nothing: the browser Session component owns the request and the
// retry cadence.
// ============================================================================

import type { PullRequestItem } from "../protocol/contract.ts";

/** What the batching step reads from the replica: whether a declared path is
 * still unfilled. A caller holding the replica's reading surface can plan its
 * pull without naming the mirror that applies the transport's frames. */
export interface PullDemand {
	needsPull(items: PullRequestItem[]): PullRequestItem[];
}

/**
 * Filter a raw pending list down to the items worth pulling: dedupe by
 * fieldPath, drop fields already populated in the replica (`needsPull`),
 * drop fields with an in-flight pull (`loadingPaths`).
 */
export function planPull(
	pending: PullRequestItem[],
	replica: PullDemand,
	loadingPaths: ReadonlySet<string>,
): PullRequestItem[] {
	const seen = new Set<string>();
	const deduped: PullRequestItem[] = [];
	for (const w of pending) {
		if (seen.has(w.fieldPath)) continue;
		seen.add(w.fieldPath);
		deduped.push(w);
	}
	return replica.needsPull(deduped).filter((w) => !loadingPaths.has(w.fieldPath));
}
