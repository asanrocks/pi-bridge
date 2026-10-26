// ============================================================================
// sessionPages — one Project's history page, read by its owner (ADR 18).
//
// The sidebar's folder pages are read asynchronously and are the classic
// "completion outlives its authority" case: a first page and a load-more for
// the same Project may be in flight together, a reconnect may reset the pages,
// and the Worker that answers may have been replaced. So the read lives here,
// behind one request owner per (endpoint, Project) page, instead of inside the
// component hook:
//
//   - only the newest read may publish; an older reply is dropped;
//   - a reply composed against a retired registration is dropped;
//   - a failure never replaces a page a newer read already published;
//   - a ready page records the registration that listed its rows, so a command
//     composed from a row the tab is not showing names that registration
//     instead of whichever one owns the Project by then (ADR 18).
//
// The caller only decides how to report a visible failure. Retry and rendering
// state stay in the store.
// ============================================================================

import type { BridgeClient, SessionListCursor } from "../../../../src/core/index.ts";
import { backendOf, getStore } from "../state/store.tsx";
import { registrationHeld } from "./binding.ts";
import { beginRequest, finishRequest, invalidateKindRequests, isRequestCurrent, requestKey } from "./requests.ts";
import { projectPageFromReply, SESSION_PAGE_SIZE } from "./sessionList.ts";

/**
 * Forget one endpoint's history pages and their in-flight reads. A reconnect may
 * be talking to a restarted daemon, so a page read that started before the drop
 * must not repopulate the new connection's pages (ADR 18).
 */
export function resetProjectPages(endpointId: string): void {
	invalidateKindRequests(endpointId, "folder");
	getStore().getState().resetSessionPages(endpointId);
}

/**
 * Drop pages that were composed against a registration that no longer owns its
 * Project. A page's rows are addressed by `(projectId, stem)` and carry no
 * Worker identity, so a close or archive composed from one would command the
 * Project's new owner. A page still loading is likewise no longer attributable:
 * its reply belongs to the retired registration and will be dropped, so keeping
 * `loading` would leave the folder with nothing to refetch it. The sidebar
 * refetches on the next expand once the page is gone.
 */
export function resetStalePageBindings(endpointId: string, client: BridgeClient): void {
	const store = getStore();
	for (const [projectId, page] of Object.entries(backendOf(store.getState(), endpointId).sessionPages)) {
		// An error page names no rows and no read, so it is not attributable either
		// way; the user's retry owns it.
		if (page.kind === "error") continue;
		if (page.authorization === client.authorizationOf(projectId)) continue;
		store.getState().clearSessionPage(endpointId, projectId);
	}
}

/** What a page read did, for the caller's error reporting. */
export type PageReadOutcome =
	| { outcome: "published" }
	| { outcome: "failed"; error: string }
	/** A newer read (or a push) now owns this page: this reply is not news. */
	| { outcome: "superseded" }
	/** Nothing to do: the page is already loading or loaded. */
	| { outcome: "skipped" };

/**
 * Load a Project's first page (expand or retry). A ready or loading page is left
 * alone: retries are an explicit store state, not an unconditional refetch.
 */
export function loadFolderPage(endpointId: string, client: BridgeClient, projectId: string): Promise<PageReadOutcome> {
	const existing = backendOf(getStore().getState(), endpointId).sessionPages[projectId];
	if (existing && existing.kind !== "error") return Promise.resolve({ outcome: "skipped" });
	return readPage(endpointId, client, projectId, null);
}

/**
 * Load the next page of a Project's history. The cursor is read at call time,
 * and the page must still be ready; a refresh that started meanwhile owns the
 * page and this append is dropped.
 */
export function loadMoreFolderPage(
	endpointId: string,
	client: BridgeClient,
	projectId: string,
): Promise<PageReadOutcome> {
	const page = backendOf(getStore().getState(), endpointId).sessionPages[projectId];
	if (!page || page.kind !== "ready") return Promise.resolve({ outcome: "skipped" });
	return readPage(endpointId, client, projectId, page.nextCursor);
}

/** One page read: claim the page, resolve, then publish only while still the
 * owner and still bound to the registration that answered (ADR 18). A read that
 * lost either claim publishes nothing — including no error, which would
 * describe the Project's previous owner to the current one. */
async function readPage(
	endpointId: string,
	client: BridgeClient,
	projectId: string,
	cursor: SessionListCursor | null,
): Promise<PageReadOutcome> {
	const store = getStore();
	const token = beginRequest(requestKey(endpointId, "folder", projectId));
	const authorization = client.authorizationOf(projectId);
	if (cursor === null) store.getState().beginSessionPage(endpointId, projectId, authorization);
	/** True while this read may still publish for its Project. */
	const owns = (): boolean => isRequestCurrent(token) && registrationHeld(client, projectId, authorization);
	try {
		const reply = await client.listSessions(projectId, SESSION_PAGE_SIZE, cursor);
		if (!owns()) return { outcome: "superseded" };
		const page = projectPageFromReply(reply, endpointId);
		if (!page) {
			// A failure must not overwrite a page a newer read already published.
			if (cursor === null) store.getState().setSessionPageError(endpointId, projectId);
			return { outcome: "failed", error: String(reply.error ?? "list sessions failed") };
		}
		if (cursor === null) {
			store
				.getState()
				.setSessionPage(endpointId, projectId, page.sessions, page.hasMore, page.nextCursor, authorization);
		} else {
			store.getState().appendSessionPage(endpointId, projectId, page.sessions, page.hasMore, page.nextCursor);
		}
		return { outcome: "published" };
	} catch (err) {
		if (!owns()) return { outcome: "superseded" };
		if (cursor === null) store.getState().setSessionPageError(endpointId, projectId);
		return { outcome: "failed", error: err instanceof Error ? err.message : String(err) };
	} finally {
		finishRequest(token);
	}
}
