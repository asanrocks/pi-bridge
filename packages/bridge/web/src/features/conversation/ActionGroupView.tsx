// ActionGroupView — a maximal group of consecutive actions rendered as
// a flat vertical list (no tree branching). The group is a neutral meta-group:
// its header carries a triangle-at-start collapse toggle, a left-edge hue dot
// legend (always visible), and the categorized summary. The header
// summarizes tool actions only — thinking actions are invisible until the
// group is expanded. Group collapse state:
// expandedActionGroups keyed by the first action's "${entryId}:${blockIndex}".
// Effective expanded state (web/architecture.md):
//   expanded.has(key) || (isStreaming && isTrailing && !frozen.has(key))
//
// A single-action group renders the same header as a multi-action group — one
// dot, the action's own summary — so a lone action rests in the same collapsed
// dot-row state as a collapsed group. Opening it auto-expands the lone action's
// details (store-side) so the tinted row shows without a second click.

import { memo, useCallback, useMemo } from "react";
import {
	type ActionHue,
	type ActionKind,
	type ActionVM,
	actionPulls,
	applyPatchInput,
	extractApplyPatchPaths,
	type InlineGitStamp,
	kindForTool,
	kindHue,
	type ToolActionVM,
} from "../../../../src/model/index.ts";
import { enqueuePulls } from "../../infra/net/index.ts";
import { useStore } from "../../infra/state/react.ts";
import { CaretIcon } from "../../render/icons.tsx";
import { AgentMailBlock } from "./AgentMailBlock.tsx";
import { agentKindLabel } from "./AgentMessageCard.tsx";
import styles from "./actions.module.css";
import { withFoldLanding } from "./foldLanding.ts";
import { formatGroupSpan } from "./formatGroupSpan.ts";
import type { ActionSummaryItem } from "./formatGroupSummary.ts";
import { formatGroupSummary } from "./formatGroupSummary.ts";
import { GitChangeCard } from "./GitChangeCard.tsx";
import { ThinkActionView } from "./ThinkActionView.tsx";
import { ToolActionView } from "./ToolActionView.tsx";
import { useTurnClock } from "./useTurnClock.ts";

/** Dot entries for the left-edge dot legend: tool hues (in stable
 * precedence order, matching formatGroupSummary's category order) plus the
 * meta "git" entry first when the group holds mid-turn inline git stamps. Thinking
 * and mail actions are excluded — the header surfaces tool actions only. */
function groupDots(actions: ActionVM[], gitChanges: InlineGitStamp[] | undefined): (ActionHue | "git")[] {
	const seen = new Set<ActionHue>();
	for (const s of actions) {
		if (s.blockType !== "tool") continue;
		const kind: ActionKind = kindForTool(s.toolName);
		seen.add(kindHue(kind));
	}
	// Stable display order: git (meta, first — highest precedence, matching
	// the summary), then collaboration (the exchange the reader is following),
	// then mutate, bash, read (the tool label precedence edit > write > bash >
	// read, collapsed via hue).
	const order: ActionHue[] = ["agent", "mutate", "bash", "read"];
	const hues = order.filter((f) => seen.has(f));
	return (gitChanges?.length ?? 0) > 0 ? ["git", ...hues] : hues;
}

export const ActionGroupView = memo(function ActionGroupView({
	groupKey,
	actions,
	gitChanges,
	isTrailing,
	onToggleGroup,
	onToggleAction,
}: {
	groupKey: string;
	actions: ActionVM[];
	/** host/git-stamps.md: mid-turn inline git stamps assigned to this group — the summary
	 * gains a "git:" segment and each renders as its own card in the group's vertical line
	 * after the action it follows. */
	gitChanges?: InlineGitStamp[];
	isTrailing: boolean;
	onToggleGroup: (key: string, cardKeys: string[]) => void;
	onToggleAction: (key: string) => void;
}) {
	const isExpanded = useStore(useCallback((s) => s.expandedActionGroups.has(groupKey), [groupKey]));
	const isFrozen = useStore(useCallback((s) => s.frozenActionGroups.has(groupKey), [groupKey]));

	// During streaming, the trailing group auto-expands — actions appear,
	// details stay collapsed — unless the user froze it by toggling manually.
	const effectiveExpanded = isExpanded || (isTrailing && !isFrozen);

	// core/sync.md: the collapsed header names only edit/write files — bash and
	// read render as counts, which need no arguments — so only those kinds pull
	// `arguments` at group level. Action views register their own arguments
	// pulls when rendered (ToolActionView), so expanded rows keep their live
	// summaries.
	//
	// Compute the label from live store data so it updates as tool call
	// arguments stream in (the VM cache key does not include argument values).
	// Only the path basename is extracted — edit/write are the sole named
	// categories; every other tool is counted by name alone.
	//
	// The slice also reports whether this group still owes a pull (an edit/write
	// argument that has not arrived yet): the pull registration below subscribes
	// to the pull tick only while that is true, so a settled group is not
	// re-rendered by unrelated ingests.
	const slice = useStore(
		useCallback(
			(s) => {
				const entries = s.document.entries;
				let pending = false;
				const items: ActionSummaryItem[] = [];
				let replies = 0;
				for (const h of actions) {
					if (h.blockType === "agent") {
						replies++;
						continue;
					}
					if (h.blockType === "thinking") {
						items.push({ toolName: "thinking", basename: null });
						continue;
					}
					const entry = entries[h.entryId];
					const block = entry?.kind === "message" ? entry.content[h.blockIndex] : null;
					const liveArgs = block?.type === "toolCall" ? block.arguments : h.arguments;
					const toolName = h.toolName;
					const kind = kindForTool(toolName);
					// Only the kinds below register a group-level pull; only they can
					// still be waiting on it.
					if (liveArgs === null && (kind === "edit" || kind === "write")) pending = true;
					const recArgs =
						liveArgs !== null && typeof liveArgs === "object" ? (liveArgs as Record<string, unknown>) : null;
					const rawPath = recArgs ? ((recArgs.path as string) ?? (recArgs.filePath as string) ?? null) : null;
					// apply_patch has no `path` arg — its named file is the first
					// path in the envelope (the group lists it with the edit family).
					let basename = rawPath ? rawPath.split("/").pop() || rawPath : null;
					if (basename === null && toolName === "apply_patch") {
						const input = applyPatchInput(liveArgs);
						const first = input !== null ? extractApplyPatchPaths(input)[0] : undefined;
						basename = first !== undefined ? first.split("/").pop() || first : null;
					}
					items.push({ toolName, basename });
				}
				const summary = formatGroupSummary(
					items,
					gitChanges?.map((c) => c.identity),
				);
				// Mail is folded in the group's list, so the collapsed row names it too:
				// otherwise a group of calls that received a reply looks unchanged.
				const replyLabel = replies === 0 ? "" : `${replies} ${replies === 1 ? "reply" : "replies"}`;
				return `${pending ? "1" : "0"}${[summary, replyLabel].filter((part) => part !== "").join(" · ")}`;
			},
			[actions, gitChanges],
		),
	);
	const pendingPull = slice[0] === "1";
	const label = slice.slice(1);

	// A pending pull needs the tick to retry after a failure and to refresh once
	// the ingest lands; enqueuePulls is idempotent (planPull filters populated
	// and in-flight fields).
	useStore(useCallback((s) => (pendingPull ? s.pullTick : 0), [pendingPull]));
	if (pendingPull) {
		enqueuePulls(
			actions.flatMap((h) => {
				if (h.blockType !== "tool") return [];
				const kind = kindForTool(h.toolName);
				return kind === "edit" || kind === "write" ? actionPulls(h, false) : [];
			}),
		);
	}

	const hues = useMemo(() => groupDots(actions, gitChanges), [actions, gitChanges]);

	// Group span, right-aligned in the header. Only the trailing group can hold
	// a running call, so only it needs the per-second clock; a settled group's
	// span is a function of entry seals and never changes. The selector returns
	// the rendered string, so an unchanged span does not re-render the group on
	// unrelated ingests.
	const spanNow = useTurnClock(isTrailing);
	const span = useStore(
		useCallback(
			(s) => {
				const entries = s.document.entries;
				const inFlight = s.document.status.inFlightTools;
				return formatGroupSpan(
					actions
						.filter((h): h is ToolActionVM => h.blockType === "tool")
						.map((h) => {
							const resultEntryId = h.result?.entryId;
							return {
								status: h.status,
								callSealedAt: entries[h.entryId]?.timestamp ?? "",
								resultSealedAt: resultEntryId ? (entries[resultEntryId]?.timestamp ?? "") : "",
								durationMs: h.result?.durationMs ?? null,
								runningElapsedMs: inFlight?.[h.toolCallId],
							};
						}),
					spanNow,
				);
			},
			[actions, spanNow],
		),
	);

	return (
		<div className={styles.actionGroup}>
			<button
				type="button"
				className={styles.actionGroupHeader}
				data-sticky-head
				onClick={(e) =>
					withFoldLanding(e.currentTarget, () =>
						onToggleGroup(
							groupKey,
							actions.map((h) => `${h.entryId}:b${h.blockIndex}`),
						),
					)
				}
				aria-expanded={effectiveExpanded}
				aria-label={`${effectiveExpanded ? "Collapse" : "Expand"} action group: ${label}${span ? `, ${span}` : ""}`}
			>
				<span className={styles.collapseTri}>
					<CaretIcon size={12} direction={effectiveExpanded ? "down" : "right"} />
				</span>
				{/* Left-edge hue legend — always visible (stable landmark;
				    the tinted rows below are the expanded detail, the dots are the
				    summary). One dot per hue, same --kind-* tokens as
				    the row strips/tints. Git leads when present (highest
				    precedence, matching the summary's category order). */}
				{hues.length > 0 && (
					<span className={styles.groupDots}>
						{hues.map((f) => (
							<span key={f} data-hue={f} />
						))}
					</span>
				)}
				<span className={styles.actionGroupSummary}>{label}</span>
				{span && <span className={styles.actionGroupSpan}>{span}</span>}
			</button>
			{effectiveExpanded && (
				<div className={styles.groupLine}>
					{actions.map((h) => (
						<div key={`${h.entryId}:${h.blockIndex}`}>
							{h.blockType === "thinking" ? (
								<ThinkActionView
									entryId={h.entryId}
									blockIndex={h.blockIndex}
									isProvisional={h.isProvisional}
									redacted={h.redacted}
									onToggleAction={onToggleAction}
								/>
							) : h.blockType === "agent" ? (
								<AgentMailBlock sender={h.sender} label={agentKindLabel(h.kind, h.outcome)} body={h.body} />
							) : (
								<ToolActionView action={h} onToggleAction={onToggleAction} />
							)}
							{/* host/git-stamps.md: the git card renders after the action it follows. */}
							{gitChanges
								?.filter((c) => c.afterBlockKey === `${h.entryId}:b${h.blockIndex}`)
								.map((c) => (
									<GitChangeCard key={c.entryId} change={c} />
								))}
						</div>
					))}
					{/* Inline git stamps whose anchor block is not an action of this group (e.g. a
					    trailing turn_end stamp after a closing text block, assigned here
					    as the turn's last group) render after the last action. */}
					{gitChanges
						?.filter((c) => !actions.some((h) => c.afterBlockKey === `${h.entryId}:b${h.blockIndex}`))
						.map((c) => (
							<GitChangeCard key={c.entryId} change={c} />
						))}
				</div>
			)}
		</div>
	);
});
