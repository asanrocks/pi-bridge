// ============================================================================
// Launcher — the unattached home view (architecture.md §2). Two surfaces:
//  - `/` (global): browse Projects and pick up work from the queue.
//  - `/<projectId>` (Project home): the compose card only (HomeCompose) —
//    centered and always expanded, it starts a new session on send (the
//    daemon admits the first prompt, attachments, and the pre-session model
//    choice before attach; ADR 12 slice).
// No create buttons: a session is started by sending a prompt, and opened by
// address (the daemon resolves or activates it). Project sessions are
// browsed from the sidebar, not from the home.
//
// Self-sufficient: reads the store and calls useRpc directly; the only
// shell-provided prop is the connection retry.
// ============================================================================

import { memo, useMemo } from "react";
import { reloadFromDaemon } from "../../infra/lib/appUpgrade.ts";
import { sortByLastActivity } from "../../infra/lib/sortByLastActivity.ts";
import { useRpc } from "../../infra/net/index.ts";
import { connectionStatus } from "../../infra/state/index.ts";
import { useStore } from "../../infra/state/react.ts";
import { BrokenLinkIcon, WarningIcon } from "../../render/icons.tsx";
import { HomeCompose } from "../composer/HomeCompose.tsx";
import { BuildFooter } from "./BuildFooter.tsx";
import styles from "./Launcher.module.css";
import { QueueRow } from "./QueueRow.tsx";

export const Launcher = memo(function Launcher({ retry }: { retry: () => void }) {
	const connection = useStore((s) => s.connection);
	const projects = useStore((s) => s.projects);
	/** Projects a withdrawn Worker took away (a `worker_unavailable` push): they
	 * have no row in `projects` any more, so this is the only place the loss is
	 * still named — and it clears itself when a registration serves the id
	 * again. */
	const unavailable = useStore((s) => s.unavailableProjects);
	const queue = useStore((s) => s.queue);
	/** When set, the Launcher is the Project home (compose only). */
	const projectId = useStore((s) => s.currentProjectId);
	/** The daemon's model list (getDaemonInfo) — feeds the home's picker. */
	const models = useStore((s) => s.models);
	/** The daemon's global `enabledModels` scope — the home's Pinned group. */
	const pinnedModels = useStore((s) => s.pinnedModels);
	/** The daemon's resolved normal-tier keys (ADR 15) — the home's folded boundary. */
	const visibleModels = useStore((s) => s.visibleModels);
	const rpc = useRpc();
	/** The daemon's queue order is the presentation order: Inbox → Later, each
	 * group by placement stamp descending — the same order the sidebar's pinned
	 * sections show. The slice also carries live agent rows drawn under a queued
	 * tree; they have no place, so the launcher's queue excludes them. The `Latest`
	 * row is the exception: "latest" asks about activity, so it sorts the Inbox by
	 * that instead. */
	const queued = useMemo(() => queue.filter((session) => session.location !== "archive"), [queue]);
	/** ADR 13 + 22: the launcher's discovery entry for the `@latest` alias —
	 * the most recently active queued Session in the Inbox. */
	const latest = useMemo(() => sortByLastActivity(queued.filter((s) => s.location === "inbox"))[0] ?? null, [queued]);

	// ── Down states: full-panel treatment (can't be missed) ────────────────
	// Wording, phase, and the one action come from the shared connectionStatus
	// mapping (the TopBar icon is the other consumer). The warn glyph marks the
	// failed phase; auto-retrying states show a hint; a build mismatch shows no
	// retry loop, only the reload (or the stuck case's restart hint).
	const status = connectionStatus(connection);
	if (status) {
		return (
			<div className={styles.state}>
				{status.phase === "failed" && (
					<div className={styles.stateWarn}>
						<WarningIcon size={20} />
					</div>
				)}
				<div className={styles.stateTitle}>{status.label}</div>
				<div className={styles.stateSub}>{status.detail}</div>
				{status.action !== null && (
					<button
						type="button"
						className={styles.stateBtn}
						onClick={status.action === "reload-app" ? () => void reloadFromDaemon() : retry}
					>
						{status.actionLabel}
					</button>
				)}
				{status.autoRetry && <div className={styles.stateHint}>Auto-retrying…</div>}
			</div>
		);
	}

	// ── Project home: compose only ─────────────────────────────────────────
	if (projectId !== null) {
		const project = projects.find((p) => p.id === projectId);
		return (
			<div className={styles.launcher}>
				<HomeCompose
					projectId={projectId}
					models={models}
					pinnedModels={pinnedModels}
					visibleModels={visibleModels}
					defaultModel={project?.defaultModel ?? null}
					defaultThinkingLevel={project?.defaultThinkingLevel ?? null}
					connected={connection.kind === "connected"}
					onSetPinnedModels={rpc.setPinnedModels}
					onNewSession={(projectId, text, images, model, thinkingLevel) =>
						// ADR 12 slice: the daemon admits the first prompt (with any
						// attachments and the pre-session model choice) before attach.
						rpc.newSession(projectId, text, { images, model, thinkingLevel })
					}
				/>
				<BuildFooter />
			</div>
		);
	}

	// ── Global launcher: Projects + active sessions ────────────────────────
	return (
		<div className={styles.launcher}>
			{latest && (
				<div className={styles.rows}>
					<div className={styles.row}>
						<button
							type="button"
							className={styles.rowMain}
							onClick={() => void rpc.openLatest()}
							title="Opens the most recently active queued session in any project (/@latest)"
						>
							<div className={styles.rowLine1}>
								<span className={styles.rowName}>Latest session</span>
								<span className={styles.rowCwd}>
									<bdi>{latest.projectId}</bdi>
								</span>
							</div>
						</button>
					</div>
				</div>
			)}
			<div className={styles.header}>
				<span className={styles.headerTitle}>Projects</span>
			</div>
			{projects.length === 0 ? (
				<div className={styles.empty}>
					<div className={styles.emptyTitle}>No projects configured</div>
					<div className={styles.emptyHint}>Start pi-bridge with --allow &lt;dir&gt;.</div>
				</div>
			) : (
				<div className={styles.rows}>
					{projects.map((project) => (
						<button
							type="button"
							key={project.id}
							className={styles.rowMain}
							onClick={() => rpc.openProject(project.id)}
							title={project.cwd}
						>
							<div className={styles.rowLine1}>
								<span className={styles.rowName}>{project.id}</span>
								<span className={styles.rowCwd} title={project.cwd}>
									<bdi>{project.cwd}</bdi>
								</span>
							</div>
						</button>
					))}
				</div>
			)}

			{unavailable.length > 0 && (
				<>
					<div className={styles.header}>
						<span className={styles.headerTitle}>Unavailable</span>
					</div>
					{/* Not a button: there is nothing to open until a Worker serves the
					    id again, and offering a gesture that cannot work is the thing
					    this row exists to avoid. Read-only, cleared by the aggregate. */}
					<div className={styles.rows}>
						{unavailable.map((entry) => (
							<div key={entry.projectId} className={styles.rowStatic} role="note">
								<span className={styles.rowLost} aria-hidden="true">
									<BrokenLinkIcon size={14} />
								</span>
								<div className={styles.rowBody}>
									<div className={styles.rowLine1}>
										<span className={styles.rowName}>{entry.projectId}</span>
										<span className={styles.rowReason}>no Worker</span>
									</div>
									<span className={styles.rowReasonText} title={entry.failure.message}>
										{entry.failure.message}
									</span>
								</div>
							</div>
						))}
					</div>
				</>
			)}

			<div className={styles.header}>
				<span className={styles.headerTitle}>Queue</span>
			</div>
			{queued.length === 0 ? (
				<div className={styles.empty}>
					<div className={styles.emptyTitle}>Nothing queued</div>
					<div className={styles.emptyHint}>
						A Session lands here when you send it a message — or when you move one back from Later.
					</div>
				</div>
			) : (
				<div className={styles.rows}>
					{queued.map((session) => (
						<QueueRow key={`${session.projectId}/${session.stem}`} session={session} />
					))}
				</div>
			)}
			<BuildFooter />
		</div>
	);
});
