// ============================================================================
// Worker frame schemas — the Daemon↔Worker socket, checked like any wire.
//
// `worker-protocol.ts` is the encoding and `contract.ts` the semantic boundary;
// this module is the runtime check between them. It lives in the host, not in
// `core`: a Worker frame carries Project configuration, observation ids, and
// runtime-facing envelopes that the browser-safe layers must not know about, and
// `core` may not import `host`. The value shapes it reuses — the Document, its
// patches, the listings — come from the Protocol component's schemas, so one
// declaration still governs both sockets.
//
// Why this is a second declaration rather than a generated pair: a request's
// *payload* schema and the service method that serves it are two different
// statements (one is data, one is behaviour with ordering rules and rejection
// semantics). `worker-schema-conformance.ts` holds each frame to
// `worker-protocol.ts` and each result to the service method that produces it,
// so the service contract stays the place a caller codes against.
// ============================================================================

import { type Static, type TSchema, Type } from "typebox";
import { wireSchema } from "../../core/index.ts";
import type {
	WorkerEvent,
	WorkerInfo,
	WorkerObservationFrame,
	QueueSnapshot as WorkerQueueSnapshot,
	WorkerRegistration,
	SessionTarget as WorkerSessionTarget,
} from "./contract.ts";
import type { WorkerProbeReply, WorkerPush, WorkerReply, WorkerRequest } from "./worker-protocol.ts";

const {
	BuildStampSchema,
	closedObject,
	daemonInfoProperties,
	DirectoryListingSchema,
	DocumentSchema,
	FieldValueSchema,
	GitDiffFileStatSchema,
	JsonSchema,
	ModelRefSchema,
	PatchOpSchema,
	PinnedModelSelectionSchema,
	PrefixCursorSchema,
	PullRequestItemSchema,
	SessionAddressSchema,
	SessionInfoSchema,
	SessionListCursorSchema,
	SessionLocationSchema,
	SessionRefSchema,
	SnapshotFileSchema,
} = wireSchema;

// ============================================================================
// Identity
// ============================================================================

export const WorkerRegistrationSchema = closedObject({
	id: Type.String(),
	incarnation: Type.String(),
	generation: Type.Number(),
});

export const ObservationIdSchema = Type.String({ minLength: 1 });

/** A command target: the address, the durable session id, the Project cwd the
 * Worker reports, and the Activation it was composed for. A command whose
 * activation is gone is refused, never retargeted, so every field is required. */
export const WorkerTargetSchema = closedObject({
	projectId: Type.String(),
	stem: Type.String(),
	sessionId: Type.String(),
	cwd: Type.String(),
	worker: WorkerRegistrationSchema,
	activation: Type.Number(),
});

// ============================================================================
// Observation frames
// ============================================================================

export const WorkerObservationFrameSchema = Type.Union([
	closedObject({ kind: Type.Literal("replace"), session: SessionRefSchema, document: DocumentSchema }),
	closedObject({
		kind: Type.Literal("patch"),
		session: Type.Optional(SessionRefSchema),
		ops: Type.Array(PatchOpSchema),
	}),
	closedObject({ kind: Type.Literal("closed"), address: SessionAddressSchema }),
]);

// ============================================================================
// Events
// ============================================================================

export const SessionOutcomeSchema = Type.Union([
	Type.Literal("completed"),
	Type.Literal("aborted"),
	Type.Literal("error"),
]);

export const WorkerEventSchema = Type.Union([
	closedObject({
		kind: Type.Literal("queue_changed"),
		version: Type.Number(),
		origin: Type.Union([Type.Literal("user"), Type.Literal("runtime")]),
		upsert: Type.Array(SessionInfoSchema),
		remove: Type.Array(SessionAddressSchema),
	}),
	closedObject({ kind: Type.Literal("history_changed"), projectId: Type.String() }),
	closedObject({
		kind: Type.Literal("session_settled"),
		session: SessionRefSchema,
		outcome: SessionOutcomeSchema,
		name: Type.Optional(Type.String()),
	}),
	closedObject({ kind: Type.Literal("pinned_models_changed") }),
	closedObject({ kind: Type.Literal("unavailable"), reason: Type.String() }),
]);

/** The aggregate a Daemon serves verbatim: Project configuration, the model
 * catalogue, and the pinned and visible scopes. */
export const WorkerInfoSchema = closedObject({
	projects: daemonInfoProperties.projects,
	models: daemonInfoProperties.models,
	pinnedModels: daemonInfoProperties.pinnedModels,
	visibleModels: daemonInfoProperties.visibleModels,
	thinkingLevels: daemonInfoProperties.thinkingLevels,
});

// ============================================================================
// Requests
// ============================================================================

const requestId = { id: Type.String() };

/** `images` on the worker socket is a JSON value in the declared contract (the
 * Worker re-validates through its own runtime), so the frame states that rather
 * than importing the browser's image shape here. */
export const WorkerRequestSchema = Type.Union([
	closedObject({
		...requestId,
		kind: Type.Literal("observeSession"),
		address: SessionAddressSchema,
		cursor: Type.Union([PrefixCursorSchema, Type.Null()]),
		observation: ObservationIdSchema,
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("createSession"),
		projectId: Type.String(),
		observation: ObservationIdSchema,
		options: closedObject({
			text: Type.String(),
			images: Type.Optional(JsonSchema),
			model: Type.Optional(ModelRefSchema),
			thinkingLevel: Type.Optional(Type.String()),
		}),
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("releaseObservation"),
		observation: ObservationIdSchema,
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("pull"),
		observation: ObservationIdSchema,
		requests: Type.Array(PullRequestItemSchema),
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("prompt"),
		target: WorkerTargetSchema,
		text: Type.String(),
		images: Type.Optional(JsonSchema),
		model: Type.Optional(ModelRefSchema),
		thinkingLevel: Type.Optional(Type.String()),
	}),
	closedObject({ ...requestId, kind: Type.Literal("abort"), target: WorkerTargetSchema }),
	closedObject({ ...requestId, kind: Type.Literal("discardSteer"), target: WorkerTargetSchema }),
	closedObject({
		...requestId,
		kind: Type.Literal("compact"),
		target: WorkerTargetSchema,
		customInstructions: Type.Optional(Type.String()),
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("renameSession"),
		target: WorkerTargetSchema,
		name: Type.String(),
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("setLabel"),
		target: WorkerTargetSchema,
		entryId: Type.String(),
		label: Type.String(),
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("navigate"),
		target: WorkerTargetSchema,
		entryId: Type.Union([Type.String(), Type.Null()]),
	}),
	closedObject({ ...requestId, kind: Type.Literal("recoverTurn"), target: WorkerTargetSchema }),
	closedObject({ ...requestId, kind: Type.Literal("closeSession"), address: SessionAddressSchema }),
	closedObject({ ...requestId, kind: Type.Literal("trashSession"), address: SessionAddressSchema }),
	closedObject({
		...requestId,
		kind: Type.Literal("listSessions"),
		projectId: Type.String(),
		max: Type.Optional(Type.Number()),
		cursor: Type.Optional(Type.Union([SessionListCursorSchema, Type.Null()])),
	}),
	closedObject({ ...requestId, kind: Type.Literal("listQueue") }),
	closedObject({
		...requestId,
		kind: Type.Literal("setSessionLocation"),
		address: SessionAddressSchema,
		location: SessionLocationSchema,
	}),
	closedObject({ ...requestId, kind: Type.Literal("info") }),
	closedObject({
		...requestId,
		kind: Type.Literal("setPinnedModels"),
		models: Type.Array(PinnedModelSelectionSchema),
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("listFiles"),
		prefix: Type.String(),
		projectId: Type.String(),
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("readFile"),
		path: Type.String(),
		state: Type.Optional(Type.String()),
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("listDirectory"),
		path: Type.String(),
		state: Type.Optional(Type.String()),
	}),
	closedObject({ ...requestId, kind: Type.Literal("gitShow"), commit: Type.String(), cwd: Type.String() }),
	closedObject({
		...requestId,
		kind: Type.Literal("gitBase"),
		directory: Type.String(),
		commit: Type.String(),
	}),
	closedObject({
		...requestId,
		kind: Type.Literal("gitDiff"),
		directory: Type.String(),
		oldState: Type.String(),
		newState: Type.String(),
	}),
	closedObject({ ...requestId, kind: Type.Literal("shutdown") }),
]);

export const WorkerReplySchema = Type.Union([
	closedObject({ ...requestId, ok: Type.Literal(true), result: JsonSchema }),
	closedObject({ ...requestId, ok: Type.Literal(false), error: Type.String() }),
]);

export const WorkerPushSchema = Type.Union([
	closedObject({
		kind: Type.Literal("hello"),
		build: BuildStampSchema,
		registration: WorkerRegistrationSchema,
		info: WorkerInfoSchema,
	}),
	closedObject({
		kind: Type.Literal("observation"),
		observation: ObservationIdSchema,
		frame: WorkerObservationFrameSchema,
	}),
	closedObject({ kind: Type.Literal("event"), event: WorkerEventSchema }),
	closedObject({ kind: Type.Literal("unavailable"), reason: Type.String() }),
]);

export const WorkerFrameSchema = Type.Union([WorkerRequestSchema, WorkerReplySchema, WorkerPushSchema]);

// ============================================================================
// Discovery probe
// ============================================================================

/** The launcher's probe is not part of the worker protocol proper: it answers
 * "is this path a compatible pi-bridge daemon?" before either side commits. */
export const WorkerProbeRequestSchema = closedObject({ id: Type.Literal("probe"), verb: Type.Literal("ping") });

export const WorkerProbeReplySchema = closedObject({
	id: Type.String(),
	ok: Type.Boolean(),
	build: Type.Optional(BuildStampSchema),
	error: Type.Optional(Type.String()),
	web: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

// ============================================================================
// Results a reply carries
// ============================================================================

/** The `listQueue` result: one Worker's materialized slice plus its
 * registration-local version. */
export const QueueSnapshotSchema = closedObject({
	sessions: Type.Array(SessionInfoSchema),
	version: Type.Number(),
});

/** A reply's `result` is a `JsonValue` in the declared contract, and these are
 * the shapes the Daemon actually reads out of it. Naming them lets a boundary
 * check the value it is about to use without repeating the envelope. */
export const workerResultSchemas = {
	info: WorkerInfoSchema,
	listQueue: QueueSnapshotSchema,
	listSessions: closedObject({
		sessions: Type.Array(SessionInfoSchema),
		hasMore: Type.Boolean(),
		nextCursor: Type.Optional(SessionListCursorSchema),
	}),
	pull: Type.Array(FieldValueSchema),
	listFiles: Type.Array(closedObject({ path: Type.String(), isDirectory: Type.Boolean() })),
	readFile: SnapshotFileSchema,
	listDirectory: DirectoryListingSchema,
	gitShow: closedObject({ output: Type.String(), truncated: Type.Boolean() }),
	gitBase: closedObject({ baseline: Type.String() }),
	gitDiff: closedObject({
		files: Type.Array(GitDiffFileStatSchema),
		filesOmitted: Type.Optional(Type.Number()),
		untrackedOmitted: Type.Number(),
	}),
	compact: closedObject({ tokensBefore: Type.Number(), estimatedTokensAfter: Type.Optional(Type.Number()) }),
	recoverTurn: Type.Union([Type.Literal("retry"), Type.Literal("continue")]),
} satisfies Record<string, TSchema>;

// ============================================================================
// Schema-derived types
// ============================================================================

export type WireWorkerRequest = Static<typeof WorkerRequestSchema>;
export type WireWorkerReply = Static<typeof WorkerReplySchema>;
export type WireWorkerPush = Static<typeof WorkerPushSchema>;
export type WireWorkerFrame = Static<typeof WorkerFrameSchema>;
export type WireWorkerObservationFrame = Static<typeof WorkerObservationFrameSchema>;
export type WireWorkerEvent = Static<typeof WorkerEventSchema>;

/** The frame union the protocol declares, for the conformance check in
 * `worker-schema-conformance.ts`. */
export type DeclaredWorkerFrame = WorkerRequest | WorkerReply | WorkerPush;
export type DeclaredWorkerRequest = WorkerRequest;
export type DeclaredWorkerRegistration = WorkerRegistration;
export type DeclaredWorkerObservationFrame = WorkerObservationFrame;
export type DeclaredWorkerEvent = WorkerEvent;
export type DeclaredWorkerInfo = WorkerInfo;
export type DeclaredWorkerTarget = WorkerSessionTarget;
export type DeclaredQueueSnapshot = WorkerQueueSnapshot;
export type DeclaredProbeReply = WorkerProbeReply;
