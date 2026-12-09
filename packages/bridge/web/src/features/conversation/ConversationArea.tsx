// ============================================================================
// ConversationArea — renders the turn list via ViewModel projection.
// Turn-based dispatch: UserTurn, AssistantTurn (flat blocks), SystemTurn.
// Consecutive actions share a vertical line; grouping is renderer-owned
// (segmentBlocks) — the ViewModel has no group entity. All scroll behavior
// (at-bottom detection, auto-scroll, anchors, keyboard focus) lives in
// useViewportTracking.
// ============================================================================

import { memo, useEffect, useRef } from "react";
import type { ViewModel } from "../../../../src/model/index.ts";
import { useElementWidth } from "../../infra/lib/useElementWidth.ts";
import { getStore, selectRenderDiverged } from "../../infra/state/index.ts";
import { useStore } from "../../infra/state/react.ts";
import { ArrowDownIcon } from "../../render/icons.tsx";
import { AgentMailTurnView } from "./AgentMailTurnView.tsx";
import { AssistantTurnView } from "./AssistantTurnView.tsx";
import styles from "./conversation.module.css";
import { GitChangeView } from "./GitChangeView.tsx";
import { headerDensity } from "./headerDensity.ts";
import { SystemTurnView } from "./SystemTurnView.tsx";
import { UserBashView } from "./UserBashView.tsx";
import { UserTurnView } from "./UserTurnView.tsx";
import { useViewportTracking } from "./useViewportTracking.ts";

interface ConversationAreaProps {
	vm: ViewModel;
	isStreaming: boolean;
	/** Branch-target selection (useBranchSelect matrix): navigate when idle
	 * and live, read-only rendering-leaf re-target while busy or peeking. */
	onSelectBranch: (entryId: string) => void;
	onEdit: (entryId: string, index: number, text: string) => void;
	/** Broken-tail recovery (ADR 16): the recoverTurn RPC. */
	onRecover: () => void;
}

export const ConversationArea = memo(function ConversationArea({
	vm,
	isStreaming,
	onSelectBranch,
	onEdit,
	onRecover,
}: ConversationAreaProps) {
	// Expand/collapse toggles are pure store actions — read here instead of
	// threaded from the shell.
	const onToggleGroup = useStore((s) => s.toggleActionGroup);
	const onToggleAction = useStore((s) => s.toggleAction);
	// Peek state: when the rendering leaf is pinned away from the live leaf,
	// the viewport tracking pauses follow and the jump button becomes the
	// return-to-live gesture.
	const isDiverged = useStore(selectRenderDiverged);
	// Wire confirmation (loading tri-state): a document that is not the
	// address's own wire-confirmed transcript asserts nothing. Pending (no
	// confirmed content) renders the skeleton, never the empty-state copy. A
	// seeded document (this address's cached last-known state — the instant
	// switch) gets the same skeleton continuing after its last message, in
	// place of any derived failure line, until the initial sync commits. A
	// staged document — the previous session's transcript under a navigate
	// in flight with no cache for the target — renders untouched: nothing
	// may be appended to a conversation the wait does not belong to.
	const docAuthority = useStore((s) => s.docAuthority);
	// Broken-tail recovery (ADR 16): the buttons arm only when idle,
	// connected, following the live leaf (the same divergence mutation lock
	// as send), and not mid-edit — the edit composer already owns the
	// fork-and-resend flow. The error row itself (real or synthetic line) is
	// projected by the ViewModel onto the dead turn and renders regardless.
	const isCompacting = useStore((s) => s.document.status.isCompacting);
	const connected = useStore((s) => s.connection.kind === "connected");
	const isEditing = useStore((s) => s.draft.kind === "edit");
	const recoveryArmed = !isStreaming && !isCompacting && connected && !isDiverged && !isEditing;
	// Column element observed by the geometry anchor (§1 in the hook): its
	// width is the rewrap driver — a width change is what needs a restore.
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	// The turn header's control budget follows the measured column (ADR 21), not
	// the viewport: a narrow desktop pane and a phone have the same problem. The
	// width arrives from the same element the viewport hook observes, so a pane
	// drag re-tiers the headers without a second observer.
	const columnWidth = useElementWidth(scrollContainerRef);
	const density = headerDensity(columnWidth);
	const { awayFromBottom, newContentBelow, isFrozen, jumpToBottom, anchorLatestReply, goLive } = useViewportTracking(
		vm,
		isStreaming,
		isDiverged,
		scrollContainerRef,
	);

	// entriesRef for the sibling pager — updated via Zustand subscribe
	// (not useStore) to avoid re-rendering ConversationArea on every
	// streaming patch. Only the streaming text block re-renders on append
	// (web/architecture.md §ViewModel Projection).
	const entriesRef = useRef(getStore().getState().document.entries);
	useEffect(
		() =>
			getStore().subscribe((state) => {
				entriesRef.current = state.document.entries;
			}),
		[],
	);

	if (vm.turns.length === 0) {
		return (
			<div className={styles.scrollContainer} ref={scrollContainerRef}>
				{docAuthority === "authoritative" ? (
					<div className={styles.empty}>No messages yet. Send a prompt to begin.</div>
				) : (
					<ConversationSkeleton />
				)}
			</div>
		);
	}

	const lastTurn = vm.turns[vm.turns.length - 1];
	// The live tail is the last user turn on the live path — the only turn whose
	// send state can be honestly compared against the current worktree.
	let lastUserTurnId: string | null = null;
	for (const t of vm.turns) {
		if (t.kind === "user") lastUserTurnId = t.entryId;
	}
	const isLive = vm.forkPointId === null;

	return (
		<div className={styles.scrollContainer} ref={scrollContainerRef}>
			{vm.turns.map((turn) => {
				switch (turn.kind) {
					case "agentMail":
						return <AgentMailTurnView key={turn.entryId} turn={turn} />;
					case "user":
						return (
							<UserTurnView
								key={turn.entryId}
								turn={turn}
								entriesRef={entriesRef}
								onNavigate={onSelectBranch}
								onEdit={onEdit}
								isLiveTail={isLive && turn.entryId === lastUserTurnId}
								density={density}
							/>
						);
					case "assistant": {
						// Broken-tail recovery (ADR 16): the ViewModel projects the
						// recovery onto the dead turn; only that turn receives the
						// prop, so every other turn's memoization is unaffected.
						const r = turn.recovery;
						const editTarget = r?.editTarget;
						return (
							<AssistantTurnView
								// turnKey — not entryId: a split entry produces two turns
								// that share the first entry's id (message turn + trailing-tool turn).
								key={turn.turnKey}
								turn={turn}
								isStreaming={isStreaming && turn === lastTurn}
								onToggleGroup={onToggleGroup}
								onToggleAction={onToggleAction}
								density={density}
								recovery={
									r
										? {
												kind: r.kind,
												armed: recoveryArmed,
												onRecover: onRecover,
												onEdit: editTarget
													? () => onEdit(editTarget.entryId, editTarget.index, editTarget.text)
													: undefined,
											}
										: undefined
								}
							/>
						);
					}
					case "system":
						return <SystemTurnView key={turn.entryId} turn={turn} />;
					case "userBash":
						return <UserBashView key={turn.entryId} turn={turn} />;
					case "gitChange":
						return <GitChangeView key={turn.entryId} turn={turn} />;
					default: {
						// Compile-time exhaustiveness: a new TurnVM kind fails this
						// assignment instead of silently rendering nothing.
						const unhandled: never = turn;
						void unhandled;
						return null;
					}
				}
			})}
			{docAuthority === "seeded" && <ContinuationSkeleton />}
			{/* Always mounted — visibility animates (opacity/translate) rather than
			    a hard mount/unmount. data-visible drives the transition; the hidden
			    state is inert (visibility + pointer-events) and untabbable. */}
			<button
				type="button"
				className={styles.jumpToBottom}
				// While frozen (a sent turn anchored), the button is the "follow
				// live" gesture for the rest of the turn. With the dot showing it
				// anchors the latest reply (a reading position); otherwise it jumps
				// to the live end and re-arms follow.
				onClick={isDiverged ? goLive : newContentBelow ? anchorLatestReply : jumpToBottom}
				data-visible={awayFromBottom || isDiverged ? "true" : "false"}
				data-new={newContentBelow ? "true" : "false"}
				tabIndex={awayFromBottom || isDiverged ? 0 : -1}
				aria-hidden={!awayFromBottom && !isDiverged}
				aria-label={
					isDiverged
						? "Back to live"
						: isFrozen && isStreaming
							? "Follow live"
							: newContentBelow
								? "Jump to new messages"
								: "Jump to bottom"
				}
				title={
					isDiverged
						? "Back to live (following the current branch again)"
						: isFrozen && isStreaming
							? "Follow live (resume tracking the streaming reply)"
							: newContentBelow
								? "Jump to new messages"
								: "Jump to bottom"
				}
			>
				<ArrowDownIcon size={16} />
				<span className={styles.jumpDot} aria-hidden="true" />
			</button>
		</div>
	);
});

/** Pending placeholder (loading tri-state): no confirmed content yet — a
 * cold open with no cache, before the initial sync lands. Turn-shaped bars,
 * not a spinner: the arriving transcript materializes into the layout it
 * previews instead of popping, and nothing asserts emptiness the wire has
 * not confirmed. */
function ConversationSkeleton() {
	return (
		// `<output>` is the implicit role="status" element (the DictationToolbar
		// convention): the label names the wait for assistive tech without a
		// live region that re-announces.
		<output className={styles.skeleton} aria-label="Loading conversation">
			<div className={styles.skeletonUser} />
			<div className={styles.skeletonLine} />
			<div className={styles.skeletonLine} data-short="true" />
		</output>
	);
}

/** Provisional continuation (loading tri-state): the rendered document is
 * this address's cached last-known state, not yet wire-confirmed. The same
 * pulsing bars as the pending skeleton, continuing the transcript's rhythm
 * after the last message — visibly not finished, asserting no failure —
 * until the initial sync commits and the authoritative transcript replaces
 * the whole picture. */
function ContinuationSkeleton() {
	return (
		<div className={styles.skeletonTail} aria-hidden="true">
			<div className={styles.skeletonLine} />
			<div className={styles.skeletonLine} data-short="true" />
		</div>
	);
}
