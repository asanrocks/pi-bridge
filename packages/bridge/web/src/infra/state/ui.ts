// ============================================================================
// UI slice — ephemeral view state: conversation expand/collapse sets and their
// freeze/migrate machinery, keyboard focus, pull orchestration tickers,
// chrome (history pane, repository browser), and toast notifications. Nothing here
// is protocol state; all of it is session-scoped or app-chrome.
// Browser-safe: no node:* imports, no DOM.
// ============================================================================

import type { StateCreator } from "zustand/vanilla";
import type { Entry } from "../../../../src/core/document/contract.ts";
import type { SnapshotState } from "../../../../src/core/protocol/contract.ts";
import type { DiffWindow } from "../../../../src/model/index.ts";
import { isHomePath, isUnder, parentDirectory, resolveAgainst } from "../lib/paths.ts";
import type { ClientStore } from "./store.ts";

/** The current Project's cwd — the browser's default root and the base for
 * relative entry-point paths. Null before the Projects list arrives. */
export function projectCwdOf(s: ClientStore): string | null {
	return s.projects.find((p) => p.id === s.currentProjectId)?.cwd ?? null;
}

/** What one Project's browser resumes: the target it last showed (minus the
 * line anchor, which belongs to the link that opened it) and the tree's own
 * expansion. The portal unmounts on close, so without this every dismissal
 * folds the tree back to its root and forgets which view the Project was in. */
export interface BrowserMemory {
	target: BrowserTarget;
	/** Directories the full tree has open. */
	expanded: string[];
	/** Directories the changed tree has closed (its children are prebuilt). */
	collapsed: string[];
}

/** This Project's browser memory, or null when nothing was browsed yet. */
export function browserMemoryOf(s: ClientStore): BrowserMemory | null {
	const cwd = projectCwdOf(s);
	return cwd === null ? null : (s.browserMemory[cwd] ?? null);
}

/** The memory key of one target: the Project's cwd, or the target's own root
 * when the browser was opened outside any Project (a `~`-rooted file). */
function memoryKey(s: ClientStore, target: BrowserTarget): string {
	return projectCwdOf(s) ?? target.root;
}

/** One target as memory keeps it: identity, not the transient line anchor. */
function resumableTarget(target: BrowserTarget): BrowserTarget {
	return {
		root: target.root,
		state: target.state,
		tree: target.tree,
		presentation: target.presentation,
		...(target.path === undefined ? {} : { path: target.path }),
		...(target.baseline === undefined ? {} : { baseline: target.baseline }),
		...(target.label === undefined ? {} : { label: target.label }),
		...(target.origin === undefined ? {} : { origin: target.origin }),
		...(target.sort === undefined ? {} : { sort: target.sort }),
	};
}

/** Record one target, keeping that Project's tree expansion. */
function rememberBrowser(
	memory: Record<string, BrowserMemory>,
	key: string,
	target: BrowserTarget,
): Record<string, BrowserMemory> {
	const previous = memory[key];
	return {
		...memory,
		[key]: {
			target: resumableTarget(target),
			expanded: previous?.expanded ?? [],
			collapsed: previous?.collapsed ?? [],
		},
	};
}

/** Open a target and record it: every writer goes through this, so the memory
 * cannot go stale behind `openFileViewer` or `openDiffView`. */
function openedTarget(s: ClientStore, target: BrowserTarget): Partial<ClientStore> {
	return { browser: target, browserMemory: rememberBrowser(s.browserMemory, memoryKey(s, target), target) };
}

// ---------------------------------------------------------------------------
// Toast notification
// ---------------------------------------------------------------------------

export interface Toast {
	id: string;
	message: string;
}

// ---------------------------------------------------------------------------
// Set helpers (immutable copy-on-write)
// ---------------------------------------------------------------------------

function setToggle(s: Set<string>, key: string): Set<string> {
	const next = new Set(s);
	if (next.has(key)) next.delete(key);
	else next.add(key);
	return next;
}

function setAdd(s: Set<string>, key: string): Set<string> {
	if (s.has(key)) return s;
	const next = new Set(s);
	next.add(key);
	return next;
}

// ---------------------------------------------------------------------------
// Rendered-leaf override (peek)
// ---------------------------------------------------------------------------

/** Diverged = the rendered leaf is pinned away from the live leaf. The
 * mutation lock is derived from this — no separate mode flag to drift. When
 * the daemon navigates to exactly the pinned entry, equality re-syncs the
 * client by ground truth. */
export function selectRenderDiverged(s: ClientStore): boolean {
	return s.renderLeafId !== null && s.renderLeafId !== s.document.status.leafId;
}

/** Peek-target resolution: the nearest committed (sealed, `ord`-carrying)
 * ancestor-or-self of `id`. Returns null when the walk reaches the live leaf
 * first (the target IS live — the pin normalizes to follow-live), undefined
 * when nothing committed exists beneath (the pin is a no-op — a target that
 * would dangle at seal). Shared by `setRenderLeaf` (the pin) and the
 * HistoryPane click matrix (the anchor — scroll to what will actually render,
 * not to a clicked id that can be a pending entry stranded off the rendered
 * path). */
export function resolveRenderLeafTarget(
	entries: Record<string, Entry>,
	id: string,
	liveLeafId: string | null,
): string | null | undefined {
	let cursor: string | null = id;
	while (cursor) {
		if (cursor === liveLeafId) return null;
		const entry: Entry | undefined = entries[cursor];
		if (entry && entry.ord !== undefined) return cursor;
		cursor = entry?.parentId ?? null;
	}
	return undefined;
}

/** The last user message entry id on the live root→leaf path, or "" when the
 * path has none. The send-anchor baseline (armSendAnchor) and the viewport's
 * consume-time walk share this — both must read the same synchronous store
 * document, never a projected ViewModel that lags a render. */
export function lastUserEntryIdOnPath(entries: Record<string, Entry>, leafId: string | null): string {
	let cursor = leafId;
	while (cursor) {
		const e = entries[cursor];
		if (e && e.kind === "message" && e.role === "user") return cursor;
		cursor = e?.parentId ?? null;
	}
	return "";
}

/** Pull-stable identity of a message's content: the text blocks inline, every
 * other block as its type marker. Lazy-field pulls and the seal's lazy
 * backfill change field values (image data), never this — and the
 * provisional→committed re-key rewrites id/parentId/ord/timestamp but never
 * content. */
export function messageFingerprint(entries: Record<string, Entry>, id: string): string {
	const e = entries[id];
	if (!e || e.kind !== "message") return "";
	let fp = "";
	for (const c of e.content) {
		if (fp) fp += "\n";
		fp += c.type === "text" ? c.text : c.type;
	}
	return fp;
}

/** The send-anchor baseline: which user message was the path's tail at arm
 * time. The id alone is insufficient — while a turn is in flight the tail is
 * a `pending:user:` provisional, and the seal re-keys it to its real
 * persisted id, so the walk's id changes with no new message. The
 * fingerprint makes the baseline re-key-stable (see {@link messageFingerprint}). */
export interface SendAnchorBaseline {
	id: string;
	fingerprint: string;
}

/** The send-anchor consumption test: the live path's last user message id
 * when a genuinely NEW message occupies the tail, null otherwise. Pure — the
 * viewport effect and the regression test share it. An id-only comparison
 * consumes on the baseline's own re-key (a steer armed mid-turn pins the
 * PREVIOUS message and eats the flag, leaving the sent message unanchored);
 * the fingerprint gates that. The accepted cost: identical consecutive
 * messages (same text, same block shape) miss the anchor — plain
 * bottom-follow, never a wrong pin. */
export function consumeSendAnchor(
	entries: Record<string, Entry>,
	leafId: string | null,
	anchor: SendAnchorBaseline,
): string | null {
	const lastUserId = lastUserEntryIdOnPath(entries, leafId);
	if (!lastUserId || lastUserId === anchor.id) return null;
	if (messageFingerprint(entries, lastUserId) === anchor.fingerprint) return null;
	return lastUserId;
}

// ---------------------------------------------------------------------------
// Repository browser target (ADR 14)
// ---------------------------------------------------------------------------

/** One browser open target. `state` answers which content is read; the
 * optional `baseline` makes a diff — and change markers in the tree —
 * available. `presentation` is an explicit view choice, not a property
 * inferred from the entry point. */
export interface BrowserTarget {
	/** Absolute directory the tree is rooted at. */
	root: string;
	state: SnapshotState;
	baseline?: SnapshotState;
	/** Absolute selected file path. */
	path?: string;
	/** Scroll anchor (`path:98` / `#L98`), applied after load. */
	line?: number;
	/** Heading fragment (`file.md#section`), scrolled to after the Markdown
	 * preview renders. Like `line`, it belongs to the link that opened it and
	 * is not kept in browser memory. */
	heading?: string;
	/** `all` lists the directory tree lazily; `changed` comes from the diff. */
	tree: "all" | "changed";
	presentation: "file" | "review";
	/** The review list's order: git's path order, or by churn (the top files
	 * first). Part of the target so a re-point keeps the reader's choice and a
	 * Project resumes it. */
	sort?: "path" | "changes";
	/** Origin label for a recorded transition (a turn's first line, or a
	 * commit subject), used as the semantic header title. Ignored once the
	 * pair is re-pointed through `Compare…` — the label describes the window
	 * the browser was opened on, not an arbitrary comparison. */
	label?: string;
	/** How the pair was chosen; names the header surface. `commit` is a commit
	 * reviewed against its base; `transition` is a git-stamp window. Cleared
	 * when `Compare…` re-points the pair, which is neither. */
	origin?: "commit" | "transition";
}

// ---------------------------------------------------------------------------
// Slice shape
// ---------------------------------------------------------------------------

export interface UiSlice {
	/** Focused turn key for keyboard turn navigation (j/k/g/G). Assistant
	    turns are keyed by turnKey (equal to entryId for run-merged turns, but
	    the entry id is not guaranteed unique as a turn identity). When the
	    focused turn leaves the active path it goes stale; the next j/k snaps
	    to the turn nearest the viewport center. */
	focusedTurnId: string | null;
	/** keys: "${firstEntryId}:${firstBlockIndex}" (first action in group) */
	expandedActionGroups: Set<string>;
	/** keys: "${entryId}:b${blockIndex}" — actions whose details are expanded. */
	expandedActions: Set<string>;
	/** Keys where the details' max-height cap has been removed. */
	uncappedDetails: Set<string>;
	/** Card content-view toggles (skeleton top-bar controls). Global, not
	    per-card: one flip keeps every card consistent. wrap=false gives code
	    and output horizontal scroll; markdown=false renders .md file content
	    as source instead of prose. */
	cardWrap: boolean;
	cardMarkdown: boolean;
	/** Manually toggled during streaming — streaming state no longer drives them. */
	frozenActionGroups: Set<string>;
	frozenActions: Set<string>;
	/**
	 * Bumped by the browser Session component after every pull ingest and
	 * (delayed) after pull failures (core/sync.md). Pull-requesting components
	 * subscribe to it so a bump re-renders them: fresh summaries after ingest,
	 * re-registered pulls after failure. In-flight bookkeeping belongs to the
	 * component, not the store.
	 */
	pullTick: number;

	/** Rendered-leaf override for read-only branch peeking. `null` = follow
	 * the live leaf (`status.leafId`); a non-null id pins the projection to
	 * that entry's root→leaf path. Peek never mutates the session: the value
	 * is UI-ephemeral, cleared on session teardown or when a different session
	 * activates (`setActiveSessionId` — a pinned id belongs to one session's
	 * tree), and every mutating verb (send/edit/navigate) is gated on
	 * `selectRenderDiverged`. Only committed entries (with `ord`) are accepted — a `pending:` id would dangle at
	 * seal. `setRenderLeaf(null)` is the single return-to-live gesture. */
	renderLeafId: string | null;
	setRenderLeaf: (id: string | null) => void;

	/** Entry id to scroll the conversation to after navigation (set by history
	 * pane selection; cleared once the scroll lands). The history pane's
	 *  open/mode state is NOT here — it lives with useRightPaneShell
	 *  (usePaneMode), like the sidebar's. */
	scrollToEntryId: string | null;
	setScrollToEntryId: (id: string | null) => void;

	/** Armed by the composer commit paths (send, edit-fork, first prompt)
	 *  just before the send RPC leaves, cleared on RPC failure. The value is
	 *  the baseline: the path's last user message at arm time, as
	 *  {@link SendAnchorBaseline} (id + content fingerprint — the id is
	 *  unstable across the provisional→committed re-key, so an id-only
	 *  baseline would consume on the PREVIOUS message's re-key when a steer
	 *  is armed mid-turn). The viewport consumes it when a genuinely new
	 *  user turn occupies the path's tail (`consumeSendAnchor`) and
	 *  top-anchors it, freezing auto-scroll for the turn: the reader keeps
	 *  her own message as the reading position while the reply streams in
	 *  below. The baseline lives here (not in a render-side ref) because the
	 *  store's document is applied synchronously with the wire frame, while
	 *  component state lags a render: the edit-fork path arms after its
	 *  fork-point navigate resolves, and only a store-captured baseline
	 *  reliably reflects the post-navigate path. Not cleared on session
	 *  switch: the first-prompt path (newSession) sets it before the session
	 *  switch lands, and the new session's first user turn is the target. */
	sendAnchorPending: SendAnchorBaseline | null;
	armSendAnchor: () => void;
	clearSendAnchor: () => void;

	/** Bumped by a write the client made to the Project's working tree (a
	 *  worktree reset). Readers that sample the worktree — the repository pane
	 *  and the TopBar's dirty count — key their re-reads on it, so a write is
	 *  visible without waiting for a turn to settle. It is a trigger, not a
	 *  cache key: a reader re-reads, it does not memoize by it. */
	repositoryEpoch: number;
	/** Announce that the working tree changed under its readers. */
	repositoryChanged: () => void;

	// Repository browser (ADR 14)
	/** The open browser target, or null when closed. One target for every
	 * entry point: a file link or tool card opens `presentation: "file"`, a
	 * git-stamp window or commit card opens `presentation: "review"`. The
	 * browser refetches on every open and on every state/selection change — a
	 * target is a selector, not a snapshot. */
	browser: BrowserTarget | null;
	/** The file each Project last read, keyed by that Project's cwd: the browser
	 * is chrome rather than a route, so reopening it from chrome (the TopBar
	 * repository menu, the Project home's link) resumes where the Project left
	 * off — the same target and the same tree expansion. Project-scoped, so a
	 * switch back resumes its own view. */
	browserMemory: Record<string, BrowserMemory>;
	openBrowser: (target: BrowserTarget) => void;
	/** Record the tree's expansion for the open target, so closing and reopening
	 * the browser (or switching Project and back) keeps the tree as it was. */
	rememberBrowserTree: (expanded: string[], collapsed: string[]) => void;
	closeBrowser: () => void;
	/** Adopt the host-resolved absolute path of a `~`-rooted target. Only the
	 * host can expand `~` (it owns HOME), so the first read reply is the one
	 * place the resolved form appears; without this the target keeps a `~` path
	 * while the tree's nodes carry host-resolved absolutes, and the selected
	 * node never matches. Guarded on the requested path, so a reply that
	 * arrives after the user moved on is ignored. */
	adoptBrowserPath: (requested: string, resolved: string) => void;
	/** Open one file (link / tool card): absolute-ized against the current
	 * Project cwd, tree scope `all`, `state` defaulting to the worktree. A
	 * heading fragment scrolls the Markdown preview once it renders. */
	openFileViewer: (path: string, line?: number, state?: SnapshotState, heading?: string) => void;
	/** Open a git-stamp window for review: the window's old state as the
	 * baseline, its new state as the read state, tree scope `changed`. `label`
	 * names the origin (turn text or commit subject) for the header. */
	openDiffView: (win: DiffWindow, label?: string) => void;

	// Notifications
	notifications: Toast[];
	pushToast: (id: string, message: string) => void;
	dismissToast: (id: string) => void;

	// Secure-context guidance
	/** The environment dialog is open. Raised by `./secureContext.ts`
	 * after a capability was withheld on a plain-HTTP origin. */
	secureContextHintOpen: boolean;
	openSecureContextHint: () => void;
	closeSecureContextHint: () => void;

	// Actions
	setFocusedTurnId: (id: string | null) => void;
	/** Toggle a group and freeze it against streaming auto-expand.
	 * Passing the group's action card keys also resets those actions to collapsed
	 * (the header is the master toggle — reopening shows all descendants
	 * collapsed, not their pre-collapse state). On open, a single-action group
	 * auto-expands its lone action's details. Atomic with the group toggle. */
	toggleActionGroup: (key: string, cardKeys?: string[]) => void;
	/** Toggle an action's details and freeze it against streaming auto-expand. */
	toggleAction: (key: string) => void;
	/** Toggle the max-height cap on an expanded action's details. */
	toggleUncapDetails: (key: string) => void;
	/** Toggle line wrap for card content (code + output). */
	toggleCardWrap: () => void;
	/** Toggle markdown rendering for .md file content in cards. */
	toggleCardMarkdown: () => void;
	bumpPullTick: () => void;
}

// ---------------------------------------------------------------------------
// Slice factory
// ---------------------------------------------------------------------------

export const createUiSlice: StateCreator<ClientStore, [], [], UiSlice> = (set) => ({
	focusedTurnId: null,
	expandedActionGroups: new Set(),
	expandedActions: new Set(),
	uncappedDetails: new Set(),
	cardWrap: true,
	cardMarkdown: true,
	frozenActionGroups: new Set(),
	frozenActions: new Set(),
	pullTick: 0,

	repositoryEpoch: 0,
	repositoryChanged: () => set((s) => ({ repositoryEpoch: s.repositoryEpoch + 1 })),

	scrollToEntryId: null,

	sendAnchorPending: null,

	renderLeafId: null,

	browser: null,
	browserMemory: {},

	notifications: [],

	secureContextHintOpen: false,

	openSecureContextHint: () => set({ secureContextHintOpen: true }),

	closeSecureContextHint: () => set({ secureContextHintOpen: false }),

	pushToast: (id, message) =>
		set((s) => {
			// Upsert: replace an existing toast with the same id (e.g. the
			// connection toast advancing from "Reconnecting…" to "Can't reach").
			const exists = s.notifications.some((t) => t.id === id);
			if (exists) {
				return { notifications: s.notifications.map((t) => (t.id === id ? { id, message } : t)) };
			}
			return { notifications: [...s.notifications, { id, message }] };
		}),

	dismissToast: (id) =>
		set((s) => ({
			notifications: s.notifications.filter((t) => t.id !== id),
		})),

	setScrollToEntryId: (scrollToEntryId) => set({ scrollToEntryId }),

	armSendAnchor: () =>
		set((s) => {
			const id = lastUserEntryIdOnPath(s.document.entries, s.document.status.leafId);
			return { sendAnchorPending: { id, fingerprint: messageFingerprint(s.document.entries, id) } };
		}),
	clearSendAnchor: () => set({ sendAnchorPending: null }),

	setRenderLeaf: (id) =>
		set((s) => {
			if (id === null) return { renderLeafId: null };
			const target = resolveRenderLeafTarget(s.document.entries, id, s.document.status.leafId);
			// undefined: no committed entry beneath — nothing to render (no-op).
			return target === undefined ? s : { renderLeafId: target };
		}),

	openBrowser: (browser) => set((s) => openedTarget(s, browser)),
	rememberBrowserTree: (expanded, collapsed) =>
		set((s) => {
			const key = s.browser === null ? null : memoryKey(s, s.browser);
			const previous = key === null ? undefined : s.browserMemory[key];
			if (key === null || previous === undefined) return s;
			return { browserMemory: { ...s.browserMemory, [key]: { ...previous, expanded, collapsed } } };
		}),
	closeBrowser: () => set({ browser: null }),

	adoptBrowserPath: (requested, resolved) =>
		set((s) => {
			if (s.browser === null || s.browser.path !== requested || requested === resolved) return s;
			const browser = { ...s.browser, path: resolved };
			return openedTarget(s, browser);
		}),

	openFileViewer: (path, line, state, heading) =>
		set((s) => {
			const cwd = projectCwdOf(s);
			// `~` stays as written — the host owns HOME and expands it. Everything
			// else is made absolute here so the host never resolves a relative path.
			const absolute = cwd === null || isHomePath(path) ? path : resolveAgainst(cwd, path);
			// A file inside the Project browses from the Project cwd; one outside it
			// (or on the `~` path) falls back to its own directory.
			const root = cwd !== null && isUnder(cwd, absolute) ? cwd : parentDirectory(absolute);
			return openedTarget(s, {
				root,
				state: state ?? "worktree",
				path: absolute,
				...(line === undefined ? {} : { line }),
				...(heading === undefined ? {} : { heading }),
				tree: "all",
				presentation: "file",
			});
		}),

	openDiffView: (win, label) =>
		set((s) =>
			openedTarget(s, {
				root: projectCwdOf(s) ?? "",
				state: win.new,
				baseline: win.old,
				tree: "changed",
				presentation: "review",
				origin: "transition",
				...(label === undefined ? {} : { label }),
			}),
		),

	setFocusedTurnId: (focusedTurnId) => set({ focusedTurnId }),

	// Freeze on interaction (web/design.md §Interaction): a manual toggle
	// adds the key to the frozen set so streaming auto-expand no longer
	// drives it. Frozen sets are permanent.
	// Header is the master toggle (nit 3): toggling the group also resets
	// every action below it to collapsed, so reopening always shows descendants
	// collapsed rather than their pre-collapse expand state. Atomic with the group
	// toggle so the two never paint a mixed state. On open, a single-action
	// group auto-expands its lone action's details — opening a one-action
	// group to see a collapsed action is a wasted click.
	toggleActionGroup: (key, cardKeys = []) =>
		set((s) => {
			const wasExpanded = s.expandedActionGroups.has(key);
			const expandedActionGroups = setToggle(s.expandedActionGroups, key);
			const frozenActionGroups = setAdd(s.frozenActionGroups, key);
			if (cardKeys.length === 0) return { expandedActionGroups, frozenActionGroups };
			const expandedActions = new Set(s.expandedActions);
			const frozenActions = new Set(s.frozenActions);
			for (const ck of cardKeys) {
				expandedActions.delete(ck);
				frozenActions.delete(ck);
			}
			if (!wasExpanded && cardKeys.length === 1) expandedActions.add(cardKeys[0]);
			return { expandedActionGroups, frozenActionGroups, expandedActions, frozenActions };
		}),

	toggleAction: (key) =>
		set((s) => ({
			expandedActions: setToggle(s.expandedActions, key),
			frozenActions: setAdd(s.frozenActions, key),
		})),

	toggleUncapDetails: (key) => set((s) => ({ uncappedDetails: setToggle(s.uncappedDetails, key) })),
	toggleCardWrap: () => set((s) => ({ cardWrap: !s.cardWrap })),
	toggleCardMarkdown: () => set((s) => ({ cardMarkdown: !s.cardMarkdown })),

	bumpPullTick: () => set((s) => ({ pullTick: s.pullTick + 1 })),
});
