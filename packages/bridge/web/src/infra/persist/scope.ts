// ============================================================================
// Cache scope — one Daemon's view of one Project's Session (ADR 18).
//
// The client cache is keyed by durable `sessionId`, which is unique within one
// Worker but proves nothing across execution environments: two Workers behind
// the same Daemon can serve copied Session files with equal ids, in different
// Projects or under reused Project names. Every cache lookup therefore carries
// the endpoint and the accepted Project name that authorized it, and the store
// sees only the opaque scope string. The records themselves keep the real
// `sessionId` — prefix-cursor validation compares that against the server's
// answer.
// ============================================================================

/** The storage/eligibility key for one daemon's copy of one Project's Session.
 * The Project name is part of the key: a registration that reuses a name gets
 * a fresh authoritative snapshot, and independent Projects never share
 * records even when a copied file carries the same durable id. */
export function cacheScope(endpointId: string, projectId: string, sessionId: string): string {
	return `${endpointId}\u0000${projectId}\u0000${sessionId}`;
}
