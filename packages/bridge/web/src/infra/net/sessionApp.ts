// ============================================================================
// sessionApp — the browser Session component as this application owns it.
//
// The component (`web/src/infra/session/`) is instance-owned and dependency-
// injected. This module is the one place that builds its production
// dependencies (the socket holder, the store-backed view port, the address
// index, the IndexedDB cache, the alias resolver), owns the application
// instance, and disposes it with the document. React and the connection
// lifecycle reach the component here; no feature module holds a client, a
// mirror, or a cache base.
//
// The socket holder lives here too: the connection layer is its only writer,
// the component and the typed RPC seams are its readers. One module owns the
// current client so a reconnect and a Session controller cannot disagree about
// which socket they describe.
// ============================================================================

import type { BridgeClient, ProjectInfo, PullRequestItem } from "../../../../src/model/index.ts";
import type { Route } from "../lib/routes.ts";
import { getEntryCache, lookupSessionId } from "../persist/index.ts";
import type {
	SessionController,
	SessionDeps,
	SessionObservation,
	SessionResult,
	SessionTarget,
} from "../session/index.ts";
import { createSessionController } from "../session/index.ts";
import { getStore } from "../state/index.ts";
import { createBrowserFlushScheduler } from "./browserScheduler.ts";
import { resolveLatestSession } from "./latestSession.ts";
import { type LocalSessionSeed, restoreLocalSession } from "./sessionBoot.ts";
import { createNavigationViewPort, currentSelection } from "./viewPort.ts";

// ---------------------------------------------------------------------------
// The socket holder
// ---------------------------------------------------------------------------

let client: BridgeClient | null = null;

/** The client of the current socket, or null while disconnected. */
export function getSessionClient(): BridgeClient | null {
	return client;
}

/** The connection layer's one write: a new socket, or null when it closed. */
export function setSessionClient(next: BridgeClient | null): void {
	client = next;
}

// ---------------------------------------------------------------------------
// Production dependencies
// ---------------------------------------------------------------------------

/** Everything the component may reach outside itself. Every reach is an
 * adapter here, so the component stays injectable and DOM-free. The wire seam
 * is the current client: it satisfies the component's narrow `SessionWire`
 * structurally and is one value per socket, which is what lets a buffered
 * publication or a pull tell a reconnect from the socket that issued it. */
const productionDeps: SessionDeps = {
	wire: getSessionClient,
	port: createNavigationViewPort(),
	// A controller built against a page that already shows a Session takes the
	// store's selection over once; every later change is its own publication.
	initialSelection: currentSelection,
	lookupSessionId,
	entryCache: () => getEntryCache(),
	scheduler: createBrowserFlushScheduler(),
	// The alias resolution reads the directory slices the store holds
	// (projects, queue) — directory input, not view authority; the seam itself
	// is injectable. With no socket there is nothing to list.
	resolveLatest: (projectId) => {
		const sessionClient = getSessionClient();
		if (sessionClient === null) return Promise.resolve(null);
		return resolveLatestSession(
			sessionClient,
			getStore().getState().projects,
			getStore().getState().queue,
			projectId,
		);
	},
};

// ---------------------------------------------------------------------------
// The application instance
// ---------------------------------------------------------------------------

let controller: SessionController = createSessionController(productionDeps);

/** The live instance. React's ownership cycle may release and re-acquire in
 * one tick (StrictMode's simulated remount), so an instance disposed with the
 * document is recreated on the next acquisition instead of leaving every
 * operation rejected forever. */
function current(): SessionController {
	if (controller.phase === "closed") controller = createSessionController(productionDeps);
	return controller;
}

/** The application's Session controller as it stands (diagnostics and tests:
 * after a drain it reports `closed`; operations recreate through `current()`). */
export function getSessionController(): SessionController {
	return controller;
}

/** The verbs of the committed attachment, or null while the displayed target
 * is provisional (see `SessionController.sessionCommands`). */
export function sessionCommands(): ReturnType<SessionController["sessionCommands"]> {
	return current().sessionCommands();
}

// ---------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------

/** Live React owners of the instance. Selection is browser state that must
 * survive a connection-hook re-run, so the owner is the mounted app tree, not
 * one effect: the instance closes when the last owner releases. */
let owners = 0;

/** Acquire the application instance for a React lifetime. The returned
 * release closes it when the last owner is gone and resolves once the drain
 * finished (or immediately while another owner remains); the close is deferred
 * one microtask so StrictMode's unmount/remount in the same task keeps the
 * selection it just released. */
export function acquireSessionApp(): () => Promise<void> {
	// Acquisition starts a lifetime: a previous owner's drain may have closed
	// the instance, and the remount expects one it can use.
	current();
	owners += 1;
	let released = false;
	return () => {
		if (released) return Promise.resolve();
		released = true;
		owners -= 1;
		if (owners > 0) return Promise.resolve();
		return Promise.resolve().then(async () => {
			if (owners === 0) await disposeSessionApp();
		});
	};
}

/** Replace the application instance. The close is synchronous (a closed
 * instance publishes nothing); the returned promise is the old instance's
 * drain, so a caller that needs proof the previous lifetime ended can await it.
 */
function replaceInstance(overrides?: Partial<SessionDeps>): Promise<void> {
	const draining = controller.close();
	controller = createSessionController({ ...productionDeps, ...overrides });
	return draining;
}

/** Test seam: a fresh application instance with optional dependency
 * overrides. */
export function resetSessionAppForTests(overrides?: Partial<SessionDeps>): Promise<void> {
	return replaceInstance(overrides);
}

/** Dispose the application instance with the document. Reads pass through a
 * closed controller (its snapshot is the terminal state); nothing it decides
 * afterwards reaches the store or the route. */
export async function disposeSessionApp(): Promise<void> {
	await controller.close();
}

// ---------------------------------------------------------------------------
// Selection operations
// ---------------------------------------------------------------------------

export function sessionOpen(target: SessionTarget, options: { sessionId?: string } = {}): Promise<SessionResult> {
	return current().open(target, options);
}

export function sessionBoot(target: SessionTarget): Promise<SessionResult> {
	return current().boot(target);
}

export function sessionLatest(aliasProjectId: string | null = null): Promise<SessionResult> {
	return current().latest(aliasProjectId);
}

export function sessionBootLatest(aliasProjectId: string | null = null): Promise<SessionResult> {
	return current().bootLatest(aliasProjectId);
}

export function sessionShowProject(projectId: string, mode: "navigate" | "boot" = "navigate"): Promise<SessionResult> {
	return current().showProject(projectId, mode);
}

export function sessionShowLauncher(mode: "navigate" | "boot" = "navigate"): Promise<SessionResult> {
	return current().showLauncher(mode);
}

export function sessionCreate(
	projectId: string,
	text: string,
	options?: Parameters<SessionController["create"]>[2],
): Promise<SessionResult> {
	return current().create(projectId, text, options);
}

export function sessionLocalSeed(seed: LocalSessionSeed): Promise<void> {
	return current().localSeed(seed);
}

// ---------------------------------------------------------------------------
// Transport and cache seams
// ---------------------------------------------------------------------------

/** Deliver one typed observation event to the component. */
export function sessionObserve(event: SessionObservation): void {
	current().observe(event);
}

/** A socket ended: drop its buffered publication so it cannot publish through
 * the successor. */
export function sessionInterruptPublication(ended?: BridgeClient): void {
	current().interruptPublication(ended);
}

/** Declare lazy content the rendered view needs. */
export function sessionDemandPulls(items: readonly PullRequestItem[]): void {
	current().demandPulls(items);
}

/** The cache base of the committed observation (tests and diagnostics). */
export function sessionCacheBase(): ReturnType<SessionController["currentCacheBase"]> {
	return current().currentCacheBase();
}

// ---------------------------------------------------------------------------
// Boot policy
// ---------------------------------------------------------------------------

/** The Projects the daemon reports, as the boot policy needs them. */
export interface BootInfo {
	readonly projects: readonly ProjectInfo[];
}

/** Resolve the URL at boot and after every reconnect: an address the daemon
 * does not serve lands on the Launcher, an alias resolves inside its scope,
 * and a Project home with no Session is shown unattached. */
export async function sessionBootRoute(route: Route, info: BootInfo): Promise<void> {
	const known = (projectId: string) => info.projects.some((project) => project.id === projectId);
	if (route.kind === "session") {
		if (known(route.projectId)) await current().boot({ projectId: route.projectId, stem: route.stem });
		else await current().showLauncher("boot");
		return;
	}
	if (route.kind === "alias") {
		const inScope = route.projectId === null || known(route.projectId);
		if (route.alias === "latest" && inScope) await current().bootLatest(route.projectId);
		else await current().showLauncher("boot");
		return;
	}
	if (route.kind === "project") {
		if (known(route.projectId)) await current().showProject(route.projectId, "boot");
		else await current().showLauncher("boot");
		return;
	}
	await current().showLauncher("boot");
}

/** Cache-first boot: read the route's Session from local storage and hand the
 * values to the component, which decides whether they become visible. */
export async function sessionRestoreRoute(route: Route): Promise<void> {
	if (route.kind !== "session") return;
	const seed = await restoreLocalSession(route.projectId, route.stem);
	if (seed !== null) await current().localSeed(seed);
}
