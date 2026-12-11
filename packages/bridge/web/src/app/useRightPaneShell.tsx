// ============================================================================
// useRightPaneShell — the right edge's dock and its two views: the
// conversation's branch graph and the repository's commit history.
//
// One PaneShell and one width preference (`--history-w`, the storage key the
// History pane has always used), because the right edge holds one pane at a
// time. The shell owns the tri-mode state (usePaneMode) so it survives the
// mounted view changing. The TopBar clock toggles the conversation view; the
// file menu's Repository history row shows the repository view without
// closing a pane that is already open. The repository view has no TopBar
// toggle or hover-peek trigger of its own.
// ============================================================================

import { useCallback, useRef, useState } from "react";
import { GitPane } from "../features/git/GitPane.tsx";
import { HistoryPane } from "../features/history/HistoryPane.tsx";
import { useMediaQuery } from "../infra/lib/useMediaQuery.ts";
import { usePaneMode } from "../render/usePaneMode.ts";

const RIGHT_BREAKPOINT = "(min-width: 768px)";

export type RightPaneView = "conversation" | "repository";

export function useRightPaneShell() {
	const isWide = useMediaQuery(RIGHT_BREAKPOINT);
	const [view, setView] = useState<RightPaneView>("conversation");
	const [conversationHover, setConversationHover] = useState(false);
	// usePaneMode populates the imperative handle; the view-specific toggles
	// below are the keyboard ring's and the TopBar's entry points.
	const toggleRef = useRef<() => void>(() => {});
	const { mode, setMode } = usePaneMode({
		isWide,
		persistenceKey: "pi-bridge:history-open",
		toggleRef,
	});

	const toggleView = useCallback(
		(next: RightPaneView) => {
			if (mode === "hidden") {
				setView(next);
				setMode(isWide ? "rail" : "fullscreen");
				return;
			}
			if (view !== next) {
				setView(next);
				return;
			}
			// Same view: mirror usePaneMode's toggle (desktop backs a fullscreen
			// overlay off to its rail, otherwise hidden; mobile has no rail).
			setMode((m) => (isWide ? (m === "rail" ? "hidden" : "rail") : "hidden"));
		},
		[mode, view, isWide, setMode],
	);

	// Hovering the clock peeks the conversation view; only a hidden pane changes
	// view, so a hover can never swap the body of an already-open rail.
	const hoverConversation = useCallback(
		(inside: boolean) => {
			if (inside && mode === "hidden") setView("conversation");
			setConversationHover(inside);
		},
		[mode],
	);

	const pane =
		view === "conversation" ? (
			<HistoryPane isWide={isWide} mode={mode} setMode={setMode} historyHover={conversationHover} />
		) : (
			<GitPane isWide={isWide} mode={mode} setMode={setMode} />
		);

	const toggleConversation = useCallback(() => toggleView("conversation"), [toggleView]);
	const toggleRepository = useCallback(() => toggleView("repository"), [toggleView]);
	// A menu command, not a toggle: pick the view and open the pane if hidden.
	// Picking it while the repository view is already open leaves it open, which
	// is what a menu row that names a destination must do.
	const showRepository = useCallback(() => {
		setView("repository");
		setMode((m) => (m === "hidden" ? (isWide ? "rail" : "fullscreen") : m));
	}, [isWide, setMode]);

	return {
		pane,
		mode,
		view,
		toggleConversation,
		toggleRepository,
		showRepository,
		setConversationHover: hoverConversation,
	};
}
