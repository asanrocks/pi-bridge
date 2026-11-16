// ============================================================================
// navigation — the retired name for the application's Session component.
//
// The component (`web/src/infra/session/`) owns browser Session selection; the
// application instance and its boot policy live in `sessionApp.ts`. This module
// only forwards the old names while their call sites migrate. It is deleted
// with the last caller; new code imports `sessionApp.ts` (production) or
// `session/index.ts` (the component contract).
// ============================================================================

import type { BridgeClient, PullRequestItem } from "../../../../src/core/index.ts";
import type { CreateOptions, SessionResult, SessionTarget } from "../session/index.ts";
import {
	sessionBoot,
	sessionBootLatest,
	sessionCreate,
	sessionDemandPulls,
	sessionInterruptPublication,
	sessionLatest,
	sessionLocalSeed,
	sessionObserve,
	sessionOpen,
	sessionShowLauncher,
	sessionShowProject,
} from "./sessionApp.ts";
import type { LocalSessionSeed } from "./sessionBoot.ts";

/** @deprecated Import the `Session*` names from `sessionApp.ts`. */
/** @deprecated Import `SessionTarget` from the component contract. */
export type {
	SessionResult as NavigationResult,
	SessionTarget as NavigationTarget,
	SessionView as NavigationView,
} from "../session/index.ts";
/** @deprecated Use `resetSessionAppForTests`. */
/** @deprecated Use `sessionCacheBase`. */
export {
	resetSessionAppForTests as resetNavigationForTests,
	sessionCacheBase as currentCacheBase,
} from "./sessionApp.ts";

/** @deprecated Use `sessionOpen`. */
export function navigationOpen(target: SessionTarget, options: { sessionId?: string } = {}): Promise<SessionResult> {
	return sessionOpen(target, options);
}

/** @deprecated Use `sessionBoot`. */
export function navigationBoot(target: SessionTarget): Promise<SessionResult> {
	return sessionBoot(target);
}

/** @deprecated Use `sessionLatest`. */
export function navigationLatest(aliasProjectId: string | null = null): Promise<SessionResult> {
	return sessionLatest(aliasProjectId);
}

/** @deprecated Use `sessionBootLatest`. */
export function navigationBootLatest(aliasProjectId: string | null = null): Promise<SessionResult> {
	return sessionBootLatest(aliasProjectId);
}

/** @deprecated Use `sessionShowProject`. */
export function navigationProject(projectId: string, mode: "navigate" | "boot" = "navigate"): Promise<SessionResult> {
	return sessionShowProject(projectId, mode);
}

/** @deprecated Use `sessionShowLauncher`. */
export function navigationLauncher(mode: "navigate" | "boot" = "navigate"): Promise<SessionResult> {
	return sessionShowLauncher(mode);
}

/** @deprecated Use `sessionCreate`. */
export function navigationCreate(projectId: string, text: string, options?: CreateOptions): Promise<SessionResult> {
	return sessionCreate(projectId, text, options);
}

/** @deprecated Use `sessionLocalSeed`. */
export function navigationLocalSeed(seed: LocalSessionSeed): Promise<void> {
	return sessionLocalSeed(seed);
}

/** @deprecated Use `sessionObserve`. */
export function navigationObservation(event: Parameters<typeof sessionObserve>[0]): void {
	sessionObserve(event);
}

/** @deprecated Use `sessionInterruptPublication`. */
export function navigationInterruptPublication(ended?: BridgeClient): void {
	sessionInterruptPublication(ended);
}

/** @deprecated Use `sessionDemandPulls`. */
export function navigationDemandPulls(items: readonly PullRequestItem[]): void {
	sessionDemandPulls(items);
}
