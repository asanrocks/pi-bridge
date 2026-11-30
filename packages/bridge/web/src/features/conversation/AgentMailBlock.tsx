// AgentMailBlock — one inter-agent message as an attributed block.
//
// Authorship is carried by shape and label, not by colour: a rail in the
// collaboration hue, the sender's short path, and the envelope kind. It
// deliberately does not borrow the user turn's full-bleed tinted row, because
// that geometry is the strongest "the human wrote this" convention in a chat
// transcript (web/design.md, conversation). The body is the envelope's payload
// only — the transport header is protocol text the model reads, never the
// reader — rendered as prose and clamped, because a `FINAL_ANSWER` carries the
// sender's whole turn.

import { memo, useEffect, useRef, useState } from "react";
import { displayAgentPath } from "../../../../src/model/index.ts";
import { Markdown } from "../../render/markdown.tsx";
import actionStyles from "./actions.module.css";
import turnsStyles from "./turns.module.css";

/** The canonical path loses its ancestry in the short form; a path two or more
 * levels below the root keeps it visible instead of hiding it in a tooltip. */
function droppedAncestry(sender: string): boolean {
	return sender.split("/").filter((segment) => segment !== "").length > 2;
}

/** Whether the clamp hides content: the content box's own height against the
 * clipped viewport's. Measured rather than inferred from the text, so a short
 * message gets no control and one that wraps past the clamp does. The observer
 * watches the content box, whose height follows the rendered Markdown; the
 * viewport's is fixed by the clamp. */
function useClampedOverflow(expanded: boolean) {
	const viewportRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const [clipped, setClipped] = useState(false);
	useEffect(() => {
		const viewport = viewportRef.current;
		const content = contentRef.current;
		if (!viewport || !content || expanded) {
			setClipped(false);
			return;
		}
		const check = () => setClipped(content.scrollHeight > viewport.clientHeight + 1);
		check();
		const observer = new ResizeObserver(check);
		observer.observe(content);
		return () => observer.disconnect();
	}, [expanded]);
	return { viewportRef, contentRef, clipped };
}

export const AgentMailBlock = memo(function AgentMailBlock({
	sender,
	label,
	body,
	isDimmed = false,
}: {
	/** The sender's canonical path; the block shortens it for display. */
	sender: string;
	label: string;
	/** The envelope's payload. */
	body: string;
	isDimmed?: boolean;
}) {
	const [expanded, setExpanded] = useState(false);
	const { viewportRef, contentRef, clipped } = useClampedOverflow(expanded);
	const short = displayAgentPath(sender);
	return (
		<div className={`${actionStyles.mailBlock} ${isDimmed ? turnsStyles.msgDimmed : ""}`} data-kind="agent">
			<div className={actionStyles.mailHead}>
				<span className={actionStyles.mailSender} title={sender}>
					{short}
				</span>
				<span className={actionStyles.mailKind}>{label}</span>
			</div>
			{body !== "" && (
				<div ref={viewportRef} className={`${actionStyles.mailBody} ${expanded ? "" : actionStyles.mailClamped}`}>
					<div ref={contentRef} className={turnsStyles.markdownContent}>
						<Markdown text={body} mode="static" />
					</div>
				</div>
			)}
			{(clipped || expanded) && (
				<button type="button" className={actionStyles.mailToggle} onClick={() => setExpanded(!expanded)}>
					{expanded ? "Show less" : "Show more"}
				</button>
			)}
			{droppedAncestry(sender) && (
				<div className={actionStyles.mailMeta} title={sender}>
					{sender}
				</div>
			)}
		</div>
	);
});
