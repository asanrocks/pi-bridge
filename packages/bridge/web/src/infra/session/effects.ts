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

import type { BridgeClient, PrefixCursor, ReactorEffect } from "../../../../src/core/index.ts";
import type { CachedPrefix, SessionDeps, SessionResult, SessionView } from "./contract.ts";
import type { ControllerMessage, Reply } from "./messages.ts";
import { NOT_CONNECTED } from "./messages.ts";

/** An RPC reply's error field is JsonValue on the wire; keep a result's error
 * a string so callers can toast it directly. */
function errorMessage(value: unknown, fallback: string): string {
	return typeof value === "string" && value !== "" ? value : fallback;
}

function errorText(error: unknown, fallback: string): string {
	return error instanceof Error && error.message !== "" ? error.message : fallback;
}

/**
 * The cache-prepare effect for an opening transition: read the target's
 * cached prefix (records + status hint). Value-only — the seeding that uses
 * this data happens in the `prepared` step, where the epoch is available.
 */
export function prepareEffect(
	view: SessionView & { kind: "session" },
	sessionIdHint: string | undefined,
	transition: number,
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
				return { kind: "prepared", transition, view, reply, seed };
			} catch (error) {
				// Effect bug: fail the transition — the step rolls back (or lands
				// on the Project home) and settles the caller there.
				return {
					kind: "openSettled",
					transition,
					result: { kind: "failed", error: errorText(error, "navigation failed") },
				};
			}
		},
	};
}

/** The open RPC effect. Value-only: sends the RPC and returns its outcome.
 * The commit, the rollback, the fallback, and the caller's settlement are all
 * the step's — a caller therefore never reads published state before the
 * decision it awaited has been applied. */
export function openRpcEffect(
	client: BridgeClient,
	view: SessionView & { kind: "session" },
	cursor: PrefixCursor | undefined,
	transition: number,
	reply: Reply | undefined,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			try {
				const rpc = await client.openSession(view.projectId, view.stem, cursor);
				if (rpc?.ok) {
					return { kind: "openSettled", transition, result: { kind: "settled" }, ref: rpc.session, reply };
				}
				return {
					kind: "openSettled",
					transition,
					result: { kind: "failed", error: errorMessage(rpc?.error, "open session failed") },
					reply,
				};
			} catch (error) {
				return {
					kind: "openSettled",
					transition,
					result: { kind: "failed", error: errorText(error, "open session failed") },
					reply,
				};
			}
		},
	};
}

/** The creation RPC effect (the newSession verb). Value-only: sends the
 * RPC carrying the creation's operation id and returns its outcome — the
 * server stamps the same id onto the transition's initial-sync frame, so
 * the commit decision in the step can attribute both. */
export function createRpcEffect(
	client: BridgeClient,
	message: ControllerMessage & { kind: "create" },
): ReactorEffect<ControllerMessage> {
	const { projectId, text, operationId, images, model, thinkingLevel, reply } = message;
	return {
		run: async () => {
			try {
				const rpc = await client.newSession(projectId, text, { operationId, images, model, thinkingLevel });
				if (rpc?.ok) {
					return { kind: "createSettled", operationId, result: { kind: "settled" }, ref: rpc.session, reply };
				}
				return {
					kind: "createSettled",
					operationId,
					result: { kind: "failed", error: errorMessage(rpc?.error, "new session failed") },
					reply,
				};
			} catch (error) {
				return {
					kind: "createSettled",
					operationId,
					result: { kind: "failed", error: errorText(error, "new session failed") },
					reply,
				};
			}
		},
	};
}

/** Resolve the `@latest` alias target (web/architecture.md §Session selection)
 * inside its scope: the most recently active live Session in scope, else the
 * most recent durable Session there. Value-only: the resolution returns as a
 * completion carrying the epoch of the intent that started it, so a lookup that
 * lands after a newer intent is ignored by one comparison — it cannot re-enter
 * as a fresh intent. */
export function latestEffect(
	boot: boolean,
	aliasProjectId: string | null,
	epoch: number,
	reply: Reply | undefined,
	deps: SessionDeps,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			// The resolution is a value: the `latestResolved` step decides what
			// it means (stage the target, land on the alias's scope, or settle a
			// silent no-op) and settles the caller there.
			const client = deps.getClient();
			if (!client) return { kind: "latestResolved", epoch, boot, aliasProjectId, target: null, reply };
			try {
				const row = await deps.resolveLatest(client, aliasProjectId);
				return { kind: "latestResolved", epoch, boot, aliasProjectId, target: row, reply };
			} catch {
				return { kind: "latestResolved", epoch, boot, aliasProjectId, target: null, reply };
			}
		},
	};
}

/** Release the server-side attachment (the Launcher transition). Value-only:
 * the outcome settles the caller; the commit decision is the step's. */
export function detachEffect(
	epoch: number,
	reply: Reply | undefined,
	deps: SessionDeps,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			const client = deps.getClient();
			if (!client) return { kind: "launcherSettled", epoch, result: NOT_CONNECTED, reply };
			try {
				const rpc = await client.detach();
				const result: SessionResult = rpc?.ok
					? { kind: "settled" }
					: { kind: "failed", error: errorMessage(rpc?.error, "detach failed") };
				return { kind: "launcherSettled", epoch, result, reply };
			} catch (error) {
				return {
					kind: "launcherSettled",
					epoch,
					result: { kind: "failed", error: errorText(error, "detach failed") },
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
	epoch: number,
	projectId: string,
	result: SessionResult,
	reply: Reply | undefined,
): ReactorEffect<ControllerMessage> {
	return { run: async () => ({ kind: "projectSettled", epoch, projectId, result, reply }) };
}

/** Release the attachment the staged intent owns before landing on a Project
 * home. Without a client nothing could be attached, so the transition settles
 * as if it had released one — the address change is not conditional on the
 * detach (`projectSettled`'s step publishes regardless). */
export function projectDetachEffect(
	epoch: number,
	projectId: string,
	reply: Reply | undefined,
	deps: SessionDeps,
): ReactorEffect<ControllerMessage> {
	return {
		run: async () => {
			const client = deps.getClient();
			if (!client) {
				return { kind: "projectSettled", epoch, projectId, result: { kind: "settled" }, reply };
			}
			try {
				const rpc = await client.detach();
				const result: SessionResult = rpc?.ok
					? { kind: "settled" }
					: { kind: "failed", error: errorMessage(rpc?.error, "detach failed") };
				return { kind: "projectSettled", epoch, projectId, result, reply };
			} catch (error) {
				// A failed detach reports to the caller, but the Project home
				// commits regardless (the address change is not conditional on
				// it).
				return {
					kind: "projectSettled",
					epoch,
					projectId,
					result: { kind: "failed", error: errorText(error, "detach failed") },
					reply,
				};
			}
		},
	};
}
