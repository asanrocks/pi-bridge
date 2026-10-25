// ============================================================================
// requests — ownership of a resource read (ADR 18).
//
// Navigation is not the only thing that can outlive its authority. A folder's
// history page, a daemon's directory, or a Project's model catalogue is read
// asynchronously while the user may start a newer read of the same thing, or
// the Worker that answered may be replaced. The rule is the same one the
// navigation controller applies to selection:
//
//   a completion may publish only while the request that produced it still
//   owns its resource.
//
// A resource is named by `requestKey(endpointId, kind, scope?)`. Beginning a
// request supersedes every earlier one for the same key, so the newest read
// wins regardless of the order the replies arrive in. Ending a request releases
// the key when it is still the owner, which keeps a completed read from
// reviving later. Requests are per tab and per endpoint: closing an endpoint's
// connection invalidates its outstanding reads, because their results describe
// a daemon this tab no longer talks to.
//
// This is local bookkeeping for honest peers: it decides which of our own
// completions may still write, not whether a reply can be trusted.
// ============================================================================

/** One in-flight read's claim on a resource. */
export interface RequestToken {
	key: string;
	seq: number;
}

let nextSeq = 0;
/** The sequence number that currently owns each resource key. */
const owners = new Map<string, number>();

/** The resource key for one endpoint's read of one thing. `scope` narrows the
 * key further (a Project id, usually); the endpoint always comes first so an
 * endpoint's outstanding reads can be invalidated as a group. */
export function requestKey(endpointId: string, kind: string, scope?: string): string {
	return `${endpointId}\u0000${kind}${scope === undefined ? "" : `\u0000${scope}`}`;
}

/** Claim a resource. Supersedes the previous owner, which may no longer
 * publish. */
export function beginRequest(key: string): RequestToken {
	const token = { key, seq: ++nextSeq };
	owners.set(key, token.seq);
	return token;
}

/** True while this token still owns its resource. A false answer means a newer
 * read started (or the endpoint went away): the completion must be dropped. */
export function isRequestCurrent(token: RequestToken): boolean {
	return owners.get(token.key) === token.seq;
}

/** Release a claim when it is still the current one. A superseded request must
 * not release its successor's claim. */
export function finishRequest(token: RequestToken): void {
	if (owners.get(token.key) === token.seq) owners.delete(token.key);
}

/** Drop one endpoint's claims of one kind (every page, say) without touching
 * its other resources. */
export function invalidateKindRequests(endpointId: string, kind: string): void {
	const prefix = `${endpointId}\u0000${kind}\u0000`;
	const exact = `${endpointId}\u0000${kind}`;
	for (const key of [...owners.keys()]) {
		if (key === exact || key.startsWith(prefix)) owners.delete(key);
	}
}

/** Drop every claim an endpoint holds — its connection closed, so nothing it
 * answered can publish. */
export function invalidateEndpointRequests(endpointId: string): void {
	const prefix = `${endpointId}\u0000`;
	for (const key of [...owners.keys()]) {
		if (key.startsWith(prefix)) owners.delete(key);
	}
}

/** Test seam: forget every claim (a fresh tab). */
export function resetRequests(): void {
	owners.clear();
}
