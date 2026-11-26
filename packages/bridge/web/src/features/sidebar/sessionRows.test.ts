// ============================================================================
// sessionRows — a Project folder's queue order (Inbox → Later), its history
// page, and the spawned directories it asked for, split for the tree.
// ============================================================================

import { describe, expect, it } from "vitest";
import type { SessionInfo, SessionLocation } from "../../../../src/model/index.ts";
import { splitProjectRows } from "./sessionRows.ts";

function row(stem: string, location: SessionLocation, at = "2026-01-01T00:00:00.000Z", running = false): SessionInfo {
	return {
		projectId: "p",
		sessionId: `id-${stem}`,
		stem,
		location,
		timestamp: at,
		...(running ? { activity: { kind: "responding" as const } } : {}),
	};
}

const stems = (rows: readonly SessionInfo[]) => rows.map((r) => r.stem);

describe("splitProjectRows", () => {
	it("keeps the queue's order and leaves placed rows where the user put them", () => {
		const queue = [row("n1", "inbox", "2026-01-03T00:00:00.000Z"), row("n2", "inbox"), row("d1", "later")];
		const page = [
			row("old1", "archive", "2026-01-02T00:00:00.000Z"),
			row("old2", "archive", "2026-01-01T00:00:00.000Z"),
		];
		const rows = splitProjectRows(queue, page, []);
		expect(stems(rows.inbox)).toEqual(["n1", "n2"]);
		expect(stems(rows.later)).toEqual(["d1"]);
		expect(stems(rows.archived)).toEqual(["old1", "old2"]);
	});

	it("filters history rows the queue already holds (by durable id)", () => {
		// The file scan and the queue name the same session; it renders once.
		const queue = [row("same", "inbox")];
		const same = { ...row("same", "archive"), sessionId: "id-same" };
		expect(splitProjectRows(queue, [same], [])).toEqual({
			inbox: [queue[0]],
			later: [],
			archived: [],
		});
	});

	it("moves live agent rows out of the placed groups", () => {
		// A spawned Session has no place of its own: the queue carries it so the
		// tree can draw it, not so it opens a group.
		const queue = [row("root", "inbox"), row("root/worker", "archive", "2026-01-02T00:00:00.000Z", true)];
		const rows = splitProjectRows(queue, [], []);
		expect(stems(rows.inbox)).toEqual(["root"]);
		expect(stems(rows.archived)).toEqual(["root/worker"]);
	});

	it("orders the unplaced rows newest first, whichever source they came from", () => {
		// The three sources arrive in three orders: the page newest-first, the
		// queue by placement, the directory hints in fetch order. One list, one
		// order — a running child is not pushed to the bottom by its source.
		const queue = [row("root", "inbox"), row("root/worker", "archive", "2026-03-01T00:00:00.000Z", true)];
		const page = [row("older", "archive", "2026-01-01T00:00:00.000Z")];
		const hinted = [row("root/spawned", "archive", "2026-02-01T00:00:00.000Z")];
		expect(stems(splitProjectRows(queue, page, hinted).archived)).toEqual(["root/worker", "root/spawned", "older"]);
	});

	it("does not draw a directory row the queue already carries", () => {
		// The queue's live row is fresher (it has the activity); the hint is the
		// fallback for a dormant child.
		const queue = [row("root/worker", "archive", "2026-03-01T00:00:00.000Z", true)];
		const hinted = [row("root/worker", "archive", "2026-01-01T00:00:00.000Z")];
		expect(splitProjectRows(queue, [], hinted).archived).toEqual(queue);
	});

	it("a running row stays in the group its location names", () => {
		const rows = splitProjectRows([row("parked", "later", undefined, true)], [], []);
		expect(stems(rows.later)).toEqual(["parked"]);
		expect(rows.inbox).toEqual([]);
	});

	it("ties two rows on one instant by stem, so the order is total", () => {
		const at = "2026-01-01T00:00:00.000Z";
		const page = [row("a", "archive", at), row("b", "archive", at)];
		expect(stems(splitProjectRows([], page, []).archived)).toEqual(["b", "a"]);
	});
});
