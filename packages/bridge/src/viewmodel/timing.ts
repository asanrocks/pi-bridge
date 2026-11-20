// ============================================================================
// timing — the two wall-clock estimates the ViewModel carries.
//
// pi records per-message and per-tool durations but no turn total, so a turn's
// span and a user send's deliberation interval are derived from entry seals
// here. Both are estimates by construction: an unsealed entry means the window
// is still open, and the caller omits the field rather than reporting a
// half-known number.
// ============================================================================

import type { Entry, MessageEntry, ToolResultEntry } from "../core/document/contract.ts";

/** One assistant content block inside a turn: the entry and the block's index
 * within it. The timing walk needs content blocks only — mail carries no tool
 * call and is not a generation boundary. */
export interface ContentRef {
	readonly entry: MessageEntry;
	readonly blockIndex: number;
}

/** Wall-clock ms between two ISO timestamps (end − start). NaN when either is
 * empty or invalid; callers gate on that to omit the field. */
export function diffMs(endIso: string, startIso: string): number {
	if (!endIso || !startIso) return Number.NaN;
	const end = new Date(endIso).getTime();
	const start = new Date(startIso).getTime();
	if (Number.isNaN(end) || Number.isNaN(start)) return Number.NaN;
	return end - start;
}

/** Index of the first element >= `x` in a sorted-ascending array (lower_bound).
 * ISO strings in the fixed toISOString form sort lexicographically =
 * chronologically, so this is the wall-clock ordering: the most recent
 * assistant seal strictly before a user send is `arr[i - 1]`. */
export function lowerBound(arr: string[], x: string): number {
	let lo = 0;
	let hi = arr.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (arr[mid]! < x) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Sorted ascending seals of assistant messages across ALL branches (not just
 * the leaf path). A user turn's "thought for" anchors on the most recent
 * assistant completion in wall-clock, so re-editing history message A into A0 (a
 * fork whose leaf-path predecessor is absent) still anchors on the old branch's
 * leaf assistant rather than on nothing. */
export function assistantSeals(entries: Record<string, Entry>): string[] {
	const seals: string[] = [];
	for (const id in entries) {
		const e = entries[id];
		if (e.kind === "message" && e.role === "assistant" && e.timestamp) seals.push(e.timestamp);
	}
	seals.sort();
	return seals;
}

/** Estimated time in tool execution across a sealed assistant turn.
 *
 * Computed as total − Σ(assistant-generation windows), so parallel tools are
 * handled correctly: each batch's tool window is the wall-clock span from the
 * calling entry's seal to the LAST parallel result's seal (the max), not a
 * per-tool sum. The generation windows telescope into the total minus the
 * inter-batch gaps, which are exactly the tool-execution spans.
 *
 * `trigger_1 = turnStartedAt` (the user send); `trigger_{k>1} = max toolResult
 * seal of batch k-1`. `gen_k = asst_k_seal − trigger_k`. A provisional entry
 * (no seal) aborts the walk and returns undefined — the turn is still
 * streaming, so the split cannot resolve. */
export function computeToolMs(
	blocks: readonly ContentRef[],
	toolResultMap: Map<string, ToolResultEntry>,
	turnStartedAt: string,
	endTs: string,
): number | undefined {
	if (!endTs) return undefined;
	const total = diffMs(endTs, turnStartedAt);
	if (Number.isNaN(total)) return undefined;

	// Group blocks by entry (consecutive refs share an entry) and walk the
	// generation/tool chain: each entry's generation runs from the previous
	// chain point to its seal; the next chain point is the latest parallel
	// tool-result seal of that entry's tool calls in this turn.
	let triggerTs = turnStartedAt;
	let totalGen = 0;
	let i = 0;
	while (i < blocks.length) {
		const entry = blocks[i]!.entry;
		if (!entry.timestamp) return undefined; // provisional — the split cannot resolve
		let j = i;
		let maxTool = "";
		while (j < blocks.length && blocks[j]!.entry === entry) {
			const block = entry.content[blocks[j]!.blockIndex];
			if (block?.type === "toolCall") {
				const tr = toolResultMap.get(block.id);
				if (tr?.timestamp && tr.timestamp > maxTool) maxTool = tr.timestamp;
			}
			j++;
		}
		const gen = diffMs(entry.timestamp, triggerTs);
		if (!Number.isNaN(gen) && gen > 0) totalGen += gen;
		// Next batch's trigger = the latest parallel result in THIS batch. No
		// tools → generation chains directly to the next entry's seal.
		triggerTs = maxTool || entry.timestamp;
		i = j;
	}
	const toolMs = total - totalGen;
	return toolMs >= 0 ? toolMs : undefined;
}
