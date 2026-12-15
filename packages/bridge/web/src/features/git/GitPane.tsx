// ============================================================================
// GitPane — the right pane's repository view: the repository's commit graph,
// with the branches and tags annotated on the commits they name and a worktree
// checkout named on hover. A row expands its full commit message beneath the
// row; its menu copies the full object id or opens the browser's Changes review.
// The pane is chrome, not a route: its data is RPC state like the browser's
// diff directive, never part of the Document or the ViewModel.
//
// Refs are never a separate list and never a filter. The graph walks every
// local branch and tag plus a detached HEAD, so a ref sits on the node it
// names, the way the History pane's bookmarks sit on their messages. Lane
// placement is `commitGraph.ts`; this file owns geometry, the pane shell, and
// the row anatomy.
//
// The pane reuses the History pane's dock (same PaneShell, width key, and
// gutter): exactly one of the two views is mounted at a time, so the two share
// --history-w rather than competing for the right edge.
// ============================================================================

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GitCommit, GitRef, GitRefsSnapshot, GitWorktree } from "../../../../src/model/index.ts";
import { copyToClipboard } from "../../infra/lib/clipboard.ts";
import { formatWhen, formatWhenFull } from "../../infra/lib/time.ts";
import { useNow } from "../../infra/lib/useNow.ts";
import { useZoomScale } from "../../infra/lib/zoom.ts";
import { gitBaseRpc, gitHistoryRpc, gitRefsRpc } from "../../infra/net/index.ts";
import { projectCwdOf } from "../../infra/state/index.ts";
import { useStore } from "../../infra/state/react.ts";
import { AnchoredMenu, type MenuItem } from "../../render/AnchoredMenu.tsx";
import { CloseIcon, MoreIcon, RefreshIcon, UndoIcon } from "../../render/icons.tsx";
import { PaneShell } from "../../render/PaneShell.tsx";
import type { PaneMode } from "../../render/usePaneMode.ts";
import { type CommitGraph, computeCommitGraph, type GitGraphLink } from "./commitGraph.ts";
import styles from "./GitPane.module.css";
import { annotateCommits, type CommitAnnotations, foldRefs, headLabel } from "./gitRefs.ts";
import { type ResetChoice, ResetDialog } from "./ResetDialog.tsx";

/** One page of the commit log. The host accepts more; a pane shows a
 * screenful and appends on demand. */
const PAGE_SIZE = 120;

/** A last-read time is shown only once it says something: a fresh open or
 * refresh would otherwise label itself "just now" on every render. */
const READ_STALE_MS = 60_000;

/** Same dock as the History pane: one width preference, one gutter variable,
 * so the bounds must match too (the stored width is clamped by whichever pane
 * is mounted). */
const PANE_DEFAULT_W = 400;
const PANE_MIN_W = 280;
const PANE_MAX_W = 560;

/** Geometry — fixed so SVG coordinates are computable upfront, exactly like
 * the History pane's graph. The row pitch rescales with the display scale,
 * because the row's text follows --fs-*. */
const LANE_WIDTH = 24;
const ROW_HEIGHT = 32;
const DOT_RADIUS = 5;
const GRAPH_PAD_LEFT = 12;
const GRAPH_PAD_RIGHT = 12;
const GUTTER_GAP = 12;
const COL_GAP = 8;
/** The oid column that opens the row. The short id is 8 characters of the
 * machine face, and the advance of a monospace glyph there is 0.6em at
 * --fs-xs (11px), rounded up; the column also carries the graph's left pad and
 * the gap before the lanes, so `--oid-width` is the one authority for the
 * edge the lanes start at. */
const OID_CHAR_W = 6.7;
const OID_COL_W = GRAPH_PAD_LEFT + Math.round(8 * OID_CHAR_W) + COL_GAP;
/** Width the right-docked relative time keeps. The time is metadata, not a
 * column: the subject and its refs own the row, so the pane spends its width
 * on them and prints the instant at the end. */
const TIME_META_W = 84;
/** Minimum width the subject keeps even when the lane graph is wide; the
 * scroll container then scrolls horizontally instead of squeezing it to
 * nothing. Same trade the History pane makes. */
const MIN_TEXT_W = 120;
const ROW_RIGHT_PAD = 12;

function laneX(lane: number): number {
	return GRAPH_PAD_LEFT + lane * LANE_WIDTH;
}

/** One line between a child's dot and its parent's dot. A different lane bends
 * at the parent — the branch point — so the line runs vertically past the
 * rows in between instead of cutting across their dots. A frontier parent has
 * no row yet: its lane runs to the bottom edge, bending at the child. Rows
 * have variable heights once a detail is open, so the centers come from the
 * measured tops. */
function linkPath(link: GitGraphLink, rowHeight: number, tops: readonly number[], bottomY: number): string {
	const x0 = laneX(link.fromLane);
	const y0 = tops[link.fromRow]! + rowHeight / 2;
	const x1 = laneX(link.toLane);
	const y1 = link.toRow === null ? bottomY : tops[link.toRow]! + rowHeight / 2;
	if (x0 === x1) return `M ${x0} ${y0} L ${x1} ${y1}`;
	if (link.toRow === null) {
		const bend = rowHeight / 2;
		return `M ${x0} ${y0} Q ${x0} ${y0 + bend} ${x1} ${y0 + bend} L ${x1} ${y1}`;
	}
	const bend = Math.min(rowHeight * 0.6, (y1 - y0) / 2);
	return `M ${x0} ${y0} L ${x0} ${y1 - bend} Q ${x0} ${y1} ${x1} ${y1}`;
}

type RefsState = { status: "loading" } | { status: "error" } | { status: "ready"; snapshot: GitRefsSnapshot };

/** One expanded row's message. Read on demand, keyed by the immutable oid. */
type MessageState = { status: "loading" } | { status: "error" } | { status: "ready"; message: string };

export const GitPane = memo(function GitPane({
	isWide,
	mode,
	setMode,
}: {
	isWide: boolean;
	mode: PaneMode;
	setMode: React.Dispatch<React.SetStateAction<PaneMode>>;
}) {
	return (
		<PaneShell
			side="right"
			isWide={isWide}
			mode={mode}
			setMode={setMode}
			cssVar="--history-w"
			storageKey="pi-bridge:history-w"
			defaultWidth={PANE_DEFAULT_W}
			min={PANE_MIN_W}
			max={PANE_MAX_W}
			label="repository history"
			// The view opens from the file menu, not a hover target of its own.
			hoverSignal={false}
			renderHeader={(variant, actions) => (
				<GitHeader onClose={variant === "rail" ? actions.hide : actions.dismiss} />
			)}
		>
			{(api) => <GitPaneBody open={mode !== "hidden"} onPick={api.dismissAfterPick} />}
		</PaneShell>
	);
});

const GitHeader = memo(function GitHeader({ onClose }: { onClose: () => void }) {
	return (
		<div className={styles.header}>
			<span className={styles.title}>Repository</span>
			<button
				type="button"
				className={styles.closeBtn}
				onClick={onClose}
				aria-label="Close repository history"
				title="Close repository history"
			>
				<CloseIcon size={20} />
			</button>
		</div>
	);
});

// ---------------------------------------------------------------------------
// Body
// ---------------------------------------------------------------------------

const GitPaneBody = memo(function GitPaneBody({
	open,
	onPick,
}: {
	/** True in every open mode (rail / peek / fullscreen). */
	open: boolean;
	/** Dismiss the pane's transient surfaces after a commit pick. */
	onPick: () => void;
}) {
	const cwd = useStore(projectCwdOf);
	const leafId = useStore((s) => s.document.status.leafId);
	const isStreaming = useStore((s) => s.document.status.isStreaming);
	const isCompacting = useStore((s) => s.document.status.isCompacting);
	const repositoryChanged = useStore((s) => s.repositoryChanged);
	const openBrowser = useStore((s) => s.openBrowser);
	const now = useNow();
	const zoomScale = useZoomScale();
	const rowHeight = Math.round(ROW_HEIGHT * zoomScale);
	const oidWidth = Math.round(OID_COL_W * zoomScale);

	const [refs, setRefs] = useState<RefsState>({ status: "loading" });
	const [commits, setCommits] = useState<GitCommit[]>([]);
	const [log, setLog] = useState<"loading" | "error" | "ready">("loading");
	const [hasMore, setHasMore] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [moreFailed, setMoreFailed] = useState(false);
	const [asOf, setAsOf] = useState<string | null>(null);
	// The reset confirmation, and the destination its entry point already named
	// (the commit row's menu); the toolbar opens it with no destination so the
	// dialog's picker decides.
	const [reset, setReset] = useState<{ initial: ResetChoice | null } | null>(null);

	// Last write wins: a reply for an older directory is dropped instead of
	// landing under the current header. The in-flight flag is a ref so a double
	// click cannot start two appends before the disabled state renders.
	const requestRef = useRef(0);
	const appendingRef = useRef(false);
	const commitsRef = useRef<GitCommit[]>([]);
	commitsRef.current = commits;

	// Expanded rows and their on-demand messages. Keyed by the immutable oid,
	// so a refresh keeps what the reader already opened; a Project change
	// clears both because the oids belong to another repository.
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const [messages, setMessages] = useState<Map<string, MessageState>>(new Map());
	const messagesRef = useRef(messages);
	messagesRef.current = messages;
	const messageInflight = useRef<Set<string>>(new Set());
	const cwdRef = useRef(cwd);
	cwdRef.current = cwd;

	// biome-ignore lint/correctness/useExhaustiveDependencies: cwd is the reset trigger; the state belongs to the repository being left
	useEffect(() => {
		setExpanded(new Set());
		setMessages(new Map());
		messageInflight.current.clear();
	}, [cwd]);

	const loadFirst = useCallback(async () => {
		if (cwd === null) {
			setLog("error");
			setRefs({ status: "error" });
			setCommits([]);
			setAsOf(null);
			return;
		}
		const request = ++requestRef.current;
		appendingRef.current = false;
		setLoadingMore(false);
		setLog("loading");
		setCommits([]);
		setHasMore(false);
		setMoreFailed(false);
		// The old read's timestamp must not outlive the read it described.
		setAsOf(null);
		const [history, snapshot] = await Promise.all([
			gitHistoryRpc(cwd, { scope: "all", max: PAGE_SIZE }),
			gitRefsRpc(cwd),
		]);
		if (request !== requestRef.current) return;
		setRefs(snapshot === null ? { status: "error" } : { status: "ready", snapshot });
		if (history === null) {
			setLog("error");
			return;
		}
		setCommits(history.commits);
		setHasMore(history.hasMore);
		setAsOf(new Date().toISOString());
		setLog("ready");
	}, [cwd]);

	// Mount and Project change always read: the pane's identity is the Project,
	// and a streaming turn does not make another Project's repository current.
	useEffect(() => {
		void loadFirst();
	}, [loadFirst]);

	// A settled turn re-reads the repository, never a streamed entry. The leaf
	// is a trigger, not an input: the request does not name it. The mount value
	// is the baseline, so mounting during a turn reads once and settles later.
	const settledLeafRef = useRef(leafId);
	useEffect(() => {
		if (isStreaming) return;
		if (settledLeafRef.current === leafId) return;
		settledLeafRef.current = leafId;
		void loadFirst();
	}, [isStreaming, leafId, loadFirst]);

	// An open transition re-reads a pane that sat hidden while the repository
	// moved underneath it. The mount value is taken as already-open so a fresh
	// mount is not fetched twice.
	const openedRef = useRef(open);
	useEffect(() => {
		if (open && !openedRef.current) void loadFirst();
		openedRef.current = open;
	}, [open, loadFirst]);

	const loadMore = useCallback(async () => {
		if (cwd === null || appendingRef.current) return;
		const request = requestRef.current;
		appendingRef.current = true;
		setLoadingMore(true);
		setMoreFailed(false);
		const reply = await gitHistoryRpc(cwd, { scope: "all", max: PAGE_SIZE, skip: commitsRef.current.length });
		appendingRef.current = false;
		if (request !== requestRef.current) return;
		setLoadingMore(false);
		if (reply === null) {
			setMoreFailed(true);
			return;
		}
		setCommits((previous) => [...previous, ...reply.commits]);
		setHasMore(reply.hasMore);
	}, [cwd]);

	const loadMessage = useCallback(
		async (oid: string, retry = false) => {
			if (cwd === null || messageInflight.current.has(oid)) return;
			if (!retry && messagesRef.current.has(oid)) return;
			messageInflight.current.add(oid);
			setMessages((previous) => new Map(previous).set(oid, { status: "loading" }));
			const reply = await gitHistoryRpc(cwd, { ref: oid, max: 1, withMessage: true });
			messageInflight.current.delete(oid);
			// A Project change makes the reply another repository's. The message
			// is immutable, so a refresh of the same directory never invalidates it.
			if (cwd !== cwdRef.current) return;
			const message = reply?.commits.find((entry) => entry.oid === oid)?.message;
			if (message === undefined) {
				setMessages((previous) => new Map(previous).set(oid, { status: "error" }));
				return;
			}
			setMessages((previous) => new Map(previous).set(oid, { status: "ready", message }));
		},
		[cwd],
	);

	const toggleMessage = useCallback(
		(oid: string) => {
			const opening = !expanded.has(oid);
			setExpanded((previous) => {
				const next = new Set(previous);
				if (opening) next.add(oid);
				else next.delete(oid);
				return next;
			});
			if (!opening) return;
			const state = messagesRef.current.get(oid);
			if (state === undefined || state.status === "error") void loadMessage(oid, state !== undefined);
		},
		[expanded, loadMessage],
	);

	const reviewCommit = (commit: GitCommit) => {
		if (cwd === null) return;
		void gitBaseRpc(cwd, commit.oid).then((baseline) => {
			if (baseline === null) return;
			openBrowser({
				root: cwd,
				state: commit.oid,
				baseline,
				tree: "changed",
				presentation: "review",
				origin: "commit",
			});
			onPick();
		});
	};

	const snapshot = refs.status === "ready" ? refs.snapshot : null;
	const annotations = useMemo(
		() => (snapshot === null ? null : annotateCommits(snapshot.refs, snapshot.worktrees)),
		[snapshot],
	);
	// Which checkout holds each branch, for the ref's hover title: a ref names a
	// commit, but only the worktree list says where that branch is checked out.
	const checkoutsByBranch = useMemo(() => {
		const byBranch = new Map<string, GitWorktree>();
		for (const worktree of snapshot?.worktrees ?? []) {
			if (worktree.branch !== null) byBranch.set(worktree.branch, worktree);
		}
		return byBranch;
	}, [snapshot]);
	const headText =
		snapshot !== null ? headLabel(snapshot.head) : refs.status === "error" ? "HEAD unavailable" : "Reading HEAD…";
	// Staleness is a property of the read, not of the checkout, so it lives
	// beside the action that repeats the read.
	const readAt =
		asOf === null
			? null
			: {
					iso: asOf,
					full: formatWhenFull(asOf),
					stale: now - new Date(asOf).getTime() >= READ_STALE_MS,
				};

	return (
		<div className={styles.body}>
			<div className={styles.toolbar}>
				<div className={styles.headLine}>
					<span
						className={styles.headValue}
						title={snapshot !== null && snapshot.head === null ? "The repository has no commits" : undefined}
					>
						{headText}
					</span>
				</div>
				<div className={styles.toolbarActions}>
					{readAt?.stale === true && (
						<time className={styles.readAt} dateTime={readAt.iso} title={readAt.full}>
							Read {formatWhen(readAt.iso, now)}
						</time>
					)}
					<button
						type="button"
						className={styles.resetBtn}
						onClick={() => setReset({ initial: null })}
						disabled={snapshot === null}
						aria-label="Reset the worktree"
						title="Reset the worktree to another commit"
					>
						<UndoIcon size={16} />
					</button>
					<button
						type="button"
						className={styles.refreshBtn}
						onClick={() => void loadFirst()}
						disabled={cwd === null}
						aria-label="Refresh repository history"
						title={
							readAt === null
								? "Refresh repository history"
								: `Refresh repository history — last read ${readAt.full}`
						}
					>
						<RefreshIcon size={16} />
					</button>
				</div>
			</div>

			<div className={styles.scroll}>
				{cwd === null ? (
					<p className={styles.note}>Repository history is unavailable: no Project is open.</p>
				) : refs.status === "error" && log === "error" ? (
					<p className={styles.note}>
						Repository history is unavailable — this Project may not be a readable git repository.
					</p>
				) : (
					<>
						{refs.status === "error" && log !== "error" && (
							<p className={styles.note}>The branches and tags could not be read.</p>
						)}
						{log === "loading" && commits.length === 0 && <p className={styles.note}>Reading history…</p>}
						{log === "error" && refs.status !== "error" && (
							<p className={styles.note}>The commit log could not be read.</p>
						)}
						{log === "ready" && commits.length === 0 && (
							<p className={styles.note}>No commits yet. A repository with an unborn branch has no history.</p>
						)}
						{commits.length > 0 && (
							<CommitList
								commits={commits}
								annotations={annotations}
								headOid={snapshot?.head?.oid ?? null}
								detachedHead={snapshot?.head != null && snapshot.head.branch === null}
								hasMore={hasMore}
								now={now}
								rowHeight={rowHeight}
								oidWidth={oidWidth}
								checkoutsByBranch={checkoutsByBranch}
								expanded={expanded}
								messages={messages}
								onToggle={toggleMessage}
								onReview={reviewCommit}
								onReset={(commit) =>
									setReset({ initial: { oid: commit.oid, label: commit.subject || "commit" } })
								}
							/>
						)}
						{log === "ready" && commits.length > 0 && (
							<div className={styles.moreRow}>
								{hasMore ? (
									<button
										type="button"
										className={styles.moreBtn}
										onClick={() => void loadMore()}
										disabled={loadingMore}
									>
										{loadingMore ? "Reading…" : "Load older commits"}
									</button>
								) : (
									<span className={styles.endNote}>End of history</span>
								)}
								{moreFailed && <span className={styles.moreError}>Older commits could not be read.</span>}
							</div>
						)}
					</>
				)}
			</div>
			{reset !== null && cwd !== null && (
				<ResetDialog
					cwd={cwd}
					head={snapshot?.head ?? null}
					refs={snapshot?.refs ?? []}
					worktrees={snapshot?.worktrees ?? []}
					initialChoice={reset.initial}
					blockedReason={
						isStreaming || isCompacting
							? "A turn is running in this Project; a reset now would race the agent's next write."
							: null
					}
					onClose={() => setReset(null)}
					onDone={() => {
						setReset(null);
						repositoryChanged();
						void loadFirst();
					}}
				/>
			)}
		</div>
	);
});

// ---------------------------------------------------------------------------
// CommitList — the graph canvas (SVG lines + dots and absolutely positioned
// rows sharing one coordinate space) followed by the page controls.
// ---------------------------------------------------------------------------

const CommitList = memo(function CommitList({
	commits,
	annotations,
	headOid,
	detachedHead,
	hasMore,
	now,
	rowHeight,
	oidWidth,
	checkoutsByBranch,
	expanded,
	messages,
	onToggle,
	onReview,
	onReset,
}: {
	commits: GitCommit[];
	annotations: Map<string, CommitAnnotations> | null;
	headOid: string | null;
	/** HEAD is not attached to a branch, so its commit carries a `HEAD` tag
	 *  instead of a checked-out branch name. */
	detachedHead: boolean;
	/** Whether the walk continues past this page. A parent missing from the
	 * final page is a shallow-clone boundary, not a pending row, so its lane
	 * must not run to the edge as if more history were coming. */
	hasMore: boolean;
	now: number;
	rowHeight: number;
	/** Width of the leading oid column, in px at the display scale. */
	oidWidth: number;
	checkoutsByBranch: Map<string, GitWorktree>;
	expanded: ReadonlySet<string>;
	messages: ReadonlyMap<string, MessageState>;
	onToggle: (oid: string) => void;
	onReview: (commit: GitCommit) => void;
	/** Open the reset confirmation with this commit as the destination. */
	onReset: (commit: GitCommit) => void;
}) {
	const graph: CommitGraph = useMemo(() => computeCommitGraph(commits), [commits]);
	// An expanded row's measured height. Rows are absolutely positioned, so
	// the detail cannot simply push the next row in flow: every top is
	// recomputed from these measurements, and the graph's links follow the
	// same centers.
	const [detailHeights, setDetailHeights] = useState<Map<string, number>>(new Map());
	const measure = useCallback((oid: string, height: number) => {
		setDetailHeights((previous) => (previous.get(oid) === height ? previous : new Map(previous).set(oid, height)));
	}, []);
	const { tops, totalHeight } = useMemo(() => {
		const next: number[] = [];
		let top = 0;
		for (const commit of commits) {
			next.push(top);
			top += rowHeight + (expanded.has(commit.oid) ? (detailHeights.get(commit.oid) ?? 0) : 0);
		}
		return { tops: next, totalHeight: top };
	}, [commits, expanded, detailHeights, rowHeight]);
	const graphWidth = GRAPH_PAD_LEFT + graph.laneCount * LANE_WIDTH + GRAPH_PAD_RIGHT;
	const gutterWidth = graphWidth + GUTTER_GAP;
	const canvasWidth = oidWidth + gutterWidth + MIN_TEXT_W + TIME_META_W + COL_GAP * 2 + ROW_RIGHT_PAD;

	return (
		<div
			className={styles.content}
			style={
				{
					height: totalHeight,
					["--canvas-w" as string]: `${canvasWidth}px`,
					["--oid-width" as string]: `${oidWidth}px`,
					["--gutter-width" as string]: `${gutterWidth}px`,
					["--col-gap" as string]: `${COL_GAP}px`,
					["--row-right-pad" as string]: `${ROW_RIGHT_PAD}px`,
				} as React.CSSProperties
			}
		>
			<svg className={styles.graph} width={graphWidth} height={totalHeight} aria-hidden="true">
				{graph.links
					.filter((link) => link.toRow !== null || hasMore)
					.map((link) => (
						<path
							key={`${link.fromRow}:${link.toRow ?? "end"}:${link.toLane}`}
							d={linkPath(link, rowHeight, tops, totalHeight)}
							className={styles.line}
							fill="none"
						/>
					))}
			</svg>
			{commits.map((commit, row) => (
				<CommitRow
					key={commit.oid}
					commit={commit}
					lane={graph.nodes[row]!.lane}
					top={tops[row]!}
					annotations={annotations?.get(commit.oid)}
					checkoutsByBranch={checkoutsByBranch}
					isHead={commit.oid === headOid}
					detachedHead={detachedHead}
					now={now}
					rowHeight={rowHeight}
					expanded={expanded.has(commit.oid)}
					message={messages.get(commit.oid)}
					onToggle={onToggle}
					onReview={onReview}
					onReset={onReset}
					onMeasure={measure}
				/>
			))}
		</div>
	);
});

const CommitRow = memo(function CommitRow({
	commit,
	lane,
	top,
	annotations,
	checkoutsByBranch,
	isHead,
	detachedHead,
	now,
	rowHeight,
	expanded,
	message,
	onToggle,
	onReview,
	onReset,
	onMeasure,
}: {
	commit: GitCommit;
	lane: number;
	top: number;
	annotations: CommitAnnotations | undefined;
	checkoutsByBranch: Map<string, GitWorktree>;
	isHead: boolean;
	detachedHead: boolean;
	now: number;
	rowHeight: number;
	expanded: boolean;
	message: MessageState | undefined;
	onToggle: (oid: string) => void;
	onReview: (commit: GitCommit) => void;
	onReset: (commit: GitCommit) => void;
	onMeasure: (oid: string, height: number) => void;
}) {
	const subject = commit.subject === "" ? "(no subject)" : commit.subject;
	const short = commit.oid.slice(0, 8);
	const checkouts = annotations?.worktrees ?? [];
	const refNames = (annotations?.refs ?? [])
		.map((ref) => (ref.current ? `${ref.name} (current checkout)` : ref.name))
		.join(", ");
	const detached = isHead && detachedHead;
	const detailId = `commit-detail-${commit.oid}`;
	const title = [
		commit.subject || "(no subject)",
		detached ? "detached HEAD" : "",
		refNames ? `refs: ${refNames}` : "",
		`${commit.author} · ${formatWhenFull(commit.authoredAt)} · ${commit.oid}`,
		checkouts.length > 0
			? `checked out in ${checkouts.map((w) => `${w.path}${w.current ? " (this worktree)" : ""}`).join(", ")}`
			: "",
	]
		.filter(Boolean)
		.join("\n");
	// The visible row is oid, lanes, refs, subject, and instant; the label
	// repeats all of them so assistive tech hears what the button's own text
	// hides.
	const label = [
		`${expanded ? "Hide" : "Show"} commit message for ${short}: ${subject}`,
		detached ? "detached HEAD" : "",
		refNames ? `refs ${refNames}` : "",
		formatWhen(commit.authoredAt, now),
	]
		.filter(Boolean)
		.join(" · ");
	// The object format is the oid's length; labeling a SHA-1 object "SHA256"
	// would be a claim about the repository that git does not make.
	const copyLabel = commit.oid.length === 64 ? "Copy SHA256" : "Copy SHA-1";
	const menuItems: MenuItem[] = [
		{ key: "copy", label: copyLabel, onSelect: () => void copyToClipboard(commit.oid) },
		{ key: "review", label: "Review changes", onSelect: () => onReview(commit) },
		{ key: "reset", label: `Reset the worktree to ${short}`, separator: true, onSelect: () => onReset(commit) },
	];
	const [menuOpen, setMenuOpen] = useState(false);
	const menuBtnRef = useRef<HTMLButtonElement>(null);

	return (
		<div className={styles.commitRow} style={{ top }}>
			<button
				type="button"
				className={styles.commitButton}
				style={{ height: rowHeight }}
				aria-label={label}
				aria-expanded={expanded}
				aria-controls={detailId}
				onClick={() => onToggle(commit.oid)}
				title={title}
			>
				<span className={styles.oid}>{short}</span>
				<span className={styles.graphGutter} aria-hidden="true">
					<span className={styles.dotCell} style={{ left: laneX(lane) - DOT_RADIUS, width: DOT_RADIUS * 2 }}>
						<span className={styles.dot} data-head={isHead ? "" : undefined} />
					</span>
				</span>
				<span className={styles.message}>
					{detached && (
						<span className={styles.refTag} data-checkout="" title={`Detached HEAD at ${commit.oid}`}>
							HEAD
						</span>
					)}
					<RefAnnotations annotations={annotations} checkoutsByBranch={checkoutsByBranch} />
					<span className={styles.subject}>{subject}</span>
				</span>
				<time className={styles.when} dateTime={commit.authoredAt} title={formatWhenFull(commit.authoredAt)}>
					{formatWhen(commit.authoredAt, now)}
				</time>
			</button>
			<button
				ref={menuBtnRef}
				type="button"
				className={styles.menuBtn}
				style={{ top: rowHeight / 2 }}
				aria-label="Commit menu"
				aria-haspopup="menu"
				aria-expanded={menuOpen}
				onClick={() => setMenuOpen((open) => !open)}
			>
				<MoreIcon size={14} />
			</button>
			{menuOpen && (
				<AnchoredMenu
					anchor={menuBtnRef.current}
					items={menuItems}
					label="Commit menu"
					onClose={() => setMenuOpen(false)}
				/>
			)}
			{expanded && <CommitDetail id={detailId} commit={commit} state={message} onMeasure={onMeasure} />}
		</div>
	);
});

/** One expanded row's message. It reports its height so the absolute rows
 * below and the graph's links move by exactly the space it takes; long
 * messages scroll inside the detail instead of growing the row without
 * bound. */
const CommitDetail = memo(function CommitDetail({
	id,
	commit,
	state,
	onMeasure,
}: {
	id: string;
	commit: GitCommit;
	state: MessageState | undefined;
	onMeasure: (oid: string, height: number) => void;
}) {
	const ref = useRef<HTMLElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the status re-measures synchronously when the message replaces the loading note; the observer covers later size changes
	useLayoutEffect(() => {
		const element = ref.current;
		if (element === null) return;
		const report = () => onMeasure(commit.oid, element.offsetHeight);
		report();
		const observer = new ResizeObserver(report);
		observer.observe(element);
		return () => observer.disconnect();
	}, [commit.oid, onMeasure, state?.status]);

	return (
		<section ref={ref} id={id} className={styles.commitDetail} aria-label="Commit message">
			<div className={styles.detailMeta}>
				<span className={styles.detailAuthor}>{commit.author}</span>
				<time dateTime={commit.authoredAt} title={formatWhenFull(commit.authoredAt)}>
					{formatWhenFull(commit.authoredAt)}
				</time>
			</div>
			{state === undefined || state.status === "loading" ? (
				<p className={styles.detailNote}>Reading the commit message…</p>
			) : state.status === "error" ? (
				<p className={styles.detailNote}>The commit message could not be read.</p>
			) : (
				<div className={styles.detailMessage}>{state.message.trimEnd()}</div>
			)}
		</section>
	);
});

/** The ref names annotating this commit. Only names sit in the row; the full
 * ref and the checkout that holds it are the hover. */
const RefAnnotations = memo(function RefAnnotations({
	annotations,
	checkoutsByBranch,
}: {
	annotations: CommitAnnotations | undefined;
	checkoutsByBranch: Map<string, GitWorktree>;
}) {
	if (annotations === undefined || annotations.refs.length === 0) return null;
	const folded = foldRefs(annotations.refs);
	const hidden = annotations.refs.slice(folded.visible.length);
	return (
		<span className={styles.annotations}>
			{folded.visible.map((ref) => (
				<span
					key={ref.ref}
					className={styles.refTag}
					data-checkout={ref.current ? "" : undefined}
					title={refTitle(ref, checkoutsByBranch)}
				>
					{ref.name}
				</span>
			))}
			{hidden.length > 0 && (
				<span className={styles.moreRefs} title={hidden.map((ref) => ref.name).join(", ")} aria-hidden="true">
					+{hidden.length}
				</span>
			)}
		</span>
	);
});

/** The full ref, plus the checkout that has this branch (or the fact that it has
 * none). Tags name a commit but are never checked out. */
function refTitle(ref: GitRef, checkouts: Map<string, GitWorktree>): string {
	if (ref.kind !== "branch") return ref.ref;
	const checkout = checkouts.get(ref.name);
	if (checkout === undefined) return ref.ref;
	return `${ref.ref} — checked out in ${checkout.current ? "this worktree" : checkout.path}`;
}
