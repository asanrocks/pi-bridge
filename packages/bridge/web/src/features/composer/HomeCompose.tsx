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
// localStorage slot. The stateless client API: the send always carries its
// selection — the persisted pick, else the first pinned model (the curated
// group's head). With neither, nothing is carried and the daemon resolves
// (settings default, else provider default, else first available), which is
// also what the display falls back to (`ProjectInfo.defaultModel`).
// ============================================================================

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	ImageContent,
	ModelInfo,
	ModelRef,
	PinnedModelInfo,
	PinnedModelSelection,
	RpcReplyOutcomeFor,
} from "../../../../src/model/index.ts";
import { findNextModel } from "../../../../src/model/index.ts";
import { storageKey } from "../../infra/lib/basePath.ts";
import { browserMemoryOf, getStore } from "../../infra/state/index.ts";
import { useStore } from "../../infra/state/react.ts";
import { ComposeCard } from "./ComposeCard.tsx";
import { DictationToggle } from "./DictationToggle.tsx";
import { DictationToolbar } from "./DictationToolbar.tsx";
import styles from "./HomeCompose.module.css";
import { clampToSupportedLevels } from "./thinkingLevels.ts";
import { useComposeCapabilities } from "./useComposeCapabilities.ts";
import { useDictation } from "./useDictation.ts";

const MODEL_KEY_PREFIX = storageKey("pi-bridge:home-model:");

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
	onSetPinnedModels,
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
	/** Send the first prompt of a new session. Resolves true on success —
	 * the draft is kept for retry on failure. */
	onNewSession: (
		projectId: string,
		text: string,
		images?: ImageContent[],
		model?: ModelRef,
		thinkingLevel?: string,
	) => Promise<boolean>;
	/** Replace the daemon-global pinned list (ADR 20). Resolves with the RPC
	 * reply so the picker can roll its copy back on a refused replacement. */
	onSetPinnedModels: (models: PinnedModelSelection[]) => Promise<RpcReplyOutcomeFor<"setPinnedModels"> | undefined>;
}) {
	const draft = useStore((s) => s.draft);
	const setDraftText = useStore((s) => s.setDraftText);
	const clearDraft = useStore((s) => s.clearDraft);
	const setDraft = useStore((s) => s.setDraft);
	const text = draft.kind === "idle" ? "" : draft.text;

	const [choice, setChoice] = useState<HomeModelChoice | null>(() => loadHomeModelChoice(projectId));
	const [sending, setSending] = useState(false);
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	const dictation = useDictation({
		textareaRef,
		enabled: connected,
		scope: `p:${projectId}`,
	});
	const dictating = dictation.locked;
	const { toolbarOpen, closeToolbar, dictation: controller } = dictation;

	const capabilities = useComposeCapabilities({ textareaRef, dictating });

	// The home has no card to collapse, so Escape dismisses what is running, then
	// the dictation toolbar.
	const handleEscape = useCallback(() => {
		if (dictating) {
			dictation.cancel();
			return;
		}
		closeToolbar();
	}, [dictating, dictation.cancel, closeToolbar]);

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
	// The daemon reports `defaultThinkingLevel` pre-clamp (ProjectInfo); the
	// session clamps it to the running model's supported levels, so the display
	// clamps the fallback the same way — that is what a send runs at. Known gap:
	// a per-model thinking-level override (pi settings `modelThinkingLevels`) for
	// the picked model is host-side only and is not reflected here; the session
	// runs at the override, not at this fallback.
	const model =
		choice?.provider && choice?.modelId
			? { provider: choice.provider, modelId: choice.modelId }
			: pinnedModels.length > 0
				? { provider: pinnedModels[0].provider, modelId: pinnedModels[0].id }
				: null;
	const effectiveModel = model ?? defaultModel;
	const effectiveModelInfo = effectiveModel
		? models.find((m) => m.provider === effectiveModel.provider && m.id === effectiveModel.modelId)
		: undefined;
	const fallbackLevel = defaultThinkingLevel
		? clampToSupportedLevels(defaultThinkingLevel, effectiveModelInfo?.supportedThinkingLevels)
		: "";
	const effectiveLevel = choice?.thinkingLevel ?? fallbackLevel;

	const thinkingLevels = useStore((s) => s.thinkingLevels);
	// ADR 14 entry point: the Project home browses from the Project cwd, resuming
	// the target this Project last showed (the browser is chrome, not a route, so
	// this link is the only way back into it from the home).
	const projectCwd = useStore((s) => s.projects.find((p) => p.id === s.currentProjectId)?.cwd ?? null);
	const remembered = useStore(browserMemoryOf);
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
		let ok = false;
		try {
			ok = await onNewSession(
				projectId,
				text,
				images.length > 0 ? images : undefined,
				model ?? undefined,
				choice?.thinkingLevel,
			);
		} finally {
			setSending(false);
		}
		if (!ok) {
			getStore().getState().clearSendAnchor();
			// Failed create: restore the draft for retry and put the caret back —
			// the textarea stays enabled through the send.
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
				onEscape={handleEscape}
				dictating={dictating}
				editsBlocked={dictation.editsBlocked}
				dictationToolbar={
					toolbarOpen ? (
						<DictationToolbar
							dictation={controller}
							reason={dictation.reason}
							undoKind={dictation.undoKind}
							polish={dictation.polish}
							canPolish={dictation.canPolish}
							onRecord={dictation.record}
							onKeep={dictation.commit}
							onDiscard={dictation.cancel}
							onUndo={dictation.undoLast}
							onPolish={dictation.polishDraft}
							onCancelPolish={dictation.cancelPolish}
						/>
					) : null
				}
				mic={<DictationToggle open={toolbarOpen} onToggle={dictation.toggleToolbar} />}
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
				onSetPinnedModels={onSetPinnedModels}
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
								openBrowser(
									remembered?.target ?? {
										root: projectCwd,
										state: "worktree",
										tree: "all",
										presentation: "file",
									},
								)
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
