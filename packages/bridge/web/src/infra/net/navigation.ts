// ============================================================================
// navigation — the app's wiring of the Session component.
//
// The component (`web/src/infra/session/`) owns browser Session selection: the
// committed view, the pending transition and its candidate, creation intents,
// the committed attachment generation, and the cache base. This module is the
// app side of the boundary: it builds the production dependencies (the socket
// singleton, the store-backed view port, the address index, the IndexedDB
// cache, the alias resolver), owns the one application instance, and forwards
// the existing `navigation*` calls to it.
//
// It exists so call sites migrate one commit at a time; the exported names are
// the old module's, and the component contract is the supported surface for
// new code. The facade disappears once every caller holds the instance.
// ============================================================================

import type { Status } from "../../../../src/core/index.ts";
import { lookupSessionId } from "../persist/addressIndex.ts";
import { getEntryCache } from "../persist/entryCache.ts";
import type { CreateOptions, SessionController, SessionDeps, SessionResult, SessionTarget } from "../session/index.ts";
import { createSessionController } from "../session/index.ts";
import { getStore } from "../state/store.ts";
import { getGlobalClient } from "./client.ts";
import { resolveLatestSession } from "./latestSession.ts";
import type { LocalSessionSeed } from "./sessionBoot.ts";
import type { NavigationEvent } from "./viewEvents.ts";
import { createNavigationViewPort } from "./viewPort.ts";

// Re-exported for callers that still name the old types (the component's
// `Session*` names are the supported ones).
export type {
	SessionResult as NavigationResult,
	SessionTarget as NavigationTarget,
	SessionView as NavigationView,
} from "../session/index.ts";

/** The production dependencies: every reach outside the component is here, so
 * the component itself stays injectable and browser-adapter free. */
const productionDeps: SessionDeps = {
	getClient: () => getGlobalClient(),
	port: createNavigationViewPort(),
	lookupSessionId,
	loadSession: async (sessionId) => (await getEntryCache()).loadSession(sessionId),
	// The alias resolution reads the directory slices the store holds
	// (projects, queue) — directory input, not view authority; the seam itself
	// is injectable.
	resolveLatest: (client, projectId) =>
		resolveLatestSession(client, getStore().getState().projects, getStore().getState().queue, projectId),
};

let controller: SessionController = createSessionController(productionDeps);

/** Test seam: replace the application instance with one built from overrides.
 * The replacement happens synchronously (a closed instance publishes nothing),
 * and the returned promise is the old instance's drain — await it when a test
 * needs proof that the previous lifetime ended. */
export function resetNavigationForTests(overrides?: Partial<SessionDeps>): Promise<void> {
	const draining = controller.close();
	controller = createSessionController({ ...productionDeps, ...overrides });
	return draining;
}

/** The document the last cache write for `sessionId` was planned against. */
export function cacheBaseDocFor(sessionId: string, fallbackStatus: Status) {
	return controller.cacheBaseFor(sessionId, fallbackStatus);
}

/** Advance the cache base to the document the pipeline just wrote through. */
export function advanceCacheBase(sessionId: string, doc: Parameters<SessionController["advanceCacheBase"]>[1]): void {
	controller.advanceCacheBase(sessionId, doc);
}

/** The current cache base (tests and diagnostics). */
export function currentCacheBase(): ReturnType<SessionController["currentCacheBase"]> {
	return controller.currentCacheBase();
}

export function navigationOpen(target: SessionTarget, options: { sessionId?: string } = {}): Promise<SessionResult> {
	return controller.open(target, options);
}

export function navigationBoot(target: SessionTarget): Promise<SessionResult> {
	return controller.boot(target);
}

export function navigationLatest(aliasProjectId: string | null = null): Promise<SessionResult> {
	return controller.latest(aliasProjectId);
}

export function navigationBootLatest(aliasProjectId: string | null = null): Promise<SessionResult> {
	return controller.bootLatest(aliasProjectId);
}

export function navigationProject(projectId: string, mode: "navigate" | "boot" = "navigate"): Promise<SessionResult> {
	return controller.showProject(projectId, mode);
}

export function navigationLauncher(mode: "navigate" | "boot" = "navigate"): Promise<SessionResult> {
	return controller.showLauncher(mode);
}

export function navigationCreate(projectId: string, text: string, options?: CreateOptions): Promise<SessionResult> {
	return controller.create(projectId, text, options);
}

export function navigationLocalSeed(seed: LocalSessionSeed): Promise<void> {
	return controller.localSeed(seed);
}

/** The transport pipeline's typed observation delivery: the one seam for the
 * events the component consumes. A live patch is not an observation here —
 * the pipeline publishes it as part of document publication, which the
 * component does not own yet. */
export function navigationObservation(event: NavigationEvent): void {
	if (event.kind === "patch") return;
	controller.observe(event);
}
