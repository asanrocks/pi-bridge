// ============================================================================
// Host persistence handlers (ADR 17) — serve the conversation contracts from
// a Manager's canonical Document.
//
// Helpers over one canonical entry. The incremental fingerprint/index view
// lives in persistence-publisher.ts; this module only resolves a payload slot
// from the canonical entry, so there is no lazy-stripping at this boundary.
// ============================================================================

import type { Document, Entry, PayloadKey, PayloadResult, SessionMetadata, SessionRef } from "../core/index.ts";
import { payloadAt, payloadKeysOf } from "../core/index.ts";

/**
 * Resolve one payload slot. The canonical entry always holds real values, so a
 * key present in the entry's layout is `available`; a key the layout no longer
 * contains is `removed`. The revision is the pending placeholder (0) until the
 * persistence client owns revisions.
 */
export function resolvePayload(entry: Entry, key?: PayloadKey): PayloadResult {
	const keys = payloadKeysOf(entry);
	const resolved = key ?? (keys.length === 1 ? keys[0] : key);
	if (resolved === undefined) return { state: "removed" };
	if (!keys.includes(resolved)) return { state: "removed" };
	const value = payloadAt(entry, resolved);
	if (value === undefined) return { state: "removed" };
	return { state: "available", revision: 0, value };
}

/** The session's mutable current values (ADR 17). Cached copies are hints; this
 * is the host's authoritative projection of the canonical Document. */
export function sessionMetadataOf(ref: SessionRef, document: Document): SessionMetadata {
	const status = document.status;
	return {
		ref,
		leafId: status.leafId,
		name: status.name,
		model: status.model,
		thinkingLevel: status.thinkingLevel,
		isStreaming: status.isStreaming,
		isCompacting: status.isCompacting,
		stats: status.stats,
		contextUsage: status.contextUsage,
		pendingSteer: status.pendingSteer,
		recoverableTurn: status.recoverableTurn ?? null,
		...(status.inFlightTools !== undefined ? { inFlightTools: status.inFlightTools } : {}),
		freshness: "current",
	};
}
