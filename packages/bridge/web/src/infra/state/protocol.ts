// ============================================================================
// Protocol slice — store state driven by the wire and the daemon: the
// Document mirror, the connection state machine, the address this tab is
// watching (ADR 11), and one backend record per endpoint (ADR 18).
// Everything here is a projection of protocol state, not user view state.
// Browser-safe: no node:* imports, no DOM.
//
// Backend data is endpoint-scoped, selection is not (ADR 18). A socket belongs
// to one daemon, so everything that daemon reported — its Projects, active
// Sessions, history pages, catalogue — lives in that endpoint's record and is
// written only by that connection. Which record the view renders is a separate
// decision (`currentEndpointId`). A delayed reply therefore updates the daemon
// that produced it, whether or not it is on screen, and can never repaint
// another daemon's view.
// ============================================================================

import type { StateCreator } from "zustand/vanilla";
import type {
	Document,
	ModelInfo,
	PinnedModelInfo,
	ProjectInfo,
	SessionInfo,
	SessionListCursor,
} from "../../../../src/core/types.ts";
import { DEFAULT_ENDPOINT_ID } from "../net/endpoints.ts";
import type { ComposerDraft } from "./composer.ts";
import type { ClientStore } from "./store.ts";

// ---------------------------------------------------------------------------
// Connection state — drives the TopBar chip (always-on) and the Launcher's
// full-panel down states. A discriminated union so renderers switch on kind.
// `connecting` = first attempt, never yet connected. `reconnecting` = dropped
// after a successful connect, attempt < threshold. `unreachable` = attempts
// exhausted (still auto-retrying, but loud). `init_failed` = WS opened but
// the init RPC (getDaemonInfo + listActiveSessions) failed — distinct from
// unreachable.
// ---------------------------------------------------------------------------

export type ConnectionState =
	| { kind: "connecting" }
	| { kind: "connected" }
	| { kind: "reconnecting"; attempt: number }
	| { kind: "unreachable"; attempt: number }
	| { kind: "init_failed"; error: string };

// ---------------------------------------------------------------------------
// Sidebar folder pages — lazily fetched per-Project session lists for the
// sidebar's folder tree (ADR 11). Pure UI cache, keyed by projectId, fetched
// on first expand.
// ---------------------------------------------------------------------------

export type SessionFolderPage =
	| { kind: "loading" }
	| { kind: "error" }
	| { kind: "ready"; sessions: SessionInfo[]; hasMore: boolean; nextCursor: SessionListCursor | null };

// ---------------------------------------------------------------------------
// One daemon's backend record (ADR 18)
// ---------------------------------------------------------------------------

/**
 * What one endpoint reported about itself. Ownership is the connection's: every
 * action below names the endpoint it writes, so a completion that outlives a
 * navigation still describes the daemon that produced it.
 */
export interface BackendState {
	/** Static Project configuration (ADR 11). */
	projects: ProjectInfo[];
	/** Active/streaming sessions across all of this daemon's Projects (ADR 11). */
	activeSessions: SessionInfo[];
	/** Sidebar folder pages, keyed by Project id. */
	sessionPages: Record<string, SessionFolderPage>;
	/** Model catalogue of this endpoint's Worker (ADR 15). */
	models: ModelInfo[];
	/** The Worker's pinned list (ADR 15), resolved from pi's global
	 * `enabledModels`. */
	pinnedModels: PinnedModelInfo[];
	/** Resolved `provider/modelId` keys of the picker's "normal" tier (ADR 15).
	 * Empty = no filter configured, so every non-pinned model is normal. */
	visibleModels: string[];
	thinkingLevels: string[];
}

/** The record for an endpoint that has not answered yet. Shared so selectors
 * stay referentially stable across unrelated store writes. */
const EMPTY_BACKEND: BackendState = {
	projects: [],
	activeSessions: [],
	sessionPages: {},
	models: [],
	pinnedModels: [],
	visibleModels: [],
	thinkingLevels: [],
};

/** Shared empty values: a record without a field must still return a stable
 * reference, or every render would look like a store change. */

// ---------------------------------------------------------------------------
// Slice shape
// ---------------------------------------------------------------------------

export interface ProtocolSlice {
	// Document — replaced on every change. ADR 08 root-flip makes Object.is
	// the change signal for all selectors.
	document: Document;
	/** Durable session id of `document` (ADR 09) — the cache key, set from
	 * initial-sync frames or the boot-time local restore; live patches do not
	 * repeat it. Null when not attached or the session has no id yet. */
	activeSessionId: string | null;
	connection: ConnectionState;

	// Selection — the endpoint and address this tab is watching (ADR 11,
	// ADR 18). The endpoint scopes the Project list, models, active snapshot,
	// drafts, and cache keys it renders; `null` means the default endpoint, the
	// daemon that served this page. Backend records live in `backends`.
	currentEndpointId: string | null;
	currentProjectId: string | null;
	/** Relative stem of the open session, or null on the Project home. */
	currentStem: string | null;

	/** One record per endpoint, written only by that endpoint's connection
	 * (ADR 18). Absent until that daemon answers. */
	backends: Record<string, BackendState>;

	/** Dev mode of the routed daemon — gates the browser console relay. */
	devMode: boolean;

	/** True while the current session was reached through an alias address
	 * (ADR 13): the URL keeps the alias form (`/@latest`), so address-bearing
	 * initial-sync frames must not rewrite it. Cleared by boot re-evaluation,
	 * the alias teardown, and every explicit navigation. */
	addressViaAlias: boolean;

	/** Monotonic revision of the selected endpoint and address. Asynchronous
	 * work that seeds the view before the wire answers (local cache restore)
	 * captures this value and may publish only while it is unchanged. */
	selectionRevision: number;

	// Actions — every backend write names its endpoint (ADR 18).
	setConnectionState: (state: ConnectionState) => void;
	/** Set the active durable session id (from initial-sync frames). */
	setActiveSessionId: (sessionId: string | null) => void;
	/** Replace one endpoint's Project list (from its `getDaemonInfo`). */
	setProjects: (endpointId: string, projects: ProjectInfo[]) => void;
	/** Commit the endpoint this tab is showing (ADR 18). Backend records are
	 * untouched: they belong to their own daemons. */
	setCurrentEndpoint: (endpointId: string | null) => void;
	/** Enter/leave the alias-addressed view (ADR 13). */
	setAddressViaAlias: (viaAlias: boolean) => void;
	/** Replace one endpoint's active/streaming snapshot. */
	setActiveSessions: (endpointId: string, sessions: SessionInfo[]) => void;
	/** Commit the address this tab is watching (ADR 11). `null` Project = the
	 * global launcher; `null` stem = that Project's home. Changing the address
	 * also closes the file-viewer and diff-view portals — they showed content
	 * from the session being left — and unbinds `activeSessionId`: the id is
	 * only meaningful paired with its own address, and the initial-sync frame
	 * that opens the session re-pairs both. */
	setCurrentSession: (projectId: string | null, stem: string | null) => void;
	/** Unbind from the current Project/session (Launcher, open failure). Pass a
	 * `projectId` to land on that Project's home instead of the launcher. */
	clearCurrentSession: (projectId?: string | null) => void;
	/** Mark a folder page as fetching (expand / retry), under the registration the
	 * read was composed against. */
	beginSessionPage: (endpointId: string, projectId: string) => void;
	/** Commit a folder page (fetch success or sessions_changed), recording the
	 * registration that listed it. */
	setSessionPage: (
		endpointId: string,
		projectId: string,
		sessions: SessionInfo[],
		hasMore: boolean,
		nextCursor: SessionListCursor | null,
	) => void;
	/** Mark a folder page as failed (fetch failure / offline expand). */
	setSessionPageError: (endpointId: string, projectId: string) => void;
	/** Append a folder page from load-more. Upserts by stem; a no-op unless the
	 * page is ready. */
	appendSessionPage: (
		endpointId: string,
		projectId: string,
		incoming: SessionInfo[],
		hasMore: boolean,
		nextCursor?: SessionListCursor | null,
	) => void;
	/** Drop one endpoint's folder pages (its reconnect — the daemon may have
	 * restarted). */
	resetSessionPages: (endpointId: string) => void;
	/** Replace one endpoint's model catalogue and pinned list (ADR 15). */
	setModels: (
		endpointId: string,
		models: ModelInfo[],
		thinkingLevels: string[],
		pinnedModels: PinnedModelInfo[],
		visibleModels: string[],
	) => void;
	/** Replace one endpoint's pinned list (a `pinned_models_changed` push). */
	setPinnedModels: (endpointId: string, pinnedModels: PinnedModelInfo[]) => void;
	setDevMode: (mode: boolean) => void;
	/** Forget an endpoint's record — it was removed from the saved list, or the
	 * whole app is unmounting. */
	dropBackend: (endpointId: string) => void;
	applyReplace: (doc: Document) => void;
}

// ---------------------------------------------------------------------------
// Selectors — the routed endpoint's record (ADR 18)
// ---------------------------------------------------------------------------

/** The endpoint the tab renders: the route's endpoint, or the page's own. */
export function selectedEndpointId(state: ClientStore): string {
	return state.currentEndpointId ?? DEFAULT_ENDPOINT_ID;
}

/** One endpoint's record, or the empty record before it answers. */
export function backendOf(state: ClientStore, endpointId: string): BackendState {
	return state.backends[endpointId] ?? EMPTY_BACKEND;
}

/** The record the view renders. Display reads this; writes never derive their
 * destination from it (they name the endpoint they answer for). */
export function selectBackend(state: ClientStore): BackendState {
	return backendOf(state, selectedEndpointId(state));
}

export const selectProjects = (state: ClientStore): ProjectInfo[] => selectBackend(state).projects;
export const selectActiveSessions = (state: ClientStore): SessionInfo[] => selectBackend(state).activeSessions;
export const selectSessionPages = (state: ClientStore): Record<string, SessionFolderPage> =>
	selectBackend(state).sessionPages;
export const selectModels = (state: ClientStore): ModelInfo[] => selectBackend(state).models;
export const selectPinnedModels = (state: ClientStore): PinnedModelInfo[] => selectBackend(state).pinnedModels;
export const selectVisibleModels = (state: ClientStore): string[] => selectBackend(state).visibleModels;
export const selectThinkingLevels = (state: ClientStore): string[] => selectBackend(state).thinkingLevels;

/** The current Project's cwd — the browser's default root and the base for
 * relative entry-point paths. Null before that endpoint's Projects arrive. */
export function projectCwdOf(state: ClientStore): string | null {
	return selectProjects(state).find((project) => project.id === state.currentProjectId)?.cwd ?? null;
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
		addressViaAlias: false,
		expandedActionGroups: new Set<string>(),
		expandedActions: new Set<string>(),
		uncappedDetails: new Set<string>(),
		frozenActionGroups: new Set<string>(),
		frozenActions: new Set<string>(),
		loadingPaths: new Set<string>(),
		draft: { kind: "idle" } as ComposerDraft,
		composerExpanded: false,
		focusedTurnId: null as string | null,
		renderLeafId: null as string | null,
		// The browser shows content from the session being left (a file path, or a
		// commit pair in that repo); it must not survive the switch.
		browser: null as ClientStore["browser"],
	};
}

/** Immutable update of one endpoint's record. Returns the untouched state when
 * the update is a no-op, so selectors keep their identity. */
function updateBackend(
	state: ClientStore,
	endpointId: string,
	update: (backend: BackendState) => BackendState,
): Pick<ClientStore, "backends"> | Record<string, never> {
	const current = state.backends[endpointId] ?? EMPTY_BACKEND;
	const next = update(current);
	if (next === current) return {};
	return { backends: { ...state.backends, [endpointId]: next } };
}

// ---------------------------------------------------------------------------
// Slice factory
// ---------------------------------------------------------------------------

export const createProtocolSlice: StateCreator<ClientStore, [], [], ProtocolSlice> = (set) => ({
	document: emptyDocument(),
	activeSessionId: null,
	connection: { kind: "connecting" },
	currentEndpointId: null,
	currentProjectId: null,
	currentStem: null,
	backends: {},
	devMode: false,
	addressViaAlias: false,
	selectionRevision: 0,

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

	setProjects: (endpointId, projects) =>
		set((s) =>
			updateBackend(s, endpointId, (backend) =>
				backend.projects === projects ? backend : { ...backend, projects },
			),
		),

	// The endpoint scopes what the view renders; the records themselves stay
	// with their daemons. Only the session-scoped part is cleared, because the
	// address being left belongs to the endpoint being left.
	setCurrentEndpoint: (currentEndpointId) =>
		set((s) =>
			(s.currentEndpointId ?? null) === currentEndpointId
				? s
				: { currentEndpointId, selectionRevision: s.selectionRevision + 1, ...clearedSessionState() },
		),

	setAddressViaAlias: (addressViaAlias) => set({ addressViaAlias }),

	setActiveSessions: (endpointId, activeSessions) =>
		set((s) =>
			updateBackend(s, endpointId, (backend) =>
				backend.activeSessions === activeSessions ? backend : { ...backend, activeSessions },
			),
		),

	// An address change is a different session's content: both portals hold
	// something read from the session being left (a path, or a commit pair in
	// that repository), so they close with it. A same-address re-assert (the
	// initial-sync push after an optimistic open, a reconnect replace) keeps
	// them open. The session id is unbound too: an id paired with a foreign
	// address would make the draft slot (draftKey) read and write the previous
	// session's slot. Until the initial-sync frame re-pairs, the slot is null
	// and draft writes gate — never another slot.
	setCurrentSession: (currentProjectId, currentStem) =>
		set((s) =>
			s.currentProjectId === currentProjectId && s.currentStem === currentStem
				? s
				: {
						currentProjectId,
						currentStem,
						selectionRevision: s.selectionRevision + 1,
						browser: null,
						activeSessionId: null,
					},
		),

	clearCurrentSession: (projectId = null) =>
		set((s) => ({
			...clearedSessionState(),
			currentProjectId: projectId,
			selectionRevision: s.selectionRevision + 1,
		})),

	beginSessionPage: (endpointId, projectId) =>
		set((s) =>
			updateBackend(s, endpointId, (backend) => ({
				...backend,
				sessionPages: { ...backend.sessionPages, [projectId]: { kind: "loading" } },
			})),
		),

	setSessionPage: (endpointId, projectId, sessions, hasMore, nextCursor) =>
		set((s) =>
			updateBackend(s, endpointId, (backend) => ({
				...backend,
				sessionPages: {
					...backend.sessionPages,
					[projectId]: { kind: "ready", sessions, hasMore, nextCursor },
				},
			})),
		),

	setSessionPageError: (endpointId, projectId) =>
		set((s) =>
			updateBackend(s, endpointId, (backend) => ({
				...backend,
				sessionPages: { ...backend.sessionPages, [projectId]: { kind: "error" } },
			})),
		),

	appendSessionPage: (endpointId, projectId, incoming, hasMore, nextCursor) =>
		set((s) =>
			updateBackend(s, endpointId, (backend) => {
				const page = backend.sessionPages[projectId];
				if (page?.kind !== "ready") return backend;
				// Upsert by stem: it is the address and is always present. `sessionId` is
				// optional — a Session whose header is unreadable has none — so keying by
				// it would collapse every such row into one entry and lose the rest.
				const incomingByStem = new Map(incoming.map((x) => [x.stem, x]));
				const merged: SessionInfo[] = [];
				for (const cur of page.sessions) {
					const upd = incomingByStem.get(cur.stem);
					if (upd) {
						merged.push(upd);
						incomingByStem.delete(cur.stem);
					} else {
						merged.push(cur);
					}
				}
				for (const x of incomingByStem.values()) merged.push(x);
				merged.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
				return {
					...backend,
					sessionPages: {
						...backend.sessionPages,
						[projectId]: {
							kind: "ready",
							sessions: merged,
							hasMore,
							nextCursor: nextCursor ?? page.nextCursor,
						},
					},
				};
			}),
		),

	resetSessionPages: (endpointId) =>
		set((s) =>
			updateBackend(s, endpointId, (backend) =>
				Object.keys(backend.sessionPages).length === 0 ? backend : { ...backend, sessionPages: {} },
			),
		),

	setModels: (endpointId, models, thinkingLevels, pinnedModels, visibleModels) =>
		set((s) =>
			updateBackend(s, endpointId, (backend) => ({
				...backend,
				models,
				thinkingLevels,
				pinnedModels,
				visibleModels,
			})),
		),

	setPinnedModels: (endpointId, pinnedModels) =>
		set((s) =>
			updateBackend(s, endpointId, (backend) =>
				backend.pinnedModels === pinnedModels ? backend : { ...backend, pinnedModels },
			),
		),

	setDevMode: (devMode) => set({ devMode }),

	dropBackend: (endpointId) =>
		set((s) => {
			if (!(endpointId in s.backends)) return s;
			const { [endpointId]: _removed, ...rest } = s.backends;
			return { backends: rest };
		}),

	applyReplace: (document) => set({ document }),
});
