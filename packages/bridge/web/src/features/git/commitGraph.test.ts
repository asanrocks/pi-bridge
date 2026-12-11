// commitGraph — lane placement over a hand-built commit DAG: linear history,
// merges, unrelated roots, lane reuse, and a page that stops before a parent.
import { describe, expect, it } from "vitest";
import type { GitCommit } from "../../../../src/model/index.ts";
import { computeCommitGraph } from "./commitGraph.ts";

function commit(oid: string, parents: string[] = []): GitCommit {
	return {
		oid,
		parents,
		subject: oid,
		author: "a",
		authoredAt: "2026-01-01T00:00:00+00:00",
		committer: "a",
		committedAt: "2026-01-01T00:00:00+00:00",
	};
}

describe("computeCommitGraph", () => {
	it("keeps a linear history on one lane", () => {
		const graph = computeCommitGraph([commit("c", ["b"]), commit("b", ["a"]), commit("a")]);
		expect(graph.nodes).toEqual([
			{ row: 0, lane: 0 },
			{ row: 1, lane: 0 },
			{ row: 2, lane: 0 },
		]);
		expect(graph.links).toEqual([
			{ fromRow: 0, fromLane: 0, toRow: 1, toLane: 0 },
			{ fromRow: 1, fromLane: 0, toRow: 2, toLane: 0 },
		]);
		expect(graph.laneCount).toBe(1);
	});

	it("splits a merge into a side lane and rejoins it at the shared parent", () => {
		// M merges A (first parent) and B; A and B both continue to C.
		const graph = computeCommitGraph([commit("m", ["a", "b"]), commit("a", ["c"]), commit("b", ["c"]), commit("c")]);
		expect(graph.nodes).toEqual([
			{ row: 0, lane: 0 },
			{ row: 1, lane: 0 },
			{ row: 2, lane: 1 },
			{ row: 3, lane: 0 },
		]);
		expect(graph.links).toEqual([
			{ fromRow: 0, fromLane: 0, toRow: 1, toLane: 0 },
			{ fromRow: 0, fromLane: 0, toRow: 2, toLane: 1 },
			{ fromRow: 1, fromLane: 0, toRow: 3, toLane: 0 },
			{ fromRow: 2, fromLane: 1, toRow: 3, toLane: 0 },
		]);
		expect(graph.laneCount).toBe(2);
	});

	it("reuses a lane once its root is placed and starts an unrelated tip there", () => {
		const graph = computeCommitGraph([commit("tip", ["root"]), commit("root"), commit("other")]);
		expect(graph.nodes.map((n) => n.lane)).toEqual([0, 0, 0]);
		expect(graph.links).toEqual([{ fromRow: 0, fromLane: 0, toRow: 1, toLane: 0 }]);
	});

	it("runs a frontier parent to the bottom edge without inventing a row", () => {
		const graph = computeCommitGraph([commit("head", ["missing"])]);
		expect(graph.nodes).toEqual([{ row: 0, lane: 0 }]);
		expect(graph.links).toEqual([{ fromRow: 0, fromLane: 0, toRow: null, toLane: 0 }]);
	});

	it("keeps a merge's unloaded parent on its own lane", () => {
		const graph = computeCommitGraph([commit("m", ["here", "later"]), commit("here")]);
		expect(graph.nodes).toEqual([
			{ row: 0, lane: 0 },
			{ row: 1, lane: 0 },
		]);
		expect(graph.links).toEqual([
			{ fromRow: 0, fromLane: 0, toRow: 1, toLane: 0 },
			{ fromRow: 0, fromLane: 0, toRow: null, toLane: 1 },
		]);
		expect(graph.laneCount).toBe(2);
	});

	it("places nothing for an empty page", () => {
		expect(computeCommitGraph([])).toEqual({ nodes: [], links: [], laneCount: 0 });
	});
});
