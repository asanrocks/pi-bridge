import type { Route } from "../lib/routes.ts";
import { writeRoute as writeRouteToUrl } from "../lib/routes.ts";
import { rememberAddress } from "../persist/index.ts";
import { addressOf, type SessionRoute, type SessionSelection, type SessionViewPort } from "../session/index.ts";
import { getStore } from "../state/index.ts";

/** The URL route the port writes is the route module's own type; the
 * component only knows `SessionRoute`, so this adapter maps one to the other. */
function routeOf(route: SessionRoute): Route {
	return route;
}

/** The store's selection as it stands: what a replaced controller takes over. It
 * is the one place selection is read out, because the store is the projection the
 * component writes, not a second owner of it. */
export function currentSelection(): SessionSelection {
	const s = getStore().getState();
	return {
		projectId: s.currentProjectId,
		stem: s.currentStem,
		sessionId: s.activeSessionId,
		documentEmpty: Object.keys(s.document.entries).length === 0,
	};
}

/** The production port: the store, the route, and the address index. One
 * subscription-visible write per publication; the route and the address index
 * follow it, so their effects never precede the state they describe. Selection
 * is written, never read back: every publication that changes it carries it in
 * full. */
export function createNavigationViewPort(): SessionViewPort {
	return {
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
		publish(publication) {
			switch (publication.kind) {
				case "stage": {
					const address = addressOf(publication.view);
					getStore()
						.getState()
						.stageSession(address.projectId, address.stem, publication.sessionId, publication.alias !== null);
					if (publication.route !== null) writeRouteToUrl(routeOf(publication.route));
					return;
				}
				case "seed": {
					if (publication.ref !== null) {
						getStore().getState().publishSeed(publication.ref, publication.document);
					} else {
						// Boot seeding publishes into the address the stage
						// already installed; there is no second identity to add.
						getStore().getState().paintLocalDocument(publication.document);
					}
					return;
				}
				case "commit": {
					rememberAddress(publication.ref.projectId, publication.ref.stem, publication.ref.sessionId);
					getStore().getState().commitObservation(publication.ref, publication.document, publication.revision);
					if (!getStore().getState().addressViaAlias) {
						writeRouteToUrl({
							kind: "session",
							projectId: publication.ref.projectId,
							stem: publication.ref.stem,
						});
					}
					return;
				}
				case "rollback": {
					// The rollback re-publishes a committed view: the document still
					// published belongs to the restored address, so the commit path
					// (not staging) applies — and a replaced document returns with it.
					const address = addressOf(publication.view);
					getStore()
						.getState()
						.commitAddress(
							address.projectId,
							address.stem,
							publication.attachment?.sessionId ?? null,
							publication.document,
						);
					writeRouteToUrl(routeOf(publication.view));
					return;
				}
				case "clear": {
					const destination = publication.destination;
					if (destination.kind === "project") {
						getStore().getState().clearCurrentSession(destination.projectId);
						writeRouteToUrl({ kind: "project", projectId: destination.projectId });
					} else {
						getStore().getState().clearCurrentSession();
						writeRouteToUrl({ kind: "launcher" });
					}
					return;
				}
				case "replica": {
					// A live flush extends the committed document: the address and
					// its authority are unchanged, only the content and its
					// revision move.
					getStore().getState().applyReplace(publication.document, publication.revision);
					return;
				}
			}
		},
		publishPullActivity() {
			getStore().getState().bumpPullTick();
		},
	};
}
