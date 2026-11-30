// ============================================================================
// sessionRows — a Project folder's rows in the queue's own order (Inbox →
// Later), the archived history the folder holds, and the spawned rows it asked
// for by directory.
//
// History is the Project's own directory, so every page row is a root; spawned
// rows arrive separately, either live from the queue slice or through the
// directory hint (`agentRows`). They meet here, deduped queue-first and ordered
// newest first, so the tree builder receives one unplaced list instead of three
// that would leak their fetch order into the rail.
// ============================================================================

import type { SessionInfo } from "../../../../src/model/index.ts";

export interface ProjectRows {
	/** The attention list: what the folder's `inbox` fold step shows. */
	inbox: SessionInfo[];
	/** Parked by decision: shown only in the `all` step, after the Inbox rows. */
	later: SessionInfo[];
	/** Everything without a place of its own, newest first: the archived tail,
	 * the live spawned Sessions under a queued root, and the directories a
	 * folder asked for. They are drawn under the spawner they belong to, never
	 * as a group root unless that spawner is not rendered. */
	archived: SessionInfo[];
}

/** Split one Project's queue rows, its history page, and the agent directories
 * it fetched into the render groups. Order within Inbox and Later is the
 * input's (the queue's); the unplaced list is sorted here, because its three
 * sources arrive in three unrelated orders. */
export function splitProjectRows(
	queueRows: readonly SessionInfo[],
	historyRows: readonly SessionInfo[],
	agentRows: readonly SessionInfo[],
): ProjectRows {
	const inbox: SessionInfo[] = [];
	const later: SessionInfo[] = [];
	const unplaced: SessionInfo[] = [];
	// Membership is by durable id, with the stem as the fallback identity the
	// catalogue uses for a row it could not read an id from.
	const queuedIds = new Set<string>();
	const queuedStems = new Set<string>();
	const claimedStems = new Set<string>();
	for (const row of queueRows) {
		queuedIds.add(row.sessionId);
		queuedStems.add(row.stem);
		claimedStems.add(row.stem);
	}
	const claimed = (row: SessionInfo): boolean => queuedIds.has(row.sessionId) || queuedStems.has(row.stem);

	for (const row of queueRows) {
		if (row.location === "inbox") inbox.push(row);
		else if (row.location === "later") later.push(row);
		// The queue slice also carries live agent rows, which have no place; they
		// are drawn under a root, not opened as a group of their own.
		else unplaced.push(row);
	}
	for (const row of historyRows) {
		if (claimed(row)) continue;
		unplaced.push(row);
	}
	for (const row of agentRows) {
		if (claimed(row) || claimedStems.has(row.stem)) continue;
		claimedStems.add(row.stem);
		unplaced.push(row);
	}
	unplaced.sort(newestFirst);
	return { inbox, later, archived: unplaced };
}

/** Newest first, then stem descending — the listing's own total order
 * (architecture.md §2), so the rail and a page agree on a tie. */
function newestFirst(a: SessionInfo, b: SessionInfo): number {
	const left = Date.parse(a.timestamp);
	const right = Date.parse(b.timestamp);
	if (left !== right) return right - left;
	if (a.stem === b.stem) return 0;
	return a.stem < b.stem ? 1 : -1;
}
