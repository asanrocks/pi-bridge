// ============================================================================
// HomeCompose — the Project home's compose surface: the same ComposeCard as
// the session dock, centered and always expanded ("compose first, browse
// second"). No dock machinery: no collapsed bar, no turn wiring, no ledger —
// `leftControls` is empty and there is no Stop. The commit path is the ADR 17
// submission lifecycle: text + attachments + the pre-session model choice are
// admitted server-side against a durable operation record, then selected —
// admission, selection, and draft consumption are separate outcomes.
//
// Draft: the store draft scoped to the project (draftPersistence keys
// `p:<projectId>`), so an unsent prompt survives navigation and reloads.
// Model + thinking level: per-project pre-session picks persisted to one
// localStorage slot; unset means "the daemon-resolved default" and sends
// nothing with newSession, so the daemon keeps resolving.
// ============================================================================

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ImageContent, ModelInfo, ModelRef, PinnedModelInfo } from "../../../../src/core/index.ts";
import { findNextModel } from "../../../../src/viewmodel/index.ts";
import {
	type CreateOutcome,
	checkSubmission,
	moveSubmissionToDraft,
	openConversation,
} from "../../infra/state/conversation.ts";
import { getStore, useStore } from "../../infra/state/store.tsx";
import type { SubmissionNotice } from "../../infra/state/ui.ts";
import { ComposeCard } from "./ComposeCard.tsx";
import styles from "./HomeCompose.module.css";
import { useComposeCapabilities } from "./useComposeCapabilities.ts";

const MODEL_KEY_PREFIX = "pi-bridge:home-model:";

/** The persisted pre-session choice for one Project: a model plus an optional
 * thinking level. */
interface HomeModelChoice {
	provider: string;
	modelId: string;
	thinkingLevel?: string;
}

function loadHomeModelChoice(projectId: string): HomeModelChoice | null {
	try {
		const raw = localStorage.getItem(MODEL_KEY_PREFIX + projectId);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as HomeModelChoice;
		if (typeof parsed.provider !== "string" || typeof parsed.modelId !== "string") return null;
		return parsed;
	} catch {
		return null; // private mode / corrupt slot — degrade to the default
	}
}

function saveHomeModelChoice(projectId: string, choice: HomeModelChoice | null): void {
	try {
		if (choice) localStorage.setItem(MODEL_KEY_PREFIX + projectId, JSON.stringify(choice));
		else localStorage.removeItem(MODEL_KEY_PREFIX + projectId);
	} catch {
		// Quota / private mode — the in-memory slot stands for this visit.
	}
}

export const HomeCompose = memo(function HomeCompose({
	projectId,
	models,
	pinnedModels,
	visibleModels,
	defaultModel,
	defaultThinkingLevel,
	connected,
	onNewSession,
	onTogglePin,
}: {
	projectId: string;
	models: ModelInfo[];
	/** The daemon's global `enabledModels` scope from getDaemonInfo — the
	 * pre-session Pinned group. Not project-specific (see GetDaemonInfoReply). */
	pinnedModels: PinnedModelInfo[];
	/** Resolved `provider/modelId` keys of the picker's normal tier (ADR 15). */
	visibleModels: string[];
	/** The model a fresh session resolves to (ProjectInfo.defaultModel from
	 * getDaemonInfo) — display only. The send still omits `model` when unset,
	 * so the daemon keeps resolving (settings/auth changes stay live). */
	defaultModel: ModelRef | null;
	/** The thinking level that same resolution yields — display-only like
	 * `defaultModel`; the bar seeds from it until the user picks. */
	defaultThinkingLevel: string | null;
	connected: boolean;
	/** Send the first prompt of a new session (ADR 17). The outcome is
	 * tri-state: rejected keeps the draft for retry; unknown leaves the durable
	 * submission record (the banner resolves it without resending); admitted
	 * means the prompt is in and the draft must never return as unsent. */
	onNewSession: (
		projectId: string,
		text: string,
		images?: ImageContent[],
		model?: ModelRef,
		thinkingLevel?: string,
	) => Promise<CreateOutcome>;
	/** Pin or unpin one model in the daemon-global list (ADR 15). */
	onTogglePin: (provider: string, modelId: string, pinned: boolean) => void;
}) {
	const draft = useStore((s) => s.draft);
	const setDraftText = useStore((s) => s.setDraftText);
	const clearDraft = useStore((s) => s.clearDraft);
	const setDraft = useStore((s) => s.setDraft);
	const text = draft.kind === "idle" ? "" : draft.text;
	// This project's submission notices (ADR 17): unconfirmed outcomes and
	// admitted-but-unopened sessions surfaced at their origin surface.
	// Select the stable array and filter in useMemo — a filtered selector would
	// hand useSyncExternalStore a fresh array every call and re-render forever
	// (the CostPopover lesson, bac8e0352).
	const allNotices = useStore((s) => s.submissionNotices);
	const notices = useMemo(() => allNotices.filter((n) => n.projectId === projectId), [allNotices, projectId]);

	const [choice, setChoice] = useState<HomeModelChoice | null>(() => loadHomeModelChoice(projectId));
	const [sending, setSending] = useState(false);
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	const capabilities = useComposeCapabilities({ textareaRef });

	// Landing on the Project home is a come-to-type gesture — focus the card.
	useEffect(() => {
		textareaRef.current?.focus();
	}, []);

	// The slot is per-project; switching projects re-reads it.
	useEffect(() => {
		setChoice(loadHomeModelChoice(projectId));
	}, [projectId]);

	// Effective = the explicit picks, else the daemon-reported defaults (shown
	// in the button, the level row, and the picker's selected row; "none" when
	// nothing is available). Only the explicit picks are sent with newSession.
	// A level-only choice carries no model — the derivation must yield null so
	// the daemon default (not a {undefined, undefined} object) shows through.
	const model = choice?.provider && choice?.modelId ? { provider: choice.provider, modelId: choice.modelId } : null;
	const effectiveModel = model ?? defaultModel;
	const effectiveLevel = choice?.thinkingLevel ?? defaultThinkingLevel ?? "";

	const thinkingLevels = useStore((s) => s.thinkingLevels);
	// ADR 14 entry point: the Project home browses the worktree from the
	// Project cwd, with no file selected and no baseline.
	const projectCwd = useStore((s) => s.projects.find((p) => p.id === s.currentProjectId)?.cwd ?? null);
	const openBrowser = useStore((s) => s.openBrowser);

	const handleSetModel = useCallback(
		(provider: string, modelId: string) => {
			const next: HomeModelChoice = { provider, modelId };
			// Keep the level choice only if the new model supports it — otherwise
			// drop it and fall back to the Project default (pi clamps server-side
			// too; this keeps the display honest).
			const supported = models.find((m) => m.provider === provider && m.id === modelId)?.supportedThinkingLevels;
			const level = choice?.thinkingLevel;
			if (level && (!supported || supported.includes(level))) next.thinkingLevel = level;
			setChoice(next);
			saveHomeModelChoice(projectId, next);
		},
		[projectId, models, choice],
	);

	const handleSetThinkingLevel = useCallback(
		(level: string) => {
			// Picking a level without a model pins the level only: the send then
			// carries the level while the daemon resolves the model.
			const next: HomeModelChoice = choice
				? { ...choice, thinkingLevel: level }
				: ({ thinkingLevel: level } as HomeModelChoice);
			setChoice(next);
			saveHomeModelChoice(projectId, next);
		},
		[projectId, choice],
	);

	// Ctrl+P cycles the scoped list when configured, else the same
	// provider-deduped list the session dock uses; cycling from the (unpicked)
	// default starts at the default's position.
	const cycleModels = useMemo(() => {
		if (pinnedModels.length > 0) return pinnedModels;
		const seen = new Set<string>();
		return models.filter((m) => {
			if (seen.has(m.provider)) return false;
			seen.add(m.provider);
			return true;
		});
	}, [pinnedModels, models]);

	const handleCycleModel = useCallback(
		(direction: "forward" | "backward") => {
			const current: ModelRef = effectiveModel ?? {
				provider: cycleModels[0]?.provider ?? "",
				modelId: cycleModels[0]?.id ?? "",
			};
			const next = findNextModel(cycleModels, current, direction);
			if (next && !(next.provider === current.provider && next.id === current.modelId)) {
				handleSetModel(next.provider, next.id);
			}
		},
		[effectiveModel, cycleModels, handleSetModel],
	);

	const handleCommit = useCallback(async () => {
		if (sending) return;
		const images = capabilities.images;
		if (!text.trim() && images.length === 0) return;
		// An unresolved submission in this scope blocks a resend (ADR 17):
		// explicit resend requires resolving or acknowledging the uncertainty —
		// the banner's actions are that acknowledgment. The check may resolve it
		// (a receipt landed), which unblocks the next Enter.
		const unconfirmed = getStore()
			.getState()
			.submissionNotices.find(
				(n): n is Extract<SubmissionNotice, { kind: "unconfirmed" }> =>
					n.kind === "unconfirmed" && n.projectId === projectId,
			);
		if (unconfirmed) {
			void checkSubmission(unconfirmed.operationId);
			return;
		}
		setSending(true);
		// Clear BEFORE the create RPC (mirrors useComposerCommit): the
		// initial-sync push that promotes the new session switches the draft
		// slot (`p:<projectId>` → `s:<sessionId>`), so a clear after the await
		// would target the new slot and leave the sent prompt persisted in the
		// Project slot — restored into the input of the next new session. The
		// failure restore is safe: a failed create never navigates, so the
		// draft re-persists into the same slot.
		const savedDraft = draft;
		clearDraft();
		// Arm before the create RPC leaves — same reasoning as useComposerCommit:
		// the flag is synchronous, so the new session's first user turn (admitted
		// server-side before attach) can never render before the viewport sees it.
		// It must survive the session switch that the initial sync triggers.
		getStore().getState().armSendAnchor();
		let outcome: CreateOutcome;
		try {
			outcome = await onNewSession(
				projectId,
				text,
				images.length > 0 ? images : undefined,
				model ?? undefined,
				choice?.thinkingLevel,
			);
		} finally {
			setSending(false);
		}
		if (outcome.state === "rejected") {
			getStore().getState().clearSendAnchor();
			// Rejected create: restore the draft for retry and put the caret back —
			// the textarea stays enabled through the send.
			setDraft(savedDraft);
			textareaRef.current?.focus();
		}
		// admitted: the prompt is in — the draft stays consumed (a failed view
		// open is surfaced by the banner, never as an unsent draft). unknown: the
		// durable submission record carries the text; the banner offers
		// resolution or acknowledgment, so the input is not refilled here.
	}, [sending, draft, text, capabilities.images, model, choice, onNewSession, projectId, clearDraft, setDraft]);

	const handleOpenAdmitted = useCallback((notice: Extract<SubmissionNotice, { kind: "admitted-unopened" }>) => {
		void openConversation(notice.projectId, notice.stem).catch(() => {});
	}, []);

	return (
		<div className={styles.home}>
			<ComposeCard
				{...capabilities.cardProps}
				value={text}
				onChange={setDraftText}
				onCommit={handleCommit}
				connected={connected}
				placeholder={`Send a prompt to ${projectId}…`}
				sending={sending}
				textareaRef={textareaRef}
				model={effectiveModel}
				models={models}
				pinnedModels={pinnedModels}
				visibleModels={visibleModels}
				thinkingLevel={effectiveLevel}
				thinkingLevels={thinkingLevels}
				onSetModel={handleSetModel}
				onSetThinkingLevel={handleSetThinkingLevel}
				onCycleModel={handleCycleModel}
				onTogglePin={onTogglePin}
			/>
			{notices.length > 0 && (
				<div className={styles.submissions}>
					{notices.map((notice) => (
						<div key={notice.operationId} className={styles.submission}>
							{notice.kind === "unconfirmed" ? (
								<>
									<span className={styles.submissionText}>Submission unconfirmed — “{notice.preview}”</span>
									<span className={styles.submissionActions}>
										<button
											type="button"
											className={styles.submissionAction}
											onClick={() => void checkSubmission(notice.operationId)}
										>
											Check again
										</button>
										<button
											type="button"
											className={styles.submissionAction}
											onClick={() => moveSubmissionToDraft(notice.operationId)}
										>
											Move to draft
										</button>
									</span>
								</>
							) : (
								<>
									<span className={styles.submissionText}>Session started — the prompt was admitted.</span>
									<span className={styles.submissionActions}>
										<button
											type="button"
											className={styles.submissionAction}
											onClick={() => handleOpenAdmitted(notice)}
										>
											Open
										</button>
										<button
											type="button"
											className={styles.submissionDismiss}
											onClick={() => getStore().getState().dropSubmissionNotice(notice.operationId)}
										>
											Dismiss
										</button>
									</span>
								</>
							)}
						</div>
					))}
				</div>
			)}
			<div className={styles.hint}>
				Enter starts a new session · Shift+Enter for a new line
				{projectCwd !== null && (
					<>
						{" · "}
						<button
							type="button"
							className={styles.browse}
							onClick={() =>
								openBrowser({
									root: projectCwd,
									state: "worktree",
									tree: "all",
									presentation: "file",
								})
							}
						>
							Browse files
						</button>
					</>
				)}
			</div>
		</div>
	);
});
