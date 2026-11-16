// ============================================================================
// viewEvents — the transport's view of the observation events the Session
// component consumes.
//
// The component's contract owns the event vocabulary (`SessionObservation`:
// initial sync, session close, routing removal). This module adds the one
// event the transport produces that is *not* a view decision — a live patch,
// which the connection pipeline publishes as part of document publication —
// and keeps the generation rule the pipeline and tests read.
//
// Every observation event carries the **view generation** — the identity of the
// attachment whose stream produced it. A late frame from an older attachment (a
// superseded open, a socket lost mid-open, a reattach to the same address) must
// not update the successor's view even when it names the same address, and the
// check is one comparison: the event's generation equals the generation the
// controller committed.
// ============================================================================

import type { PatchOp } from "../../../../src/core/index.ts";
import type { SessionObservation } from "../session/index.ts";

/** Identifies one attachment's observation stream on one connection: minted
 * per attach, so a frame can be attributed to the attachment that produced
 * it even when the address is unchanged. */
export type ViewGeneration = number;

/** A live delta: document content, never a selection decision. The pipeline
 * owns its publication. */
export interface LivePatchEvent {
	kind: "patch";
	generation: ViewGeneration;
	ops: PatchOp[];
}

/** The observation events that carry an attachment: the component's own two,
 * plus the pipeline-only live patch. */
export type ViewObservationEvent =
	| Extract<SessionObservation, { kind: "initial_sync" | "session_closed" }>
	| LivePatchEvent;

/** The daemon's routing table lost Projects: a registration withdrew or died,
 * so their homes and Sessions stopped existing. Not an observation — no
 * attachment produced it — which is why it carries no generation. */
export type ProjectsRemovedEvent = Extract<SessionObservation, { kind: "projects_removed" }>;

/** Everything the transport pipeline hands the component: the
 * generation-bearing observation events, plus the aggregate's routing removal
 * (which owns no address and ends no attachment). */
export type NavigationEvent = ViewObservationEvent | ProjectsRemovedEvent;

/** The generation an event was produced by. */
export function viewGeneration(event: ViewObservationEvent): ViewGeneration {
	return event.generation;
}

/** True while an event belongs to the committed attachment. The comparison is
 * equality, not ordering: an older generation is a stale frame the actor
 * drops, and a newer one arrives before the transition that owns it has
 * committed — its own initial sync carries it. */
export function isCurrentGeneration(current: ViewGeneration, event: ViewObservationEvent): boolean {
	return event.generation === current;
}
