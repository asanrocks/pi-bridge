/**
 * Pull queue + per-action pull derivation tests (ADR 17 demand channel).
 * Tests per-action pull derivation (actionPulls) and the
 * microtask-scheduled drainer lifecycle.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { PullRequestItem } from "../../src/core/index.ts";
import type { ThinkActionVM, ToolActionVM } from "../../src/viewmodel/index.ts";
import { actionPulls } from "../../src/viewmodel/index.ts";
import { drainPullQueue, enqueuePulls, setDrainer } from "../../web/src/infra/net/pullQueue.ts";

// ── actionPulls ───────────────────────────────────────────────────────────

function thinkAction(overrides: Partial<ThinkActionVM> = {}): ThinkActionVM {
	return {
		blockType: "thinking",
		entryId: "a1",
		blockIndex: 0,
		thinking: null,
		isProvisional: false,
		redacted: false,
		...overrides,
	};
}

function toolAction(overrides: Partial<ToolActionVM> = {}): ToolActionVM {
	return {
		blockType: "tool",
		entryId: "a1",
		blockIndex: 1,
		toolName: "read",
		toolCallId: "tc1",
		arguments: null,
		result: null,
		summary: "read",
		status: "done",
		...overrides,
	};
}

describe("actionPulls", () => {
	it("think action needs a thinking pull (collapsed or expanded)", () => {
		const h = thinkAction();
		expect(actionPulls(h, false)).toEqual([{ entryId: "a1", fieldPath: "/entries/a1/content/0/thinking" }]);
		expect(actionPulls(h, true)).toEqual([{ entryId: "a1", fieldPath: "/entries/a1/content/0/thinking" }]);
	});

	it("redacted think action needs no pull", () => {
		const h = thinkAction({ redacted: true });
		expect(actionPulls(h, false)).toEqual([]);
	});

	it("tool action needs arguments always, result only when expanded", () => {
		const h = toolAction({ result: { entryId: "tr1", isError: false, durationMs: null } });
		const collapsed = actionPulls(h, false);
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0].fieldPath).toBe("/entries/a1/content/1/arguments");

		const expanded = actionPulls(h, true);
		expect(expanded).toHaveLength(3);
		expect(expanded.map((w) => w.fieldPath).sort()).toEqual(
			["/entries/a1/content/1/arguments", "/entries/tr1/content", "/entries/tr1/details"].sort(),
		);
	});

	it("tool action without result needs arguments even when expanded", () => {
		const h = toolAction();
		expect(actionPulls(h, true)).toEqual([{ entryId: "a1", fieldPath: "/entries/a1/content/1/arguments" }]);
	});
});

// ── Pull queue (scheduling) ──────────────────────────────────────────────

describe("pull queue", () => {
	afterEach(() => {
		setDrainer(null);
		drainPullQueue(); // clear leftover
	});

	it("enqueuePulls appends items and schedules drain via microtask", async () => {
		const drained: PullRequestItem[][] = [];
		setDrainer(() => {
			drained.push(drainPullQueue());
		});

		enqueuePulls([{ entryId: "a1", fieldPath: "/entries/a1/content/0/arguments" }]);
		enqueuePulls([{ entryId: "a1", fieldPath: "/entries/a1/content/1/arguments" }]);

		// Drain scheduled but not yet executed (microtask)
		expect(drained).toHaveLength(0);

		// Await microtask
		await new Promise<void>((r) => queueMicrotask(r));

		expect(drained).toHaveLength(1);
		expect(drained[0]).toHaveLength(2);
	});

	it("drainPullQueue clears the outbox", () => {
		setDrainer(() => {});
		enqueuePulls([{ entryId: "a1", fieldPath: "/entries/a1/content/0/thinking" }]);
		const items = drainPullQueue();
		expect(items).toHaveLength(1);
		expect(drainPullQueue()).toHaveLength(0);
	});

	it("drain is a no-op when no drainer is registered", async () => {
		enqueuePulls([{ entryId: "a1", fieldPath: "/entries/a1/content/0/thinking" }]);
		await new Promise<void>((r) => queueMicrotask(r));
		// Items remain in outbox (no drainer to consume them)
		expect(drainPullQueue()).toHaveLength(1);
	});

	it("two renders before microtask fire accumulate (dedup handled by the controller)", () => {
		const drained: PullRequestItem[][] = [];
		setDrainer(() => {
			drained.push(drainPullQueue());
		});

		// Same fieldPath appended twice across two "renders"
		enqueuePulls([{ entryId: "a1", fieldPath: "/entries/a1/content/0/arguments" }]);
		enqueuePulls([{ entryId: "a1", fieldPath: "/entries/a1/content/0/arguments" }]);

		// Still only one drain scheduled (second call skipped scheduling)
		expect(drained).toHaveLength(0);
	});
});
