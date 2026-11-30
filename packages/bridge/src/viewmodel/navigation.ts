// ============================================================================
// navigation — turn identity, focus, and renderer grouping over a ViewModel.
//
// Pure helpers shared by the renderer, the reconnect re-pull, and keyboard
// navigation. The ViewModel owns no group entity; grouping stays renderer-side.
// ============================================================================

import type { Entry } from "../core/document/contract.ts";
import type {
	ActionVM,
	ActivityPhase,
	AssistantBlockVM,
	GroupGitChanges,
	InlineGitStamp,
	TurnSegment,
	TurnVM,
	ViewModel,
} from "./contract.ts";

// ============================================================================
// Turn key — unique identity of a turn for focus/navigation/React keys.
// Assistant turns use turnKey (entryId — or entryId:b<index> if a turn ever
// starts mid-entry); user/system turns are one-per-entry, so their entryId
// is the key.
// ============================================================================

export function turnKeyOf(t: TurnVM): string {
	return t.kind === "assistant" ? t.turnKey : t.entryId;
}

// ============================================================================
// Latest reply — the shared target of every "go to the end" gesture (the
// jump button's new-content click and the G key). The latest assistant turn
// container, tool-only turns included (tool results are part of what the
// reader came back to read); falls back to the last user/assistant turn when
// the path has no assistant turn yet (e.g. right after a send).
// ============================================================================

export function latestReplyTurnKey(turns: TurnVM[]): string | null {
	let fallback: TurnVM | null = null;
	for (const t of turns) {
		if (t.kind === "user" || t.kind === "assistant") fallback = t;
	}
	for (let i = turns.length - 1; i >= 0; i--) {
		if (turns[i].kind === "assistant") return turnKeyOf(turns[i]);
	}
	return fallback === null ? null : turnKeyOf(fallback);
}

// ============================================================================
// Newest-leaf walk — for variant pager navigation targets
// ============================================================================

/**
 * Given a user message entry id, find the newest leaf in its subtree.
 * DFS max-timestamp (string localeCompare), max-id tiebreak.
 */
export function newestLeafInSubtree(entryId: string, entries: Record<string, Entry>): string {
	const subtree = new Set<string>();
	const queue = [entryId];

	// BFS to collect all entries in the subtree
	while (queue.length > 0) {
		const id = queue.shift()!;
		if (subtree.has(id)) continue;
		subtree.add(id);

		for (const e of Object.values(entries)) {
			if (e.parentId === id && !subtree.has(e.id)) {
				queue.push(e.id);
			}
		}
	}

	// Find the leaf with the newest timestamp
	let newest: { id: string; timestamp: string } = { id: entryId, timestamp: "" };
	for (const id of subtree) {
		const e = entries[id];
		if (!e) continue;
		const ts = e.timestamp ?? "";
		if (ts > newest.timestamp || (ts === newest.timestamp && id > newest.id)) {
			newest = { id, timestamp: ts };
		}
	}

	return newest.id;
}

// ============================================================================
// Keyboard turn navigation — pure index math over the turn list.
// Kept here (not in the keybinding layer) because the turn-key identity
// contract lives in viewmodel: keying navigation on entryId instead of
// turnKey broke once already (turn-merged turns share identity rules).
// ============================================================================

/** Next focused turn key for j/k-style action navigation.
 * `turns` is the full VM turn list (non-content turns are filtered here);
 * `fallbackIndex` is lazy (a callback) because the caller's fallback computes
 * DOM positions — only paid when the focused turn is stale or missing.
 * Clamps at both ends; returns null only for an empty list. */
export function nextFocusedTurnKey(
	turns: TurnVM[],
	focusedTurnId: string | null,
	direction: "prev" | "next",
	fallbackIndex: () => number,
): string | null {
	const nav = turns.filter((t) => t.kind === "user" || t.kind === "assistant");
	if (nav.length === 0) return null;
	let idx = nav.findIndex((t) => turnKeyOf(t) === focusedTurnId);
	if (idx === -1) idx = fallbackIndex();
	idx = direction === "next" ? idx + 1 : idx - 1;
	idx = Math.max(0, Math.min(nav.length - 1, idx));
	return turnKeyOf(nav[idx]);
}

// ============================================================================
// Live activity phase — what the streaming turn is currently doing.
// Drives the notification/summary surface (web client maps it to an icon).
// Pure projection over the ViewModel, not the Document: it reads only the
// last turn's blocks.
// ============================================================================

/** Phase of the currently-streaming turn: the latest block that carries a
 * live signal. Walks the last assistant turn's blocks backwards — the latest
 * block is the current phase — skipping finished tools (result attached) and
 * redacted thinking (no live signal). Falls back to "text" when the last
 * turn isn't an assistant turn or every block is done/redacted. */
export function liveActivityPhase(vm: ViewModel): ActivityPhase {
	const lastTurn = vm.turns[vm.turns.length - 1];
	if (!lastTurn || lastTurn.kind !== "assistant") return "text";
	for (let i = lastTurn.blocks.length - 1; i >= 0; i--) {
		const block = lastTurn.blocks[i];
		if (block.blockType === "tool") {
			if (block.status !== "done" && block.status !== "error") return "tool";
		} else if (block.blockType === "thinking") {
			if (!block.redacted) return "thinking";
		} else {
			return "text";
		}
	}
	return "text"; // all blocks done/redacted — no live signal
}

// ============================================================================
// Renderer-side grouping helper — consecutive-action group detection.
//
// Grouping is renderer-owned (web/architecture.md): the ViewModel has no group entity.
// This pure helper is shared by the renderer (action-group sections) and the
// reconnect re-pull (resolving expanded group keys back to actions), so
// both derive identical group keys.
// ============================================================================

/**
 * Return the previous array when the new one only repeats it element-by-element.
 *
 * Grouping outputs are prefix-stable: a group only ever gains actions at its
 * end, git stamps only attach after the action they follow, and the projection
 * reuses unchanged block references. So an element-wise identical list is the
 * same list — and keeping its identity is what lets the memoized group view
 * skip a re-render on every streaming delta. Rebuilding these arrays per delta
 * re-renders every group in the transcript instead.
 */
function reuseShallow<T>(next: T[], prev: T[] | undefined): T[] {
	if (prev === undefined || prev.length !== next.length) return next;
	for (let i = 0; i < next.length; i++) {
		if (prev[i] !== next[i]) return next;
	}
	return prev;
}

/**
 * Split an AssistantTurn's flat block list into text blocks and maximal
 * groups of consecutive actions. The group key is the first action's
 * `${entryId}:${blockIndex}` — stable under seal (block indices are
 * append-only; entry-id renames go through migrateExpandKeys).
 *
 * `prev` is the previous result for the same turn (the caller's render
 * cache): unchanged segments and groups are returned by identity, so only the
 * groups a delta actually touched get new references.
 */
export function segmentBlocks(blocks: AssistantBlockVM[], prev?: TurnSegment[]): TurnSegment[] {
	const segments: TurnSegment[] = [];
	let i = 0;
	while (i < blocks.length) {
		const block = blocks[i];
		const before = prev?.[segments.length];
		if (block.blockType === "text") {
			segments.push(before?.kind === "text" && before.block === block ? before : { kind: "text", block });
			i++;
			continue;
		}
		const start = i;
		while (i < blocks.length && blocks[i].blockType !== "text") i++;
		const actions = blocks.slice(start, i) as ActionVM[];
		const key = `${actions[0].entryId}:${actions[0].blockIndex}`;
		if (before?.kind === "group" && before.key === key) {
			const reused = reuseShallow(actions, before.actions);
			segments.push(reused === before.actions ? before : { kind: "group", key, actions: reused });
		} else {
			segments.push({ kind: "group", key, actions });
		}
	}
	return segments;
}

/** Mid-turn inline git stamps assigned to action groups (host/git-stamps.md). */

/** Assign a turn's mid-turn inline git stamps to its action groups: a stamp
 * renders inside the group owning its `afterBlockKey` action; when that block is
 * text (a turn_end stamp after a closing text block, say), it attaches to the
 * nearest group *before* that text. Both resolutions are prefix-stable —
 * everything preceding the anchor is immutable — so a stamp keeps its group
 * (and therefore its DOM parent) as the turn grows. Resolving against the
 * turn's last group instead would let a stamp hop groups mid-stream, which
 * remounts its card. */
export function assignGroupGitChanges(
	segments: TurnSegment[],
	stamps: InlineGitStamp[],
	/** Previous result for the same turn: per-group stamp lists that only
	 * repeat it keep their identity, so a memoized group view does not re-render
	 * on unrelated deltas (see `reuseShallow`). */
	prev?: GroupGitChanges,
): GroupGitChanges {
	const byGroup = new Map<string, InlineGitStamp[]>();
	const unattached: InlineGitStamp[] = [];
	if (stamps.length === 0) return { byGroup, unattached };
	const groupOfAction = new Map<string, string>();
	// Text block key → the group preceding it (absent when no group is before).
	const groupBeforeText = new Map<string, string>();
	let lastGroupKey: string | null = null;
	for (const seg of segments) {
		if (seg.kind === "group") {
			lastGroupKey = seg.key;
			for (const s of seg.actions) groupOfAction.set(`${s.entryId}:b${s.blockIndex}`, seg.key);
		} else if (lastGroupKey !== null) {
			groupBeforeText.set(`${seg.block.entryId}:b${seg.block.blockIndex}`, lastGroupKey);
		}
	}
	for (const stamp of stamps) {
		const key = groupOfAction.get(stamp.afterBlockKey) ?? groupBeforeText.get(stamp.afterBlockKey) ?? null;
		if (key === null) {
			unattached.push(stamp);
		} else {
			const list = byGroup.get(key);
			if (list) list.push(stamp);
			else byGroup.set(key, [stamp]);
		}
	}
	for (const [key, list] of byGroup) {
		const before = prev?.byGroup.get(key);
		if (before !== undefined) byGroup.set(key, reuseShallow(list, before));
	}
	return { byGroup, unattached: reuseShallow(unattached, prev?.unattached) };
}

// ============================================================================
// Lazy pulls — single source of truth for action → lazy-field mapping.
// Components call actionPulls during render and enqueue pending pulls
// (core/sync.md); the pull loop is the sole fetcher.
// ============================================================================
