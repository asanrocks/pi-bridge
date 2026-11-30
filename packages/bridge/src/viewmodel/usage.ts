// ============================================================================
// usage — context accounting along the leaf path.
//
// Each assistant entry's usage measures the context the model saw at that
// generation (fed context: input + cacheRead + cacheWrite — cumulative by
// construction, no summation needed). The reading is per turn, on the turn that
// STARTS at block 0 of its entry, and the delta compares consecutive readings
// only while the model is the same: a switch changes the context window, so it
// resets the delta chain but not the absolute percentage.
// ============================================================================

import type { MessageEntry, Usage } from "../core/document/contract.ts";
import type { ModelInfo } from "../core/protocol/contract.ts";

/** One turn's context reading: the percentage of the model's window in use, and
 * the change since the previous reading when it is worth showing. */
export interface ContextReading {
	readonly percent: number;
	/** Omitted when the change is below the display threshold (see `reading`). */
	readonly delta?: number;
}

export interface UsageTracker {
	/** The reading for the turn this entry starts, or null when the entry carries
	 * no trustworthy usage. Calling this advances the delta chain. */
	reading(entry: MessageEntry): ContextReading | null;
}

/** Usage valid for context accounting. Mirrors pi's compaction skip rule
 *  (compaction.ts): aborted/error stops and all-zero usage are untrustworthy. */
function validUsage(e: MessageEntry): Usage | null {
	if (e.stopReason === "aborted" || e.stopReason === "error") return null;
	const u = e.usage;
	if (!u) return null;
	if (u.input === 0 && u.output === 0 && u.cacheRead === 0 && u.cacheWrite === 0) return null;
	return u;
}

export function createUsageTracker(models: readonly ModelInfo[]): UsageTracker {
	const contextWindowOf = (provider: string | undefined, model: string | undefined): number | undefined => {
		if (!model) return undefined;
		const m = models.find((x) => x.id === model && (provider ? x.provider === provider : true));
		return m?.contextWindow && m.contextWindow > 0 ? m.contextWindow : undefined;
	};

	/** The last valid reading (percent + the model it was taken under). A model
	 * switch invalidates the delta comparison (different contextWindow) but not
	 * the absolute percent chain: the new model's turns still get their own
	 * percent, the first one just carries no delta. */
	let prev: { percent: number; model: string } | null = null;

	return {
		reading(entry) {
			const usage = validUsage(entry);
			const window = usage ? contextWindowOf(entry.provider, entry.model) : undefined;
			if (!usage || !window) {
				// Unknown window / invalid usage breaks the delta chain.
				prev = null;
				return null;
			}
			const percent = ((usage.input + usage.cacheRead + usage.cacheWrite) / window) * 100;
			const sameModel = prev !== null && entry.model !== undefined && prev.model === entry.model;
			const delta = percent - (sameModel && prev ? prev.percent : percent);
			prev = { percent, model: entry.model ?? "" };
			// Display threshold: |delta| < 1pp is noise; a negative delta
			// (compaction drop) always renders — it marks the boundary.
			return delta <= -0.5 || delta >= 0.95 ? { percent, delta } : { percent };
		},
	};
}
