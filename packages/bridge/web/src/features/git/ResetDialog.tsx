// ResetDialog — the confirmation for the one write on the repository surface:
// moving a worktree to a commit, dropping the index and (on request) untracked
// files.
//
// The dialog reads as summary → option → detail, the shape a destructive
// confirm needs: three emphasized facts say what is lost and what is rewritten
// (the count is the anchor, the label is quiet, and only the irrecoverable
// uncommitted files wear the error hue), the untracked switch sits directly
// under the destination so its position never changes while the brief loads,
// and the supporting lists live in a fixed, bounded region below. Every number
// comes from `gitResetPreview`; this file only reads the reply, so the dialog
// cannot claim a loss the write will not make.
//
// Two refusals are stated before the press rather than after it: a running turn
// (the reset would race the agent's next write) and an unborn HEAD (there is no
// HEAD to hold the write to, and the host refuses a preview it cannot guard).

import { useCallback, useEffect, useRef, useState } from "react";
import type { GitHead, GitRef, GitResetPreviewReply, GitWorktree } from "../../../../src/model/index.ts";
import { gitResetPreviewRpc, gitResetRpc } from "../../infra/net/index.ts";
import dialogStyles from "../../render/Dialog.module.css";
import { Dialog } from "../../render/Dialog.tsx";
import styles from "./ResetDialog.module.css";
import { type ResetTarget, resetTargets } from "./resetTargets.ts";

/** Paths one category names before it says how many it left out. */
const PATHS_SHOWN = 3;

type Preview =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "error" }
	| { status: "ready"; preview: GitResetPreviewReply };

/** The commit a reset moves the worktree to; `label` is the picker row or the
 * log row the dialog was opened from. */
export interface ResetChoice {
	readonly oid: string;
	readonly label: string;
}

function short(oid: string): string {
	return oid.slice(0, 8);
}

function targetName(target: ResetTarget): string {
	const tag = target.kind === "branch" ? "" : target.kind === "tag" ? "tag " : "checkout ";
	return `${tag}${target.name}${target.current ? " (current)" : ""}`;
}

function plural(count: number, one: string, many: string): string {
	return count === 1 ? one : many;
}

export function ResetDialog({
	cwd,
	head,
	refs,
	worktrees,
	initialChoice,
	blockedReason,
	onClose,
	onDone,
}: {
	cwd: string;
	/** HEAD as the pane last read it: the picker's "current" mark and the
	 * fallback label while the preview loads. */
	head: GitHead | null;
	refs: readonly GitRef[];
	worktrees: readonly GitWorktree[];
	/** A destination the entry point already named (the commit row's menu). */
	initialChoice: ResetChoice | null;
	/** Why the reset cannot run now (a turn in flight), or null. */
	blockedReason: string | null;
	onClose: () => void;
	onDone: () => void;
}) {
	const [choice, setChoice] = useState<ResetChoice | null>(initialChoice);
	const [preview, setPreview] = useState<Preview>({ status: "idle" });
	const [clean, setClean] = useState(false);
	const [busy, setBusy] = useState(false);
	const [writeError, setWriteError] = useState<string | null>(null);
	// Last write wins: a preview for a destination the reader already left must
	// not land under the new one.
	const requestRef = useRef(0);
	const targets = resetTargets(head, refs, worktrees);

	useEffect(() => {
		const request = ++requestRef.current;
		if (choice === null) {
			setPreview({ status: "idle" });
			return;
		}
		setPreview({ status: "loading" });
		setWriteError(null);
		void gitResetPreviewRpc(cwd, choice.oid).then((reply) => {
			if (request !== requestRef.current) return;
			setPreview(reply === null ? { status: "error" } : { status: "ready", preview: reply });
		});
	}, [cwd, choice]);

	const confirm = useCallback(async () => {
		if (preview.status !== "ready" || preview.preview.head === null) return;
		setBusy(true);
		setWriteError(null);
		const reply = await gitResetRpc(cwd, preview.preview.target.oid, {
			clean,
			expectedHead: preview.preview.head.oid,
		});
		setBusy(false);
		if (reply === null) {
			setWriteError("The reset was refused. The worktree may have moved since this brief — read it again.");
			return;
		}
		onDone();
	}, [clean, cwd, onDone, preview]);

	const ready = preview.status === "ready" ? preview.preview : null;
	const untracked = ready?.uncommitted.untracked.count ?? 0;
	const canReset = ready !== null && ready.head !== null && blockedReason === null && !busy;

	return (
		<Dialog label="Reset worktree" onClose={onClose}>
			<h2 className={dialogStyles.title}>Reset worktree</h2>
			<div className={styles.body}>
				<p className={styles.line}>
					<span className={styles.label}>Worktree</span>
					<span className={styles.value}>
						{head === null ? "no commits yet" : `${head.branch ?? "detached HEAD"} · ${short(head.oid)}`}
					</span>
				</p>
				<p className={styles.path} title={cwd}>
					{cwd}
				</p>

				<div className={styles.line}>
					<span className={styles.label}>Reset to</span>
					{choice === null ? (
						<span className={styles.hint}>pick a destination commit below</span>
					) : (
						<span className={styles.value}>
							{choice.label} · {short(choice.oid)}
							<button type="button" className={styles.choose} onClick={() => setChoice(null)} disabled={busy}>
								Change
							</button>
						</span>
					)}
				</div>

				{/* The option sits above the variable-height facts: its position is
				    decided by the shell, not by when the preview arrives, so a
				    double click lands on the switch it was aimed at. */}
				<div className={styles.switchRow}>
					<span className={styles.switchLabel}>
						Delete untracked files
						<span className={styles.switchHint}>
							{ready === null
								? "read with the brief"
								: untracked === 0
									? "none in this worktree"
									: `${untracked} ${plural(untracked, "file", "files")} · ignored files stay`}
						</span>
					</span>
					<button
						type="button"
						role="switch"
						aria-checked={clean}
						aria-label="Delete untracked files"
						className={styles.switch}
						disabled={untracked === 0 || busy}
						onClick={() => setClean((previous) => !previous)}
					>
						<span className={styles.switchTrack} aria-hidden="true" />
					</button>
				</div>

				{/* One fixed region for both states (picker, or facts and their
				    lists), so the footer never moves under the pointer. */}
				<div className={styles.facts}>
					{choice === null ? (
						<div className={styles.picker}>
							{targets.length === 0 ? (
								<p className={styles.hint}>No branch, tag, or checkout names a commit here.</p>
							) : (
								targets.map((target) => (
									<button
										key={target.oid}
										type="button"
										className={styles.pickerOption}
										onClick={() => setChoice({ oid: target.oid, label: targetName(target) })}
									>
										<span className={styles.pickerLabel}>{target.name}</span>
										<span className={styles.pickerOid}>{short(target.oid)}</span>
										<span className={styles.pickerKind}>{target.current ? "current" : target.kind}</span>
									</button>
								))
							)}
						</div>
					) : (
						<>
							{preview.status === "loading" && <p className={styles.hint}>Reading what changes…</p>}
							{preview.status === "error" && (
								<p className={styles.hint}>This destination cannot be read — it may be unreachable.</p>
							)}
							{ready !== null && <Brief preview={ready} clean={clean} />}
						</>
					)}
				</div>

				{ready !== null && ready.head === null && (
					<p className={styles.blocked}>
						This worktree has no commits yet, so there is no HEAD to hold the preview to.
					</p>
				)}
				{blockedReason !== null && <p className={styles.blocked}>{blockedReason}</p>}
				{writeError !== null && <p className={styles.blocked}>{writeError}</p>}
			</div>
			<div className={dialogStyles.actions}>
				<button type="button" className={dialogStyles.secondary} onClick={onClose} disabled={busy}>
					Cancel
				</button>
				<button
					type="button"
					className={dialogStyles.primaryDanger}
					onClick={() => void confirm()}
					disabled={!canReset}
				>
					{busy ? "Resetting…" : "Reset worktree"}
				</button>
			</div>
		</Dialog>
	);
}

/** The brief: three facts, one short sentence each, and the detail in the
 * tooltip. The axis is recoverability: commits another ref keeps and files the
 * target holds are neutral, and only the two numbers whose content exists
 * nowhere else wear the error hue. A zero is stated as an outcome ("nothing
 * lost"), never printed as a count. */
function Brief({ preview, clean }: { preview: GitResetPreviewReply; clean: boolean }) {
	const branch = preview.head?.branch ?? "HEAD";
	const staged = preview.uncommitted.staged.count;
	const unstaged = preview.uncommitted.unstaged.count;
	const untracked = clean ? preview.uncommitted.untracked.count : 0;
	const dropped = staged + unstaged + untracked;
	const commitsTitle =
		preview.commits.leaving === 0
			? "The reset moves the worktree only; no commits leave the branch."
			: preview.commits.unreachable > 0
				? `${preview.commits.unreachable} of these have no ref, tag, or checkout naming them. Git's reflog keeps a copy until it prunes.`
				: "Another ref, tag, or checkout still names every one of them.";
	const filesTitle =
		preview.files.changing === 0
			? "Every tracked file already matches the target."
			: `${preview.files.updated} updated, ${preview.files.removed} removed, ${preview.files.restored} restored. Their text is in the target commit.`;
	const droppedTitle =
		dropped === 0
			? "No staged, unstaged, or untracked content is discarded."
			: `${staged} staged, ${unstaged} unstaged${untracked > 0 ? `, ${untracked} untracked` : ""} — no copy anywhere.`;

	return (
		<>
			<dl className={styles.summary}>
				<div className={styles.fact} title={commitsTitle}>
					<dt className={styles.factLabel}>Commits</dt>
					<dd className={styles.factValue}>
						{preview.commits.leaving === 0 ? (
							<span className={styles.factText}>branch stays</span>
						) : (
							<>
								<strong className={styles.count}>{preview.commits.leaving}</strong>
								<span className={styles.factText}>leave {branch}</span>
								{preview.commits.unreachable > 0 && (
									<strong className={styles.danger}>{preview.commits.unreachable} unreachable</strong>
								)}
							</>
						)}
					</dd>
				</div>
				<div className={styles.fact} title={filesTitle}>
					<dt className={styles.factLabel}>Files</dt>
					<dd className={styles.factValue}>
						{preview.files.changing === 0 ? (
							<span className={styles.factText}>no tracked file changes</span>
						) : (
							<>
								<strong className={styles.count}>{preview.files.changing}</strong>
								<span className={styles.factText}>
									tracked {plural(preview.files.changing, "file changes", "files change")}
								</span>
							</>
						)}
					</dd>
				</div>
				<div className={styles.fact} title={droppedTitle}>
					<dt className={styles.factLabel}>Uncommitted</dt>
					<dd className={styles.factValue}>
						{dropped === 0 ? (
							<span className={styles.factText}>nothing lost</span>
						) : (
							<>
								<strong className={`${styles.count} ${styles.danger}`}>{dropped}</strong>
								<span className={styles.factText}>
									{plural(dropped, "file's edits lost", "files' edits lost")}
								</span>
							</>
						)}
					</dd>
				</div>
			</dl>
			<div className={styles.lists}>
				{preview.commits.subjects.length > 0 && (
					<div className={styles.list}>
						<span className={styles.listLabel}>Commits leaving</span>
						<ul className={styles.subjects}>
							{preview.commits.subjects.map((subject) => (
								<li key={subject} className={styles.subject}>
									{subject}
								</li>
							))}
						</ul>
					</div>
				)}
				{preview.files.paths.length > 0 && (
					<div className={styles.list}>
						<span className={styles.listLabel}>
							Files changing
							{preview.files.changing > PATHS_SHOWN && ` (${preview.files.changing})`}
						</span>
						<span className={styles.dropPaths}>
							{preview.files.paths.slice(0, PATHS_SHOWN).join(", ")}
							{preview.files.changing > PATHS_SHOWN ? `, and ${preview.files.changing - PATHS_SHOWN} more` : ""}
						</span>
					</div>
				)}
				{dropped > 0 && (
					<div className={styles.list}>
						<span className={styles.listLabel}>Lost uncommitted</span>
						{[
							{ key: "staged", label: "staged", sample: preview.uncommitted.staged },
							{ key: "unstaged", label: "unstaged", sample: preview.uncommitted.unstaged },
							...(clean
								? [{ key: "untracked", label: "untracked", sample: preview.uncommitted.untracked }]
								: []),
						]
							.filter((category) => category.sample.count > 0)
							.map((category) => (
								<span key={category.key} className={styles.dropPaths}>
									{category.label} {category.sample.count}:{" "}
									{category.sample.paths.slice(0, PATHS_SHOWN).join(", ")}
									{category.sample.count > PATHS_SHOWN
										? `, and ${category.sample.count - PATHS_SHOWN} more`
										: ""}
								</span>
							))}
					</div>
				)}
			</div>
		</>
	);
}
