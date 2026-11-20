// ============================================================================
// Push schemas — the frames a server sends with no request behind them.
//
// A push has no `id`, so the socket boundary cannot refuse it per caller: a
// malformed push costs the frame, not the client. These schemas are what makes
// "malformed" a decided question instead of a cast, and `conformance.ts` holds
// them to `ServerPushMessage` in `contract.ts`.
// ============================================================================

import { type Static, Type } from "typebox";
import {
	closedObject,
	DocumentSchema,
	daemonInfoProperties,
	PatchOpSchema,
	SessionAddressSchema,
	SessionInfoSchema,
	SessionRefSchema,
} from "./wire-values.ts";
import { FailureSchema } from "./wire-verbs.ts";

export const ReplaceMessageSchema = closedObject({
	kind: Type.Literal("replace"),
	session: SessionRefSchema,
	document: DocumentSchema,
	/** The attachment generation that produced this frame; required on every
	 * observation frame, so an unattributed frame is a protocol violation. */
	generation: Type.Number(),
	/** Present when a `newSession` transition emitted this sync. */
	operationId: Type.Optional(Type.String()),
});

export const PatchMessageSchema = closedObject({
	kind: Type.Literal("patch"),
	/** Present only for a cursor-aware initial-sync patch. */
	session: Type.Optional(SessionRefSchema),
	ops: Type.Array(PatchOpSchema),
	generation: Type.Number(),
	operationId: Type.Optional(Type.String()),
});

export const QueueSnapshotMessageSchema = closedObject({
	kind: Type.Literal("queue_changed"),
	mode: Type.Literal("snapshot"),
	revision: Type.Number(),
	sessions: Type.Array(SessionInfoSchema),
});

export const QueueDeltaMessageSchema = closedObject({
	kind: Type.Literal("queue_changed"),
	mode: Type.Literal("delta"),
	revision: Type.Number(),
	/** Complete changed rows. */
	upsert: Type.Array(SessionInfoSchema),
	/** Queued addresses that are no longer in the queue. */
	remove: Type.Array(SessionAddressSchema),
	/** Project ids whose cached Session history may be stale. */
	invalidateHistory: Type.Array(Type.String()),
});

export const SessionOutcomeSchema = Type.Union([
	Type.Literal("completed"),
	Type.Literal("aborted"),
	Type.Literal("error"),
]);

export const SessionSettledMessageSchema = closedObject({
	kind: Type.Literal("session_settled"),
	session: SessionRefSchema,
	outcome: SessionOutcomeSchema,
	name: Type.Optional(Type.String()),
});

/** The whole mutable aggregate, not a delta: registrations change once per
 * process, so there is nothing to save and no merge rule to get wrong. */
export const DaemonInfoChangedMessageSchema = closedObject({
	...daemonInfoProperties,
	kind: Type.Literal("daemon_info_changed"),
});

export const WorkerUnavailableMessageSchema = closedObject({
	kind: Type.Literal("worker_unavailable"),
	projectIds: Type.Array(Type.String()),
	failure: FailureSchema,
});

export const SessionClosedMessageSchema = closedObject({
	kind: Type.Literal("session_closed"),
	projectId: Type.String(),
	stem: Type.String(),
	generation: Type.Number(),
});

export const ServerPushMessageSchema = Type.Union([
	ReplaceMessageSchema,
	PatchMessageSchema,
	QueueSnapshotMessageSchema,
	QueueDeltaMessageSchema,
	SessionSettledMessageSchema,
	DaemonInfoChangedMessageSchema,
	WorkerUnavailableMessageSchema,
	SessionClosedMessageSchema,
]);

export type WireServerPushMessage = Static<typeof ServerPushMessageSchema>;
