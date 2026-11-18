// ============================================================================
// Target-addressed Session commands — the admission rule for work composed
// against one Activation.
//
// A command names the Activation it was composed for: the address, the durable
// session id, the registration, and the activation generation. Only the Worker
// can see whether that identity still holds the address, so the refusal lives
// with the commands it guards: a target from a replaced registration, a
// replaced Activation, or another Session at the same address is refused,
// never retargeted at its successor (host/runtime.md §Worker service boundary).
//
// Two commands place their Session in Inbox because they start a turn — a
// prompt and a recovery. The placement is written before admission and
// restored when admission refuses it, so the queue shows the work the user is
// waiting on and never a move that a refusal undid.
// ============================================================================

import type { SessionListings } from "../listings/index.ts";
import type { RuntimeCommands } from "../session-runtime/index.ts";
import type { ActivationRecord } from "./activation-registry.ts";
import type { SessionTarget, WorkerRegistration, WorkerService } from "./contract.ts";

/** The target-addressed half of `WorkerService`. Picked from the contract so
 * the capability and the wire-facing service cannot drift. */
export type TargetCommandService = Pick<
	WorkerService,
	"prompt" | "abort" | "discardSteer" | "compact" | "renameSession" | "setLabel" | "navigate" | "recoverTurn"
>;

/** What the capability needs from the Worker: the registration it admits
 * against, the registry's address index, and the listing consequences of a
 * submitted turn. */
export interface TargetCommandDeps {
	/** The registration commands are admitted against. */
	readonly registration: WorkerRegistration;
	/** The live record at an address, or undefined. The registry's index is the
	 * only view that can answer whether the Activation a target names is still
	 * the one holding the address. */
	readonly recordAt: (projectId: string, stem: string) => ActivationRecord | undefined;
	/** A turn places its Session in Inbox before admission; a refusal restores
	 * the placement it replaced. */
	readonly admit: SessionListings["admit"];
	/** A durable change (compact, rename) stales the Project's history. */
	readonly note: SessionListings["note"];
}

/** The command capability: the service the Worker spreads, and the target
 * minting observations carry. Both sides of the identity decision are here, so
 * a target's shape and its validation cannot disagree. */
export interface TargetCommands {
	readonly service: TargetCommandService;
	/** One target for one record: the address, the durable identity, the
	 * registration, and the activation generation the record was registered
	 * with. */
	targetOf(record: ActivationRecord): SessionTarget;
}

/** Build the Worker's target-addressed commands. The caller composes
 * `service` into the Worker contract and mints every observation's target with
 * `targetOf`, so both sides of the identity decision stay in this module. */
export function createTargetCommands(deps: TargetCommandDeps): TargetCommands {
	const targetOf = (record: ActivationRecord): SessionTarget => ({
		projectId: record.ref.projectId,
		stem: record.ref.stem,
		sessionId: record.ref.sessionId,
		cwd: record.runtime.cwd,
		worker: deps.registration,
		activation: record.authorization.generation,
	});

	/** Resolve a target to the admission of the Activation it names. A target
	 * from a replaced registration, a replaced Activation, or another Session
	 * at the same address is refused: work composed against an identity that
	 * ended must not reach its successor. */
	const admissionFor = (target: SessionTarget): RuntimeCommands => {
		if (target.worker.incarnation !== deps.registration.incarnation || target.worker.id !== deps.registration.id) {
			throw new Error("stale session target: replaced registration");
		}
		if (target.worker.generation !== deps.registration.generation) {
			throw new Error("stale session target: replaced registration");
		}
		const record = deps.recordAt(target.projectId, target.stem);
		if (!record) throw new Error("session is closed");
		if (record.ref.sessionId !== target.sessionId) throw new Error("stale session target: session changed");
		if (record.authorization.generation !== target.activation) {
			throw new Error("stale session target: replaced activation");
		}
		return record.runtime.commands();
	};

	return {
		targetOf,
		service: {
			prompt: async (target, text, images, model, thinkingLevel) => {
				const admission = admissionFor(target);
				await deps.admit({ projectId: target.projectId, stem: target.stem }, () =>
					admission.prompt(text, images, model, thinkingLevel),
				);
			},
			abort: async (target) => admissionFor(target).abort(),
			discardSteer: async (target) => admissionFor(target).discardSteer(),
			compact: async (target, customInstructions) => {
				const result = await admissionFor(target).compact(customInstructions);
				// The CompactionEntry is an appended entry: the row's message count and
				// last activity move, and the Project's cached history is stale.
				deps.note({ kind: "compacted", address: { projectId: target.projectId, stem: target.stem } });
				return result;
			},
			renameSession: async (target, name) => {
				await admissionFor(target).renameSession(name);
				deps.note({ kind: "renamed", address: { projectId: target.projectId, stem: target.stem } });
			},
			setLabel: async (target, entryId, label) => admissionFor(target).setLabel(entryId, label),
			navigate: async (target, entryId) => admissionFor(target).navigate(entryId),
			recoverTurn: async (target) => {
				const admission = admissionFor(target);
				// Recovery starts a turn on both of its paths, so it places the
				// Session in Inbox like any other submitted work — and a refusal
				// restores the placement it replaced.
				return deps.admit({ projectId: target.projectId, stem: target.stem }, () => admission.recoverTurn());
			},
		},
	};
}
