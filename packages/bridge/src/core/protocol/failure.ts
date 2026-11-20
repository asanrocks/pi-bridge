// ============================================================================
// Failure — the reason a request was refused, declared once for every crossing.
//
// A refusal crosses two sockets: the browser's Connection replies to a page, and
// a Worker replies to the Daemon. Both used to carry the reason as a bare
// string, so the two crossings stated one vocabulary twice and a caller could
// only match on prose. This module is that vocabulary: `kind` is what a caller
// can branch on, `message` is the word a human reads, and both crossings carry
// the same value (`RpcFailureReplySchema` and `WorkerReplySchema`).
//
// The set is closed and each kind exists because one site *decides* it and one
// caller acts on it differently:
//
//   - `unknown_project` — no registration serves the Project named. The Client
//     treats it as the reply half of the `worker_unavailable` push: the Project
//     is gone, so landing on its home is wrong.
//   - `unknown_session` — the Session or Activation named is not (or no longer)
//     held. The caller's target is stale; nothing will ever answer it.
//   - `unavailable` — the serving half cannot answer at all: the link is gone,
//     the process is stopping, the observation was released. Retry, or wait for
//     a registration.
//   - `invalid` — the value the caller sent is outside what the host serves: a
//     frame its decoder refused, a path, a repository state. The sender is
//     wrong, and the same request cannot succeed by being repeated.
//   - `internal` — the host failed while serving an admitted request. This is
//     the default for a throw that states nothing, and it keeps the message:
//     pi's own refusals ("Cannot navigate while a turn is in flight") are
//     facts about a runtime, not a bridge vocabulary a client should branch on.
//
// A sixth kind arrives only with the caller that branches on it, in the same
// change. A kind no site decides is a word that would have to be guessed at
// every boundary, which is the failure this module removes.
// ============================================================================

/** The reason a request was refused (see the header for who decides each). */
export type FailureKind =
	/** No registration serves the Project named. */
	| "unknown_project"
	/** The Session or Activation named is not (or no longer) held. */
	| "unknown_session"
	/** The serving half cannot answer at all: link gone, process stopping. */
	| "unavailable"
	/** The value the caller sent is outside what the host serves. */
	| "invalid"
	/** The host failed while serving an admitted request. */
	| "internal";

/** One refusal, as both crossings carry it. */
export interface Failure {
	readonly kind: FailureKind;
	/** The word a human reads. It is the host's own, never a kind's name. */
	readonly message: string;
}

export function failure(kind: FailureKind, message: string): Failure {
	return { kind, message };
}

/**
 * An error whose kind the site that raised it decided. A decision site throws
 * this instead of a bare `Error` so a boundary can carry the kind onward without
 * reading the message: `failureOf` is the only conversion, and every hop that
 * turns a throw into a refusal uses it.
 */
export class FailureError extends Error {
	readonly kind: FailureKind;

	constructor(cause: Failure) {
		super(cause.message);
		this.name = "FailureError";
		this.kind = cause.kind;
	}

	/** The value this error states, for a boundary that carries it onward. */
	get failure(): Failure {
		return { kind: this.kind, message: this.message };
	}
}

/** The failure a Project id earns when nothing serves it. The Client treats it
 * as the reply half of the `worker_unavailable` push: the Project is gone, so
 * landing on its home is wrong. Declared here because two components refuse one
 * id — the Daemon's routing table and the Worker's listings — and which one
 * noticed must not change what the page is told. */
export function unknownProject(projectId: string): Failure {
	return failure("unknown_project", `Unknown project: ${projectId}`);
}

/**
 * The failure a refusal that crossed a wire states. The field is optional there
 * and `unstated` is what a refusal that carries none means: a host that refused
 * without saying why is a host failure, and the caller still gets an answer
 * instead of a decode error. A peer from another build that names its reason in
 * an older field is a different matter — that is the build check's report, and
 * the page's signal to reload.
 */
export function failureFromWire(stated: Failure | undefined, unstated: string): Failure {
	return stated ?? { kind: "internal", message: unstated };
}

/** The failure one thrown value states: its own kind when a decision site raised
 * a `FailureError`, otherwise `internal` with the value's words. Every site that
 * knows better throws a `FailureError` instead of asking this to guess. */
export function failureOf(error: unknown): Failure {
	if (error instanceof FailureError) return error.failure;
	if (error instanceof Error) return { kind: "internal", message: error.message };
	return { kind: "internal", message: String(error) };
}
