// ============================================================================
// Context usage — pi's reading, as the Document's readout.
//
// pi reports `tokens: null` after a compaction: the last trusted assistant usage
// predates the boundary, and pi will not present a pre-boundary measurement as
// the current context. The projection still has a size, and it is exactly what
// the summary produced (pi's own `estimatedTokensAfter` for the run), so the
// readout shows that projection estimate — the same estimate pi computes for the
// percent in every other case — marked `estimated` rather than a question mark
// until the next response. The next settled assistant replaces it with measured
// usage and clears the marker.
// ============================================================================

import type { AgentSession, ContextUsage as PiContextUsage } from "@earendil-works/pi-coding-agent";
import { estimateProjectedContextTokens } from "@earendil-works/pi-coding-agent";
import type { ContextUsage } from "../../core/index.ts";

export function toBridgeContextUsage(pi: PiContextUsage | undefined, session: AgentSession): ContextUsage | null {
	if (!pi) return null;
	if (pi.tokens !== null) {
		return { tokens: pi.tokens, contextWindow: pi.contextWindow, percent: pi.percent, estimated: false };
	}
	const tokens = estimateProjectedContextTokens(
		session.sessionManager.buildSessionProjection(),
		session.sessionManager.getBranch(),
	).tokens;
	return { tokens, contextWindow: pi.contextWindow, percent: (tokens / pi.contextWindow) * 100, estimated: true };
}

/** The session's context usage, or null when there is no model window to measure against. */
export function contextUsageOf(session: AgentSession): ContextUsage | null {
	return toBridgeContextUsage(session.getContextUsage(), session);
}
