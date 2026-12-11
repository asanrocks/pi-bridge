// ============================================================================
// Sidebar — the session switcher (ADR 23), a tri-mode Project pane (architecture.md §2):
// hidden / rail / fullscreen, the
// shared PaneShell behavior for the left side. This module supplies only the
// pane's policy and chrome: width bounds, the corner-toggle header (the
// (12, 6) TopBar-hamburger box, so the same screen corner toggles the
// sidebar in every mode), the shared panel body, and the navigation
// callbacks. Mode, resize, drag-overshoot, edge-reveal, peek, and Esc all
// live in render/PaneShell; the mode itself is owned by useSidebarShell.
// Siblings:
//   - useSidebarShell  — store data + RPC actions + mode ownership
//   - useFolderExpansion — persisted folder fold + reveal state
//   - SidebarContent   — the shared panel body (header + folder tree)
//     ├─ ProjectFolder  — one foldable Project branch
//     └─ SessionRow     — one session leaf (+ row menu)
// ============================================================================

import { memo, useCallback, useMemo } from "react";
import type { ProjectInfo, SessionInfo, SessionLocation } from "../../../../src/model/index.ts";
import type { AgentRows, SessionFolderPage } from "../../infra/state/index.ts";
import { CloseIcon, MenuIcon } from "../../render/icons.tsx";
import { PaneShell, type PaneShellHeaderActions, type PaneVariant } from "../../render/PaneShell.tsx";
import type { PaneMode } from "../../render/usePaneMode.ts";
import styles from "./Sidebar.module.css";
import { SidebarContent } from "./SidebarContent.tsx";
import { useFolderExpansion } from "./useFolderExpansion.ts";

/* Desktop width bounds for the resizable rail. Default matches the
   historical fixed width; min keeps section headers + rows readable,
   max keeps a usable conversation column (also viewport-capped at 45%). */
const SIDEBAR_DEFAULT_W = 220;
const SIDEBAR_MIN_W = 180;
const SIDEBAR_MAX_W = 360;

/* Corner toggle: the same (12, 6) box as the TopBar hamburger and the peek
   drawer's pin button, so the same screen corner toggles the sidebar
   throughout. The close glyph matches the fullscreen overlay: an open sidebar
   closes; only the transient peek shows the hamburger, which pins the rail. */
const renderSidebarHeader = (variant: PaneVariant, actions: PaneShellHeaderActions) => (
	<div className={styles.overlayHeader}>
		{variant === "peek" ? (
			<button
				type="button"
				className={styles.sidebarAddBtn}
				onClick={actions.pin}
				aria-label="Open sidebar"
				title="Open sidebar"
			>
				<MenuIcon size={20} />
			</button>
		) : (
			<button
				type="button"
				className={styles.sidebarAddBtn}
				onClick={variant === "rail" ? actions.hide : actions.dismiss}
				aria-label={variant === "rail" ? "Hide sidebar" : "Close sidebar"}
				title={variant === "rail" ? "Hide sidebar" : "Close (Esc)"}
			>
				<CloseIcon size={20} />
			</button>
		)}
	</div>
);

export const Sidebar = memo(function Sidebar({
	projects,
	currentProjectId,
	currentStem,
	queue,
	sessionPages,
	agentRows,
	onOpenSession,
	onOpenProject,
	onMoveSession,
	onTrashSession,
	onShowLauncher,
	onLoadFolder,
	onLoadMoreFolder,
	onLoadAgentRows,
	mode,
	setMode,
	isWide,
	dismissOverlay,
	hamburgerHover,
}: {
	projects: ProjectInfo[];
	currentProjectId: string | null;
	/** Open session's stem, or null on the Project home / launcher. */
	currentStem: string | null;
	/** The global queue — the authority for each folder's Inbox and Later
	 * rows. */
	queue: SessionInfo[];
	/** Per-Project lazily fetched history pages, keyed by projectId. */
	sessionPages: Record<string, SessionFolderPage>;
	/** Spawned rows fetched by directory hint, keyed by `agentRowsKey`. */
	agentRows: Record<string, AgentRows>;
	onOpenSession: (projectId: string, stem: string, sessionId?: string) => void;
	/** Navigate to a Project's home (the compose surface) — the sidebar's
	 *  folder-name click. */
	onOpenProject: (projectId: string) => void;
	/** The row menu's moves: Park/Unpark between Inbox and Later, Archive and
	 * Unarchive as the resting place. Archiving a running Session stops it first
	 * (the daemon owns that); no confirmation, because a move is a
	 * classification. */
	onMoveSession: (projectId: string, stem: string, location: SessionLocation) => void;
	/** The row menu's Trash: ends the runtime, then hides the durable file. No
	 * confirmation — the file survives. */
	onTrashSession: (projectId: string, stem: string) => void;
	/** Detach and return to the Launcher (global project picker). */
	onShowLauncher: () => void;
	onLoadFolder: (projectId: string) => void;
	onLoadMoreFolder: (projectId: string) => void;
	/** Ask for one Project's agent directory (a spawner's children). */
	onLoadAgentRows: (projectId: string, parentStem: string) => void;
	/** Tri-mode state (owned by useSidebarShell) + setter for pane-level
	 *  policy (the fullscreen dismissal below). */
	mode: PaneMode;
	setMode: React.Dispatch<React.SetStateAction<PaneMode>>;
	isWide: boolean;
	dismissOverlay: () => void;
	/** Raw hover signal from the TopBar hamburger (the App just forwards
	 *  it): true while the pointer is over the hamburger. PaneShell owns
	 *  the peek drawer this drives, including the grace-delayed hide. */
	hamburgerHover: boolean;
}) {
	// The Projects header and the per-folder rows share one folder record (folded
	// plus the remembered reveal step); the header fans its toggle across all ids.
	const projectIds = useMemo(() => projects.map((p) => p.id), [projects]);
	const { folders, toggleFolder, advanceFolder, retreatFolder, toggleAllFolders } = useFolderExpansion(projectIds);

	const handleMoveSession = useCallback(
		(session: SessionInfo, location: SessionLocation) => {
			onMoveSession(session.projectId, session.stem, location);
		},
		[onMoveSession],
	);

	const handleTrashSession = useCallback(
		(session: SessionInfo) => {
			onTrashSession(session.projectId, session.stem);
		},
		[onTrashSession],
	);

	// All-projects leaves the current Project: detach, and close the fullscreen
	// overlay. Viewport-independent: the overlay is the only mode that covers
	// the launcher, and the rail and the peek drawer stay as the reader left
	// them.
	const handleShowLauncher = useCallback(() => {
		onShowLauncher();
		if (mode === "fullscreen") dismissOverlay();
	}, [onShowLauncher, mode, dismissOverlay]);

	return (
		<PaneShell
			side="left"
			isWide={isWide}
			mode={mode}
			setMode={setMode}
			cssVar="--sidebar-w"
			storageKey="pi-bridge:sidebar-w"
			defaultWidth={SIDEBAR_DEFAULT_W}
			min={SIDEBAR_MIN_W}
			max={SIDEBAR_MAX_W}
			label="sidebar"
			hoverSignal={hamburgerHover}
			renderHeader={renderSidebarHeader}
		>
			{(api) => (
				<SidebarContent
					projects={projects}
					currentProjectId={currentProjectId}
					currentStem={currentStem}
					queue={queue}
					sessionPages={sessionPages}
					agentRows={agentRows}
					folders={folders}
					onToggleAllFolders={toggleAllFolders}
					onToggleFolder={toggleFolder}
					onAdvanceFolder={advanceFolder}
					onRetreatFolder={retreatFolder}
					onOpenSession={(session) => {
						// Passing the id lets the client seed a cache cursor (core/sync.md)
						// instead of falling back to a full replace on every UI
						// session switch. Picking dismisses the overlays.
						onOpenSession(session.projectId, session.stem, session.sessionId);
						api.dismissAfterPick();
					}}
					onOpenProject={(projectId) => {
						onOpenProject(projectId);
						api.dismissAfterPick();
					}}
					onMoveSession={handleMoveSession}
					onTrashSession={handleTrashSession}
					onShowLauncher={handleShowLauncher}
					onLoadFolder={onLoadFolder}
					onLoadMoreFolder={onLoadMoreFolder}
					onLoadAgentRows={onLoadAgentRows}
				/>
			)}
		</PaneShell>
	);
});
