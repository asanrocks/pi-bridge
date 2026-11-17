// ============================================================================
// The step — one message applied, and the dispatch that sends it to the family
// that owns the decision.
//
// Three halves make the machine, and this file is only the seam between them:
// `selection.ts` decides which view is shown, `observations.ts` decides what an
// admitted frame may still install, and `effects.ts` does the awaiting. The
// dispatch is a switch, not a table, so a message kind can never reach a handler
// written for another kind: each arm narrows the union, and the `never` arm
// makes a new kind a compile error until it has a home.
//
// `StepRuntime` is what a step may reach outside the state it is handed: the
// injected world, the instance's publication record, its cache base, whether it
// has closed, and the consequence an accepted sync carries. Nothing here decides when to publish,
// pull, or persist — those are instance mechanisms beside the machine, invoked
// through this narrow surface.
// ============================================================================

import type { Document, PatchOp } from "../../../../src/core/document/contract.ts";
import type { SessionRef } from "../../../../src/core/protocol/contract.ts";
import type { ReactorEffect, ReactorStepContext } from "../../../../src/core/reactor.ts";
import type { SessionDeps, SessionSelection } from "./contract.ts";
import type { ControllerMessage } from "./messages.ts";
import { onClosed, onLocalSeed, onProjectsRemoved, onSync } from "./observations.ts";
import {
	onCreate,
	onCreateSettled,
	onLatest,
	onLatestResolved,
	onLauncher,
	onLauncherSettled,
	onOpen,
	onOpenSettled,
	onPrepared,
	onProject,
	onProjectSettled,
} from "./selection.ts";
import type { ControllerState } from "./state.ts";

/** What one instance's step may reach: the injected world, the record of what its
 * own publications installed, the instance's cache base, and whether the
 * instance has closed. */
export interface StepRuntime {
	readonly deps: SessionDeps;
	/** What this instance's publications installed as selection: its own write,
	 * so its own record — not a read back through the port. */
	publishedSelection(): SessionSelection;
	/** Install the pre-promotion document as the cache write base. */
	adoptCacheBase(sessionId: string, doc: Document): void;
	/** A closed instance admits no new externally visible work. */
	isClosed(): boolean;
	/** A sync frame the step accepted: persist its consequence. An ignored
	 * frame never reaches this call, so a superseded or mismatched initial
	 * sync cannot rewrite the cache or advance its base. */
	onSyncCommitted(ref: SessionRef, ops: PatchOp[] | null): void;
}

/** What a step may read about the message it is applying. Only its epoch: an
 * intent message takes the slot under that id, and its completion carries it
 * back. A step never re-enters the mailbox — a completion is an effect's return
 * value, not a reentrant send. */
export interface StepContext {
	readonly epoch: number;
}

/** One applied message: the next state, and the effects it admits. */
export interface StepOutcome {
	state: ControllerState;
	effects?: ReactorEffect<ControllerMessage>[];
}

/** Apply one message. Total over the message union by construction: every kind
 * has an arm, and the `never` arm below fails to compile when a new kind is
 * added without one. */
export function applyMessage(
	state: ControllerState,
	message: ControllerMessage,
	context: ReactorStepContext<ControllerMessage>,
	runtime: StepRuntime,
): StepOutcome {
	switch (message.kind) {
		case "open":
		case "boot":
			return onOpen(state, message, context, runtime);
		case "prepared":
			return onPrepared(state, message, runtime);
		case "latest":
		case "bootLatest":
			return onLatest(state, message, context, runtime);
		case "latestResolved":
			return onLatestResolved(state, message, context, runtime);
		case "project":
			return onProject(state, message, context, runtime);
		case "launcher":
			return onLauncher(state, message, context, runtime);
		case "openSettled":
			return onOpenSettled(state, message, runtime);
		case "projectSettled":
			return onProjectSettled(state, message, runtime);
		case "launcherSettled":
			return onLauncherSettled(state, message, runtime);
		case "create":
			return onCreate(state, message, context, runtime);
		case "createSettled":
			return onCreateSettled(state, message, runtime);
		case "sync":
			return onSync(state, message, runtime);
		case "closed":
			return onClosed(state, message, runtime);
		case "projectsRemoved":
			return onProjectsRemoved(state, message, runtime);
		case "localSeed":
			return onLocalSeed(state, message, runtime);
		default:
			// Every kind is handled above. A new message kind reaches here as a
			// non-`never` value and fails the assignment.
			return unreachable(message);
	}
}

/** Only a total dispatch calls this: the argument is `never` once every kind has
 * an arm. */
function unreachable(message: never): StepOutcome {
	return message;
}
