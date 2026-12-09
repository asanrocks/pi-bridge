// AgentMailTurnView — a message an ancestor agent sent this Session, rendered
// as a user-like turn in the collaboration hue. It sits at its arrival position
// in the transcript; the human did not write it, so it carries the sender and
// envelope kind instead of the user turn's edit/branch/label surface.

import { memo, useCallback } from "react";
import { type AgentMailTurn, displayAgentPath } from "../../../../src/model/index.ts";
import { formatWhen } from "../../infra/lib/time.ts";
import { useNow } from "../../infra/lib/useNow.ts";
import { useStore } from "../../infra/state/react.ts";
import { AppMarkdown } from "../viewer/AppMarkdown.tsx";
import { agentKindLabel } from "./AgentMessageCard.tsx";
import styles from "./turns.module.css";

export const AgentMailTurnView = memo(function AgentMailTurnView({ turn }: { turn: AgentMailTurn }) {
	const isDimmed = useStore(useCallback((s) => s.draft.kind === "edit" && turn.index >= s.draft.index, [turn.index]));
	const now = useNow();
	return (
		<article
			className={`${styles.userMsg} ${styles.agentMailMsg} ${isDimmed ? styles.msgDimmed : ""}`}
			data-turn-key={turn.entryId}
			data-entry-id={turn.entryId}
			aria-label="Agent message"
		>
			<div className={styles.agentMailHead}>
				<span className={styles.agentMailSender} title={turn.sender}>
					{displayAgentPath(turn.sender)}
				</span>
				<span className={styles.agentMailKind}>{agentKindLabel(turn.mailKind, turn.outcome)}</span>
				<time className={styles.agentMailTime} dateTime={turn.timestamp}>
					{formatWhen(turn.timestamp, now)}
				</time>
			</div>
			<div className={`${styles.userMsgText} ${styles.markdownContent}`}>
				<AppMarkdown text={turn.body} mode="static" />
			</div>
		</article>
	);
});
