// ============================================================================
// directory — one daemon's Project directory and model catalogue (ADR 18).
//
// `getDaemonInfo` answers both halves of what the browser needs from an
// endpoint: the Project list it can navigate to, and the model catalogue the
// Worker serving that endpoint reports. They travel in one reply, so they have
// one reader, one in-flight state, and one publication rule per destination:
//
//   - one read per endpoint at a time; a caller that arrives during a read joins
//     it and marks the endpoint dirty;
//   - a dirty endpoint is re-read before the returned promise settles, so a
//     directory change that lands mid-read is reconciled before any caller
//     decides what to navigate to;
//   - the reply publishes into the answering endpoint's record only.
//
// Initialization and the directory push use the same read, so a change that
// arrives while initialization is still running is reconciled instead of
// dropped.
// ============================================================================

import type { BridgeClient, GetDaemonInfoReply, ProjectInfo } from "../../../../src/core/index.ts";
import { backendOf, getStore } from "../state/store.tsx";
import { beginRequest, finishRequest, invalidateEndpointRequests, isRequestCurrent, requestKey } from "./requests.ts";

interface DirectoryState {
	promise: Promise<GetDaemonInfoReply | null>;
	dirty: boolean;
}

const states = new Map<string, DirectoryState>();

/**
 * Refresh one endpoint's directory and catalogue. A caller arriving during a
 * read joins it; the read repeats while changes keep arriving, so the promise
 * settles only on a quiescent directory.
 *
 * Resolves to the last reply this endpoint published, or null when a newer read
 * superseded this one before it could publish.
 */
export function refreshDirectory(endpointId: string, client: BridgeClient): Promise<GetDaemonInfoReply | null> {
	const existing = states.get(endpointId);
	if (existing) {
		existing.dirty = true;
		return existing.promise;
	}
	const state: DirectoryState = { promise: Promise.resolve(null), dirty: false };
	states.set(endpointId, state);
	state.promise = (async () => {
		let latest: GetDaemonInfoReply | null = null;
		try {
			// Re-read while changes landed during the previous read: the caller's
			// continuation must see the directory that includes them.
			do {
				state.dirty = false;
				latest = (await readOnce(endpointId, client)) ?? latest;
			} while (state.dirty && states.get(endpointId) === state);
			return latest;
		} finally {
			if (states.get(endpointId) === state) states.delete(endpointId);
		}
	})();
	return state.promise;
}

/** Forget an endpoint's in-flight read: its connection closed, so nothing it
 * answers may publish, and a later activation starts clean. */
export function resetDirectory(endpointId: string): void {
	states.delete(endpointId);
	invalidateEndpointRequests(endpointId);
}

/** The Projects the daemon currently reports for an endpoint. Absent until the
 * first read publishes — callers use it instead of a locally captured reply so
 * a newer read's result is what they decide on. */
export function projectsOf(endpointId: string): ProjectInfo[] {
	return backendOf(getStore().getState(), endpointId).projects;
}

async function readOnce(endpointId: string, client: BridgeClient): Promise<GetDaemonInfoReply | null> {
	const token = beginRequest(requestKey(endpointId, "directory"));
	try {
		// A transport failure propagates: initialization turns it into
		// `init_failed`, and the push path drops it (the next change or reconnect
		// re-reads).
		const reply = await client.getDaemonInfo();
		if (!reply.ok || !isRequestCurrent(token)) return null;
		const info = reply as unknown as GetDaemonInfoReply;
		const store = getStore();
		store.getState().setProjects(endpointId, info.projects ?? []);
		if (info.models) {
			store
				.getState()
				.setModels(
					endpointId,
					info.models,
					info.thinkingLevels ?? [],
					info.pinnedModels ?? [],
					info.visibleModels ?? [],
				);
		}
		if (info.devMode) store.getState().setDevMode(true);
		return info;
	} finally {
		finishRequest(token);
	}
}
