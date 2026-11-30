// ============================================================================
// Push frame identification — the wire union's own kind table.
//
// A push has no `id`, so the client demultiplexes on `kind`. That table used to
// live beside the client as a hand-written `Set`, a second copy of the union:
// adding a kind to `ServerPushMessage` and forgetting the set made a server
// frame a protocol violation in the browser, and no test could see it.
//
// The table here is the union's key set, checked by `satisfies`, so a new kind
// fails to compile until it is named. The predicate is the one place a parsed
// object becomes a push: `kind` is the union's discriminant, and the daemon and
// the app ship together, so a recognised kind identifies the frame's shape.
// ============================================================================

import type { ServerPushMessage } from "./contract.ts";

/** Every push kind on the wire. Exhaustive by construction. */
const PUSH_KINDS = {
	replace: true,
	patch: true,
	queue_changed: true,
	session_settled: true,
	daemon_info_changed: true,
	worker_unavailable: true,
	session_closed: true,
} satisfies Record<ServerPushMessage["kind"], true>;

/** True when a parsed frame is one of the declared pushes. A kind outside the
 * union is version skew, not a frame this client can apply. */
export function isServerPushMessage(frame: { readonly kind?: unknown }): frame is ServerPushMessage {
	const kind = frame.kind;
	if (typeof kind !== "string") return false;
	return Object.hasOwn(PUSH_KINDS, kind);
}
