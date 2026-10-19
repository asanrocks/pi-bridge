// ============================================================================
// pull loop — drains the pull queue into the conversation controller's payload
// demand (ADR 17). The sole fetcher: no component demands a payload directly.
// Components declare pending lazy fields during render (enqueuePulls, field
// paths); this layer drains the queue (microtask-scheduled via setDrainer) and
// hands the items to the controller, which maps each to a payload slot — a
// live watch for a pending entry, a cache-first one-shot read for a sealed
// one. Deliveries republish the decoded Document and bump the pull tick, so
// components re-declare anything still missing; there is no polling: a
// pending slot's watch streams, and a sealed slot's fetch resolves once.
// ============================================================================

import { demandPulls } from "../state/conversation.ts";
import { drainPullQueue } from "./pullQueue.ts";

export async function flushPullQueue(): Promise<void> {
	const pending = drainPullQueue();
	if (pending.length === 0) return;
	// Offline or between connections: the demand is dropped. On reconnect the
	// re-adopted conversation republishes and bumps the tick, so components
	// re-declare against the fresh document.
	demandPulls(pending);
}
