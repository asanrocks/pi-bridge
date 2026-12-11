// ============================================================================
// panelLayer — how many anchored panels are open above the app.
//
// A panel is an overlay, not a modal (see render/Popover.tsx): it draws a
// dismiss backdrop and leaves everything underneath running. One surface has to
// know that it is covered: the hover-peek drawer. Its lifetime is a pointer
// leave, and a panel that appears above it under a stationary pointer produces
// no leave event at all — the browser updates hover on a pointer transition,
// not on a DOM change — so the drawer stays latched open after the panel is
// gone. And while the panel is up the drawer must not hide either: the panel is
// anchored in the drawer's own content, so hiding the drawer unmounts the open
// panel under the user's cursor.
//
// So the drawer outlives the layer: it holds while the count is above zero and
// re-decides from the pointer once the last panel closes. Only the count
// crosses the boundary — a panel has no business knowing what sits under it,
// and the drawer has no business knowing which panel is above it.
//
// It is a context rather than a store slice because it describes the render
// tree's top layer, not app or session state, and the default (no provider)
// must keep a panel renderable where only markup exists (the tests).
// ============================================================================

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

interface PanelLayer {
	open: number;
	/** Count one more open panel; the returned function takes it back. */
	register: () => () => void;
}

const NO_LAYER: PanelLayer = { open: 0, register: () => () => {} };

const PanelLayerContext = createContext<PanelLayer>(NO_LAYER);

export function PanelLayerProvider({ children }: { children: React.ReactNode }) {
	const [open, setOpen] = useState(0);
	const register = useCallback(() => {
		setOpen((n) => n + 1);
		return () => setOpen((n) => n - 1);
	}, []);
	const layer = useMemo(() => ({ open, register }), [open, register]);
	return <PanelLayerContext.Provider value={layer}>{children}</PanelLayerContext.Provider>;
}

/** How many anchored panels are open right now. */
export function usePanelCount(): number {
	return useContext(PanelLayerContext).open;
}

/** Counts the calling component as an open panel for as long as it is mounted. */
export function useRegisterPanel(): void {
	const { register } = useContext(PanelLayerContext);
	useEffect(() => register(), [register]);
}
