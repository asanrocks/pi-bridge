// ============================================================================
// git-changes — the git layer of the ViewModel.
//
// A stamp is a transition, not a snapshot: `computeTurnTransitions` turns the
// leaf path's stamps into the commit changes each user turn owns, so a turn
// renders what its own run produced. The two comparisons preserve array
// identity for an unchanged list, which is what lets a turn VM (and its React
// memo) survive a recomputation.
// ============================================================================

import type { Entry } from "../core/document/contract.ts";
import { GIT_STAMP_CUSTOM_TYPE, parseGitStampEntry, sameGitIdentity } from "../core/git-stamp.ts";
import type { GitTransition, InlineGitStamp } from "./contract.ts";

export function computeTurnTransitions(path: Entry[]): Map<string, GitTransition[]> {
	const byTurn = new Map<string, GitTransition[]>();
	let currentUserId: string | null = null;
	let prevCommit: string | null = null;
	for (const e of path) {
		if (e.kind === "message" && e.role === "user") {
			currentUserId = e.id;
			continue;
		}
		if (e.kind !== "custom" || e.customType !== GIT_STAMP_CUSTOM_TYPE) continue;
		const stamp = parseGitStampEntry(e);
		if (!stamp) continue;
		if (currentUserId !== null && prevCommit !== null && stamp.commit !== null && stamp.commit !== prevCommit) {
			const transition: GitTransition = {
				entryId: e.id,
				old: prevCommit,
				new: stamp.commit,
				subject: stamp.v === 2 ? stamp.commitSubject : null,
				timestamp: e.timestamp,
				anchor: stamp.anchor,
			};
			const list = byTurn.get(currentUserId);
			if (list) list.push(transition);
			else byTurn.set(currentUserId, [transition]);
		}
		prevCommit = stamp.commit;
	}
	return byTurn;
}

/** Element-wise equality for per-turn transition array reuse. */
export function sameGitTransitions(a: GitTransition[] | undefined, b: GitTransition[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((t, i) => {
		const o = b[i]!;
		return (
			t.entryId === o.entryId &&
			t.old === o.old &&
			t.new === o.new &&
			t.subject === o.subject &&
			t.timestamp === o.timestamp &&
			t.anchor === o.anchor
		);
	});
}

/** Element-wise comparison for AssistantTurn.gitChanges reuse. */
export function sameGitStamps(a: InlineGitStamp[] | undefined, b: InlineGitStamp[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((m, i) => {
		const o = b[i]!;
		return (
			m.entryId === o.entryId &&
			m.timestamp === o.timestamp &&
			m.commitSubject === o.commitSubject &&
			m.anchor === o.anchor &&
			m.isInitial === o.isInitial &&
			m.afterBlockKey === o.afterBlockKey &&
			sameGitIdentity(m.identity, o.identity)
		);
	});
}
