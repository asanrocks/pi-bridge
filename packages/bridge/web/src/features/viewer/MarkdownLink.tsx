// ============================================================================
// MarkdownLink — Streamdown `a` override for the app.
//
// File-path hrefs (LLM markdown links like `./README.md`, `/abs/path.md`,
// `file:///…`) open the in-app FileBrowser via the readFile verb instead of
// navigating to a 404 on the daemon origin. Inside a rendered file, relative
// paths resolve against that file and preserve its snapshot state; heading
// fragments scroll inside the current document or open the target at the
// heading. URL hrefs keep the external-link confirm step (links come from
// model output — a click-through guard against prompt-injected navigation),
// restyled to the app's portal tokens instead of Streamdown's default modal
// chrome.
// ============================================================================

import { memo, useRef, useState } from "react";
import type { ExtraProps } from "streamdown";
import { readFileRpc } from "../../infra/net/index.ts";
import { useStore } from "../../infra/state/react.ts";
import dialogStyles from "../../render/Dialog.module.css";
import { Dialog } from "../../render/Dialog.tsx";
import { classifyHref, resolveMarkdownPaths } from "./links.ts";
import { useMarkdownSource } from "./markdownSource.ts";

/** Mirrors Streamdown's link classes (`wrap-anywhere font-medium text-primary
 * underline`) so overridden links render identically to default ones. The
 * literals stay alive via the @source scan of streamdown/dist in index.css. */
const LINK_CLASSES = "wrap-anywhere font-medium text-primary underline";

export const MarkdownLink = memo(function MarkdownLink({
	href,
	children,
	node: _node,
	...rest
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps) {
	const openFileViewer = useStore((s) => s.openFileViewer);
	const source = useMarkdownSource();
	const [confirmUrl, setConfirmUrl] = useState<string | null>(null);
	const openTicket = useRef(0);
	const target = classifyHref(href ?? "");
	const canJumpWithin = target?.kind === "heading" && source?.onHeading !== undefined;

	if (!target || !href || (target.kind === "heading" && !canJumpWithin)) {
		// Incomplete link (still streaming) or unresolvable href — same
		// styling, no interaction. Matches Streamdown's no-op behavior.
		return (
			<span className={LINK_CLASSES} data-streamdown="link" data-incomplete="true" {...rest}>
				{children}
			</span>
		);
	}

	if (target.kind === "heading") {
		return (
			<button
				type="button"
				className={LINK_CLASSES}
				data-streamdown="link"
				title={`Jump to ${target.heading}`}
				onClick={() => source?.onHeading?.(target.heading)}
			>
				{children}
			</button>
		);
	}

	if (target.kind === "file") {
		const paths = source === null ? [target.path] : resolveMarkdownPaths(source.path, target.path, source.root);
		const path = paths[0] ?? target.path;
		const sameDocument = source !== null && target.heading !== undefined && path === source.path;
		const open = () => {
			if (sameDocument) {
				source.onHeading?.(target.heading ?? "");
				return;
			}
			const ticket = ++openTicket.current;
			const state = source?.state;
			const openAt = (chosen: string) => {
				if (ticket === openTicket.current) openFileViewer(chosen, target.line, state, target.heading);
			};
			if (paths.length <= 1) {
				openAt(path);
				return;
			}
			void (async () => {
				for (const candidate of paths) {
					const file = await readFileRpc(candidate, state);
					if (ticket !== openTicket.current) return;
					if (file !== null && file.kind !== "absent") {
						openAt(candidate);
						return;
					}
				}
				openAt(path);
			})();
		};
		return (
			<button
				type="button"
				className={LINK_CLASSES}
				data-streamdown="link"
				title={target.heading === undefined ? `Open file: ${path}` : `Open file: ${path}#${target.heading}`}
				onClick={open}
			>
				{children}
			</button>
		);
	}

	return (
		<>
			<button
				type="button"
				className={LINK_CLASSES}
				data-streamdown="link"
				title={`Open external link: ${target.url}`}
				onClick={() => setConfirmUrl(target.url)}
			>
				{children}
			</button>
			{confirmUrl !== null && (
				<UrlConfirmDialog
					url={confirmUrl}
					onClose={() => setConfirmUrl(null)}
					onConfirm={() => {
						setConfirmUrl(null);
						window.open(confirmUrl, "_blank", "noreferrer");
					}}
				/>
			)}
		</>
	);
});

// ---------------------------------------------------------------------------
// UrlConfirmDialog — external-link confirmation (app-styled replacement for
// Streamdown's default link-safety modal).
// ---------------------------------------------------------------------------

function UrlConfirmDialog({ url, onClose, onConfirm }: { url: string; onClose: () => void; onConfirm: () => void }) {
	return (
		<Dialog label="Open external link?" onClose={onClose}>
			<div className={dialogStyles.title}>Open external link?</div>
			<div className={dialogStyles.value}>{url}</div>
			<div className={dialogStyles.actions}>
				<button type="button" className={dialogStyles.secondary} onClick={onClose}>
					Cancel
				</button>
				<button type="button" className={dialogStyles.primary} onClick={onConfirm}>
					Open link
				</button>
			</div>
		</Dialog>
	);
}
