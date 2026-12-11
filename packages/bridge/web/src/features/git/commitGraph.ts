// ============================================================================
// commitGraph — commit DAG to display lanes for the repository pane.
//
// The log arrives newest first in topological order, so a parent is always a
// later row than each child. A lane carries one line: the first parent
// inherits the child's lane (the mainline stays a straight vertical), every
// later parent opens a lane to the right (a merge forks), and a commit that
// several children point at joins them on the leftmost of their lanes. A line
// is drawn as a link from a child's dot to its parent's dot, so the renderer
// needs no per-row segment reasoning. A parent missing from the loaded window
// is a frontier link: the lane runs to the bottom edge until the next page
// supplies its row, and recomputing over the appended list keeps every placed
// lane stable.
//
// Pure and browser-safe: hand-built commits in, geometry-free placements out.
// ============================================================================

import type { GitCommit } from "../../../../src/model/index.ts";

/** One commit's placement. Row 0 is the newest loaded commit. */
export interface GitGraphNode {
	row: number;
	lane: number;
}

/** One parent-to-child line. `toRow` is null when the parent is not loaded. */
export interface GitGraphLink {
	fromRow: number;
	fromLane: number;
	toRow: number | null;
	toLane: number;
}

export interface CommitGraph {
	nodes: GitGraphNode[];
	links: GitGraphLink[];
	laneCount: number;
}

/** Walk the commits once to place rows and lanes, then once to emit links
 * between placed rows. */
export function computeCommitGraph(commits: readonly GitCommit[]): CommitGraph {
	// Lanes still expected below the current row: parent oid → lanes its
	// children drew their lines on. A parent may be expected by several
	// children (a merge target); it takes the leftmost of them.
	const parentLanes = new Map<string, Set<number>>();
	const laneOf = new Map<string, number>();
	const rowOf = new Map<string, number>();
	const nodes: GitGraphNode[] = [];
	let laneCount = 0;

	const occupied = (): Set<number> => {
		const lanes = new Set<number>();
		for (const expected of parentLanes.values()) {
			for (const lane of expected) lanes.add(lane);
		}
		return lanes;
	};
	const leftmostFree = (): number => {
		const used = occupied();
		let lane = 0;
		while (used.has(lane)) lane++;
		return lane;
	};

	for (let row = 0; row < commits.length; row++) {
		const commit = commits[row];
		const incoming = parentLanes.get(commit.oid);
		let lane: number;
		if (incoming === undefined) {
			lane = leftmostFree();
		} else {
			lane = Math.min(...incoming);
			parentLanes.delete(commit.oid);
		}
		laneOf.set(commit.oid, lane);
		rowOf.set(commit.oid, row);
		nodes.push({ row, lane });
		laneCount = Math.max(laneCount, lane + 1);

		for (let i = 0; i < commit.parents.length; i++) {
			const parent = commit.parents[i];
			// An already expected parent keeps the lane its earlier child
			// reserved; this link bends into it at the parent.
			if (parentLanes.has(parent)) continue;
			const parentLane = i === 0 ? lane : leftmostFree();
			parentLanes.set(parent, new Set([parentLane]));
			laneCount = Math.max(laneCount, parentLane + 1);
		}
	}

	const links: GitGraphLink[] = [];
	for (let row = 0; row < commits.length; row++) {
		const commit = commits[row];
		const fromLane = laneOf.get(commit.oid)!;
		for (const parent of commit.parents) {
			const toRow = rowOf.get(parent);
			if (toRow !== undefined) {
				links.push({ fromRow: row, fromLane, toRow, toLane: laneOf.get(parent)! });
				continue;
			}
			const expected = parentLanes.get(parent);
			if (expected === undefined) continue;
			links.push({ fromRow: row, fromLane, toRow: null, toLane: Math.min(...expected) });
		}
	}

	return { nodes, links, laneCount };
}
