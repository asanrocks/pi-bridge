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
import type {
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
import type { WorkerProbeReply, WorkerPush, WorkerReply, WorkerRequest } from "./worker-protocol.ts";
import type {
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
