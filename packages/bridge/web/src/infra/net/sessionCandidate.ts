// ============================================================================
// sessionCandidate — the ADR 09 candidate mirror for live session switches.
//
// While an openSession/newSession RPC is in flight, the connection is still
// subscribed to the old session: old-session patches (including teardown
// finals) may arrive before the switch. The client therefore seeds the target
// session into a candidate document instead of the active mirror; old-session
// patches keep updating the active mirror, and the target initial-sync frame
// (identified by its sessionId) updates the candidate. Promotion is atomic: the
// candidate becomes the mirror only when its initial sync has applied.
//
// One candidate per endpoint, because one connection per endpoint: a page may
// hold several daemons, and a pending switch on one says nothing about another.
// Only one switch per endpoint may be in flight (serial-switch rule).
// ============================================================================

import { applyPatch, type Document, type PatchOp } from "../../../../src/core/index.ts";

export interface SessionCandidate {
	sessionId: string;
	doc: Document;
}

const candidates = new Map<string, SessionCandidate>();

/** Seed a candidate for a pending switch on one endpoint. */
export function beginSessionCandidate(endpointId: string, sessionId: string, doc: Document): void {
	candidates.set(endpointId, { sessionId, doc });
}

/** A switch is in flight on this endpoint — new switch requests must not start. */
export function sessionCandidatePending(endpointId: string): boolean {
	return candidates.has(endpointId);
}

/**
 * Apply an initial-sync delta patch to the endpoint's candidate and promote it:
 * returns `{ before, doc }` when the frame's sessionId matches the pending
 * candidate (clearing it); null when no candidate is pending or the session
 * differs — the caller then treats the frame as a plain barrier. `before` is
 * the pre-promotion seed document; cache write-through must plan against it
 * (not the store's old-session document) so only the delta's new entries are
 * persisted — cross-session documents share no entry references.
 */
export function promoteSessionCandidate(
	endpointId: string,
	sessionId: string,
	ops: PatchOp[],
): { before: Document; doc: Document } | null {
	const candidate = candidates.get(endpointId);
	if (candidate === undefined || candidate.sessionId !== sessionId) return null;
	const before = candidate.doc;
	const doc = applyPatch(before, ops);
	candidates.delete(endpointId);
	return { before, doc };
}

/** Drop an endpoint's pending candidate (RPC failure, no-op switch, exit). */
export function discardSessionCandidate(endpointId: string): void {
	candidates.delete(endpointId);
}
