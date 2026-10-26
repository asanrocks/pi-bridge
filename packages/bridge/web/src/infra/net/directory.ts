// ============================================================================
// directory — the routed daemon's Project directory and catalogue (ADR 18).
//
// One read answers both halves of `getDaemonInfo`: the endpoint-wide Project
// directory (what exists to navigate to) and the execution-backed catalogue of
// one Project (what the Worker serving it can run). They travel in one reply,
// so they have one reader, one in-flight state, and one publication rule per
// destination:
//
//   - one read per endpoint at a time; a caller that arrives during a read joins
//     it and marks the endpoint dirty;
//   - a dirty endpoint is re-read before the returned promise settles, so a
//     registration or withdrawal that lands mid-read is reconciled before any
//     caller decides what to navigate to;
//   - the Project directory always publishes into the answering endpoint's
//     record;
//   - the catalogue publishes only while its Project is the one on screen, the
//     registration that answered still owns it, and the reply is scoped to a
//     Project at all. The store keys the catalogue by that Project, so a reply
//     for a Project the tab has left is stored but never read for another one.
//
// Initialization therefore needs no special case: it awaits the same read the
// push path uses, and a change that arrives while it is still resolving is
// reconciled instead of being dropped. A caller requesting a Project's
// catalogue while an unscoped read is in flight upgrades the next pass, so the
// catalogue it asked for is actually read.
// ============================================================================

import type { BridgeClient, GetDaemonInfoReply, ProjectInfo } from "../../../../src/core/index.ts";
import { backendOf, getStore, selectedEndpointId } from "../state/store.tsx";
import { registrationHeld } from "./binding.ts";
import { beginRequest, finishRequest, invalidateEndpointRequests, isRequestCurrent, requestKey } from "./requests.ts";

interface DirectoryState {
	promise: Promise<GetDaemonInfoReply | null>;
	dirty: boolean;
	/** The catalogue scope the next pass must read: the Project on screen, or
	 * undefined for the launcher's union. A scoped request upgrades an unscoped
	 * read; an unscoped one never downgrades a scoped pass, because the picker
	 * must show what the Project on screen's Worker can run (ADR 18). */
	scope: string | undefined;
}

const states = new Map<string, DirectoryState>();

/**
 * Refresh one endpoint's directory and execution-backed catalogue.
 *
 * `scope` is the Project whose catalogue the reply should carry (the routed
 * Project, or omitted for the launcher's union). A caller arriving during a
 * read joins it; the read repeats while changes keep arriving, so the promise
 * settles only on a quiescent directory.
 *
 * Resolves to the last reply this endpoint published, or null when a newer read
 * superseded this one before it could publish.
 */
export function refreshDirectory(
	endpointId: string,
	client: BridgeClient,
	scope?: string,
): Promise<GetDaemonInfoReply | null> {
	const existing = states.get(endpointId);
	if (existing) {
		existing.dirty = true;
		// Only a defined scope may replace the pending one: an unscoped read (the
		// reconnect's initialization) joining a Project-scoped pass must not make
		// that pass skip the catalogue the Project on screen needs.
		if (scope !== undefined) existing.scope = scope;
		return existing.promise;
	}
	const state: DirectoryState = { promise: Promise.resolve(null), dirty: false, scope };
	states.set(endpointId, state);
	state.promise = (async () => {
		let latest: GetDaemonInfoReply | null = null;
		try {
			// Re-read while changes landed during the previous read: the caller's
			// continuation must see the directory that includes them.
			do {
				state.dirty = false;
				latest = (await readOnce(endpointId, client, state.scope)) ?? latest;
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

async function readOnce(endpointId: string, client: BridgeClient, scope?: string): Promise<GetDaemonInfoReply | null> {
	const token = beginRequest(requestKey(endpointId, "directory"));
	const authorization = scope === undefined ? null : client.authorizationOf(scope);
	try {
		let reply: Awaited<ReturnType<BridgeClient["getDaemonInfo"]>>;
		// A transport failure propagates: initialization turns it into
		// `init_failed`, and the push path drops it (the next change or reconnect
		// re-reads).
		reply = await client.getDaemonInfo(scope);
		// The change can be the removal of the Project whose catalogue we asked for.
		// Its scoped read then fails, and dropping the reply would freeze the
		// directory on a Project that no longer exists — every later change would
		// retry the same doomed read. The unscoped read always answers; the
		// unavailable Project keeps its last-known Mirror because nothing re-opens
		// it here (ADR 18).
		let scopedOk = scope === undefined || reply.ok;
		if (!scopedOk) {
			reply = await client.getDaemonInfo();
			scopedOk = false;
		}
		if (!reply.ok || !isRequestCurrent(token)) return null;
		const info = reply as unknown as GetDaemonInfoReply;
		const store = getStore();
		// The directory always lands: it is endpoint-global, not scoped.
		store.getState().setProjects(endpointId, info.projects ?? []);
		// The catalogue belongs to the Project on screen within this endpoint, and
		// only while the registration that answered still owns it.
		const current = store.getState();
		const stillScoped =
			selectedEndpointId(current) === endpointId && (current.currentProjectId ?? undefined) === scope;
		// The launcher has no Project, so it has no catalogue: an unscoped reply
		// carries none, and writing one would name a Project it does not describe.
		const held = scope !== undefined && registrationHeld(client, scope, authorization);
		if (scope !== undefined && info.models && stillScoped && scopedOk && held) {
			store.getState().setCatalogue(endpointId, scope, {
				models: info.models,
				thinkingLevels: info.thinkingLevels ?? [],
				pinnedModels: info.pinnedModels ?? [],
				visibleModels: info.visibleModels ?? [],
			});
		}
		return info;
	} finally {
		finishRequest(token);
	}
}
