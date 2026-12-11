// ============================================================================
// ProjectFolder — one sidebar branch: a single fold button (chevron + name —
// the name toggles, it does not navigate), one new-session button (opens the
// Project home, the compose surface — there is no empty-session creation
// path), and the children below: the Project's Session trees, each root placed
// by its own location (Inbox → Later → archived history) with its descendants
// drawn under it, and roots within a group newest activity first.
//
// The tree, not the location, decides what is drawn where: a child whose place
// differs from its spawner's still follows the spawner, and only a descendant
// more attentive than its ancestor is promoted to a root of its own group (see
// `sidebarTree.ts`). The tree also decides what is drawn at all: an unplaced
// spawned Session is ambient, so it appears only while it works or while the
// Session on screen is it or its spawner. History never lists a spawned Session
// (its file is a directory down), so the reader's own Session and its children
// come from the directory hint this folder asks for while it is unfolded.
//
// The heading is binary (folded / unfolded); what the unfolded list shows is a
// reveal ladder controlled at its end: Load more adds Later, then the archived
// history, then older pages of it; Show less removes them again. Both are
// chevrons with no words, because "more below" / "less below" is the meaning a
// chevron already carries.
// ============================================================================

import { memo, useEffect, useMemo } from "react";
import type { ProjectInfo, SessionInfo, SessionLocation, SessionTarget } from "../../../../src/model/index.ts";
import { type AgentRows, agentRowsKey, type SessionFolderPage } from "../../infra/state/index.ts";
import { CaretIcon, ChevronDownIcon, ChevronUpIcon, PlusIcon } from "../../render/icons.tsx";
import { advanceReveal, effectiveReveal, type FolderState, floorReveal, retreatReveal } from "./foldState.ts";
import { SessionRow } from "./SessionRow.tsx";
import styles from "./Sidebar.module.css";
import { splitProjectRows } from "./sessionRows.ts";
import { buildSidebarTree, parentStemOf, type RowedSession } from "./sidebarTree.ts";

/** Stable empty page rows so memoized folders without a loaded page do not
 * churn their split. */
const NO_ROWS: SessionInfo[] = [];

/** Stable empty demand so a folder with nothing open does not re-run its
 * directory effect on every render. */
const NO_STEMS: string[] = [];

export const ProjectFolder = memo(function ProjectFolder({
	project,
	currentProjectId,
	currentStem,
	folder,
	queueRows,
	page,
	agentRows,
	onToggle,
	onOpenProject,
	onOpen,
	onMove,
	onTrash,
	onAdvance,
	onRetreat,
	onLoad,
	onLoadMore,
	onLoadAgentRows,
}: {
	project: ProjectInfo;
	/** The attached (projectId, stem) pair — session-row selection input. */
	currentProjectId: string | null;
	currentStem: string | null;
	/** The heading state plus the remembered reveal step. */
	folder: FolderState;
	/** The Project's queued Sessions, in the daemon's queue order:
	 * Inbox → Later, activity desc. */
	queueRows: SessionInfo[];
	page: SessionFolderPage | undefined;
	/** Spawned rows this Project fetched by directory hint, keyed by
	 * `agentRowsKey`. */
	agentRows: Record<string, AgentRows>;
	/** The folder heading: fold or unfold, keeping the reveal. */
	onToggle: (projectId: string) => void;
	/** Open the Project's home (the compose surface) — the new-session
	 * affordance; the first prompt there creates the session. */
	onOpenProject: (projectId: string) => void;
	onOpen: (target: SessionTarget) => void;
	/** The row menu's moves: Park/Unpark between Inbox and Later, Archive and
	 * Unarchive as the resting place (archiving also stops a running agent).
	 * Passed to every row — the menu is shaped by the row's own location. */
	onMove: (session: SessionInfo, location: SessionLocation) => void;
	/** The row menu's Trash: ends the runtime, then hides the file. Passed to
	 * every row with a durable file. */
	onTrash: (session: SessionInfo) => void;
	/** Load more below the cap: the next reveal step. */
	onAdvance: (projectId: string, hasInbox: boolean, hasLater: boolean) => void;
	/** Show less: the previous reveal step. */
	onRetreat: (projectId: string, hasInbox: boolean, hasLater: boolean) => void;
	onLoad: (projectId: string) => void;
	onLoadMore: (projectId: string) => void;
	/** Ask for one spawned directory: the attached Session's own (its row) or its
	 * spawner's (its children). */
	onLoadAgentRows: (projectId: string, parentStem: string) => void;
}) {
	// The page is the archived tail; the queue holds the placed rows. The tree
	// decides what is drawn where: a root opens its group and carries its
	// descendants, even when their own place differs.
	const historyRows = page?.kind === "ready" ? page.sessions : NO_ROWS;
	// The Session on screen, read in this folder's terms: another Project's
	// selection says nothing about this tree.
	const viewedStem = project.id === currentProjectId ? currentStem : null;
	/** The only directories this folder can draw from: the attached Session's
	 * spawner (its own row) and the attached Session itself (its children).
	 * Every other spawned row is ambient and hidden, so nothing else is asked
	 * for — the hint follows the visible tree, not a policy. */
	const demandedStems = useMemo(() => {
		if (viewedStem === null) return NO_STEMS;
		const spawner = parentStemOf(viewedStem);
		return spawner === undefined ? [viewedStem] : [spawner, viewedStem];
	}, [viewedStem]);
	const agentRowList = useMemo(() => {
		const rows: SessionInfo[] = [];
		for (const parentStem of demandedStems) {
			const entry = agentRows[agentRowsKey(project.id, parentStem)];
			if (entry?.kind === "ready") rows.push(...entry.sessions);
		}
		return rows;
	}, [agentRows, demandedStems, project.id]);
	const tree = useMemo(
		() => buildSidebarTree(splitProjectRows(queueRows, historyRows, agentRowList), { viewedStem }),
		[queueRows, historyRows, agentRowList, viewedStem],
	);
	const hasInbox = tree.inbox.length > 0;
	const hasLater = tree.later.length > 0;

	const reveal = effectiveReveal(folder.reveal, hasInbox, hasLater);
	const floor = floorReveal(hasInbox, hasLater);
	const showChildren = !folder.folded;
	const showLater = showChildren && reveal !== "inbox";
	const showArchived = showChildren && reveal === "all";
	/** At the cap, Load more means "the next page from the server"; the button
	 * disappears once history is exhausted. */
	const canPaginate = page?.kind === "ready" && page.hasMore === true;

	// Lazy first page: fetch on reaching the cap when no page is cached, and refetch
	// in place when a queue delta marked the cached one due — the rows stay drawn
	// until the reply lands. Re-fires after a reconnect reset (sessionPages cleared
	// → undefined again).
	useEffect(() => {
		if (showArchived && (page === undefined || (page.kind === "ready" && page.freshness === "due"))) {
			onLoad(project.id);
		}
	}, [showArchived, page, project.id, onLoad]);

	// The directory hint, lazily: a folded folder draws no row, so it asks for
	// none. A failed fetch leaves its entry in place, so this does not retry
	// until a history notice drops it; an invalidated one is refetched here while
	// its rows keep drawing.
	useEffect(() => {
		if (!showChildren) return;
		for (const parentStem of demandedStems) {
			const entry = agentRows[agentRowsKey(project.id, parentStem)];
			if (entry === undefined || (entry.kind === "ready" && entry.freshness === "due")) {
				onLoadAgentRows(project.id, parentStem);
			}
		}
	}, [showChildren, demandedStems, agentRows, project.id, onLoadAgentRows]);

	const isSelected = (s: SessionInfo) => s.projectId === currentProjectId && s.stem === currentStem;

	/** One group as the builder already flattened it: depth and counts are decided
	 * against every rendered row, so a group never re-nests a subset. */
	const renderRows = (rows: readonly RowedSession[]) =>
		rows.map(({ session, depth, parentStem, childCount, promotedParent }) => (
			<SessionRow
				key={`${session.projectId}/${session.stem}`}
				session={session}
				selected={isSelected(session)}
				depth={depth}
				childCount={childCount}
				parentStem={parentStem}
				promotedParent={promotedParent}
				onOpen={onOpen}
				onMove={onMove}
				onTrash={onTrash}
			/>
		));

	return (
		<div>
			{/* Row group: the fold button (chevron + name — one target, the whole
			    row toggles) and the new-session button. Two buttons, not one —
			    a nested button is invalid HTML, and folding is not navigating. */}
			<div className={styles.sidebarFolderRowGroup}>
				<button
					type="button"
					className={styles.sidebarFolderRow}
					onClick={() => onToggle(project.id)}
					aria-expanded={showChildren}
					title={project.cwd}
				>
					<CaretIcon size={12} direction={showChildren ? "down" : "right"} className={styles.sidebarChevron} />
					<span className={styles.sidebarItemName}>{project.id}</span>
				</button>
				<button
					type="button"
					className={styles.sidebarFolderNewBtn}
					onClick={() => onOpenProject(project.id)}
					title={`New session — ${project.id}`}
					aria-label={`New session in ${project.id}`}
				>
					<PlusIcon size={12} />
				</button>
			</div>
			{showChildren && (
				<div className={styles.sidebarFolderChildren}>
					{renderRows(tree.inbox)}
					{showLater && renderRows(tree.later)}
					{showArchived && (page === undefined || page.kind === "loading") && (
						<div className={styles.sidebarFolderMsg}>Loading…</div>
					)}
					{showArchived && page?.kind === "error" && (
						<button type="button" className={styles.sidebarFolderRetry} onClick={() => onLoad(project.id)}>
							Load failed — retry
						</button>
					)}
					{showArchived && page?.kind === "ready" && tree.archived.length === 0 && queueRows.length === 0 && (
						<div className={styles.sidebarFolderMsg}>No sessions yet</div>
					)}
					{showArchived && renderRows(tree.archived)}
					{showChildren && (reveal !== "all" || canPaginate) && (
						<div className={styles.sidebarListEnd}>
							<button
								type="button"
								className={styles.sidebarListEndBtn}
								onClick={() =>
									reveal === "all" ? onLoadMore(project.id) : onAdvance(project.id, hasInbox, hasLater)
								}
								aria-label={moreLabel(reveal, hasLater)}
								title={moreLabel(reveal, hasLater)}
							>
								<ChevronDownIcon size={14} />
							</button>
							{reveal !== floor && (
								<button
									type="button"
									className={styles.sidebarListEndBtn}
									onClick={() => onRetreat(project.id, hasInbox, hasLater)}
									aria-label={lessLabel(reveal, hasInbox, hasLater)}
									title={lessLabel(reveal, hasInbox, hasLater)}
								>
									<ChevronUpIcon size={14} />
								</button>
							)}
						</div>
					)}
				</div>
			)}
		</div>
	);
});

/** What Load more will do, named after its effect rather than its position:
 * at the cap it is a server page, below it a reveal step. */
function moreLabel(reveal: FolderState["reveal"], hasLater: boolean): string {
	if (reveal === "all") return "Load more sessions";
	return advanceReveal(reveal, hasLater) === "later" ? "Show Later sessions" : "Show archived sessions";
}

/** What Show less will remove — the rows that disappear, not a direction. */
function lessLabel(reveal: FolderState["reveal"], hasInbox: boolean, hasLater: boolean): string {
	return retreatReveal(reveal, hasInbox, hasLater) === "inbox" ? "Show Inbox only" : "Hide archived sessions";
}
