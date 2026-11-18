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
import { AGENT_MESSAGE_CUSTOM_TYPE, type SessionOutcome } from "../../core/index.ts";
import type { ControlledAgent } from "../agent-control/index.ts";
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
 * `close`. Everything else arrives through the record. */
export interface ControlledAgentDeps {
	/** Collect the record's Activation. The registry owns both the runtime's
	 * teardown and the address bookkeeping, so this adapter only asks. */
	readonly collect: (record: ActivationRecord) => Promise<void>;
}

export interface ControlledAgentOptions {
	/** The model the spawn requested, reported to the control plane for display. */
	readonly model?: string;
	/** The entry a full fork copied last: the child's own result cannot be read
	 * past it. */
	readonly boundary?: string;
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
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const text = entry.message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n")
			.trim();
		if (text !== "") return text;
	}
	return undefined;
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

/** Present one Activation's runtime as a controlled agent. `bind` is called
 * after registration, so the capability it takes is the one the record owns. */
export function bindControlledAgent(
	record: ActivationRecord,
	identity: ControlledAgentIdentity,
	deps: ControlledAgentDeps,
	options: ControlledAgentOptions = {},
): ControlledAgent {
	const runtime = record.runtime;
	const capability = runtime.capability();
	const listeners = new Set<(outcome: SessionOutcome) => void>();
	let lastOutcome: SessionOutcome | undefined;
	let closed = false;
	// The subscription is installed synchronously, so a settlement that lands
	// before this returns still reaches every listener.
	const unsubscribe = runtime.onSettled((settlement) => {
		if (settlement.boundary !== "execution") return;
		lastOutcome = settlement.outcome;
		for (const listener of [...listeners]) listener(settlement.outcome);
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
		startTask: (content, details) =>
			runtime.commands().startWithContextMessage(AGENT_MESSAGE_CUSTOM_TYPE, content, { display: true, details }),
		interrupt: () => runtime.commands().abort(),
		close: async () => {
			if (closed) return;
			closed = true;
			unsubscribe();
			await capability.release();
			await deps.collect(record);
		},
		lastMessage: () => Promise.resolve(lastAssistantText(runtime.sessionFile, options.boundary)),
		onSettled: (listener) => {
			if (lastOutcome !== undefined) {
				listener(lastOutcome);
				return () => {};
			}
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
