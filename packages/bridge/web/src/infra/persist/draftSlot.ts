// ============================================================================
// draftSlot — the endpoint-scoped persistence slot for composer text.
//
// A completion may belong to work the user has already left. Restoring a draft
// is therefore allowed only while the same slot is still selected and the new
// slot has not accumulated text of its own.
// ============================================================================

import type { ClientStore } from "../state/store.ts";

type DraftState = Pick<
	ClientStore,
	"currentEndpointId" | "currentProjectId" | "currentStem" | "activeSessionId" | "draft"
>;

/** The localStorage slot for the current address, or null when none. */
export function draftSlot(
	state: Pick<DraftState, "currentEndpointId" | "currentProjectId" | "currentStem" | "activeSessionId">,
): string | null {
	// The endpoint and the Project are part of the slot: two daemons may serve
	// the same Project name, and independent Projects of one daemon can hold
	// copied Session files with equal durable ids.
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

/** True when restoring `text` into this state cannot overwrite newer work. */
export function canRestoreDraft(state: DraftState, slot: string | null): boolean {
	if (slot === null || draftSlot(state) !== slot) return false;
	if (state.draft.kind === "idle") return true;
	return state.draft.kind === "compose" && state.draft.text.trim() === "" && (state.draft.images?.length ?? 0) === 0;
}
