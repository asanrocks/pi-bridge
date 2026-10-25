// ============================================================================
// HomeCompose — the Project home's compose surface: the same ComposeCard as
// the session dock, centered and always expanded ("compose first, browse
// second"). No dock machinery: no collapsed bar, no turn wiring, no ledger —
// `leftControls` is empty and there is no Stop. The commit path is
// newSession (ADR 12 slice): text + attachments + the pre-session model
// choice are admitted server-side before attach, so the session the client
// navigates into is already streaming.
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
import type { CreateSessionOutcome } from "../../infra/net/useRpc.ts";
import { canRestoreDraft, draftSlot } from "../../infra/persist/draftSlot.ts";
import { getStore, projectCwdOf, selectThinkingLevels, useStore } from "../../infra/state/store.tsx";
import { ComposeCard } from "./ComposeCard.tsx";
import styles from "./HomeCompose.module.css";
import { type HomeModelChoice, loadHomeModelChoice, saveHomeModelChoice } from "./homeModelChoice.ts";
import { clampToSupportedLevels } from "./thinkingLevels.ts";
import { useComposeCapabilities } from "./useComposeCapabilities.ts";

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
	/** Send the first prompt of a new session. The result preserves the
	 * transition outcome: a superseded creation belongs to a view the user has
	 * already left and must not restore its draft over a newer one. */
	onNewSession: (
		projectId: string,
		text: string,
		images?: ImageContent[],
		model?: ModelRef,
		thinkingLevel?: string,
	) => Promise<CreateSessionOutcome>;
	/** Pin or unpin one model in the daemon-global list (ADR 15). */
	onTogglePin: (provider: string, modelId: string, pinned: boolean) => void;
}) {
	const draft = useStore((s) => s.draft);
	const setDraftText = useStore((s) => s.setDraftText);
	const clearDraft = useStore((s) => s.clearDraft);
	const setDraft = useStore((s) => s.setDraft);
	const text = draft.kind === "idle" ? "" : draft.text;
	const endpointId = useStore((s) => s.currentEndpointId) ?? "default";

	const [choice, setChoice] = useState<HomeModelChoice | null>(() => loadHomeModelChoice(endpointId, projectId));
	const [sending, setSending] = useState(false);
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	const capabilities = useComposeCapabilities({ textareaRef });

	// Landing on the Project home is a come-to-type gesture — focus the card.
	useEffect(() => {
		textareaRef.current?.focus();
	}, []);

	// The slot is per-endpoint and per-project; switching either re-reads it.
	useEffect(() => {
		setChoice(loadHomeModelChoice(endpointId, projectId));
	}, [endpointId, projectId]);

	// Effective = the explicit picks, else the daemon-reported defaults (shown
	// in the button, the level row, and the picker's selected row; "none" when
	// nothing is available). Only the explicit picks are sent with newSession.
	// A level-only choice carries no model — the derivation must yield null so
	// the daemon default (not a {undefined, undefined} object) shows through.
	// The daemon reports `defaultThinkingLevel` pre-clamp (ProjectInfo); the
	// session clamps it to the running model's supported levels, so the display
	// clamps the fallback the same way — that is what a send runs at. Known gap:
	// a per-model thinking-level override (pi settings `modelThinkingLevels`) for
	// the picked model is host-side only and is not reflected here; the session
	// runs at the override, not at this fallback.
	const model = choice?.provider && choice?.modelId ? { provider: choice.provider, modelId: choice.modelId } : null;
	const effectiveModel = model ?? defaultModel;
	const effectiveModelInfo = effectiveModel
		? models.find((m) => m.provider === effectiveModel.provider && m.id === effectiveModel.modelId)
		: undefined;
	const fallbackLevel = defaultThinkingLevel
		? clampToSupportedLevels(defaultThinkingLevel, effectiveModelInfo?.supportedThinkingLevels)
		: "";
	const effectiveLevel = choice?.thinkingLevel ?? fallbackLevel;

	const thinkingLevels = useStore(selectThinkingLevels);
	// ADR 14 entry point: the Project home browses the worktree from the
	// Project cwd, with no file selected and no baseline.
	const projectCwd = useStore(projectCwdOf);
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
			saveHomeModelChoice(endpointId, projectId, next);
		},
		[endpointId, projectId, models, choice],
	);

	const handleSetThinkingLevel = useCallback(
		(level: string) => {
			// Picking a level without a model pins the level only: the send then
			// carries the level while the daemon resolves the model.
			const next: HomeModelChoice = choice
				? { ...choice, thinkingLevel: level }
				: ({ thinkingLevel: level } as HomeModelChoice);
			setChoice(next);
			saveHomeModelChoice(endpointId, projectId, next);
		},
		[endpointId, projectId, choice],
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
		setSending(true);
		// Clear BEFORE the create RPC (mirrors useComposerCommit): the
		// initial-sync push that promotes the new session switches the draft
		// slot (`p:<projectId>` → `s:<sessionId>`), so a clear after the await
		// would target the new slot and leave the sent prompt persisted in the
		// Project slot — restored into the input of the next new session. The
		// failure restore is safe: a failed create never navigates, so the
		// draft re-persists into the same slot.
		const savedDraft = draft;
		const slot = draftSlot(getStore().getState());
		clearDraft();
		// Arm before the create RPC leaves — same reasoning as useComposerCommit:
		// the flag is synchronous, so the new session's first user turn (admitted
		// server-side before attach) can never render before the viewport sees it.
		// It must survive the session switch that the initial sync triggers.
		getStore().getState().armSendAnchor();
		let outcome: CreateSessionOutcome = "unavailable";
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
		if (outcome === "committed") return;
		getStore().getState().clearSendAnchor();
		// Restore only into the slot that started this send, and only if the user
		// has not started newer text there. A superseded creation must not write
		// into the view that replaced it.
		if (canRestoreDraft(getStore().getState(), slot)) {
			setDraft(savedDraft);
			textareaRef.current?.focus();
		}
	}, [sending, draft, text, capabilities.images, model, choice, onNewSession, projectId, clearDraft, setDraft]);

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
