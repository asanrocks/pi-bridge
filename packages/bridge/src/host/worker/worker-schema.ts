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
import { MAX_GIT_HISTORY_OFFSET, MAX_GIT_HISTORY_PAGE, wireSchema } from "../../core/index.ts";
import type { WorkerProbeReply, WorkerPush, WorkerReply, WorkerRequest } from "./worker-protocol.ts";

const {
	BuildStampSchema,
	closedObject,
	daemonInfoProperties,
	DirectoryListingSchema,
	DocumentSchema,
	FailureSchema,
	FieldValueSchema,
	GitCommitSchema,
	GitDiffFileStatSchema,
	GitHeadSchema,
	GitHistoryScopeSchema,
	GitRefSchema,
	GitWorktreeSchema,
	JsonSchema,
	messageCarries,
	PatchOpSchema,
	PinnedModelSelectionSchema,
	PrefixCursorSchema,
	PullRequestItemSchema,
	SessionAddressSchema,
	SessionInfoSchema,
	SessionListCursorSchema,
	SessionLocationSchema,
	SessionOutcomeSchema,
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
	closedObject({ kind: Type.Literal("unavailable"), failure: FailureSchema }),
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

/** A creation's payload: the text, and the three optional choices a prompt also
 * carries. It has its own declaration because the conformance file holds it
 * equal to the option bag the in-process Worker takes.
 *
 * The three carries come from `messageCarries` — the browser's own declaration
 * and its caps — because the Worker relays what the connection admitted: a
 * second, weaker check here would admit an image the first wire refused. */
export const CreateSessionOptionsSchema = closedObject({
	text: Type.String(),
	...messageCarries(),
});

export const workerRequestSchemas = {
	observeSession: closedObject({
		...requestId,
		kind: Type.Literal("observeSession"),
		address: SessionAddressSchema,
		cursor: Type.Union([PrefixCursorSchema, Type.Null()]),
		observation: ObservationIdSchema,
	}),
	createSession: closedObject({
		...requestId,
		kind: Type.Literal("createSession"),
		projectId: Type.String(),
		observation: ObservationIdSchema,
		options: CreateSessionOptionsSchema,
	}),
	releaseObservation: closedObject({
		...requestId,
		kind: Type.Literal("releaseObservation"),
		observation: ObservationIdSchema,
	}),
	pull: closedObject({
		...requestId,
		kind: Type.Literal("pull"),
		observation: ObservationIdSchema,
		requests: Type.Array(PullRequestItemSchema),
	}),
	prompt: closedObject({
		...requestId,
		kind: Type.Literal("prompt"),
		target: WorkerTargetSchema,
		text: Type.String(),
		...messageCarries(),
	}),
	abort: closedObject({ ...requestId, kind: Type.Literal("abort"), target: WorkerTargetSchema }),
	discardSteer: closedObject({ ...requestId, kind: Type.Literal("discardSteer"), target: WorkerTargetSchema }),
	compact: closedObject({
		...requestId,
		kind: Type.Literal("compact"),
		target: WorkerTargetSchema,
		customInstructions: Type.Optional(Type.String()),
	}),
	renameSession: closedObject({
		...requestId,
		kind: Type.Literal("renameSession"),
		target: WorkerTargetSchema,
		name: Type.String(),
	}),
	setLabel: closedObject({
		...requestId,
		kind: Type.Literal("setLabel"),
		target: WorkerTargetSchema,
		entryId: Type.String(),
		label: Type.String(),
	}),
	navigate: closedObject({
		...requestId,
		kind: Type.Literal("navigate"),
		target: WorkerTargetSchema,
		entryId: Type.Union([Type.String(), Type.Null()]),
	}),
	recoverTurn: closedObject({ ...requestId, kind: Type.Literal("recoverTurn"), target: WorkerTargetSchema }),
	closeSession: closedObject({ ...requestId, kind: Type.Literal("closeSession"), address: SessionAddressSchema }),
	trashSession: closedObject({ ...requestId, kind: Type.Literal("trashSession"), address: SessionAddressSchema }),
	listSessions: closedObject({
		...requestId,
		kind: Type.Literal("listSessions"),
		projectId: Type.String(),
		max: Type.Optional(Type.Number()),
		cursor: Type.Optional(Type.Union([SessionListCursorSchema, Type.Null()])),
		parentStem: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	}),
	listQueue: closedObject({ ...requestId, kind: Type.Literal("listQueue") }),
	setSessionLocation: closedObject({
		...requestId,
		kind: Type.Literal("setSessionLocation"),
		address: SessionAddressSchema,
		location: SessionLocationSchema,
	}),
	info: closedObject({ ...requestId, kind: Type.Literal("info") }),
	setPinnedModels: closedObject({
		...requestId,
		kind: Type.Literal("setPinnedModels"),
		models: Type.Array(PinnedModelSelectionSchema),
	}),
	listFiles: closedObject({
		...requestId,
		kind: Type.Literal("listFiles"),
		prefix: Type.String(),
		projectId: Type.String(),
	}),
	readFile: closedObject({
		...requestId,
		kind: Type.Literal("readFile"),
		path: Type.String(),
		state: Type.Optional(Type.String()),
		encoding: Type.Optional(Type.Literal("base64")),
	}),
	listDirectory: closedObject({
		...requestId,
		kind: Type.Literal("listDirectory"),
		path: Type.String(),
		state: Type.Optional(Type.String()),
	}),
	gitShow: closedObject({ ...requestId, kind: Type.Literal("gitShow"), commit: Type.String(), cwd: Type.String() }),
	gitBase: closedObject({
		...requestId,
		kind: Type.Literal("gitBase"),
		directory: Type.String(),
		commit: Type.String(),
	}),
	gitDiff: closedObject({
		...requestId,
		kind: Type.Literal("gitDiff"),
		directory: Type.String(),
		oldState: Type.String(),
		newState: Type.String(),
	}),
	gitHistory: closedObject({
		...requestId,
		kind: Type.Literal("gitHistory"),
		directory: Type.String(),
		scope: Type.Optional(GitHistoryScopeSchema),
		ref: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
		max: Type.Optional(Type.Number({ minimum: 1, maximum: MAX_GIT_HISTORY_PAGE })),
		skip: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_GIT_HISTORY_OFFSET })),
		withMessage: Type.Optional(Type.Boolean()),
	}),
	gitRefs: closedObject({
		...requestId,
		kind: Type.Literal("gitRefs"),
		directory: Type.String(),
	}),
	gitResetPreview: closedObject({
		...requestId,
		kind: Type.Literal("gitResetPreview"),
		directory: Type.String(),
		target: Type.String(),
	}),
	gitReset: closedObject({
		...requestId,
		kind: Type.Literal("gitReset"),
		directory: Type.String(),
		target: Type.String(),
		clean: Type.Boolean(),
		expectedHead: Type.String(),
	}),
	shutdown: closedObject({ ...requestId, kind: Type.Literal("shutdown") }),
} satisfies Record<WorkerRequest["kind"], TSchema>;

/** Every request kind, from the same table the checks come from: a kind cannot
 * be declared without a schema, and a schema cannot exist without a kind. */
export function isWorkerRequestKind(kind: string): kind is keyof typeof workerRequestSchemas {
	return Object.hasOwn(workerRequestSchemas, kind);
}

export const WorkerRequestSchema = Type.Union(Object.values(workerRequestSchemas));

export const WorkerReplySchema = Type.Union([
	closedObject({ ...requestId, ok: Type.Literal(true), result: JsonSchema }),
	closedObject({ ...requestId, ok: Type.Literal(false), failure: Type.Optional(FailureSchema) }),
]);

/** The registration handshake on its own: a Daemon socket peeks its first frame
 * to tell a probe from a Worker, so the check exists apart from the push union
 * that also carries it. */
export const WorkerHelloSchema = closedObject({
	kind: Type.Literal("hello"),
	build: BuildStampSchema,
	registration: WorkerRegistrationSchema,
	info: WorkerInfoSchema,
});

export const WorkerPushSchema = Type.Union([
	WorkerHelloSchema,
	closedObject({
		kind: Type.Literal("observation"),
		observation: ObservationIdSchema,
		frame: WorkerObservationFrameSchema,
	}),
	closedObject({ kind: Type.Literal("event"), event: WorkerEventSchema }),
	closedObject({ kind: Type.Literal("unavailable"), failure: FailureSchema }),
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

/** The `result` each request kind carries.
 *
 * Keyed by the request kind, not by an arbitrary name, so a reply is checked
 * against the request it answers: the table is complete by construction
 * (`satisfies Record<WorkerRequest["kind"], TSchema>`) and the client proves the
 * result before it settles the call that asked for it. A command carries no
 * value, so its result is `null` rather than an absent field: the wire states
 * the success it means instead of leaving it to be inferred from the request. */
export const workerResultSchemas = {
	observeSession: WorkerTargetSchema,
	createSession: WorkerTargetSchema,
	releaseObservation: Type.Null(),
	pull: Type.Array(FieldValueSchema),
	prompt: Type.Null(),
	abort: Type.Null(),
	discardSteer: Type.Null(),
	compact: closedObject({ tokensBefore: Type.Number(), estimatedTokensAfter: Type.Optional(Type.Number()) }),
	renameSession: Type.Null(),
	setLabel: Type.Null(),
	navigate: Type.Null(),
	recoverTurn: Type.Union([Type.Literal("retry"), Type.Literal("continue")]),
	closeSession: Type.Null(),
	trashSession: Type.Null(),
	listSessions: closedObject({
		sessions: Type.Array(SessionInfoSchema),
		hasMore: Type.Boolean(),
		nextCursor: Type.Optional(SessionListCursorSchema),
	}),
	listQueue: QueueSnapshotSchema,
	setSessionLocation: Type.Null(),
	info: WorkerInfoSchema,
	setPinnedModels: Type.Null(),
	listFiles: Type.Array(closedObject({ path: Type.String(), isDirectory: Type.Boolean() })),
	readFile: SnapshotFileSchema,
	listDirectory: DirectoryListingSchema,
	gitShow: closedObject({ output: Type.String(), truncated: Type.Boolean() }),
	gitBase: closedObject({ baseline: Type.String() }),
	gitDiff: closedObject({
		files: Type.Array(GitDiffFileStatSchema),
		head: Type.Union([GitHeadSchema, Type.Null()]),
		filesOmitted: Type.Optional(Type.Number()),
		untrackedOmitted: Type.Number(),
	}),
	gitHistory: closedObject({
		commits: Type.Array(GitCommitSchema),
		hasMore: Type.Boolean(),
	}),
	gitRefs: closedObject({
		refs: Type.Array(GitRefSchema),
		worktrees: Type.Array(GitWorktreeSchema),
		head: Type.Union([GitHeadSchema, Type.Null()]),
	}),
	gitResetPreview: closedObject({
		head: Type.Union([GitHeadSchema, Type.Null()]),
		target: closedObject({ oid: Type.String(), subject: Type.String() }),
		commits: closedObject({
			leaving: Type.Number(),
			unreachable: Type.Number(),
			subjects: Type.Array(Type.String()),
		}),
		files: closedObject({
			paths: Type.Array(Type.String()),
			changing: Type.Number(),
			updated: Type.Number(),
			removed: Type.Number(),
			restored: Type.Number(),
		}),
		uncommitted: closedObject({
			staged: closedObject({ paths: Type.Array(Type.String()), count: Type.Number() }),
			unstaged: closedObject({ paths: Type.Array(Type.String()), count: Type.Number() }),
			untracked: closedObject({ paths: Type.Array(Type.String()), count: Type.Number() }),
		}),
	}),
	gitReset: closedObject({
		head: Type.Union([GitHeadSchema, Type.Null()]),
		cleaned: Type.Number(),
	}),
	shutdown: Type.Null(),
} satisfies Record<WorkerRequest["kind"], TSchema>;

/** The value one request kind's reply carries, as the schema declares it. */
export type WorkerResult<K extends keyof typeof workerResultSchemas> = Static<(typeof workerResultSchemas)[K]>;

// ============================================================================
// Schema-derived types
// ============================================================================

export type WireWorkerRequest = Static<typeof WorkerRequestSchema>;
export type WireWorkerReply = Static<typeof WorkerReplySchema>;
export type WireWorkerPush = Static<typeof WorkerPushSchema>;
export type WireWorkerFrame = Static<typeof WorkerFrameSchema>;
export type WireWorkerObservationFrame = Static<typeof WorkerObservationFrameSchema>;
export type WireWorkerEvent = Static<typeof WorkerEventSchema>;

// ============================================================================
// Frame admission
// ============================================================================

/** One failure in a checked frame, as the schema read it. */
type SchemaFailure = NonNullable<ReturnType<typeof wireSchema.firstFailure>>;

/** A frame's declared identity: the envelope field that says which schema it
 * must satisfy. `ok` is a reply's discriminant; otherwise the kind decides
 * between the request table and the pushes, which is the split the protocol
 * types use. */
type FrameDeclaration =
	| { readonly envelope: "request"; readonly kind: keyof typeof workerRequestSchemas }
	| { readonly envelope: "reply" }
	| { readonly envelope: "push" }
	| { readonly envelope: null };

/** What one socket message turned out to be. `invalid` is not a refusal: the
 * boundary words it for its own direction (a server answers the request it
 * could not admit, a client settles the call the frame answered). `id` is
 * salvaged when the frame carried a usable one, so a boundary can still
 * correlate its answer; `unknownKind` is set only when the frame named a kind
 * neither direction declares, which is a peer/version mismatch rather than a
 * malformed payload. */
export type DecodedWorkerFrame =
	| { readonly kind: "request"; readonly request: WorkerRequest }
	| { readonly kind: "reply"; readonly reply: WorkerReply }
	| { readonly kind: "push"; readonly push: WorkerPush }
	| {
			readonly kind: "invalid";
			readonly id: string | null;
			readonly unknownKind: string | null;
			readonly error: string;
	  };

/** Read one socket message: parse it, then check it against the schema its
 * envelope names. Nothing downstream trusts a field the peer wrote, and a frame
 * that declares no envelope is refused rather than guessed at. */
export function decodeWorkerFrame(data: string): DecodedWorkerFrame {
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		return invalid(null, null, "frame is not JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return invalid(null, null, "frame is not a JSON object");
	}

	const frame = parsed as Record<string, unknown>;
	const id = typeof frame.id === "string" && frame.id !== "" ? frame.id : null;
	const declaration = declare(frame);

	switch (declaration.envelope) {
		case "reply": {
			const failure = schemaFailure(WorkerReplySchema, frame);
			if (failure !== null) return invalid(id, null, `malformed worker reply: ${describe(failure)}`);
			return { kind: "reply", reply: frame as unknown as WorkerReply };
		}
		case "request": {
			if (id === null) return invalid(null, null, "worker request names no `id`");
			const failure = schemaFailure(workerRequestSchemas[declaration.kind], frame);
			if (failure !== null) return invalid(id, null, `malformed worker request: ${describe(failure)}`);
			return { kind: "request", request: frame as unknown as WorkerRequest };
		}
		case "push": {
			const failure = schemaFailure(WorkerPushSchema, frame);
			if (failure !== null) return invalid(id, null, `malformed worker push: ${describe(failure)}`);
			return { kind: "push", push: frame as unknown as WorkerPush };
		}
		default: {
			const kind = typeof frame.kind === "string" ? frame.kind : null;
			return invalid(id, kind, kind === null ? "frame names no kind" : `unknown worker frame kind: ${kind}`);
		}
	}
}

/** Which schema the frame's envelope commits it to. */
function declare(frame: Record<string, unknown>): FrameDeclaration {
	if (typeof frame.ok === "boolean") return { envelope: "reply" };
	const kind = frame.kind;
	if (typeof kind !== "string") return { envelope: null };
	if (isWorkerRequestKind(kind)) return { envelope: "request", kind };
	if (kind === "hello" || kind === "observation" || kind === "event" || kind === "unavailable") {
		return { envelope: "push" };
	}
	return { envelope: null };
}

function invalid(id: string | null, unknownKind: string | null, error: string): DecodedWorkerFrame {
	return { kind: "invalid", id, unknownKind, error };
}

/** A failure as a refusal names it: what is wrong and where. */
function describe(failure: SchemaFailure): string {
	return `${failure.kind} \`${failure.path}\``;
}

/** One failure in a checked frame, or null when it conforms.
 *
 * Admission is the compiled checker's, not the error list's: this socket carries
 * whole session snapshots, and building TypeBox's error tree costs about 5us per
 * byte of a valid payload (a 100 KB `info` reply took 500 ms, blocking every
 * client of the Daemon). The list is built only to word a refusal. */
function schemaFailure(schema: TSchema, value: unknown): SchemaFailure | null {
	return wireSchema.checkSchema(schema, value) ? null : wireSchema.firstFailure(schema, value);
}

/** Why a reply's `result` is not what `kind` carries, or null when it is. The
 * check sits beside the table, so a caller never indexes a schema it cannot see
 * and the wording is not repeated at every call site. */
export function workerResultFailure(kind: WorkerRequest["kind"], value: unknown): string | null {
	const failure = schemaFailure(workerResultSchemas[kind], value);
	return failure === null ? null : describe(failure);
}

/** The discovery probe's request, checked rather than pattern-matched: the
 * probe is the one frame a daemon socket reads before it knows its peer. */
export function isWorkerProbeRequest(value: unknown): boolean {
	return wireSchema.checkSchema(WorkerProbeRequestSchema, value);
}

/** The discovery probe's answer, or null when the peer did not send one. A
 * launcher acts on `build` and `web`, so the shape is checked before either is
 * read. */
export function parseWorkerProbeReply(data: string): WorkerProbeReply | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		return null;
	}
	if (!wireSchema.checkSchema(WorkerProbeReplySchema, parsed)) return null;
	return parsed as unknown as WorkerProbeReply;
}
