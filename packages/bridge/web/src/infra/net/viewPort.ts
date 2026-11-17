import type { Route } from "../lib/routes.ts";
import { writeRoute as writeRouteToUrl } from "../lib/routes.ts";
import { rememberAddress } from "../persist/addressIndex.ts";
import type { SessionRoute, SessionView, SessionViewPort } from "../session/index.ts";
import { getStore } from "../state/store.ts";

/** The URL route the port writes is the route module's own type; the
 * component only knows `SessionRoute`, so this adapter maps one to the other. */
function routeOf(route: SessionRoute): Route {
	return route;
}

/** The address a view publishes. */
function addressOf(view: SessionView): { projectId: string | null; stem: string | null } {
	if (view.kind === "session") return { projectId: view.projectId, stem: view.stem };
	if (view.kind === "project") return { projectId: view.projectId, stem: null };
	return { projectId: null, stem: null };
}

/** The production port: the store, the route, and the address index. One
 * subscription-visible write per publication; the route and the address index
 * follow it, so their effects never precede the state they describe. */
export function createNavigationViewPort(): SessionViewPort {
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
		publish(publication) {
			switch (publication.kind) {
				case "stage": {
					const address = addressOf(publication.view);
					getStore()
						.getState()
						.stageSession(address.projectId, address.stem, publication.alias !== null);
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
