// ============================================================================
// Pull queue (ADR 17 demand channel) — a write-only channel from render to
// the conversation controller. Components enqueue the lazy-field paths they
// need while rendering; the drainer maps each to a payload slot (a live watch
// for a pending entry, a one-shot cache-first read for a sealed one).
// Appends are idempotent: duplicates cost at most one redundant demand, and
// slots already held, in flight, or watched are skipped by the controller.
// ============================================================================

import type { PullRequestItem } from "../../../../src/core/index.ts";

const queue: PullRequestItem[] = [];
let drainer: (() => void) | null = null;
let scheduled = false;

function scheduleDrain(): void {
	if (scheduled || !drainer) return;
	scheduled = true;
	queueMicrotask(() => {
		scheduled = false;
		drainer?.();
	});
}

/** Enqueue pending pulls during render. Schedules a drain after the current task. */
export function enqueuePulls(items: PullRequestItem[]): void {
	if (items.length === 0) return;
	queue.push(...items);
	scheduleDrain();
}

/** Drain the queue: returns all accumulated pending pulls and clears it. */
export function drainPullQueue(): PullRequestItem[] {
	return queue.splice(0, queue.length);
}

/** Register the drain callback (the pull loop). Pass null to detach. */
export function setDrainer(fn: (() => void) | null): void {
	drainer = fn;
	if (queue.length > 0) scheduleDrain();
}
