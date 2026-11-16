import type { Route } from "../lib/routes.ts";
import { writeRoute as writeRouteToUrl } from "../lib/routes.ts";
import { rememberAddress } from "../persist/addressIndex.ts";
import type { SessionRoute, SessionViewPort } from "../session/index.ts";
import { getStore } from "../state/store.ts";

/** The old name for the component's port, kept while call sites migrate. */
export type NavigationViewPort = SessionViewPort;

/** The URL route the port writes is the route module's own type; the
 * component only knows `SessionRoute`, so this adapter maps one to the other. */
function routeOf(route: SessionRoute): Route {
	return route;
}

/** The production port: the store, the route, and the address index. */
export function createNavigationViewPort(): NavigationViewPort {
	return {
		renderedAddress() {
			const s = getStore().getState();
			return { projectId: s.currentProjectId, stem: s.currentStem };
		},
		renderedSessionId() {
			return getStore().getState().activeSessionId;
		},
		renderedDocumentEmpty() {
			return Object.keys(getStore().getState().document.entries).length === 0;
		},
		renderedDocument() {
			return getStore().getState().document;
		},
		projectUnavailable(projectId) {
			return getStore()
				.getState()
				.unavailableProjects.some((entry) => entry.projectId === projectId);
		},
		setAddressViaAlias(viaAlias) {
			getStore().getState().setAddressViaAlias(viaAlias);
		},
		stageAddress(projectId, stem) {
			getStore().getState().setCurrentSession(projectId, stem);
		},
		commitObservation(ref, doc, revision) {
			rememberAddress(ref.projectId, ref.stem, ref.sessionId);
			getStore().getState().commitObservation(ref, doc, revision);
			if (!getStore().getState().addressViaAlias) {
				writeRouteToUrl({ kind: "session", projectId: ref.projectId, stem: ref.stem });
			}
		},
		commitAddress(projectId, stem, sessionId) {
			rememberAddress(projectId ?? "", stem ?? "", sessionId ?? "");
			getStore().getState().commitAddress(projectId, stem, sessionId);
			if (projectId !== null && stem !== null && !getStore().getState().addressViaAlias) {
				writeRouteToUrl({ kind: "session", projectId, stem });
			}
		},
		publishSessionId(sessionId) {
			getStore().getState().setActiveSessionId(sessionId);
		},
		publishDocument(doc, revision) {
			// A live flush extends the committed document: the address and its
			// authority are unchanged, only the content and its revision move.
			getStore().getState().applyReplace(doc, revision);
		},
		publishPullActivity() {
			getStore().getState().bumpPullTick();
		},
		paintLocalDocument(doc) {
			// A local paint is a publication outside the mirror: the store's
			// own revision counter advances, exactly like a cache restore, and
			// the document is unconfirmed until the initial sync commits.
			getStore().getState().paintLocalDocument(doc);
		},
		restoreView(view, sessionId, doc) {
			// The rollback re-publishes a committed view: the document still
			// published belongs to the restored address, so the commit path
			// (not staging) applies — and a replaced document returns with it.
			if (view.kind === "session") {
				getStore().getState().commitAddress(view.projectId, view.stem, sessionId, doc);
			} else if (view.kind === "project") {
				getStore().getState().commitAddress(view.projectId, null, sessionId, doc);
			} else {
				getStore().getState().commitAddress(null, null, sessionId, doc);
			}
			writeRouteToUrl(routeOf(view));
		},
		clearSession(retainProjectId) {
			getStore().getState().clearCurrentSession(retainProjectId);
		},
		writeRoute(route) {
			writeRouteToUrl(routeOf(route));
		},
	};
}
