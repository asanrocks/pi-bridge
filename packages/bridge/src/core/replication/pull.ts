// ============================================================================
// Lazy demand — pure batching step for the pull queue (core/sync.md).
//
// Rendered views declare what they need; this step dedupes the declaration
// against the replica (fields already filled) and the pulls in flight. It
// issues nothing: the browser Session component owns the request and the
// retry cadence.
// ============================================================================

import type { PullRequestItem } from "../protocol/contract.ts";
import type { DocumentMirror } from "./mirror.ts";

/**
 * Filter a raw pending list down to the items worth pulling: dedupe by
 * fieldPath, drop fields already populated in the mirror (`needsPull`),
 * drop fields with an in-flight pull (`loadingPaths`).
 */
export function planPull(
	pending: PullRequestItem[],
	mirror: DocumentMirror,
	loadingPaths: ReadonlySet<string>,
): PullRequestItem[] {
	const seen = new Set<string>();
	const deduped: PullRequestItem[] = [];
	for (const w of pending) {
		if (seen.has(w.fieldPath)) continue;
		seen.add(w.fieldPath);
		deduped.push(w);
	}
	return mirror.needsPull(deduped).filter((w) => !loadingPaths.has(w.fieldPath));
}
