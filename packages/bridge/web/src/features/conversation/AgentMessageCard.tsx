// AgentMessageCard — one message received from a sub-agent, rendered as a
// folded tool-like row at its arrival position in the action list. The header
// names the sender and the envelope kind (or settlement), and the body — the
// payload, never the envelope's transport header — stays closed until asked for.
// It is never nested into the spawn card that created the sender.

import { memo, useState } from "react";
import type { AgentMessageKind } from "../../../../src/core/agent-contract.ts";
import { displayAgentPath } from "../../../../src/model/index.ts";
import { CaretIcon } from "../../render/icons.tsx";
import { Markdown } from "../../render/markdown.tsx";
import actionStyles from "./actions.module.css";
import styles from "./turns.module.css";

const KIND_LABEL: Record<AgentMessageKind, string> = {
	message: "Message",
	new_task: "New task",
	final_answer: "Final answer",
};

/** The row's label: the envelope kind, or the settlement a final answer
 * reported. One function so every sub-agent mail row names the same envelope
 * alike. */
export function agentKindLabel(kind: AgentMessageKind | undefined, outcome?: "completed" | "errored"): string {
	if (kind === undefined) return "Agent message";
	if (kind === "final_answer" && outcome === "errored") return "Errored";
	return KIND_LABEL[kind];
}

/** The child's short path and a label naming what arrived: an envelope kind
 * (`Message`, `New task`, `Final answer`) or a settlement (`Errored`). */
export const AgentMessageCard = memo(function AgentMessageCard({
	sender,
	label,
	body,
	isDimmed = false,
}: {
	/** The child's canonical path; the row shortens it. */
	sender: string;
	label: string;
	/** The envelope's payload. */
	body: string;
	isDimmed?: boolean;
}) {
	const [expanded, setExpanded] = useState(false);
	const headerLine = [displayAgentPath(sender), label].filter((part) => part !== "").join(" · ");
	return (
		<div className={`${actionStyles.action} ${isDimmed ? styles.msgDimmed : ""}`} data-kind="agent">
			<div className={actionStyles.actionHead} data-sticky-head>
				<button
					type="button"
					className={actionStyles.actionCollapsed}
					onClick={() => setExpanded((value) => !value)}
					aria-expanded={expanded}
					aria-label={`${expanded ? "Collapse" : "Expand"} agent message`}
				>
					<span className={actionStyles.collapseTri}>
						<CaretIcon size={12} direction={expanded ? "down" : "right"} />
					</span>
					{/* The short path is what the reader names; the canonical address
					    stays one hover away for anyone who needs to address it. */}
					<span className={actionStyles.actionSummary} title={sender}>
						{headerLine}
					</span>
				</button>
			</div>
			{expanded && body !== "" && (
				<div className={actionStyles.detailsCard}>
					<div className={actionStyles.actionDetailsWrap}>
						<div className={actionStyles.actionDetails}>
							<div className={`${actionStyles.cardBody} ${styles.markdownContent}`}>
								<Markdown text={body} mode="static" />
							</div>
						</div>
					</div>
				</div>
			)}
		</div>
	);
});
