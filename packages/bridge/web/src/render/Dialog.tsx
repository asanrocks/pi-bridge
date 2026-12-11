// ============================================================================
// Dialog — the app's small centered portal surface (blocking overlay +
// panel). Escape and the backdrop close it; one host owns the overlay,
// elevation, and dismissal so dialogs do not restyle them apiece.
//
// Escape is handled in the bubble phase, matching the external-link confirm
// that used to own this markup. The backdrop dismisses on the gesture's start
// and stays out of the tab ring, for the reasons render/Popover.tsx gives: a
// click never arrives for a pinch or a drag, and a full-viewport button in the
// tab order is a stop that is not a control.
// ============================================================================

import { type ReactNode, useEffect } from "react";
import { createPortal } from "react-dom";
import styles from "./Dialog.module.css";

export function Dialog({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);

	const chrome = (
		<>
			<button
				type="button"
				tabIndex={-1}
				aria-label="Close dialog"
				className={styles.overlay}
				onPointerDown={onClose}
				onClick={onClose}
			/>
			<div role="dialog" aria-modal="true" aria-label={label} className={styles.panel}>
				{children}
			</div>
		</>
	);
	// The document is the boundary: a dialog opened from a docked pane must not
	// inherit that pane's stacking context, or the fixed TopBar and the resize
	// handle (siblings of the pane) paint above its overlay. The markup tests
	// render this tree with the server renderer, which has no portals.
	if (typeof document === "undefined") return chrome;
	return createPortal(chrome, document.body);
}
