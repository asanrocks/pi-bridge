// ============================================================================
// ComposeCard — the expanded compose surface: textarea + attachment chips +
// control row, inside the shared card shell. Presentational and props-only:
// no store reads, no knowledge of sessions, documents, or the wire. The two
// surfaces (the session dock and the Project home) are containers that own
// the draft, commit path, turn wiring, and layout; everything they differ on
// enters as a slot or an optional prop:
//   - leftControls?: session ledger (cost/context); home renders nothing
//   - onStop?/isBusy: turn-aware Stop (session only)
//   - pendingSteer/onDiscardSteer, editLabel/onCancelEdit: session overlays
//   - compactStatus: the compaction header (running, or its outcome) in the
//     edit header's slot — the composer is where a compaction is waited on
//   - model: ModelRef | null — null renders "none" (no model available)
// The card shell spec (elevation, radius, surface) is shared with ComposeBar
// via the same CSS module — one spec per role (web/design.md §Styling Invariants).
// ============================================================================

import { memo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type {
	ImageContent,
	ModelInfo,
	ModelRef,
	PinnedModelInfo,
	PinnedModelSelection,
	RpcReplyOutcomeFor,
} from "../../../../src/model/index.ts";
import { MAX_ATTACHMENTS } from "../../infra/lib/imageResize.ts";
import { useMediaQuery } from "../../infra/lib/useMediaQuery.ts";
import { ArrowUpIcon, CloseIcon, PaperclipIcon, StopIcon } from "../../render/icons.tsx";
import { displayModelName } from "../../render/modelNames.ts";
import styles from "./ComposeCard.module.css";
import { ModelPickerPortal } from "./ModelPickerPortal.tsx";
import type { ImageAttachmentHandlers } from "./useImageAttachments.ts";

/** The composer's compaction line: the run itself (manual or auto) or its
 * outcome. `detail` carries the manual instructions in flight — consumed from
 * the draft, so the header is the only place they are still visible — or the
 * failure reason pi reported. */
export interface CompactionStatus {
	kind: "running" | "done" | "failed" | "cancelled";
	text: string;
	detail?: string;
}

export interface ComposeCardProps {
	// ── Text ── controlled textarea
	value: string;
	onChange: (text: string) => void;
	/** Send: the container owns the commit (RPC + draft clearing). */
	onCommit: () => void;
	connected: boolean;
	placeholder: string;
	/** In-flight commit (Project home): send disabled, textarea stays live. */
	sending?: boolean;
	/** Focus leaving the card entirely (session: blur salvage). */
	onBlurOutside?: () => void;
	/** Escape (not consumed by completion): session collapse / edit cancel. */
	onEscape?: () => void;
	textareaRef: React.RefObject<HTMLTextAreaElement | null>;

	// ── Attachments ──
	images: ImageContent[];
	onRemoveImage: (index: number) => void;
	onFiles: (files: Iterable<File>) => void;
	onPaste: (e: React.ClipboardEvent) => void;
	isDragOver: boolean;
	dragHandlers: ImageAttachmentHandlers;
	/** Attach disabled (edit mode carries the edited entry's images). */
	attachDisabled?: boolean;
	attachTitle?: string;

	// ── Session overlays ──
	/** Non-null renders the edit header (label text). */
	editLabel?: string | null;
	onCancelEdit?: () => void;
	/** Compaction status in the same slot: the run itself, or its outcome.
	 * `detail` is the manual instructions in flight or the failure reason; it is
	 * the only place a manual compaction's input is visible once consumed. */
	compactStatus?: CompactionStatus | null;
	pendingSteer?: string[];
	onDiscardSteer?: () => void;

	// ── Busy / stop ──
	/** Stop button visible (streaming or compacting). */
	isBusy?: boolean;
	/** Send disabled (compaction blocks sends; steering does not). */
	isCompacting?: boolean;
	/** Dictation owns the field: Send is unavailable until the utterance settles. */
	dictating?: boolean;
	/** The dictation is rewriting its span (or a manual compaction owns the
	 * draft), so edits are refused. Narrower than `dictating`: the commit itself
	 * writes through the native edit command. */
	editsBlocked?: boolean;
	/** Live dictation panel (record/keep/discard, phase, clock, meter), owned by
	 * the container: the microphone toggles it and it outlives an utterance. */
	dictationToolbar?: ReactNode;
	/** Send disabled while peeking another branch (mutation lock). The
	 * tooltip is the affordance; Enter-to-send is gated with it. */
	sendLocked?: boolean;
	onStop?: () => void;

	// ── Model picker ──
	model: ModelRef | null;
	models: ModelInfo[];
	pinnedModels: PinnedModelInfo[];
	/** Resolved `provider/modelId` keys of the picker's normal tier (ADR 15). */
	visibleModels: string[];
	thinkingLevel: string;
	thinkingLevels: string[];
	onSetModel: (provider: string, modelId: string) => void;
	onSetThinkingLevel?: (level: string) => void;
	onCycleModel: (direction: "forward" | "backward") => void;
	/** Replace the daemon-global pinned list (ADR 20): pin, unpin, and reorder
	 * all arrive here as the whole ordered list. Resolves with the RPC reply
	 * so the portal can roll its copy back on a refused replacement. */
	onSetPinnedModels: (models: PinnedModelSelection[]) => Promise<RpcReplyOutcomeFor<"setPinnedModels"> | undefined>;

	// ── Slots ──
	/** Left control group (session: context % + bar + cost). */
	leftControls?: ReactNode;
	/** Microphone (dictation) affordance, owned by the container: the card
	 * renders it beside Attach without knowing what it does. */
	mic?: ReactNode;
	/** Completion dropdown (rendered above the card; see usePathCompletion). */
	completion?: ReactNode;
	/** Pre-send key hook (completion navigation). Returns true when consumed. */
	beforeKeyDown?: (e: React.KeyboardEvent) => boolean;
}

export const ComposeCard = memo(function ComposeCard({
	value,
	onChange,
	onCommit,
	connected,
	placeholder,
	sending = false,
	onBlurOutside,
	onEscape,
	textareaRef,
	images,
	onRemoveImage,
	onFiles,
	onPaste,
	isDragOver,
	dragHandlers,
	attachDisabled = false,
	attachTitle,
	editLabel = null,
	onCancelEdit,
	compactStatus = null,
	pendingSteer = [],
	onDiscardSteer,
	isBusy = false,
	isCompacting = false,
	dictating = false,
	editsBlocked = false,
	dictationToolbar,
	sendLocked = false,
	onStop,
	model,
	models,
	pinnedModels,
	visibleModels,
	thinkingLevel,
	thinkingLevels,
	onSetModel,
	onSetThinkingLevel,
	onCycleModel,
	onSetPinnedModels,
	leftControls,
	mic,
	completion,
	beforeKeyDown,
}: ComposeCardProps) {
	// Soft keyboards (coarse pointer) use Enter to insert a newline; sending
	// is via the button. Physical keyboards (fine pointer) keep Enter-to-send.
	const finePointer = useMediaQuery("(pointer: fine)");

	const cardRef = useRef<HTMLDivElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	// Model picker portal state
	const [portalOpen, setPortalOpen] = useState(false);
	const [portalAnchor, setPortalAnchor] = useState<DOMRect | null>(null);
	const pickerBtnRef = useRef<HTMLButtonElement>(null);

	const handleChange = useCallback(
		(e: React.ChangeEvent<HTMLTextAreaElement>) => {
			onChange(e.target.value);
		},
		[onChange],
	);

	const hasContent = value.trim().length > 0 || images.length > 0;
	const handleSend = useCallback(() => {
		if (!hasContent || sendLocked || dictating) return;
		onCommit();
	}, [hasContent, sendLocked, dictating, onCommit]);

	// A dictation rewrites the span under the caret, so edits must be refused
	// while it does. `readOnly` is the wrong tool: making a focused textarea
	// read-only tears down the IME connection on Android, so the soft keyboard
	// closes when the utterance starts and reopens when it settles — and again
	// across the commit's own unlock/restore — resizing the layout each time.
	// Refusing `beforeinput` blocks the same edits (typing, soft-keyboard input,
	// paste, cut, drop) while the field stays editable as far as the browser is
	// concerned, so the keyboard is left alone. The dictation's own writes bypass
	// this path (`setRangeText` plus a synthetic `input`), and the refusal is off
	// during `committing`, whose transcript arrives through
	// `document.execCommand("insertText")` — the native edit command behind the
	// one-step undo — which a refusal would swallow.
	useEffect(() => {
		const element = editsBlocked ? textareaRef.current : null;
		if (element === null) return;
		const refuse = (event: Event): void => event.preventDefault();
		element.addEventListener("beforeinput", refuse);
		return () => element.removeEventListener("beforeinput", refuse);
	}, [editsBlocked, textareaRef]);

	// Focus moving to something inside the card (e.g. the attach button or
	// the hidden file input keeping the click chain inside) is not a blur.
	const handleBlur = useCallback(
		(e: React.FocusEvent) => {
			if (cardRef.current?.contains(e.relatedTarget as Node)) return;
			onBlurOutside?.();
		},
		[onBlurOutside],
	);

	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			if (beforeKeyDown?.(e)) return;

			if (e.ctrlKey && e.key === "p") {
				e.preventDefault();
				onCycleModel(e.shiftKey ? "backward" : "forward");
				return;
			}

			if (e.key === "Enter" && !e.shiftKey) {
				// IME composition: Enter confirms the composition, not a send.
				if (e.nativeEvent.isComposing) return;
				// Soft keyboards fall through to the default newline insertion;
				// physical keyboards send.
				if (finePointer) {
					e.preventDefault();
					handleSend();
				}
			} else if (e.key === "Escape") {
				e.preventDefault();
				onEscape?.();
			}
		},
		[beforeKeyDown, onCycleModel, finePointer, handleSend, onEscape],
	);

	// The daemon reports capabilities from the model manifest. Keep the
	// global list only for older daemons that do not send capabilities yet.
	const selectedModel = model
		? models.find((m) => m.provider === model.provider && m.id === model.modelId)
		: undefined;
	const availableThinkingLevels = selectedModel?.supportedThinkingLevels ?? thinkingLevels;
	const modelName = model?.modelId ? displayModelName(model.provider, model.modelId, models) : "none";

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: layout container is the card's drop target; drag affordances have no ARIA role
		<div
			className={styles.composerCard}
			ref={cardRef}
			data-dragover={isDragOver || undefined}
			onDragEnter={dragHandlers.onDragEnter}
			onDragOver={dragHandlers.onDragOver}
			onDragLeave={dragHandlers.onDragLeave}
			onDrop={dragHandlers.onDrop}
		>
			{/* Hidden file input for the attach button (kept in the DOM so the
			    click() focus chain stays inside the card for blur handling). */}
			<input
				ref={fileInputRef}
				type="file"
				accept="image/png,image/jpeg,image/webp,image/gif"
				multiple
				className={styles.attachInput}
				tabIndex={-1}
				aria-hidden="true"
				onChange={(e) => {
					if (e.target.files) onFiles(e.target.files);
					e.target.value = ""; // allow re-selecting the same file
				}}
			/>
			{completion}

			<div className={styles.composerBody}>
				{editLabel !== null && (
					<div className={styles.editHeader}>
						<span className={styles.editHeaderLabel}>{editLabel}</span>
						<button
							type="button"
							className={styles.editCancelBtn}
							onClick={onCancelEdit}
							aria-label="Cancel edit"
							title="Cancel edit"
						>
							<CloseIcon size={14} />
						</button>
					</div>
				)}
				{compactStatus !== null && (
					<output className={styles.compactHeader} data-kind={compactStatus.kind}>
						<span className={styles.compactHeaderLabel}>{compactStatus.text}</span>
						{compactStatus.detail !== undefined && compactStatus.detail !== "" && (
							<span className={styles.compactHeaderDetail} title={compactStatus.detail}>
								{compactStatus.detail}
							</span>
						)}
					</output>
				)}
				{pendingSteer.length > 0 && (
					<div className={styles.steerChips}>
						{pendingSteer.map((text, i) => (
							<span key={`${i}:${text}`} className={styles.steerChip}>
								{text}
							</span>
						))}
						<button
							type="button"
							className={styles.steerClearBtn}
							onClick={onDiscardSteer}
							title="Clear all pending steers"
							aria-label="Clear all pending steers"
						>
							<CloseIcon size={12} />
						</button>
					</div>
				)}
				{images.length > 0 && (
					<div className={styles.attachChips}>
						{images.map((img, i) => (
							<span key={`${i}:${img.mimeType}:${img.data.length}`} className={styles.attachChip}>
								<img className={styles.attachThumb} src={`data:${img.mimeType};base64,${img.data}`} alt="" />
								<button
									type="button"
									className={styles.attachRemove}
									onClick={() => onRemoveImage(i)}
									aria-label="Remove image"
									title="Remove image"
								>
									<CloseIcon size={14} />
								</button>
							</span>
						))}
					</div>
				)}
				<textarea
					ref={textareaRef}
					className={styles.composerTextarea}
					value={value}
					onChange={handleChange}
					onKeyDown={handleKeyDown}
					onBlur={handleBlur}
					onPaste={onPaste}
					placeholder={placeholder}
					readOnly={!connected}
				/>

				{dictationToolbar}

				{/* Control row. Left group ordered context-first (pct, bar, cost):
				   context is the actionable metric, cost is a ledger. Mobile and
				   desktop share this layout; the breakpoint only hides the bar and
				   clips the model name (CSS-driven). */}
				<div className={styles.composerControlRow}>
					<div className={styles.composerControlLeft}>
						<button
							type="button"
							className={styles.attachBtn}
							onClick={() => fileInputRef.current?.click()}
							disabled={!connected || attachDisabled || images.length >= MAX_ATTACHMENTS}
							aria-label="Attach image"
							title={attachTitle ?? "Attach image (or paste / drag-drop)"}
						>
							<PaperclipIcon size={16} />
						</button>
						{mic}
						{leftControls}
					</div>

					<div className={styles.composerControlRight}>
						<button
							ref={pickerBtnRef}
							type="button"
							className={styles.composerModelBtn}
							onClick={() => {
								setPortalAnchor(pickerBtnRef.current?.getBoundingClientRect() ?? null);
								setPortalOpen((v) => !v);
							}}
							disabled={!connected}
							title={`${modelName} — switch model (Ctrl+P cycles)`}
						>
							{/* One label, clipped by CSS on narrow rows (see
							   `.composerModelName`): the row never renames the value it shows. */}
							<span className={styles.composerModelName}>
								{modelName}
								{model && thinkingLevel ? (
									<span className={styles.composerModelMuted}> {thinkingLevel}</span>
								) : null}
							</span>
						</button>

						{/* Send is always available: during streaming it queues a steer;
						    when idle it starts a normal turn. Disabled when
						    disconnected, empty, compacting, mid-commit, or peeking
						    another branch (sendLocked — back to live to send). Stop
						    appears alongside Send during streaming/compaction. */}
						<button
							type="button"
							className={styles.composerSendBtn}
							onClick={handleSend}
							disabled={!connected || !hasContent || isCompacting || sendLocked || sending || dictating}
							aria-label={sendLocked ? "Send (back to live to send)" : "Send"}
							title={sendLocked ? "Back to live to send" : "Send"}
						>
							<ArrowUpIcon size={16} />
						</button>
						{isBusy && onStop && (
							<button
								type="button"
								className={styles.composerStopBtn}
								onClick={onStop}
								aria-label="Stop"
								title="Stop"
							>
								<StopIcon size={16} />
							</button>
						)}
					</div>
				</div>
			</div>

			{/* Model picker portal */}
			{portalOpen && (
				<ModelPickerPortal
					anchorRect={portalAnchor}
					models={models}
					pinnedModels={pinnedModels}
					visibleModels={visibleModels}
					thinkingLevels={availableThinkingLevels}
					currentModelRef={model ?? { provider: "", modelId: "" }}
					currentThinkingLevel={thinkingLevel}
					onSelectModel={(provider, modelId) => {
						onSetModel(provider, modelId);
						setPortalOpen(false);
					}}
					onSelectThinkingLevel={(level) => {
						onSetThinkingLevel?.(level);
					}}
					onSetPinnedModels={onSetPinnedModels}
					onClose={() => setPortalOpen(false)}
				/>
			)}
		</div>
	);
});
