// ============================================================================
// Controlled agents — one Activation's runtime presented to the agent-control
// plane.
//
// The control plane owns the tree, the tool semantics, and the capacity, wait,
// and residency policies (`src/host/agent-control/`). It never touches a
// runtime: a spawned or resumed Session answers through `ControlledAgent`, and
// this module is the one adapter that builds it. Both spawn and resume end
// here, so a reloaded child answers exactly like a spawned one: the capability
// pins the runtime, settlements are observed once, and every operation goes
// through the registration's commands rather than through a runtime the caller
// may not own.
//
// Closing is the other half of the same ownership: the adapter releases the
// capability it took and hands the record back to the registry, which owns the
// disposal. The adapter never collects the record itself, so a registry policy
// change cannot leave a second teardown path here.
// ============================================================================

import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { AGENT_MESSAGE_CUSTOM_TYPE, type AgentMessageDetails, type SessionOutcome } from "../../core/index.ts";
import type { AgentTaskAdmission, ControlledAgent, RecordedSettlement } from "../agent-control/index.ts";
import type { ActivationRecord } from "./activation-registry.ts";

/** The tree position a spawn or resume inherits. Narrower than either context:
 * both carry these fields, and nothing else here depends on which call produced
 * them. */
export interface ControlledAgentIdentity {
	readonly parentId: string;
	readonly rootId: string;
	readonly depth: number;
	readonly path: string;
	readonly ancestry: readonly string[];
}

/** What the adapter needs from the Worker: the registry's disposal path for
 * `close`, and the journaled delivery of a task. Everything else arrives through
 * the record. */
export interface ControlledAgentDeps {
	/** Collect the record's Activation. The registry owns both the runtime's
	 * teardown and the address bookkeeping, so this adapter only asks. */
	readonly collect: (record: ActivationRecord) => Promise<void>;
	/** Journal one task and deliver it as pi's trigger-turn input, so an idle
	 * recipient starts working and a crash replays the task as a task rather than
	 * as inert context. The Worker owns the journal, so the adapter asks. */
	readonly startTask: (
		record: ActivationRecord,
		mail: { readonly customType: string; readonly content: string; readonly details: AgentMessageDetails },
	) => Promise<"started" | "steered">;
}

export interface ControlledAgentOptions {
	/** The model the spawn requested, reported to the control plane for display. */
	readonly model?: string;
	/** The entry a full fork copied last: the child's own result cannot be read
	 * past it. */
	readonly boundary?: string;
}

/** The last assistant text of one entry, or `undefined` when the turn produced
 * none: a failed turn persists an empty message. */
function assistantText(message: Extract<SessionEntry, { type: "message" }>["message"]): string | undefined {
	if (message.role !== "assistant") return undefined;
	const text = message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
	return text === "" ? undefined : text;
}

/** The last assistant text a branch produced, stopping at the entry a full fork
 * copied last: inherited parent messages are the parent's answer, not this
 * agent's, and Codex reports the turn's text rather than the transcript's. */
export function lastAssistantTextBefore(
	entries: readonly SessionEntry[],
	boundaryId: string | undefined,
): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry === undefined) continue;
		if (entry.id === boundaryId) return undefined;
		if (entry.type !== "message") continue;
		const text = assistantText(entry.message);
		if (text !== undefined) return text;
	}
	return undefined;
}

/** Whether a turn ended by a stop, a failure, or its own completion, read from
 * the stop reason pi persisted: the same vocabulary ADR 16's recovery uses. */
function outcomeOf(message: Extract<SessionEntry, { type: "message" }>["message"]): SessionOutcome {
	if (message.role !== "assistant") return "completed";
	if (message.stopReason === "aborted") return "aborted";
	return message.stopReason === "error" ? "error" : "completed";
}

/** The last assistant text in a Session's durable branch. Read from the file
 * rather than tracked live: a settled child may have been compacted, and the
 * file is the result the user would see. An unflushed or unreadable file has no
 * result to report. */
export function lastAssistantText(sessionFile: string, boundaryId?: string): string | undefined {
	try {
		return lastAssistantTextBefore(SessionManager.open(sessionFile).getBranch(), boundaryId);
	} catch {
		return undefined;
	}
}

/** The last turn a Session's own file records: the stop reason pi persisted and
 * the text that turn produced. A resumed agent reports this, so a reload says
 * what the Session did instead of claiming it never ran. */
export function lastTurn(sessionFile: string, boundaryId?: string): RecordedSettlement | undefined {
	try {
		const entries = SessionManager.open(sessionFile).getBranch();
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (entry === undefined) continue;
			if (entry.id === boundaryId) return undefined;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const message = assistantText(entry.message);
			return { outcome: outcomeOf(entry.message), ...(message === undefined ? {} : { message }) };
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** Present one Activation's runtime as a controlled agent. `bind` is called
 * after registration, so the capability it takes is the one the record owns. */
export function bindControlledAgent(
	record: ActivationRecord,
	identity: ControlledAgentIdentity,
	deps: ControlledAgentDeps,
	options: ControlledAgentOptions = {},
): ControlledAgent {
	const runtime = record.runtime;
	// What the file says before this runtime ran anything. A tail that needs repair
	// (ADR 16) is an interruption, not a Session that never started: the turn was
	// killed by the process, and no settlement event will ever report it.
	const recordedSettlement: RecordedSettlement | undefined = runtime.activity().recoverable
		? { outcome: "aborted" }
		: lastTurn(runtime.sessionFile, options.boundary);
	const capability = runtime.capability();
	const listeners = new Set<(outcome: SessionOutcome, sequence: number) => void>();
	let lastOutcome: SessionOutcome | undefined;
	let settlementSeq = 0;
	let closed = false;
	// The subscription is installed synchronously, so a settlement that lands
	// before this returns still reaches every listener.
	const unsubscribe = runtime.onSettled((settlement) => {
		if (settlement.boundary !== "execution") return;
		lastOutcome = settlement.outcome;
		settlementSeq += 1;
		for (const listener of [...listeners]) listener(settlement.outcome, settlementSeq);
	});
	return {
		id: record.ref.sessionId,
		ref: record.ref,
		parentId: identity.parentId,
		rootId: identity.rootId,
		depth: identity.depth,
		path: identity.path,
		ancestry: [...identity.ancestry],
		...(options.model === undefined ? {} : { model: options.model }),
		isBusy: () => runtime.activity().phase !== "idle",
		prompt: (message) => runtime.commands().prompt(message),
		// Codex's `TriggerTurn` for agent mail: the same envelope `send_message`
		// queues, but the recipient starts work if it is idle. It lands as an agent
		// message, so the transcript never claims the human wrote it.
		startTask: async (content, details): Promise<AgentTaskAdmission> => {
			const mode = await deps.startTask(record, { customType: AGENT_MESSAGE_CUSTOM_TYPE, content, details });
			return { mode, settlementSeq };
		},
		settlementSequence: () => settlementSeq,
		interrupt: () => runtime.commands().abort(),
		close: async () => {
			if (closed) return;
			closed = true;
			unsubscribe();
			await capability.release();
			await deps.collect(record);
		},
		lastMessage: () => Promise.resolve(lastAssistantText(runtime.sessionFile, options.boundary)),
		...(recordedSettlement === undefined ? {} : { recordedSettlement }),
		onSettled: (listener) => {
			if (lastOutcome !== undefined) {
				listener(lastOutcome, settlementSeq);
				return () => {};
			}
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
