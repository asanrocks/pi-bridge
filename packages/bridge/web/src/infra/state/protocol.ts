// ============================================================================
// Protocol slice — store state driven by the wire and the daemon: the
// Document mirror, the connection state machine, the address this tab is
// watching (architecture.md §2), and the daemon registries (Projects, active sessions,
// models, sidebar folder pages). Everything here is a projection of
// protocol state, not user view state.
// Browser-safe: no node:* imports, no DOM.
// ============================================================================

import type { StateCreator } from "zustand/vanilla";
import type { BuildStamp } from "../../../../src/core/build-identity.ts";
import type { Document } from "../../../../src/core/document/contract.ts";
import type {
	DaemonInfo,
	Failure,
	ModelInfo,
	PinnedModelInfo,
	ProjectInfo,
	SessionAddress,
	SessionInfo,
	SessionListCursor,
	SessionOutcome,
	SessionRef,
} from "../../../../src/core/protocol/contract.ts";
import { compareQueueRows } from "../../../../src/model/index.ts";
import type { ComposerDraft } from "./composer.ts";
import type { ClientStore } from "./store.ts";

// ---------------------------------------------------------------------------
// Connection state — drives the TopBar chip (always-on) and the Launcher's
// full-panel down states. A discriminated union so renderers switch on kind.
// `connecting` = first attempt, never yet connected. `reconnecting` = dropped
// after a successful connect, attempt < threshold. `unreachable` = attempts
// exhausted (still auto-retrying, but loud). `init_failed` = WS opened but
// the init RPC (getDaemonInfo + listActiveSessions) failed — distinct from
// unreachable. `build_mismatch` = the daemon answers, but it runs another build
// than the one this app was compiled with; it is not a connection problem, so
// nothing retries. `auth_required` = the daemon challenged for its optional
// password and the client has none (or the remembered one was rejected); the
// auth dialog owns the remedy, so nothing auto-retries until it is submitted.
// ---------------------------------------------------------------------------

export type ConnectionState =
	| { kind: "connecting" }
	| { kind: "connected" }
	| { kind: "reconnecting"; attempt: number }
	| { kind: "unreachable"; attempt: number }
	| { kind: "init_failed"; error: string }
	| { kind: "auth_required"; failed: boolean }
	/** `daemon` is null when the reply carried no build at all — a daemon older
	 * than the field, which is the same verdict as another commit. `retried` says
	 * this document already reloaded into that build and still disagrees, so the
	 * panel states the stuck case instead of offering the same reload again. */
	| { kind: "build_mismatch"; daemon: BuildStamp | null; app: BuildStamp; retried: boolean };

// ---------------------------------------------------------------------------
// Sidebar folder pages — lazily fetched per-Project session lists for the
// sidebar's folder tree (architecture.md §2). Pure UI cache, keyed by projectId, fetched
// on first expand.
// ---------------------------------------------------------------------------

/** How current a cached listing is. `due` = a queue delta invalidated it and no
 * refetch has started; `refreshing` = the refetch is in flight over the rows
 * still on screen; `fresh` = the reply describes the listing as it is now. The
 * rows stay visible through invalidation, because blanking the rail for one
 * round trip reads as a flash (architecture.md §2). */
export type ListingFreshness = "fresh" | "due" | "refreshing";

export type SessionFolderPage =
	| { kind: "loading" }
	| { kind: "error" }
	| {
			kind: "ready";
			sessions: SessionInfo[];
			hasMore: boolean;
			nextCursor: SessionListCursor | null;
			freshness: ListingFreshness;
	  };

// ---------------------------------------------------------------------------
// Agent directories — the spawned rows a folder asks for by name. History is
// the Project's own directory, so a spawned Session is never in a page; a
// folder that draws a tree asks for the spawner's direct children instead
// (architecture.md §2, the directory hint). One entry per
// (projectId, spawner stem): a spawner's fan-out is small, so the reply is the
// whole directory and there is no cursor.
// ---------------------------------------------------------------------------

export type AgentRows =
	| { kind: "loading" }
	| { kind: "error" }
	| { kind: "ready"; sessions: SessionInfo[]; freshness: ListingFreshness };

/** The cache key of one agent directory. NUL cannot appear in a stem, so the
 * pair cannot collide with another. */
export function agentRowsKey(projectId: string, parentStem: string): string {
	return `${projectId}\u0000${parentStem}`;
}

// ---------------------------------------------------------------------------
// Settle notices — the queue-wide completion signal (host/runtime.md §Queue publication).
//
// A queue delta is a sampled state, so a run shorter than the publication
// interval may never appear as running. A settle is therefore its own frame,
// forwarded immediately with how the execution ended; these notices are the
// small hand-off between the push pipeline (which files them) and the
// notification hook (which drains them and decides what counts as news).
// ---------------------------------------------------------------------------

export interface SettlementNotice {
	/** Monotone within one Connection: the hook drains by sequence, so a notice
	 * written while a render was pending is never announced twice. */
	seq: number;
	session: SessionRef;
	/** How the execution ended, reported rather than judged upstream. */
	outcome: SessionOutcome;
	name?: string;
}

/** How many notices the store retains. The hook drains synchronously after each
 * write, so this only bounds memory while nothing is subscribed. */
const SETTLEMENT_LOG_LIMIT = 32;

/** One address's identity in the unread list. */
export function addressKeyOf(address: { projectId: string; stem: string }): string {
	return `${address.projectId}\u0000${address.stem}`;
}

/** The unread list after this page read `address`: attaching a Session clears its
 * novelty. Returns the same array when there is nothing to drop, so a no-op
 * attach cannot re-render its subscribers. */
function readUnread(list: string[], address: SessionAddress | null): string[] {
	if (address === null) return list;
	const key = addressKeyOf(address);
	return list.includes(key) ? list.filter((entry) => entry !== key) : list;
}

// ---------------------------------------------------------------------------
// Slice shape
// ---------------------------------------------------------------------------

/** How the published document relates to the rendered address — the loading
 * tri-state's source. `authoritative`: confirmed by an address-bearing
 * initial sync (live patches after it extend the committed document).
 * `seeded`: the address's own last-known state painted from the local cache,
 * awaiting the initial sync. `staged`: not this address's document — the
 * previous view's document under an optimistically staged address, or the
 * empty placeholder — nothing may be asserted on its behalf. */
export type DocAuthority = "authoritative" | "seeded" | "staged";

/** One Project a withdrawn Worker took with it (a `worker_unavailable` push),
 * with the failure that ended the link. Not part of the aggregate: the Daemon
 * states a loss once, when it happens, and the aggregate only ever states what
 * is served now. */
export interface UnavailableProject {
	projectId: string;
	failure: Failure;
}

export interface ProtocolSlice {
	// Document — replaced on every change. ADR 08 root-flip makes Object.is
	// the change signal for all selectors.
	document: Document;
	/** Durable session id of `document` (core/sync.md) — the cache key, set from
	 * initial-sync frames or the boot-time local restore; live patches do not
	 * repeat it. Null when not attached or the session has no id yet. */
	activeSessionId: string | null;
	/** Monotonic revision of `document`: the wire pipeline publishes the
	 * mirror's revision with each flush (wholesale replaces and same-id
	 * entry-root replacements — content changes the structural ViewModel cache
	 * key cannot see); publishers that replace the document outside the mirror
	 * (cache restore, cache seeding) advance the counter by one, so every
	 * publication pairs the document with a revision that changed. The
	 * projection cache compares against the previous key only, so the two
	 * counters can never produce a false hit. */
	docRevision: number;
	/** How the published document relates to the rendered address
	 * (`DocAuthority`) — the loading tri-state's source. */
	docAuthority: DocAuthority;
	connection: ConnectionState;

	// Attachment state — the address this tab is watching (architecture.md §2)
	currentProjectId: string | null;
	/** Relative stem of the open session, or null on the Project home. */
	currentStem: string | null;

	/** Sidebar folder pages (architecture.md §2), keyed by projectId. Absent = never
	 * expanded (fetch on expand); reset on reconnect. */
	sessionPages: Record<string, SessionFolderPage>;
	/** Spawned rows fetched by directory hint, keyed by `agentRowsKey`. Absent =
	 * never asked (a folder asks when it draws the spawner); reset on reconnect,
	 * and marked due — never dropped with rows — when the Project's history is
	 * invalidated. */
	agentRows: Record<string, AgentRows>;
	/** The daemon's Project list (architecture.md §2): static configuration in the sense that
	 * no gesture edits it, but a live set — a Worker registration joining or
	 * withdrawing re-states it, so an open tab gains and loses Projects. */
	projects: ProjectInfo[];
	/** The daemon-aggregate revision this page holds: the last `getDaemonInfo`
	 * baseline or `daemon_info_changed` push applied. A frame at or below it is
	 * an older read that crossed a newer one on the wire, so it is dropped —
	 * the aggregate is absolute, and losing a frame costs nothing. */
	daemonInfoRevision: number;
	/** The build the daemon reports in its aggregate, or null before one arrives
	 * (and after a reconnect starts a new domain). Diagnostic: the Launcher
	 * states it beside this app's own stamp so a reader can name both halves of a
	 * disagreement without opening a console. */
	daemonBuild: BuildStamp | null;
	/** Projects a `worker_unavailable` push took away, with the link's reason.
	 * The aggregate states what is served, so a gone Project is simply absent
	 * from it; this is the page's memory of *why*, kept until a registration
	 * serves the id again (the next aggregate that contains it) — the Launcher
	 * names the loss, and the view actor uses it to skip a Project home that no
	 * longer exists. */
	unavailableProjects: UnavailableProject[];
	/** The queue's publication revision: the last frame this client applied. A
	 * delta must be exactly one ahead, or the client reconnects for a snapshot
	 * (host/runtime.md §Queue publication). */
	queueRevision: number;
	/** Queued settle notices not yet drained by the notification hook. */
	settlements: SettlementNotice[];
	settlementsSeq: number;
	/** Addresses (`addressKeyOf`) whose settle this page has not read yet: the
	 * badge's novelty ring. A finished run and a failure are news; an abort is
	 * the reader's own gesture and never lands here. Membership is an occurrence
	 * this page witnessed, so it is deliberately neither synced across tabs nor
	 * persisted — a reload means "nothing new since this page loaded". A local
	 * overlay on the synced count, never a second authority on what it counts. */
	unreadCompletions: string[];
	models: ModelInfo[];
	/** The daemon-global pinned list (ADR 15), resolved from pi's global
	 * `enabledModels`. One concept for the whole daemon: both the Project home
	 * and an attached Session read this, and the picker writes it. */
	pinnedModels: PinnedModelInfo[];
	/** Resolved `provider/modelId` keys of the picker's "normal" tier (ADR 15).
	 * Empty = no filter configured, so every non-pinned model is normal and
	 * nothing folds. Daemon-global; an attached session still uses it for the
	 * catalogue it shows. */
	visibleModels: string[];
	thinkingLevels: string[];
	/** Dev mode — when true, browser console.* calls are relayed to server. */
	devMode: boolean;

	/** True while the current session was reached through an alias address
	 * (ADR 13): the URL keeps the alias form (`/@latest` or
	 * `/<project>/@latest`), so address-bearing
	 * initial-sync frames must not rewrite it. Cleared by boot re-evaluation,
	 * the alias teardown, and every explicit navigation. */
	addressViaAlias: boolean;

	// Actions
	setConnectionState: (state: ConnectionState) => void;
	/** Set the active durable session id (from initial-sync frames). */
	setActiveSessionId: (sessionId: string | null) => void;
	/** Apply the daemon aggregate: the `getDaemonInfo` baseline or a
	 * `daemon_info_changed` push. A Project that left the aggregate takes its
	 * cached folder pages and queue rows with it — no Worker serves it, so
	 * neither could be valid — and the caller's navigation obeys separately. */
	applyDaemonInfo: (info: DaemonInfo) => void;
	/** Record one withdrawn registration's loss (a `worker_unavailable` push):
	 * the Projects it served and the failure that took them. Kept until an
	 * aggregate shows those ids served again. */
	noteWorkerUnavailable: (projectIds: string[], failure: Failure) => void;
	/** Start a new daemon-info revision domain: a fresh socket may be talking to
	 * a restarted Daemon whose counter is lower than the previous one's, and
	 * its baseline must apply. */
	resetDaemonInfo: () => void;
	/** Enter/leave the alias-addressed view (ADR 13). */
	setAddressViaAlias: (viaAlias: boolean) => void;
	/** The global queue: every Inbox and Later Session, ordered Inbox →
	 * Later, then placement stamp descending. Derived from the applied frames. */
	queue: SessionInfo[];
	/** Commit the address this tab is watching (architecture.md §2). `null` Project = the
	 * global launcher; `null` stem = that Project's home. Changing the address
	 * also closes the file-viewer and diff-view portals — they showed content
	 * from the session being left — and unbinds `activeSessionId`: the id is
	 * only meaningful paired with its own address, and the initial-sync frame
	 * that opens the session re-pairs both. An address change also marks the
	 * published document `staged` (it belongs to the session being left); a
	 * rollback commits the restored pair through `commitAddress`. */
	setCurrentSession: (projectId: string | null, stem: string | null) => void;
	/** Stage a view, its durable id, and its alias stance in one store write. The
	 * caller names the id the selection installs (the committed one when the
	 * address is unchanged, null when the view has no identity yet), so the store
	 * writes a decision instead of inferring one. A changed selection still
	 * closes the session-scoped portals, and a subscriber never sees the new
	 * address under the previous alias flag. */
	stageSession: (projectId: string | null, stem: string | null, sessionId: string | null, viaAlias: boolean) => void;
	/** Publish a cache-first restore in one store write: the address, the
	 * durable session id, the document, and `seeded` authority become visible
	 * together, so no subscriber can pair one session's id with another's
	 * document. */
	publishSeed: (ref: SessionRef, doc: Document) => void;
	/** Unbind from the current Project/session (Launcher, open failure). Pass a
	 * `projectId` to land on that Project's home instead of the launcher. */
	clearCurrentSession: (projectId?: string | null) => void;
	/** Mark a sidebar folder page as fetching (expand / retry). */
	beginSessionPage: (projectId: string) => void;
	/** Start a refetch of a ready page without dropping its rows: the rows stay
	 * on screen until `setSessionPage` installs the reply. A no-op unless the
	 * page is ready. */
	refreshSessionPage: (projectId: string) => void;
	/** Install the queue baseline (the Connection's first `queue_changed`
	 * frame) and its revision. */
	applyQueueSnapshot: (sessions: SessionInfo[], revision: number) => void;
	/** Apply one queue delta: complete changed rows, removed addresses, and the
	 * Projects whose cached history is now stale. A cached page or agent
	 * directory keeps its rows and is marked due, so the refetch can run over
	 * what is on screen; only a page with no rows to keep (first load in flight,
	 * failed) is dropped. */
	applyQueueDelta: (
		upsert: SessionInfo[],
		remove: SessionAddress[],
		invalidateHistory: string[],
		revision: number,
	) => void;
	/** File one settle occurrence for the notification hook to drain. */
	noteSettlement: (notice: Omit<SettlementNotice, "seq">) => void;
	setSessionPage: (
		projectId: string,
		sessions: SessionInfo[],
		hasMore: boolean,
		nextCursor: SessionListCursor | null,
	) => void;
	/** Mark a sidebar folder page as failed (fetch failure / offline expand). */
	setSessionPageError: (projectId: string) => void;
	/** Append a sidebar folder page from load-more. Upserts by sessionId like
	 * `appendSessionPage`; a no-op unless the page is ready. */
	appendSessionPage: (
		projectId: string,
		incoming: SessionInfo[],
		hasMore: boolean,
		nextCursor?: SessionListCursor | null,
	) => void;
	/** Mark one agent directory as fetching. */
	beginAgentRows: (key: string) => void;
	/** Start a refetch of a ready agent directory without dropping its rows. A
	 * no-op unless the directory is ready. */
	refreshAgentRows: (key: string) => void;
	/** Install one agent directory's rows. */
	setAgentRows: (key: string, sessions: SessionInfo[]) => void;
	/** Mark one agent directory's fetch as failed (a folder draws nothing; the
	 * next history notice retries it). */
	setAgentRowsError: (key: string) => void;
	/** Drop all sidebar folder pages and agent directories (reconnect — the
	 * daemon may have restarted). */
	resetSessionPages: () => void;
	setDevMode: (mode: boolean) => void;
	/** Replace the document from the mirror's root (wire pipeline flushes,
	 * lazy-pull ingests). Keeps `docAuthority`: a flush extends the committed
	 * document; local (non-mirror) publications go through
	 * `paintLocalDocument`. */
	applyReplace: (doc: Document, revision?: number) => void;
	/** Paint the address's own last-known state from the local cache (core/sync.md):
	 * never confirmed — sets `docAuthority` to `seeded`. */
	paintLocalDocument: (doc: Document, revision?: number) => void;
	/** Commit an address pair (a navigate rollback restoring the previously
	 * committed view, or an address re-assert with no mirror): the published
	 * document belongs to the address again, so `docAuthority` is
	 * `authoritative`. `doc` — the view's document (a rollback's repaint) —
	 * is published in the same write. */
	commitAddress: (projectId: string | null, stem: string | null, sessionId: string | null, doc?: Document) => void;
	/** Commit an address-bearing initial sync as one store write: the
	 * address, the durable session id, the document, and its revision all
	 * become visible together, so no subscriber can observe a new document
	 * under an old address or the reverse (architecture.md §7). The
	 * document is wire-confirmed for the address — `docAuthority` becomes
	 * `authoritative`. Carries the side effects of the former
	 * `setCurrentSession` and `setActiveSessionId` for an address/id change
	 * (the file-viewer portals close on an address change; the peek pin
	 * clears on a session-id change). */
	commitObservation: (ref: SessionRef, doc: Document, revision?: number) => void;
}

/** The queue's canonical order: one comparator shared with the host, so a
 * client never re-derives an order the server already decided. */
function sortedQueue(sessions: readonly SessionInfo[]): SessionInfo[] {
	return [...sessions].sort(compareQueueRows);
}

/** Apply one delta to the queue array: a complete row replaces the row at its
 * address, a removal drops it, and the result is re-sorted. */
function mergeQueueRows(
	current: readonly SessionInfo[],
	upsert: readonly SessionInfo[],
	remove: readonly SessionAddress[],
): SessionInfo[] {
	const rows = new Map(current.map((row) => [queueKey(row), row] as const));
	for (const row of upsert) rows.set(queueKey(row), row);
	for (const address of remove) rows.delete(queueKey(address));
	return sortedQueue([...rows.values()]);
}

function queueKey(row: { projectId: string; stem: string }): string {
	return `${row.projectId}\u0000${row.stem}`;
}

/** Drop the cached pages of Projects that left the aggregate: their Sessions
 * have nowhere to be, so nothing is kept for a refetch. */
function withoutPages(
	pages: Record<string, SessionFolderPage>,
	projectIds: readonly string[],
): Record<string, SessionFolderPage> {
	const next = { ...pages };
	for (const projectId of projectIds) delete next[projectId];
	return next;
}

/** Drop the agent directories of Projects that left the aggregate, for the same
 * reason as their pages. */
function withoutAgentRows(rows: Record<string, AgentRows>, projectIds: readonly string[]): Record<string, AgentRows> {
	const next = { ...rows };
	for (const key of Object.keys(next)) {
		if (projectIds.some((projectId) => key.startsWith(`${projectId}\u0000`))) delete next[key];
	}
	return next;
}

/** Mark the cached pages of the Projects a delta invalidated: a ready page keeps
 * its rows and becomes due, so the reveal refetches it in place instead of
 * blanking the rail for one round trip. A page with no rows to keep is dropped:
 * its reply may predate the invalidation, so it is fetched again from the first
 * page (its cursor may no longer describe the refreshed ordering anyway). */
function stalePages(
	pages: Record<string, SessionFolderPage>,
	projectIds: readonly string[],
): Record<string, SessionFolderPage> {
	const next = { ...pages };
	for (const projectId of projectIds) {
		const page = next[projectId];
		if (page === undefined) continue;
		if (page.kind === "ready") next[projectId] = { ...page, freshness: "due" };
		else delete next[projectId];
	}
	return next;
}

/** Mark the agent directories of the Projects a delta invalidated, for the same
 * reason as their pages: a settled or mutated child may have appeared, changed,
 * or left the directory, and the rows stay drawn until the refetch lands. */
function staleAgentRows(rows: Record<string, AgentRows>, projectIds: readonly string[]): Record<string, AgentRows> {
	const next = { ...rows };
	for (const key of Object.keys(next)) {
		if (!projectIds.some((projectId) => key.startsWith(`${projectId}\u0000`))) continue;
		const entry = next[key];
		if (entry === undefined) continue;
		if (entry.kind === "ready") next[key] = { ...entry, freshness: "due" };
		else delete next[key];
	}
	return next;
}

// ---------------------------------------------------------------------------
// Default document (empty mirror state)
// ---------------------------------------------------------------------------

function emptyDocument(): Document {
	return {
		status: {
			leafId: null,
			name: "",
			model: { provider: "", modelId: "" },
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: { total: 0 },
				messages: 0,
			},
			contextUsage: null,
			pendingSteer: [],
		},
		entries: {},
	};
}

/** Fields reset whenever the tab leaves its open session — a Project switch,
 * an open failure, and the Launcher all leave no session state behind. Spans
 * slices by design: leaving a session clears the session-scoped composer and
 * view state too, which is why it lives next to `clearCurrentSession`. */
function clearedSessionState() {
	return {
		currentProjectId: null as string | null,
		currentStem: null as string | null,
		activeSessionId: null as string | null,
		document: emptyDocument(),
		docAuthority: "staged" as const,
		addressViaAlias: false,
		expandedActionGroups: new Set<string>(),
		expandedActions: new Set<string>(),
		uncappedDetails: new Set<string>(),
		frozenActionGroups: new Set<string>(),
		frozenActions: new Set<string>(),
		draft: { kind: "idle" } as ComposerDraft,
		selectionPick: null,
		composerExpanded: false,
		focusedTurnId: null as string | null,
		renderLeafId: null as string | null,
		// The browser shows content from the session being left (a file path, or a
		// commit pair in that repo); it must not survive the switch.
		browser: null as ClientStore["browser"],
	};
}

// ---------------------------------------------------------------------------
// Slice factory
// ---------------------------------------------------------------------------

export const createProtocolSlice: StateCreator<ClientStore, [], [], ProtocolSlice> = (set) => ({
	document: emptyDocument(),
	activeSessionId: null,
	docRevision: 0,
	docAuthority: "staged",
	connection: { kind: "connecting" },
	currentProjectId: null,
	currentStem: null,
	sessionPages: {},
	agentRows: {},
	projects: [],
	daemonInfoRevision: 0,
	daemonBuild: null,
	unavailableProjects: [],
	queue: [],
	queueRevision: 0,
	settlements: [],
	settlementsSeq: 0,
	unreadCompletions: [],
	addressViaAlias: false,
	models: [],
	pinnedModels: [],
	visibleModels: [],
	thinkingLevels: [],
	devMode: false,

	setConnectionState: (connection) => set({ connection }),

	setActiveSessionId: (activeSessionId) =>
		set((s) =>
			// A session change invalidates the peek pin: the pinned entry id
			// belongs to the previous session's tree, and carrying it over would
			// leave the new session diverged (mutation-locked) with a dangling
			// pin. Same-id re-activation (reconnect replace) keeps it — committed
			// ids stay valid across a snapshot restore.
			s.activeSessionId === activeSessionId ? s : { activeSessionId, renderLeafId: null },
		),

	applyDaemonInfo: (info) =>
		set((s) => {
			if (info.revision <= s.daemonInfoRevision) return s;
			const live = new Set(info.projects.map((project) => project.id));
			const removed = s.projects.map((project) => project.id).filter((id) => !live.has(id));
			return {
				daemonInfoRevision: info.revision,
				daemonBuild: info.build ?? null,
				projects: info.projects,
				models: info.models,
				pinnedModels: info.pinnedModels,
				visibleModels: info.visibleModels,
				thinkingLevels: info.thinkingLevels,
				sessionPages: removed.length > 0 ? withoutPages(s.sessionPages, removed) : s.sessionPages,
				agentRows: removed.length > 0 ? withoutAgentRows(s.agentRows, removed) : s.agentRows,
				// A Project served again is no longer a loss: the registration that
				// claimed its id answered the question the notice was asking.
				unavailableProjects:
					s.unavailableProjects.length === 0
						? s.unavailableProjects
						: s.unavailableProjects.filter((entry) => !live.has(entry.projectId)),
				// A withdrawn registration's rows are already on their way out in a
				// queue delta; dropping them here keeps a gone Project's Sessions off
				// the list for the interval that delta waits out. Removal only — the
				// queue stays the authority on membership.
				queue: removed.length > 0 ? s.queue.filter((row) => live.has(row.projectId)) : s.queue,
			};
		}),

	// Upsert by Project: a registration can withdraw, re-register, and withdraw
	// again while the page is open, and the later failure is the current one.
	noteWorkerUnavailable: (projectIds, failure) =>
		set((s) => ({
			unavailableProjects: [
				...s.unavailableProjects.filter((entry) => !projectIds.includes(entry.projectId)),
				...projectIds.map((projectId) => ({ projectId, failure })),
			],
		})),

	// The build is cleared with the revision: a reconnect may reach a restarted
	// daemon, and a stale stamp would misdescribe what the next frames come from.
	resetDaemonInfo: () => set({ daemonInfoRevision: 0, daemonBuild: null }),

	setAddressViaAlias: (addressViaAlias) => set({ addressViaAlias }),

	applyQueueSnapshot: (sessions, revision) => set({ queue: sortedQueue(sessions), queueRevision: revision }),

	applyQueueDelta: (upsert, remove, invalidateHistory, revision) =>
		set((s) => ({
			queue: mergeQueueRows(s.queue, upsert, remove),
			queueRevision: revision,
			sessionPages: invalidateHistory.length > 0 ? stalePages(s.sessionPages, invalidateHistory) : s.sessionPages,
			agentRows: invalidateHistory.length > 0 ? staleAgentRows(s.agentRows, invalidateHistory) : s.agentRows,
		})),

	noteSettlement: (notice) =>
		set((s) => {
			const attached = s.currentProjectId === notice.session.projectId && s.currentStem === notice.session.stem;
			const key = addressKeyOf(notice.session);
			// The Session this tab is reading carries its own completion in the tab
			// title and unread count (`useStatusNotifications`), so it is never news
			// here. A stop is the reader's own gesture and never novelty either;
			// a finished run and a failure both are, until this page attaches the
			// Session. The notice itself is filed whatever the outcome.
			const news = notice.outcome !== "aborted" && !attached;
			const unread =
				!news || s.unreadCompletions.includes(key)
					? s.unreadCompletions
					: [...s.unreadCompletions, key].slice(-SETTLEMENT_LOG_LIMIT);
			return {
				settlements: [...s.settlements, { ...notice, seq: s.settlementsSeq + 1 }].slice(-SETTLEMENT_LOG_LIMIT),
				settlementsSeq: s.settlementsSeq + 1,
				unreadCompletions: unread,
			};
		}),

	// An address change is a different session's content: both portals hold
	// something read from the session being left (a path, or a commit pair in
	// that repository), so they close with it. A same-address re-assert (the
	// initial-sync push after an optimistic open, a reconnect replace) keeps
	// them open. The session id is unbound too: an id paired with a foreign
	// address would make the draft slot (draftKey) read and write the previous
	// session's slot. Until the initial-sync frame re-pairs, the slot is null
	// and draft writes gate — never another slot. An address change also marks
	// the published document `staged` (it belongs to the session being left);
	// the re-pairing frame restores authority via commitObservation.
	setCurrentSession: (currentProjectId, currentStem) =>
		set((s) =>
			s.currentProjectId === currentProjectId && s.currentStem === currentStem
				? s
				: {
						currentProjectId,
						currentStem,
						browser: null,
						activeSessionId: null,
						docAuthority: "staged" as const,
						// The selection pick is session-scoped: it must not ride into
						// another session's sends.
						selectionPick: null,
						// Reading an address is what clears its novelty, and this is the
						// optimistic half of a navigation (the sync confirms it later).
						unreadCompletions: readUnread(
							s.unreadCompletions,
							currentProjectId !== null && currentStem !== null
								? { projectId: currentProjectId, stem: currentStem }
								: null,
						),
					},
		),

	clearCurrentSession: (projectId = null) => set({ ...clearedSessionState(), currentProjectId: projectId }),

	stageSession: (projectId, stem, sessionId, viaAlias) =>
		set((s) => {
			// The caller (the Session component) names the selection the stage
			// installs, so the store writes a decision instead of inferring one.
			const unchanged =
				s.currentProjectId === projectId && s.currentStem === stem && s.activeSessionId === sessionId;
			if (unchanged) return s.addressViaAlias === viaAlias ? s : { addressViaAlias: viaAlias };
			return {
				addressViaAlias: viaAlias,
				currentProjectId: projectId,
				currentStem: stem,
				activeSessionId: sessionId,
				docAuthority: "staged" as const,
				browser: null,
				renderLeafId: null,
				selectionPick: null,
				unreadCompletions: readUnread(s.unreadCompletions, null),
			};
		}),

	publishSeed: (ref, doc) =>
		set((s) => {
			const addressChanged = s.currentProjectId !== ref.projectId || s.currentStem !== ref.stem;
			const idChanged = s.activeSessionId !== ref.sessionId;
			return {
				addressViaAlias: false,
				currentProjectId: ref.projectId,
				currentStem: ref.stem,
				activeSessionId: ref.sessionId,
				document: doc,
				docRevision: s.docRevision + 1,
				docAuthority: "seeded" as const,
				browser: addressChanged ? null : s.browser,
				renderLeafId: idChanged ? null : s.renderLeafId,
				selectionPick: addressChanged || idChanged ? null : s.selectionPick,
				unreadCompletions: readUnread(s.unreadCompletions, { projectId: ref.projectId, stem: ref.stem }),
			};
		}),

	beginSessionPage: (projectId) =>
		set((s) => ({ sessionPages: { ...s.sessionPages, [projectId]: { kind: "loading" } } })),

	refreshSessionPage: (projectId) =>
		set((s) => {
			const page = s.sessionPages[projectId];
			// A loading or failed page has no rows to keep: the caller's begin is the
			// right write, and this is the no-op the caller already guarded against.
			if (page?.kind !== "ready") return s;
			return { sessionPages: { ...s.sessionPages, [projectId]: { ...page, freshness: "refreshing" } } };
		}),

	setSessionPage: (projectId, sessions, hasMore, nextCursor) =>
		set((s) => ({
			sessionPages: {
				...s.sessionPages,
				[projectId]: { kind: "ready", sessions, hasMore, nextCursor, freshness: "fresh" },
			},
		})),

	setSessionPageError: (projectId) =>
		set((s) => ({ sessionPages: { ...s.sessionPages, [projectId]: { kind: "error" } } })),

	appendSessionPage: (projectId, incoming, hasMore, nextCursor) =>
		set((s) => {
			const page = s.sessionPages[projectId];
			if (page?.kind !== "ready") return s;
			// Upsert by sessionId: update existing, append new, preserve unmatched
			const incomingMap = new Map(incoming.map((x) => [x.sessionId, x]));
			const merged: SessionInfo[] = [];
			for (const cur of page.sessions) {
				const upd = incomingMap.get(cur.sessionId);
				if (upd) {
					merged.push(upd);
					incomingMap.delete(cur.sessionId);
				} else {
					merged.push(cur);
				}
			}
			for (const x of incomingMap.values()) merged.push(x);
			merged.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
			return {
				sessionPages: {
					...s.sessionPages,
					[projectId]: {
						kind: "ready",
						sessions: merged,
						hasMore,
						nextCursor: nextCursor ?? page.nextCursor,
						freshness: "fresh",
					},
				},
			};
		}),

	beginAgentRows: (key) => set((s) => ({ agentRows: { ...s.agentRows, [key]: { kind: "loading" } } })),

	refreshAgentRows: (key) =>
		set((s) => {
			const rows = s.agentRows[key];
			if (rows?.kind !== "ready") return s;
			return { agentRows: { ...s.agentRows, [key]: { ...rows, freshness: "refreshing" } } };
		}),

	setAgentRows: (key, sessions) =>
		set((s) => ({ agentRows: { ...s.agentRows, [key]: { kind: "ready", sessions, freshness: "fresh" } } })),

	setAgentRowsError: (key) => set((s) => ({ agentRows: { ...s.agentRows, [key]: { kind: "error" } } })),

	resetSessionPages: () => set({ sessionPages: {}, agentRows: {} }),

	setDevMode: (devMode) => set({ devMode }),

	applyReplace: (document, revision) =>
		set((s) => ({
			document,
			docRevision: revision !== undefined ? revision : s.docRevision + 1,
		})),

	paintLocalDocument: (document, revision) =>
		set((s) => ({
			document,
			docRevision: revision !== undefined ? revision : s.docRevision + 1,
			docAuthority: "seeded",
		})),

	commitAddress: (projectId, stem, sessionId, doc) =>
		set((s) => {
			const addressChanged = s.currentProjectId !== projectId || s.currentStem !== stem;
			const idChanged = s.activeSessionId !== sessionId;
			if (!addressChanged && !idChanged && (doc === undefined || s.document === doc)) return s;
			return {
				currentProjectId: projectId,
				currentStem: stem,
				activeSessionId: sessionId,
				...(doc !== undefined ? { document: doc, docRevision: s.docRevision + 1 } : {}),
				docAuthority: "authoritative",
				browser: addressChanged ? null : s.browser,
				renderLeafId: idChanged ? null : s.renderLeafId,
				selectionPick: addressChanged || idChanged ? null : s.selectionPick,
				unreadCompletions: readUnread(
					s.unreadCompletions,
					projectId !== null && stem !== null ? { projectId, stem } : null,
				),
			};
		}),

	commitObservation: (ref, document, revision) =>
		set((s) => {
			const addressChanged = s.currentProjectId !== ref.projectId || s.currentStem !== ref.stem;
			const idChanged = s.activeSessionId !== ref.sessionId;
			if (!addressChanged && !idChanged && s.document === document && s.docAuthority === "authoritative") return s;
			return {
				currentProjectId: ref.projectId,
				currentStem: ref.stem,
				activeSessionId: ref.sessionId,
				document,
				docRevision: revision !== undefined ? revision : s.docRevision + 1,
				docAuthority: "authoritative",
				browser: addressChanged ? null : s.browser,
				renderLeafId: idChanged ? null : s.renderLeafId,
				selectionPick: addressChanged || idChanged ? null : s.selectionPick,
				unreadCompletions: readUnread(s.unreadCompletions, { projectId: ref.projectId, stem: ref.stem }),
			};
		}),
});
