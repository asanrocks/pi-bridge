// ============================================================================
// navigation — the one owner of browser Session selection (ADR 18).
//
// Opening a Session, creating one, resolving an alias, showing a Project home,
// and leaving a view are *transitions*, not free-standing RPCs. A transition
// captures its endpoint, client, and target when it starts; its continuations
// use those captures instead of asking "which endpoint/view is active now", so
// an older operation can never publish into a newer one's endpoint, cache
// scope, or selected view.
//
// The controller owns:
//   - `current`: the committed selection (endpoint, client, observation);
//   - `pending`: at most one transition acquiring an observation;
//   - publication: one `publish` path writes the store address, the durable
//     Session id, the address index, the route, and the Project-scoped
//     catalogue, so no RPC wrapper, boot path, or push handler writes one of
//     them on its own.
//
// BridgeClient keeps correlation, leases, and Mirrors. The push pipeline writes
// Document content, cache records, and UI-key migrations for the observation
// this controller names; it publishes no navigation state. That split is what
// makes selection single-owner.
//
// Commit-then-release: the previous observation keeps its lease until the new
// one's initial sync establishes authority, so a failed open leaves the view
// exactly as it was and nothing is orphaned on the server. A superseded
// transition releases only its own lease.
// ============================================================================

import {
	type BridgeClient,
	type ClientObservation,
	type DocumentMirror,
	type ImageContent,
	type ModelRef,
	type PrefixCursor,
	type PullRequestItem,
	planPull,
	type RpcReply,
	type SessionAddress,
	type SessionRef,
	sessionOf,
} from "../../../../src/core/index.ts";
import { writeRoute } from "../lib/routes.ts";
import { rememberAddress } from "../persist/addressIndex.ts";
import { backendOf, getStore, selectSessionPages } from "../state/store.tsx";
import { registrationHeld } from "./binding.ts";
import { refreshDirectory } from "./directory.ts";

/** A committed selection. `observation` is null on a Project home or launcher. */
export interface Selection {
	endpointId: string;
	client: BridgeClient;
	observation: ClientObservation | null;
}

interface Transition {
	endpointId: string;
	client: BridgeClient;
	/** Null until an alias or a creation supplies the allocated address. */
	projectId: string | null;
	stem: string | null;
	/** The registration that owned the Project when the address became known
	 * (ADR 18). Preparation can await a cache read and an alias can await
	 * discovery, and a Worker can be replaced meanwhile; the acquisition and the
	 * request both name this value, so the transition cannot silently bind to the
	 * replacement. */
	authorization: string | null;
	observation: ClientObservation | null;
	/** Superseded or explicitly abandoned: it may clean up, never publish. */
	cancelled: boolean;
	committed: boolean;
	finished: Promise<void>;
	finish: () => void;
	alias?: "latest";
}

/** How a navigation transition ended. Callers must branch on this rather than
 * on a wire reply: a superseded transition describes work that no longer
 * belongs to the view on screen, and a failure carries its own message so no
 * caller has to read one out of a fabricated RPC frame. */
export type TransitionResult =
	/** The view is committed. A launcher or Project home carries no Session. */
	| { outcome: "committed"; session: SessionRef | null }
	| { outcome: "failed"; error: string }
	/** A newer navigation superseded this one; it published nothing. */
	| { outcome: "superseded" };

let current: Selection | null = null;
let pending: Transition | null = null;

/** The committed selection, if any. */
export function currentSelection(): Selection | null {
	return current;
}

/** The committed Session address, or null at a Project home / launcher. */
export function currentAddress(): SessionAddress | null {
	return current?.observation?.address ?? null;
}

/**
 * The explicit target a Session command must carry. Commands never infer their
 * Session from an observation, so this is the only place the UI's selection is
 * read: at the start of a user action.
 */
export function currentTarget(): {
	target: { projectId: string; stem: string; authorization: string };
	client: BridgeClient;
} {
	const selection = current;
	if (!selection?.observation) throw new Error("No observed session");
	const observation = selection.observation;
	if (observation.authorization === null) {
		throw new Error(`Project ${observation.address.projectId} is not served by a live registration`);
	}
	return {
		client: selection.client,
		target: {
			projectId: observation.address.projectId,
			stem: observation.address.stem,
			authorization: observation.authorization,
		},
	};
}

/**
 * The registration a Project-level operation should name: the committed view's
 * binding when it addresses the same Session, otherwise the registration that
 * listed the row, otherwise the directory's current owner. A stale view must not
 * close or archive a replacement Worker's Session (ADR 18).
 *
 * `client` is the caller's captured client — the operation is composed for one
 * endpoint, so its binding must come from that endpoint's directory, not from
 * whichever selection happens to be committed.
 */
export function authorizationFor(client: BridgeClient, projectId: string, stem: string): string | null {
	const selection = current;
	const observation = selection?.observation;
	if (
		selection?.client === client &&
		observation?.address.projectId === projectId &&
		observation.address.stem === stem
	) {
		return observation.authorization;
	}
	// A history row the tab is not showing: its page records the registration
	// whose listing produced it. Without that, a close would be composed against
	// whichever registration owns the Project by then.
	const page = selectSessionPages(getStore().getState())[projectId];
	if (page?.kind === "ready") return page.authorization;
	return client.authorizationOf(projectId);
}

/** True while the committed observation's registration still owns its address.
 * A Worker replaced under the same Project name makes the view rebind instead
 * of commanding a different Session (ADR 18). */
export function bindingCurrent(): boolean {
	const selection = current;
	if (!selection?.observation) return false;
	const authorization = selection.observation.authorization;
	if (authorization === null) return false;
	return registrationHeld(selection.client, selection.observation.address.projectId, authorization);
}

/** A directory refresh must defer to user navigation. If that navigation fails,
 * rebind only the same retained selection; a newer selection owns its own open. */
export async function rebindCurrent(
	endpointId: string,
	client: BridgeClient,
	reopen: (address: SessionAddress) => Promise<void>,
): Promise<void> {
	const selection = current;
	if (!selection?.observation || selection.endpointId !== endpointId || selection.client !== client) return;
	while (pending !== null && current === selection) await pending.finished;
	if (current !== selection || bindingCurrent()) return;
	const address = selection.observation.address;
	if (client.authorizationOf(address.projectId) === null) return;
	await reopen(address);
}

/** The observation this tab follows on that endpoint and client, or null when it
 * follows a Project home, the launcher, or another connection. A command that
 * began from a view names this value, so a later completion can require the
 * exact observation it started on. */
export function shownObservation(endpointId: string, client: BridgeClient): ClientObservation | null {
	const selection = current;
	if (!selection || selection.endpointId !== endpointId || selection.client !== client) return null;
	return selection.observation;
}

/** True for an observation whose frames the UI may consider: the committed one,
 * which keeps painting while a successor acquires, and the candidate, whose
 * initial sync is what establishes the successor's authority. A frame from any
 * other observation reaches only its own Mirror. */
export function ownsObservation(endpointId: string, observationId: string): boolean {
	const transition = pending;
	if (transition !== null && transition.endpointId === endpointId && transition.observation?.id === observationId) {
		return true;
	}
	const selection = current;
	return selection !== null && selection.endpointId === endpointId && selection.observation?.id === observationId;
}

/** The committed Mirror. A writer that publishes must use this, never a
 * candidate's, or a queued write can paint an observation that has not
 * established authority yet. */
export function committedMirror(): DocumentMirror | null {
	return current?.observation?.mirror ?? null;
}

/** The committed observation's identity and facts, for a writer that must bind
 * its output to the owner that produced it. */
export function committedObservationRef(): {
	endpointId: string;
	observationId: string;
	address: SessionAddress;
	session: SessionRef | null;
	authorization: string | null;
} | null {
	const selection = current;
	const observation = selection?.observation;
	if (!selection || !observation) return null;
	return {
		endpointId: selection.endpointId,
		observationId: observation.id,
		address: observation.address,
		session: observation.session,
		authorization: observation.authorization,
	};
}

/**
 * An address-bearing frame arrived. If it belongs to the transition being
 * acquired, this is the moment authority is established: commit it and release
 * the previous observation. A frame for the committed observation only refreshes
 * its Session reference. Returns true when the frame is the current view's.
 */
export function commitFromFrame(endpointId: string, observationId: string, session: SessionRef): boolean {
	const transition = pending;
	if (
		transition !== null &&
		transition.endpointId === endpointId &&
		transition.observation?.id === observationId &&
		!transition.cancelled
	) {
		transition.observation.session = session;
		commit(transition);
		return true;
	}
	const selection = current;
	if (selection && selection.endpointId === endpointId && selection.observation?.id === observationId) {
		if (selection.observation) selection.observation.session = session;
		return true;
	}
	return false;
}

export interface OpenOptions {
	cursor?: PrefixCursor;
	force?: boolean;
	/** Work that must complete before the observation is acquired: a cache read
	 * whose result supplies the prefix cursor and the seed. It runs *inside* the
	 * transition, so a newer navigation can supersede it. The transition still
	 * exists while it waits, so the user's next view change cancels this one
	 * instead of racing it. */
	prepare?: (address: SessionAddress) => Promise<PreparedOpen | null>;
}

/** What `OpenOptions.prepare` produces: the cache-derived cursor and the seeding
 * step for the observation's Mirror. */
export interface PreparedOpen {
	cursor?: PrefixCursor;
	seed?: (mirror: DocumentMirror) => void;
}

/**
 * Resolve-or-activate a Session and follow it. The previous selection remains
 * committed until this one's initial sync arrives; a failed or superseded open
 * releases only its own observation. Re-opening the address already followed
 * (same registration, unless `force`) is a no-op: its Mirror continues.
 */
export function openSession(
	endpointId: string,
	client: BridgeClient,
	projectId: string,
	stem: string,
	options: OpenOptions = {},
): Promise<TransitionResult> {
	return openTarget(endpointId, client, { kind: "address", projectId, stem }, options);
}

/**
 * Follow an address that must be discovered first (the `/@latest` alias,
 * ADR 13). Discovery runs *inside* the transition, so a newer navigation
 * supersedes it before any observation is acquired and before any route or
 * store write can publish its result (ADR 18).
 *
 * `prepare` runs after discovery and before acquisition: the cache read needs
 * the resolved address, and it must be cancellable for the same reason.
 */
export function openResolvedSession(
	endpointId: string,
	client: BridgeClient,
	resolve: () => Promise<SessionAddress | null>,
	options: {
		alias?: "latest";
		prepare?: (address: SessionAddress) => Promise<PreparedOpen | null>;
	} = {},
): Promise<TransitionResult> {
	return openTarget(endpointId, client, { kind: "resolve", resolve }, options);
}

/** One open: either a known address or a discovery step that produces one. */
type OpenTarget =
	| { kind: "address"; projectId: string; stem: string }
	| { kind: "resolve"; resolve: () => Promise<SessionAddress | null> };

type OpenTargetOptions = OpenOptions & { alias?: "latest" };

/**
 * The single open path. Supersession, binding capture, discovery, preparation,
 * and acquisition happen in one order, so the known-address and alias forms
 * cannot drift apart.
 */
async function openTarget(
	endpointId: string,
	client: BridgeClient,
	target: OpenTarget,
	options: OpenTargetOptions = {},
): Promise<TransitionResult> {
	// Every navigation action supersedes the acquisition in flight, including the
	// no-op re-open of the committed address: the user has chosen a view, so an
	// older open must not commit over it later.
	supersedePending();
	if (target.kind === "address" && !options.force && reusesCommitted(endpointId, client, target)) {
		const session = current?.observation?.session ?? null;
		if (session) publish({ kind: "session", endpointId, client, ref: session });
		return { outcome: "committed", session };
	}

	const transition =
		target.kind === "address"
			? beginTransition(endpointId, client, target.projectId, target.stem)
			: beginTransition(endpointId, client, null, null);
	transition.alias = options.alias;

	if (target.kind === "resolve") {
		let address: SessionAddress | null;
		try {
			address = await target.resolve();
		} catch (err) {
			endTransition(transition);
			throw err;
		}
		if (transition.cancelled) return supersededResult(transition);
		if (address === null) {
			endTransition(transition);
			return { outcome: "failed", error: "No session to open" };
		}
		transition.projectId = address.projectId;
		transition.stem = address.stem;
		// Captured once the Project is known: a replacement registration during
		// discovery must refuse this open rather than serve it (ADR 18).
		transition.authorization = client.authorizationOf(address.projectId);
	}

	// Without preparation there is nothing to await: acquiring synchronously keeps
	// the observation (and its initial sync) ordered before the caller's reply.
	if (options.prepare === undefined) return acquire(transition, null, options.cursor);
	const prepared = await prepare(transition, options.prepare);
	if (prepared.superseded) return supersededResult(transition);
	return acquire(transition, prepared.value, options.cursor);
}

/** True while the committed observation already shows this address under a
 * registration that still owns it. A re-open would discard a Mirror that is
 * already right. */
function reusesCommitted(
	endpointId: string,
	client: BridgeClient,
	target: { projectId: string; stem: string },
): boolean {
	const selection = current;
	return (
		selection !== null &&
		selection.endpointId === endpointId &&
		selection.client === client &&
		selection.observation?.address.projectId === target.projectId &&
		selection.observation.address.stem === target.stem &&
		bindingCurrent()
	);
}

/**
 * Create a Session, then observe the address the creation allocated, as one
 * transition. A newer navigation supersedes creation: the admitted turn keeps
 * running, but this transition does not observe it, so no abandoned view holds
 * demand.
 */
export async function createSession(
	endpointId: string,
	client: BridgeClient,
	projectId: string,
	text: string,
	options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
): Promise<TransitionResult> {
	const transition = beginTransition(endpointId, client, projectId, null);
	let reply: RpcReply;
	try {
		reply = await client.newSession(projectId, text, options, transition.authorization);
	} catch (err) {
		endTransition(transition);
		throw err;
	}
	if (transition.cancelled) {
		// Superseded while the prompt was admitted. Creation is not undone, but a
		// view nobody owns must not acquire an observation.
		endTransition(transition);
		return { outcome: "superseded" };
	}
	if (!reply.ok) {
		endTransition(transition);
		return { outcome: "failed", error: String(reply.error ?? "Session creation failed") };
	}
	const ref = sessionOf(reply);
	if (!ref) {
		endTransition(transition);
		return { outcome: "failed", error: "Session creation returned no address" };
	}
	transition.projectId = ref.projectId;
	transition.stem = ref.stem;
	const observation = client.beginObservation(ref.projectId, ref.stem, transition.authorization);
	transition.observation = observation;
	return settle(transition);
}

/** Show a Project home: release the followed Session, keep no observation. Any
 * acquisition in flight is superseded — a Project home is a navigation away from
 * the Session an open was acquiring, so that open must not commit later. */
export function selectProject(endpointId: string, client: BridgeClient): void {
	supersedePending();
	releaseCurrent();
	current = { endpointId, client, observation: null };
}

/**
 * Show a Project home and publish it: the controller owns the store address and
 * the route, so no caller can leave selection and URL disagreeing (ADR 18).
 */
export function showProject(endpointId: string, client: BridgeClient, projectId: string): void {
	selectProject(endpointId, client);
	publish({ kind: "project", endpointId, client, projectId });
}

/**
 * Leave a Session the user just destroyed, but only while the tab still shows
 * the observation the command was composed on. A close or archive reports
 * success later, and by then the user may be looking at another Session,
 * another Project, another daemon, or a *new observation of the same address*
 * (the old runtime ended and the view was re-opened). Those are not the view
 * that was closed, so an address comparison is not enough: the originating
 * observation must still be the committed one. `observation` is null when the
 * command came from a history row rather than the shown Session, which also
 * means it owns no view to leave.
 *
 * Returns whether the view was actually moved.
 */
export function leaveClosedSession(
	endpointId: string,
	client: BridgeClient,
	projectId: string,
	stem: string,
	observation: ClientObservation | null,
): boolean {
	const selection = current;
	if (observation === null || selection === null) return false;
	if (selection.endpointId !== endpointId || selection.client !== client) return false;
	if (selection.observation !== observation) return false;
	if (observation.address.projectId !== projectId || observation.address.stem !== stem) return false;
	showProject(endpointId, client, projectId);
	return true;
}

/** Leave the view entirely (launcher), releasing the followed observation and
 * superseding any acquisition in flight. */
export function clear(): void {
	supersedePending();
	releaseCurrent();
	current = null;
}

/** Leave for the launcher and publish it (ADR 18: the controller owns both). */
export function showLauncher(): void {
	clear();
	publish({ kind: "launcher" });
}

/** Release the committed observation when its endpoint stops being routed. The
 * socket stays open; only the observation and its lazy demand end, so the
 * Worker's idle policy applies (ADR 18). An acquisition this endpoint had in
 * flight is superseded too: nothing may commit into the endpoint being left. */
export function releaseEndpoint(endpointId: string): void {
	const transition = pending;
	if (transition !== null && transition.endpointId === endpointId) cancel(transition);
	if (current?.endpointId !== endpointId) return;
	releaseCurrent();
	current = null;
}

/**
 * The Worker ended an observation because its Manager was disposed. Only the
 * view that followed that observation is invalidated: a pending acquisition is
 * cancelled, and a committed Session lands on its Project home (or the
 * launcher when the Project is gone) so it cannot mutate through a Mirror that
 * no longer receives state. Frames and releases for any other observation are
 * ignored.
 *
 * Returns true when this call invalidated the current or pending view.
 */
export function observationEnded(endpointId: string, observationId: string): boolean {
	const transition = pending;
	if (transition !== null && transition.endpointId === endpointId && transition.observation?.id === observationId) {
		cancel(transition);
		return true;
	}
	const selection = current;
	if (!selection || selection.endpointId !== endpointId || selection.observation?.id !== observationId) return false;
	const client = selection.client;
	const projectId = selection.observation.address.projectId;
	const known = backendOf(getStore().getState(), endpointId).projects.some((project) => project.id === projectId);
	releaseCurrent();
	current = null;
	if (known) publish({ kind: "project", endpointId, client, projectId });
	else publish({ kind: "launcher" });
	return true;
}

/**
 * One observation's pull demand, resolved against the committed view only. A
 * pull racing a navigation must not fetch into a Mirror nobody shows.
 */
export function pullRequestsReady(): { client: BridgeClient; observation: ClientObservation } | null {
	const selection = current;
	if (!selection?.observation) return null;
	return { client: selection.client, observation: selection.observation };
}

/** Filter a pull batch against the committed Mirror. Pull results land in the
 * committed observation's Mirror, so a candidate's seed must not suppress them. */
export function planCurrentPull(pendingPull: PullRequestItem[], loading: ReadonlySet<string>): PullRequestItem[] {
	const mirror = committedMirror();
	if (!mirror) return [];
	return planPull(pendingPull, mirror, loading);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** A view the controller has accepted: the launcher, a Project home, or a
 * committed Session. */
type PublishedView =
	| { kind: "launcher" }
	| { kind: "project"; endpointId: string; client: BridgeClient; projectId: string }
	| { kind: "session"; endpointId: string; client: BridgeClient; ref: SessionRef; alias?: "latest" };

/**
 * Publish an accepted view: the store address, the durable Session id, the
 * address index, the route, and the Project-scoped catalogue. Every producer
 * of a selection ends here, so no RPC wrapper, boot path, or push handler can
 * leave selection and URL disagreeing (ADR 18).
 */
function publish(view: PublishedView): void {
	const store = getStore();
	if (view.kind === "launcher") {
		// The launcher has no Session: clear every session-scoped field, including
		// the alias flag and the address.
		store.getState().clearCurrentSession();
		writeRoute({ kind: "launcher" });
		return;
	}
	if (view.kind === "project") {
		// A Project home is an explicit navigation: it leaves the alias view (ADR 13).
		store.getState().setAddressViaAlias(false);
		store.getState().setCurrentSession(view.projectId, null);
		writeRoute({ kind: "project", endpointId: view.endpointId, projectId: view.projectId });
		// The Project home composes against one Worker, so its model picker is
		// scoped to that Worker's catalogue (ADR 18).
		void refreshDirectory(view.endpointId, view.client, view.projectId).catch(() => {});
		return;
	}
	const ref = view.ref;
	// Address first, then the durable id: setCurrentSession unbinds a stale id on
	// an address change, so the pair must land in this order.
	store.getState().setCurrentSession(ref.projectId, ref.stem);
	store.getState().setActiveSessionId(ref.sessionId);
	rememberAddress(view.endpointId, ref.projectId, ref.stem, ref.sessionId);
	store.getState().setAddressViaAlias(view.alias !== undefined);
	writeRoute(
		view.alias
			? { kind: "alias", alias: view.alias, endpointId: view.endpointId }
			: { kind: "session", endpointId: view.endpointId, projectId: ref.projectId, stem: ref.stem },
	);
	void refreshDirectory(view.endpointId, view.client, ref.projectId).catch(() => {});
}

function beginTransition(
	endpointId: string,
	client: BridgeClient,
	projectId: string | null,
	stem: string | null,
): Transition {
	// A newer transition supersedes the older one: it releases its own lease and
	// can never publish. Selection itself is untouched until a commit.
	if (pending !== null) cancel(pending);
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const transition: Transition = {
		endpointId,
		client,
		projectId,
		stem,
		// Captured here, before any await, when the address is already known: a
		// Worker replaced during preparation must fail this transition rather than
		// inherit its successor's Project. A discovered address captures its
		// binding once discovery resolves (see `openTarget`).
		authorization: projectId === null ? null : client.authorizationOf(projectId),
		observation: null,
		cancelled: false,
		committed: false,
		finished,
		finish,
	};
	pending = transition;
	return transition;
}

/** The outcome of a preparation step. `superseded` is distinct from an empty
 * preparation: a failed cache read still opens (full replace), while a
 * superseded transition acquires nothing and must not fall back over the newer
 * selection. */
interface PreparedStep {
	superseded: boolean;
	value: PreparedOpen | null;
}

/** Run a preparation step inside the transition. */
async function prepare(
	transition: Transition,
	run: ((address: SessionAddress) => Promise<PreparedOpen | null>) | undefined,
): Promise<PreparedStep> {
	const projectId = transition.projectId;
	const stem = transition.stem;
	if (run === undefined || projectId === null || stem === null) {
		return { superseded: transition.cancelled, value: null };
	}
	let value: PreparedOpen | null = null;
	try {
		value = await run({ projectId, stem });
	} catch {
		// A failed cache read costs a cursor, not the navigation: open without one
		// and take the server's full replace.
		value = null;
	}
	return { superseded: transition.cancelled, value };
}

/** Acquire the transition's observation and settle it.
 *
 * The Mirror seed is applied to the *new* observation before the request goes
 * out, so the initial-sync delta lands there and no candidate slot exists. */
function acquire(
	transition: Transition,
	prepared: PreparedOpen | null,
	cursor?: PrefixCursor,
): Promise<TransitionResult> {
	const projectId = transition.projectId;
	const stem = transition.stem;
	if (projectId === null || stem === null) {
		endTransition(transition);
		return Promise.resolve({ outcome: "failed", error: "No session address" });
	}
	const observation = transition.client.beginObservation(
		projectId,
		stem,
		transition.authorization,
		prepared?.cursor ?? cursor,
	);
	transition.observation = observation;
	prepared?.seed?.(observation.mirror);
	return settle(transition);
}

function supersededResult(transition: Transition): TransitionResult {
	// Nothing was acquired, so there is nothing to release.
	endTransition(transition);
	return { outcome: "superseded" };
}

/** Await a transition's observation and settle it: commit on success, release
 * on failure or supersession. Never publishes for a superseded transition. */
async function settle(transition: Transition): Promise<TransitionResult> {
	const observation = transition.observation;
	if (!observation) {
		return { outcome: "failed", error: "missing observation" };
	}

	let reply: RpcReply;
	try {
		reply = await observation.reply;
	} catch (err) {
		transition.client.releaseObservation(observation);
		endTransition(transition);
		throw err;
	}

	if (transition.cancelled) {
		transition.client.releaseObservation(observation);
		return { outcome: "superseded" };
	}
	if (!reply.ok) {
		transition.client.releaseObservation(observation);
		endTransition(transition);
		return { outcome: "failed", error: String(reply.error ?? "Open failed") };
	}
	// The address-bearing frame commits before the reply; a reply-only success
	// (no frame observed) still carries the Session reference.
	if (!transition.committed) {
		observation.session = sessionOf(reply) ?? observation.session;
		commit(transition);
	}
	return { outcome: "committed", session: observation.session };
}

function commit(transition: Transition): void {
	transition.committed = true;
	endTransition(transition);
	const previous = current;
	current = {
		endpointId: transition.endpointId,
		client: transition.client,
		observation: transition.observation,
	};
	// Authority is established: publish the address, its durable identity, the
	// route, and the Project-scoped catalogue in one place (ADR 18).
	const ref = transition.observation?.session ?? null;
	if (ref !== null) {
		publish({
			kind: "session",
			endpointId: transition.endpointId,
			client: transition.client,
			ref,
			alias: transition.alias,
		});
	}
	// Release the view this one replaced only now: its access and lazy demand end
	// after the successor's authority is established.
	if (previous?.observation && previous.observation !== transition.observation) {
		previous.client.releaseObservation(previous.observation);
	}
}

function cancel(transition: Transition): void {
	transition.cancelled = true;
	endTransition(transition);
	if (transition.observation) transition.client.releaseObservation(transition.observation);
}

/** Supersede the acquisition in flight, if any: it may clean up, never publish.
 * Every navigation action calls this, so "stop following what is being opened"
 * cannot be forgotten by one path. */
function supersedePending(): void {
	if (pending !== null) cancel(pending);
}

function endTransition(transition: Transition): void {
	if (pending === transition) pending = null;
	transition.finish();
}

function releaseCurrent(): void {
	const selection = current;
	if (selection?.observation) selection.client.releaseObservation(selection.observation);
}

/** Test seam: forget all selection state (a new tab, or an unmounted app). */
export function resetNavigation(): void {
	if (pending !== null) cancel(pending);
	releaseCurrent();
	current = null;
	pending = null;
}
