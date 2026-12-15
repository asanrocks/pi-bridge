// ============================================================================
// Worker frame conformance — the compile-time proof for the second socket.
//
// `worker-protocol.ts` declares the frames, `worker-schema.ts` declares their
// runtime checks, and this file fails to compile when the two disagree. It is
// the host's counterpart to `core/protocol/wire-conformance.ts`; the reason it
// is separate is the reason the schema is separate: `core` may not name a Worker.
//
// JSON Schema has no spelling for a `readonly` array, so the frames that declare
// one (`pull.requests`, observation `ops`, the push that carries a frame, and the
// frame union containing all of them) are held in the direction that matters for
// a decoder: the schema's value is one the declared type accepts.
// ============================================================================

import type { Static } from "typebox";
import type { SessionCommandName, SessionCommandPayload } from "../../core/index.ts";
import type {
	CreateSessionOptions,
	QueueSnapshot,
	SessionTarget,
	WorkerEvent,
	WorkerInfo,
	WorkerObservation,
	WorkerObservationFrame,
	WorkerRegistration,
	WorkerRepository,
	WorkerService,
	WorkerSessionCommands,
	WorkerSettings,
} from "./contract.ts";
import type {
	WorkerCommandRequest,
	WorkerProbeReply,
	WorkerPush,
	WorkerReply,
	WorkerRequest,
} from "./worker-protocol.ts";
import type {
	CreateSessionOptionsSchema,
	QueueSnapshotSchema,
	WorkerEventSchema,
	WorkerFrameSchema,
	WorkerInfoSchema,
	WorkerObservationFrameSchema,
	WorkerProbeReplySchema,
	WorkerPushSchema,
	WorkerRegistrationSchema,
	WorkerReplySchema,
	WorkerRequestSchema,
	WorkerTargetSchema,
	workerRequestSchemas,
	workerResultSchemas,
} from "./worker-schema.ts";

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Narrow<A, B> = [A] extends [B] ? true : false;
type Assert<T extends true> = T;

// ============================================================================
// Identity and reports
// ============================================================================

type _Registration = Assert<Exact<Static<typeof WorkerRegistrationSchema>, WorkerRegistration>>;
type _Target = Assert<Exact<Static<typeof WorkerTargetSchema>, SessionTarget>>;
type _Info = Assert<Exact<Static<typeof WorkerInfoSchema>, WorkerInfo>>;
type _QueueSnapshot = Assert<Exact<Static<typeof QueueSnapshotSchema>, QueueSnapshot>>;
type _ProbeReply = Assert<Exact<Static<typeof WorkerProbeReplySchema>, WorkerProbeReply>>;

// ============================================================================
// Frames
// ============================================================================

type _ObservationFrame = Assert<Narrow<Static<typeof WorkerObservationFrameSchema>, WorkerObservationFrame>>;
type _Event = Assert<Exact<Static<typeof WorkerEventSchema>, WorkerEvent>>;
type _Request = Assert<Narrow<Static<typeof WorkerRequestSchema>, WorkerRequest>>;
type _Reply = Assert<Exact<Static<typeof WorkerReplySchema>, WorkerReply>>;
/** An observation push carries the frame that declares a readonly `ops` array,
 * so this is the subset direction like the frame itself. */
type _Push = Assert<Narrow<Static<typeof WorkerPushSchema>, WorkerPush>>;
type _Frame = Assert<Narrow<Static<typeof WorkerFrameSchema>, WorkerRequest | WorkerReply | WorkerPush>>;

// ============================================================================
// Results, held to the service method that produces them
//
// A reply's `result` is a `JsonValue` on the wire; these assertions name the
// shape the Daemon actually reads out of it, so a change to a method's return
// type cannot leave the checker behind.
// ============================================================================

type _InfoResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["info"]>, Awaited<ReturnType<WorkerSettings["info"]>>>
>;
type _ListQueueResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["listQueue"]>, Awaited<ReturnType<WorkerService["listQueue"]>>>
>;
type _ListSessionsResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["listSessions"]>, Awaited<ReturnType<WorkerService["listSessions"]>>>
>;
type _PullResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["pull"]>, Awaited<ReturnType<WorkerObservation["pull"]>>>
>;
type _ListFilesResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["listFiles"]>, Awaited<ReturnType<WorkerRepository["listFiles"]>>>
>;
type _ReadFileResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["readFile"]>, Awaited<ReturnType<WorkerRepository["readFile"]>>>
>;
type _ListDirectoryResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["listDirectory"]>, Awaited<ReturnType<WorkerRepository["listDirectory"]>>>
>;
type _GitShowResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["gitShow"]>, Awaited<ReturnType<WorkerRepository["gitShow"]>>>
>;
type _GitBaseResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["gitBase"]>, Awaited<ReturnType<WorkerRepository["gitBase"]>>>
>;
type _GitDiffResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["gitDiff"]>, Awaited<ReturnType<WorkerRepository["gitDiff"]>>>
>;
type _GitHistoryResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["gitHistory"]>, Awaited<ReturnType<WorkerRepository["gitHistory"]>>>
>;
type _GitRefsResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["gitRefs"]>, Awaited<ReturnType<WorkerRepository["gitRefs"]>>>
>;
type _GitResetPreviewResult = Assert<
	Exact<
		Static<(typeof workerResultSchemas)["gitResetPreview"]>,
		Awaited<ReturnType<WorkerRepository["gitResetPreview"]>>
	>
>;
type _GitResetResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["gitReset"]>, Awaited<ReturnType<WorkerRepository["gitReset"]>>>
>;
type _CompactResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["compact"]>, Awaited<ReturnType<WorkerSessionCommands["compact"]>>>
>;
type _RecoverResult = Assert<
	Exact<Static<(typeof workerResultSchemas)["recoverTurn"]>, Awaited<ReturnType<WorkerSessionCommands["recoverTurn"]>>>
>;

// A command carries no value: the wire states that as `null` rather than as an
// absent field, so the reply is complete on its own.
type _CommandResult = Assert<Exact<Static<(typeof workerResultSchemas)["prompt"]>, null>>;
type _ShutdownResult = Assert<Exact<Static<(typeof workerResultSchemas)["shutdown"]>, null>>;

// ============================================================================
// Command frames, held to the shared specification
//
// A command frame's schema must state exactly the fields the shared spec derives
// for that verb (ADR 26): the browser payload's own fields, plus this socket's
// `id` and `target`. The field *sets* are compared both ways, and the schema's
// value must be one the declared frame accepts; a schema may narrow a value (the
// thinking level is an enumeration where the declaration says `string`), but it
// may not omit a field or invent one.
//
// This is what makes the derivation bite: a payload field added to
// `PromptRequest` reaches `WorkerCommandRequest` automatically, and fails here
// until this socket's schema admits it too — so a command cannot be carried by
// one wire and silently dropped by the other.
// ============================================================================

/** One command frame as declared: the derived payload plus this envelope. */
type DeclaredCommandFrame<K extends SessionCommandName> = {
	readonly id: string;
	readonly kind: K;
	readonly target: SessionTarget;
} & SessionCommandPayload<K>;

/** The field set a frame declares, and the narrower value its schema admits. */
type FrameMatchesSchema<K extends SessionCommandName> = Exact<
	keyof Static<(typeof workerRequestSchemas)[K]>,
	keyof DeclaredCommandFrame<K>
> extends true
	? Narrow<Static<(typeof workerRequestSchemas)[K]>, DeclaredCommandFrame<K>>
	: false;

type _CommandFrameConformance = Assert<
	{
		[K in SessionCommandName]: FrameMatchesSchema<K>;
	}[SessionCommandName] extends true
		? true
		: false
>;

/** Every frame in the union is one of the spec's verbs, and every verb in the
 * spec has a frame: the two lists are the same list. */
type _CommandFrameKinds = Assert<Exact<WorkerCommandRequest["kind"], SessionCommandName>>;

/** A creation's option bag is the in-process one minus the sink: the socket
 * cannot carry a delivery callback, so it names the value fields instead. */
type _CreateSessionOptions = Assert<
	Exact<keyof Static<typeof CreateSessionOptionsSchema>, keyof Omit<CreateSessionOptions, "sink">> extends true
		? Narrow<Static<typeof CreateSessionOptionsSchema>, Omit<CreateSessionOptions, "sink">>
		: false
>;
