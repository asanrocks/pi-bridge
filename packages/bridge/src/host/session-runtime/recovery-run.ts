// ============================================================================
// Recovery run — the one run pi does not report, and how a run ended.
//
// ADR 16: a silent recovery continuation (`agent.continue()`) runs outside pi's
// `_runAgentPrompt` wrapper, so AgentSession reports no streaming flag, fires no
// `agent_settled`, and `session.abort()`'s idle-wait does not cover it. This
// owner tracks that run, carries the outcome of the reported runs alongside it,
// and is what abort and disposal await before treating the Session as settled.
//
// Everything it needs enters as a closure, so the ADR 16 interlock — a stop
// flag, a run that outlives its caller, an outcome reported by the wrong
// event — is exercised without a pi runtime.
// ============================================================================

import type { AgentSession, AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Document, Patch, PatchOp, RecoverableTurnKind, SessionOutcome } from "../../core/index.ts";
import { computeRecoverableTurn, statusOp } from "../../core/index.ts";
import { buildInterruptedToolsRelay } from "../../core/recovery.ts";
import type { Settlement } from "./contract.ts";

/** The message a `turn_end` carries. */
export type TurnMessage = Extract<AgentSessionEvent, { type: "turn_end" }>["message"];

/** pi's stop reason as the outcome vocabulary: an aborted or failed assistant
 * message ends the run that way; anything else finished it. */
function outcomeOf(message: TurnMessage): SessionOutcome {
	if (message.role !== "assistant") return "completed";
	if (message.stopReason === "aborted") return "aborted";
	return message.stopReason === "error" ? "error" : "completed";
}

/** The repair per recovery kind (ADR 16): whether recovery branches past
 * the dead entry (the navigate machinery), and how the run restarts —
 * silently (no transcript addition) or with a visible relay prompt. */
const RECOVERY_REPAIRS: Record<RecoverableTurnKind, { branch: boolean; restart: "continue" | "prompt" }> = {
	failedTurn: { branch: true, restart: "continue" },
	unfinishedTurn: { branch: false, restart: "continue" },
	interruptedTools: { branch: true, restart: "prompt" },
};

export interface RecoveryRunDeps {
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	/** The canonical Document at the moment of the decision. */
	readonly document: () => Document;
	/** The Manager's refresh boundary (recovery-gate aware). */
	readonly refresh: (options: { settle?: boolean }) => Patch | null;
	/** Install and publish status operations. */
	readonly publish: (ops: readonly PatchOp[]) => void;
	/** Relay a settlement the Manager derived. */
	readonly notifySettled: (settlement: Settlement) => void;
	/** Admit the interrupted-tools relay and resolve at preflight, so the recovery
	 * command reports acceptance rather than waiting for the repaired turn. */
	readonly admit: (text: string) => Promise<void>;
}

export interface TurnRecovery {
	/** Record how a reported turn ended (`turn_end` carries the stop reason). */
	noteTurnOutcome(message: TurnMessage): void;
	/** The outcome of the run that just settled, resetting to completed. */
	takeOutcome(aborted: boolean): SessionOutcome;
	/** True while a recovery continuation owns the Session. */
	isRunning(): boolean;
	/** This Manager owns the stop: the continuation's end is reported here. */
	beginStop(): void;
	endStop(): void;
	/** Await the in-flight continuation, if any. Never rejects. */
	settle(): Promise<void>;
	/** The ADR 16 recovery verb: repair the broken tail turn and report which
	 * action ran. Refuses while a turn is in flight or the tail is not
	 * recoverable. The relay path reports admission, not completion: the turn it
	 * starts is a normal turn whose blocking tool calls must not hold the command
	 * open, which is exactly what a crashed coordinator's tail repeats. */
	recover(): Promise<"retry" | "continue">;
}

export function createTurnRecovery(deps: RecoveryRunDeps): TurnRecovery {
	const { session, sessionManager } = deps;
	// ADR 16: an in-flight recovery continuation (agent.continue(), which runs
	// outside pi's _runAgentPrompt wrapper). AgentSession.isStreaming stays
	// false while it runs, so session.abort()'s idle-wait does not cover it.
	let run: Promise<void> | null = null;
	/** The outcome of the run in progress, from the last turn's stop reason:
	 * `agent_settled` repeats only the abort flag, not how the run ended. */
	let outcome: SessionOutcome = "completed";
	/** True while this Manager owns the stop (a Stop verb or a disposal): the
	 * recovery continuation's end is reported here rather than by pi, so it has
	 * to know a stop caused it. */
	let stopping = false;

	const busy = (): boolean => {
		const status = deps.document().status;
		return status.isStreaming || status.isCompacting;
	};

	return {
		noteTurnOutcome(message) {
			outcome = outcomeOf(message);
		},

		takeOutcome(aborted) {
			const settled = aborted ? "aborted" : outcome;
			outcome = "completed";
			return settled;
		},

		isRunning: () => run !== null,

		beginStop() {
			stopping = true;
		},

		endStop() {
			stopping = false;
		},

		async settle() {
			if (run) await run.catch(() => {});
		},

		async recover(): Promise<"retry" | "continue"> {
			// Same mutation lock as navigate: recovery branches (swapping the LLM
			// context) and then starts a run.
			if (busy()) {
				throw new Error("Cannot recover while a turn is in flight");
			}
			const info = computeRecoverableTurn(deps.document());
			if (!info) {
				throw new Error("No failed or interrupted turn to recover");
			}
			const repair = RECOVERY_REPAIRS[info.kind];
			// The relay must be built from the pre-branch leaf path: the dangling
			// assistant and its completed results leave the path when recovery
			// branches past them, and the relay carries bounded copies of exactly
			// those. ("Continue." is the interruptedTools fallback for the
			// killed-mid-run shape, whose results stay on the path.)
			const relay = repair.restart === "prompt" ? buildInterruptedToolsRelay(deps.document(), info) : "Continue.";

			// Branch past the dead entry — the navigate verb's exact machinery —
			// except unfinishedTurn, whose tail is already a valid continuation
			// boundary (fully-answered tool results, no final assistant), so the
			// run is simply continued from where it stopped.
			if (repair.branch) {
				const target = deps.document().entries[info.entryId];
				if (!target || target.parentId === null) {
					throw new Error("Recovery target has no parent to branch to");
				}
				sessionManager.branch(target.parentId);
				// Intentional coupling to pi internals (same as navigate): the
				// abandoned tail must leave agent.state.messages before the
				// continued run sends its context to the LLM.
				session.agent.state.messages = sessionManager.buildSessionContext().messages;
				// Same boundary as navigate: the projection re-reads pi's leaf and
				// re-derives what the new selection describes.
				deps.refresh({ settle: true });
			}
			// interruptedTools: a visible relay through AgentSession's normal
			// machinery (retry, overflow recovery, steering, settle events). It
			// preserves completed results and marks calls with unknown outcomes;
			// records are bounded and treated as untrusted data. Admission is the
			// command's boundary, as it is for the prompt verb: a relay whose model
			// re-issues a blocking `wait_agent` would otherwise leave the recovered
			// Session looking dead until that wait's deadline.
			if (repair.restart === "prompt") {
				await deps.admit(relay);
				return "continue";
			}

			// failedTurn/unfinishedTurn: the silent re-request. agent.continue()
			// runs outside pi's _runAgentPrompt wrapper (its only public
			// continuation entry), so this run gets no auto-retry/overflow
			// handling and fires no agent_settled — the event the Document's
			// isStreaming reset and the settle refresh key on. The run is
			// tracked (abort/dispose await it), and the finally compensates on
			// every exit path (success, error, abort); the missing retry loop is
			// an accepted limitation (ADR 16).
			const continuation = session.agent.continue();
			run = continuation;
			let failed = false;
			try {
				await continuation;
			} catch (err) {
				failed = true;
				throw err;
			} finally {
				run = null;
				if (deps.document().status.isStreaming) {
					deps.publish([statusOp("isStreaming", false)]);
				}
				// The continuation's own compensated end drops the live forms pi never
				// settled, now that the recovery gate no longer holds them.
				deps.refresh({ settle: true });
				// The recovery run's own end is the execution boundary: its
				// continuation runs outside pi's turn loop (ADR 16), which is also
				// why its outcome comes from this scope rather than a stop reason.
				deps.notifySettled({
					boundary: "execution",
					outcome: stopping ? "aborted" : failed ? "error" : "completed",
				});
			}
			return "retry";
		},
	};
}
