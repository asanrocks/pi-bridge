// ToolActionView — one tool action rendered as a tinted row (hue = kind)
// wrapping a triangle-at-start collapse toggle and, when expanded, the card: a single
// bordered surface on the normal background, split by a hairline divider —
// above it the chrome (status line with hover controls, header line, error
// strip), below it the capped content region. All kinds share the identical
// card; the tinted row's tint is the only kind-specific surface. When the content
// is capped, a persistent bottom fade signals the clipping (data must never
// disappear silently); the clickable "Show all" lives in the hover controls.

import { memo, useCallback, useMemo } from "react";
import {
	actionPulls,
	applyPatchInput,
	beautifyShellCommand,
	extractApplyPatchPaths,
	kindForTool,
	makeActionHeader,
	makeActionSummary,
	type ShellCommandSegment,
	type ToolActionVM,
} from "../../../../src/viewmodel/index.ts";
import { enqueuePulls } from "../../infra/net/index.ts";
import { useStore } from "../../infra/state/react.ts";
import { CaretIcon } from "../../render/icons.tsx";
import styles from "./actions.module.css";
import { withFoldLanding } from "./foldLanding.ts";
import { ActionDetails } from "./tools/ActionDetails.tsx";
import { normalizeEditArgs, type ToolArgs, useCwd, useLiveArgs, useResultText } from "./tools/args.ts";
import { BashHeader } from "./tools/BashHeader.tsx";
import { CardControls, CardError, CardHeader, CardStatusLine } from "./tools/CardSkeleton.tsx";
import { useInFlightElapsed } from "./tools/inFlight.ts";
import { RowPreview } from "./tools/RowPreview.tsx";
import {
	BASH_TAIL_LINES,
	bashStatusChip,
	parseBashResult,
	parseReadNotice,
	type StatusChip,
} from "./tools/resultText.ts";
import { useDetailsCap } from "./tools/useDetailsCap.ts";

/** Shell tools sharing the bash card (same executor, same result
 * text format — status suffixes, truncation footers). */
const SHELL_TOOLS = new Set(["bash", "powershell"]);

/** Bodies whose content is text and gains from the wrap toggle. */
const WRAP_TOOLS = new Set(["read", "write", "bash", "powershell", "grep", "find", "ls"]);

/** Registry-known tool names (anything else renders via the fallback body). */
const KNOWN_TOOLS = new Set(["read", "write", "edit", "apply_patch", "bash", "powershell", "grep", "find", "ls"]);

const ToolActionView = memo(function ToolActionView({
	action,
	onToggleAction,
}: {
	action: ToolActionVM;
	onToggleAction: (key: string) => void;
}) {
	const actionKey = `${action.entryId}:b${action.blockIndex}`;
	const isExpanded = useStore(useCallback((s) => s.expandedActions.has(actionKey), [actionKey]));
	const cardWrap = useStore((s) => s.cardWrap);
	const cardMarkdown = useStore((s) => s.cardMarkdown);
	const toggleCardWrap = useStore((s) => s.toggleCardWrap);
	const toggleCardMarkdown = useStore((s) => s.toggleCardMarkdown);
	const cwd = useCwd();
	const openFileViewer = useStore((s) => s.openFileViewer);
	const handleToggle = useCallback(() => onToggleAction(actionKey), [onToggleAction, actionKey]);
	const kind = kindForTool(action.toolName);

	// Live arguments from the store so the summary and the header line
	// update as the tool call arguments stream in (the VM cache key excludes
	// argument values). core/sync.md: the group header only pulls edit/write
	// arguments, so this action registers its own pending pull whenever it renders
	// (collapsed rows need the summary too); ActionDetails adds the result
	// pulls when expanded. The pullTick subscription re-registers a pull after a
	// failure and refreshes after an ingest — only while the arguments are still
	// missing, so a settled row is not re-rendered by unrelated ingests.
	const args = useLiveArgs(action);
	const needsArgs = args === null;
	useStore(useCallback((s) => (needsArgs ? s.pullTick : 0), [needsArgs]));
	if (needsArgs) enqueuePulls(actionPulls(action, false));
	const liveSummary = makeActionSummary(action.toolName, args, cwd);
	const header = makeActionHeader(action.toolName, args, cwd);
	const recArgs = args && typeof args === "object" && !Array.isArray(args) ? (args as ToolArgs) : null;
	// Generic open-in-viewer affordance: any call whose args carry a string
	// `path` (read/write/edit, unknown tools) gets the eye control. The
	// viewer re-reads from disk at click time — for directory-listing tools
	// whose path is a directory, the viewer shows the read error instead.
	let viewPath = typeof recArgs?.path === "string" && recArgs.path !== "" ? (recArgs.path as string) : null;
	// A single-file apply_patch envelope is the same use case — the eye opens
	// that file; multi-file patches get per-section clickable labels in the
	// card body instead (an ambiguous eye is worse than none).
	if (viewPath === null && action.toolName === "apply_patch") {
		const input = applyPatchInput(args);
		if (input !== null) {
			const paths = extractApplyPatchPaths(input);
			if (paths.length === 1) viewPath = paths[0] ?? null;
		}
	}
	const isShell = SHELL_TOOLS.has(action.toolName);
	const liveCmd = isShell && typeof recArgs?.command === "string" ? (recArgs.command as string) : null;
	const timeout = isShell && typeof recArgs?.timeout === "number" ? (recArgs.timeout as number) : null;
	const sessionId = useStore(useCallback((s) => s.activeSessionId, []));
	const serverElapsedMs = useStore(
		useCallback((s) => s.document.status.inFlightTools?.[action.toolCallId], [action.toolCallId]),
	);
	const elapsedMs = useInFlightElapsed(sessionId, action.toolCallId, action.status, serverElapsedMs);

	// Result text — sanitized (ANSI/binary/\r) and trimmed; feeds the error
	// strip, the bash chips/copy parsing, and the copy payload.
	const resultText = useResultText(action);

	// Error text for the skeleton strip. Bash is excluded: its error results
	// are genuine command output plus a status line appended by the tool —
	// the output stays in the content area, the status line becomes a chip.
	const errorText = action.result?.isError && !isShell ? resultText : null;

	// Bash result parsing — status line → top-bar chip, truncation footer →
	// notice strip (rendered by the body), output → content/copy payload.
	const bashParsed = isShell && resultText !== null ? parseBashResult(resultText) : null;
	const chips: ReadonlyArray<StatusChip> =
		bashParsed?.status !== null && bashParsed?.status !== undefined ? [bashStatusChip(bashParsed.status)] : [];

	// Copy payload — the primary artifact of the call: the file content
	// (read, continuation notice stripped), the written content (write), the
	// replacement text union (edit), the command output (bash, status line
	// and truncation footer stripped).
	const copyText = useMemo(() => {
		switch (action.toolName) {
			case "write":
				return typeof recArgs?.content === "string" ? (recArgs.content as string) : null;
			case "edit": {
				const edits = normalizeEditArgs(recArgs);
				return edits ? edits.map((e) => e.newText).join("\n") : null;
			}
			case "apply_patch":
				// The envelope is the call's artifact — copy it verbatim.
				return typeof recArgs?.input === "string" ? (recArgs.input as string) : null;
			case "read":
				if (action.result?.isError) return null;
				return resultText !== null ? parseReadNotice(resultText).content || null : null;
			case "bash":
			case "powershell":
				return bashParsed !== null ? bashParsed.output || null : null;
			default:
				return resultText;
		}
	}, [recArgs, resultText, bashParsed, action.result, action.toolName]);

	// Content-view controls. Wrap applies to text-content bodies (the diff
	// body wraps inherently); markdown applies to .md file content only.
	const showWrap = WRAP_TOOLS.has(action.toolName) || !KNOWN_TOOLS.has(action.toolName);
	const mdPath =
		(action.toolName === "read" || action.toolName === "write") && typeof recArgs?.path === "string"
			? (recArgs.path as string)
			: null;
	const showMarkdown = mdPath?.endsWith(".md") ?? false;

	// Height-cap + clipped-fade mechanics for the details panel (shared with
	// UserBashView — see useDetailsCap). Shell cards opt out: their cap is
	// line-count-based (the tail slice in BashCardBody), not the scroll
	// window — no clipped-fade detection applies.
	const {
		isUncapped,
		toggleUncap,
		atTail,
		capped: panelCapped,
		cardRef,
	} = useDetailsCap(actionKey, isExpanded && !isShell);
	const handleUncap = useCallback(() => toggleUncap(actionKey), [toggleUncap, actionKey]);
	// Shell cap: the output tail-slice bound (BashCardBody), not panel
	// clipping — drives the top-bar "Show all" control.
	const capped = isShell
		? isUncapped
			? "uncapped"
			: bashParsed && bashParsed.output.split("\n").length > BASH_TAIL_LINES
				? "capped"
				: "none"
		: panelCapped;

	return (
		<div className={styles.action} data-kind={kind}>
			<div className={styles.actionHead} data-sticky-head>
				<button
					type="button"
					className={styles.actionCollapsed}
					onClick={(e) => withFoldLanding(e.currentTarget, handleToggle)}
					aria-expanded={isExpanded}
					aria-label={`${isExpanded ? "Collapse" : "Expand"} ${liveSummary}`}
				>
					<span className={styles.collapseTri}>
						<CaretIcon size={12} direction={isExpanded ? "down" : "right"} />
					</span>
					<span className={styles.actionSummary}>
						{/* Collapsed shell actions render the beautified command (elided
						  tokens as chips); the raw string stays the aria label, and the
						  expanded card's header line shows the command unmodified. */}
						{isShell && liveCmd !== null ? <ShellSummary command={liveCmd} cwd={cwd} /> : liveSummary}
					</span>
					{/* A spawn row stays closed most of the time, so the answers its child
					  sent are counted here — the fold inside the card must not be the
					  only sign that a reply arrived. */}
					{action.agentReplies !== undefined && action.agentReplies.length > 0 && (
						<span className={styles.agentReplyCount}>
							{action.agentReplies.length === 1 ? "1 reply" : `${action.agentReplies.length} replies`}
						</span>
					)}
				</button>
			</div>
			{!isExpanded && <RowPreview action={action} />}
			{isExpanded && (
				<div className={styles.detailsCard}>
					<div className={styles.cardBar}>
						<CardStatusLine
							status={action.status}
							durationMs={action.result?.durationMs ?? null}
							elapsedMs={elapsedMs}
							timeout={timeout}
							chips={chips}
						/>
						<CardControls
							copyText={copyText}
							showWrap={showWrap}
							wrap={cardWrap}
							showMarkdown={showMarkdown}
							markdown={cardMarkdown}
							capped={capped}
							viewPath={viewPath}
							onOpenView={() => {
								if (viewPath !== null) openFileViewer(viewPath);
							}}
							onToggleWrap={toggleCardWrap}
							onToggleMarkdown={toggleCardMarkdown}
							onToggleCap={handleUncap}
						/>
					</div>
					{/* Shell cards highlight the command (bash/powershell grammar);
					    every other kind keeps the plain header line. */}
					{isShell && header !== null ? (
						<BashHeader command={header} lang={action.toolName} />
					) : (
						<CardHeader text={header} />
					)}
					<CardError text={errorText} />
					<div className={styles.actionDetailsWrap}>
						<div
							className={styles.actionDetails}
							style={isUncapped || isShell ? { maxHeight: "none" } : undefined}
							ref={cardRef}
						>
							<ActionDetails action={action} />
						</div>
						{!isShell && capped === "capped" && !atTail && (
							<div className={styles.actionDetailsFade} aria-hidden="true" />
						)}
					</div>
				</div>
			)}
		</div>
	);
});

/** Beautified shell command for the collapsed row — command words
 * ("npm run") as tinted chips, elided tokens (leading "cd dir &&", deep
 * absolute paths) as dimmed-italic abbreviations whose title tooltip carries
 * the original. A command nothing applies to renders as the plain string. */
function ShellSummary({ command, cwd }: { command: string; cwd: string | null }) {
	const segments = useMemo(() => beautifyShellCommand(command, cwd), [command, cwd]);
	if (segments.length === 1 && segments[0].kind === "text") return segments[0].text;
	return (
		<>
			{segments.map((s: ShellCommandSegment, i: number) =>
				s.kind === "elide" ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: segment order is the identity; originals may repeat
					<span key={i} className={styles.elideAbbrev} title={s.original}>
						{s.label}
					</span>
				) : s.kind === "cmd" ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: segment order is the identity
					<span key={i} className={styles.cmdChip}>
						{s.text}
					</span>
				) : (
					// biome-ignore lint/suspicious/noArrayIndexKey: segment order is the identity
					<span key={i}>{s.text}</span>
				),
			)}
		</>
	);
}

export { ToolActionView };
