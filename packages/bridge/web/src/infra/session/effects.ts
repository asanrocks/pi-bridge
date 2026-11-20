// ============================================================================
// Effects — the asynchronous work one intent admits, as values.
//
// An effect observes and returns a completion message; it never writes the
// view, the candidate, the route, the address, or the cache base. The step that
// receives the completion decides the outcome and settles the caller, so a
// caller's await resumes only after the decision it awaited was applied.
//
// That is why a failure here is a value: an effect that throws would settle one
// sender and leave the state machine's decision unapplied. The two catches that
// remain turn a transport exception into the same `failed` result the RPC's own
// refusal produces.
// ============================================================================

import type { Failure, PrefixCursor } from "../../../../src/core/protocol/contract.ts";
import type { ReactorEffect } from "../../../../src/core/reactor.ts";
import type { CachedPrefix, SessionDeps, SessionResult, SessionView, SessionWire } from "./contract.ts";
import type { ControllerMessage, Reply } from "./messages.ts";
import { NOT_CONNECTED } from "./messages.ts";

/** An effect that threw: the request failed on this half, not at the host, so
 * the kind says `internal` and the words are whatever the throw carried. */
function internalFailure(error: unknown, fallback: string): Failure {
	return { kind: "internal", message: error instanceof Error && error.message !== "" ? error.message : fallback };
}

/**
 * The cache-prepare effect for an opening transition: read the target's
 * cached prefix (records + status hint). Value-only — the seeding that uses
 * this data happens in the `prepared` step, where the intent is known.
 */
export function prepareEffect(
	view: SessionView & { kind: "session" },
	sessionIdHint: string | undefined,
	intent: number,
	reply: Reply | undefined,
	deps: SessionDeps,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			try {
				const sessionId = sessionIdHint ?? deps.lookupSessionId(view.projectId, view.stem);
				let seed: CachedPrefix | null = null;
				if (sessionId) {
					try {
						const { records, hint } = await (await deps.entryCache()).loadSession(sessionId);
						seed = { sessionId, records, hint };
					} catch {
						seed = null; // cache read failure: plain open, full replace
					}
				}
				return { kind: "prepared", intent, view, reply, seed };
			} catch (error) {
				// Effect bug: fail the transition — the step rolls back (or lands
				// on the Project home) and settles the caller there.
				return {
					kind: "openSettled",
					intent,
					result: { kind: "failed", failure: internalFailure(error, "navigation failed") },
				};
			}
		},
	};
}

/** The open RPC effect. Value-only: sends the RPC and returns its outcome.
 * The commit, the rollback, the fallback, and the caller's settlement are all
 * the step's — a caller therefore never reads published state before the
 * decision it awaited has been applied. The reply's attachment generation
 * travels with the outcome, so the step confirms the commit the frame made
 * instead of assuming the frame arrived. */
export function openRpcEffect(
	wire: SessionWire,
	view: SessionView & { kind: "session" },
	cursor: PrefixCursor | undefined,
	intent: number,
	reply: Reply | undefined,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			try {
				const rpc = await wire.openSession(view.projectId, view.stem, cursor);
				if (rpc?.ok) {
					return {
						kind: "openSettled",
						intent,
						result: { kind: "settled" },
						generation: rpc.generation,
						reply,
					};
				}
				return {
					kind: "openSettled",
					intent,
					result: {
						kind: "failed",
						failure: rpc?.failure ?? { kind: "unavailable", message: "open session failed" },
					},
					reply,
				};
			} catch (error) {
				return {
					kind: "openSettled",
					intent,
					result: { kind: "failed", failure: internalFailure(error, "open session failed") },
					reply,
				};
			}
		},
	};
}

/** The creation RPC effect (the newSession verb). Value-only: sends the
 * RPC carrying the creation's operation id and returns its outcome — the
 * server stamps the same id onto the transition's initial-sync frame, so a
 * selection owner can attribute the frame that installs the address. The
 * reply's own attachment generation is not carried: a creation selects no
 * view, so the step has nothing to confirm it against. */
export function createRpcEffect(
	wire: SessionWire,
	message: ControllerMessage & { kind: "create" },
): ReactorEffect<ControllerMessage> {
	const { projectId, text, operationId, images, model, thinkingLevel, reply } = message;
	return {
		run: async () => {
			try {
				const rpc = await wire.newSession(projectId, text, { operationId, images, model, thinkingLevel });
				if (rpc?.ok) return { kind: "createSettled", operationId, result: { kind: "settled" }, reply };
				return {
					kind: "createSettled",
					operationId,
					result: {
						kind: "failed",
						failure: rpc?.failure ?? { kind: "unavailable", message: "new session failed" },
					},
					reply,
				};
			} catch (error) {
				return {
					kind: "createSettled",
					operationId,
					result: { kind: "failed", failure: internalFailure(error, "new session failed") },
					reply,
				};
			}
		},
	};
}

/** Resolve the `@latest` alias target (web/architecture.md §Session selection)
 * inside its scope: the most recently active live Session in scope, else the
 * most recent durable Session there. Value-only: the resolution returns as a
 * completion carrying the alias intent's id, so a lookup that lands after a
 * newer intent is ignored by one comparison — it cannot re-enter as a fresh
 * intent. */
export function latestEffect(
	boot: boolean,
	aliasProjectId: string | null,
	intent: number,
	reply: Reply | undefined,
	deps: SessionDeps,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			// The resolution is a value: the `latestResolved` step decides what
			// it means (stage the target, land on the alias's scope, or settle a
			// silent no-op) and settles the caller there.
			try {
				const row = await deps.resolveLatest(aliasProjectId);
				return { kind: "latestResolved", intent, boot, aliasProjectId, target: row, reply };
			} catch {
				return { kind: "latestResolved", intent, boot, aliasProjectId, target: null, reply };
			}
		},
	};
}

/** Release the server-side attachment (the Launcher transition). Value-only:
 * the outcome settles the caller; the commit decision is the step's. */
export function detachEffect(
	intent: number,
	reply: Reply | undefined,
	deps: SessionDeps,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			const wire = deps.wire();
			if (!wire) return { kind: "launcherSettled", intent, result: NOT_CONNECTED, reply };
			try {
				const rpc = await wire.detach();
				const result: SessionResult = rpc?.ok
					? { kind: "settled" }
					: {
							kind: "failed",
							failure: rpc?.failure ?? { kind: "unavailable", message: "detach failed" },
						};
				return { kind: "launcherSettled", intent, result, reply };
			} catch (error) {
				return {
					kind: "launcherSettled",
					intent,
					result: { kind: "failed", failure: internalFailure(error, "detach failed") },
					reply,
				};
			}
		},
	};
}

/** The Project-home transition when no attachment has to be released: the
 * completion still travels through the mailbox, so the view is published by
 * the step like every other decision. */
export function projectSettleEffect(
	intent: number,
	projectId: string,
	result: SessionResult,
	reply: Reply | undefined,
): ReactorEffect<ControllerMessage> {
	return { run: async () => ({ kind: "projectSettled", intent, projectId, result, reply }) };
}

/** Release the attachment the staged intent owns before landing on a Project
 * home. Without a wire nothing could be attached, so the transition settles as
 * if it had released one — the address change is not conditional on the detach
 * (`projectSettled`'s step publishes regardless). */
export function projectDetachEffect(
	intent: number,
	projectId: string,
	reply: Reply | undefined,
	deps: SessionDeps,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			const wire = deps.wire();
			if (!wire) {
				return { kind: "projectSettled", intent, projectId, result: { kind: "settled" }, reply };
			}
			try {
				const rpc = await wire.detach();
				const result: SessionResult = rpc?.ok
					? { kind: "settled" }
					: {
							kind: "failed",
							failure: rpc?.failure ?? { kind: "unavailable", message: "detach failed" },
						};
				return { kind: "projectSettled", intent, projectId, result, reply };
			} catch (error) {
				// A failed detach reports to the caller, but the Project home
				// commits regardless (the address change is not conditional on
				// it).
				return {
					kind: "projectSettled",
					intent,
					projectId,
					result: { kind: "failed", failure: internalFailure(error, "detach failed") },
					reply,
				};
			}
		},
	};
}
