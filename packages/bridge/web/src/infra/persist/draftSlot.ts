// ============================================================================
// draftSlot — the endpoint-scoped persistence slot for composer text.
//
// A slot is one place a draft can be written: the Project home of one daemon, or
// one Session of one daemon. The endpoint is part of the key because two daemons
// may serve the same Project name, and independent Projects of one daemon can
// hold copied Session files with equal durable ids.
// ============================================================================

import type { ClientStore } from "../state/store.ts";

type DraftState = Pick<ClientStore, "currentEndpointId" | "currentProjectId" | "currentStem" | "activeSessionId">;

/** The localStorage slot for the current address, or null when none. */
export function draftSlot(state: DraftState): string | null {
	const endpoint = state.currentEndpointId ?? "default";
	const project = state.currentProjectId;
	// Session first: an open session may transiently coexist with a stale
	// project binding (openProject leaves the old attachment in place).
	if (state.currentStem !== null) {
		return state.activeSessionId !== null && project !== null
			? `${endpoint}:${project}:s:${state.activeSessionId}`
			: null;
	}
	return project !== null ? `${endpoint}:${project}:p` : null;
}
