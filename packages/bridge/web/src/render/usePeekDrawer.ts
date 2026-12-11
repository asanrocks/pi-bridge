// ============================================================================
// usePeekDrawer — the hover-peek drawer (desktop, hidden mode): the pane's
// content overlaid beside the TopBar toggle button while the pointer is over
// the button or the drawer. Shown immediately; hidden on a grace delay — the
// delay exists because the drawer mounts directly over the toggle button, so
// the button's mouseleave fires while the pointer hasn't moved at all, and
// the ordering of that leave vs the drawer's mouseenter is not something we
// can rely on. So the hide never trusts events alone: when the timer fires it
// asks the browser where the pointer is and keeps the drawer if it's still
// over it. Any mode change cancels it outright.
//
// "Where the pointer is" is a hit test under its last known position, not
// `:hover`, because hover is browser state refreshed only by a pointer
// transition: a panel that appears above the drawer under a stationary pointer
// leaves the drawer latched as hovered and fires no leave at all. That is the
// other half of why the drawer outlives the panel layer (see panelLayer.ts):
// while a panel is open above it the drawer holds, and when the last one closes
// it decides once from the pointer, which by then sits over whatever is in the
// panel's place.
// ============================================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { usePanelCount } from "./panelLayer.tsx";
import type { PaneMode } from "./usePaneMode.ts";

/** Grace delay before an un-hovered peek drawer hides, so the pointer can
 *  cross the toggle button → drawer gap without a flicker. */
const PEEK_CLOSE_MS = 200;

export function usePeekDrawer(
	mode: PaneMode,
	/** Raw hover signal from the pane's TopBar toggle button (the App just
	 *  forwards it): true while the pointer is over the button. */
	hoverSignal: boolean,
): {
	peekOpen: boolean;
	/** Show immediately; hide on the grace delay (with the pointer re-check). */
	showPeek: (show: boolean) => void;
	/** Hide immediately (selection, mode change) — no grace delay. */
	hideNow: () => void;
	/** Ref for the drawer element; the delayed hide hit-tests it. */
	peekDrawerRef: React.RefObject<HTMLElement | null>;
} {
	const panelsOpen = usePanelCount();
	const [peekOpen, setPeekOpen] = useState(false);
	const peekDrawerRef = useRef<HTMLElement | null>(null);
	const peekTimerRef = useRef<number | undefined>(undefined);
	// Mirrors of the two states the timers and callbacks read: a scheduled hide
	// fires long after the render that scheduled it.
	const openRef = useRef(false);
	const panelsRef = useRef(0);
	const heldByPanelRef = useRef(false);
	// The pointer's last known position. The hit test is the only truthful
	// answer once a panel has been above the drawer: the browser's own `:hover`
	// state can still name the drawer while the pointer sits over whatever
	// replaced the panel.
	const atRef = useRef<{ x: number; y: number } | null>(null);

	const setOpen = useCallback((open: boolean) => {
		if (openRef.current === open) return;
		openRef.current = open;
		setPeekOpen(open);
	}, []);

	const cancelTimer = useCallback(() => {
		if (peekTimerRef.current !== undefined) {
			window.clearTimeout(peekTimerRef.current);
			peekTimerRef.current = undefined;
		}
	}, []);

	/** Is the pointer over the drawer *now*, by hit test? */
	const pointerOverDrawer = useCallback(() => {
		const drawer = peekDrawerRef.current;
		if (drawer === null) return false;
		const at = atRef.current;
		// No point means no pointer was ever seen (a peek opened without one):
		// the browser's own answer is all there is.
		if (at === null) return drawer.matches(":hover");
		const hit = document.elementFromPoint(at.x, at.y);
		return hit !== null && drawer.contains(hit);
	}, []);

	/** One hide decision: a panel above owns the pointer until it closes, and
	 *  otherwise the pointer decides. */
	const mayHide = useCallback(() => panelsRef.current === 0 && !pointerOverDrawer(), [pointerOverDrawer]);

	const hideNow = useCallback(() => {
		cancelTimer();
		setOpen(false);
	}, [cancelTimer, setOpen]);

	const showPeek = useCallback(
		(show: boolean) => {
			cancelTimer();
			if (show) {
				setOpen(true);
				return;
			}
			// While a panel is open above the drawer, its close decides: the
			// pointer is over that panel, which is nowhere near the drawer, and
			// hiding here would unmount the open panel with the drawer.
			if (panelsRef.current > 0) return;
			peekTimerRef.current = window.setTimeout(() => {
				peekTimerRef.current = undefined;
				if (mayHide()) setOpen(false);
			}, PEEK_CLOSE_MS);
		},
		[cancelTimer, mayHide, setOpen],
	);

	// The panel layer changed: hold while anything is open above the drawer and,
	// the moment the last one closes, decide once — the pointer is where the user
	// left it, and it is not necessarily over the drawer.
	useEffect(() => {
		panelsRef.current = panelsOpen;
		if (panelsOpen > 0) {
			heldByPanelRef.current = true;
			cancelTimer();
			return;
		}
		if (!heldByPanelRef.current) return;
		heldByPanelRef.current = false;
		if (openRef.current && mayHide()) hideNow();
	}, [panelsOpen, cancelTimer, hideNow, mayHide]);

	// Track the pointer while the drawer is up, so the hit test has a position to
	// ask about. Two listeners, passive: two numbers per move, and the down that
	// opens a panel — which is the one the re-check after that panel closes needs.
	useEffect(() => {
		if (!peekOpen) return;
		const track = (e: PointerEvent) => {
			atRef.current = { x: e.clientX, y: e.clientY };
		};
		window.addEventListener("pointermove", track, { passive: true });
		window.addEventListener("pointerdown", track, { passive: true });
		return () => {
			window.removeEventListener("pointermove", track);
			window.removeEventListener("pointerdown", track);
		};
	}, [peekOpen]);

	useEffect(() => {
		showPeek(hoverSignal);
	}, [hoverSignal, showPeek]);

	// The peek exists only in hidden mode; any mode change cancels it outright.
	useEffect(() => {
		if (mode !== "hidden") hideNow();
	}, [mode, hideNow]);

	useEffect(() => cancelTimer, [cancelTimer]);

	return { peekOpen, showPeek, hideNow, peekDrawerRef };
}
