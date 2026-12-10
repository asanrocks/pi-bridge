// ============================================================================
// Protocol component — the public entry point.
//
// Outside code imports this module (or `contract.ts` for types) and nothing
// else under `src/core/protocol/`. The component owns the wire contract: the
// request, reply, and push envelopes, the daemon and listing values they carry,
// the reply decoders, transport compaction, and the browser's typed RPC client.
// The server half of the same contract — refusing a client frame — is the
// transport's socket boundary (`host/transport/decode.ts`), because a refusal is
// the Connection's policy, not the wire's vocabulary. The component is
// browser-safe: it composes the Document and Replication components and names
// no socket implementation, store, or host.
// ============================================================================

// The cache record's decoder travels with the schema machinery it is built
// from; the Replication component produces records and this decides a stored
// value is still one (ADR 26: a projection is not a second model).
export { decodeCacheRecord, decodeCacheRecords, isCacheEntry } from "./cache-record.ts";
export type { BridgeClientOptions, BridgeTransport } from "./client.ts";
export { BridgeClient } from "./client.ts";
export { CompactCodec } from "./compact-codec.ts";
export type {
	AbortRequest,
	AsrCredential,
	AsrCredentialsReply,
	AsrCredentialsRequest,
	AttachOutcome,
	ClientMessage,
	CompactReply,
	CompactRequest,
	ConsoleRequest,
	DaemonInfo,
	DaemonInfoChangedMessage,
	DetachRequest,
	DirectoryEntry,
	DirectoryListing,
	DiscardSteerRequest,
	Failure,
	FailureKind,
	FieldValue,
	GetDaemonInfoReply,
	GetDaemonInfoRequest,
	GitBaseReply,
	GitBaseRequest,
	GitDiffFileStat,
	GitDiffFileStatus,
	GitDiffReply,
	GitDiffRequest,
	GitDiffState,
	GitHead,
	GitShowReply,
	GitShowRequest,
	InitialSyncFrame,
	ListDirectoryReply,
	ListDirectoryRequest,
	ListFilesReply,
	ListFilesRequest,
	ListQueueReply,
	ListQueueRequest,
	ListSessionsReply,
	ListSessionsRequest,
	ModelInfo,
	NavigateRequest,
	NewSessionReply,
	NewSessionRequest,
	OpenSessionReply,
	OpenSessionRequest,
	PatchMessage,
	PinnedModelInfo,
	PinnedModelSelection,
	PrefixCursor,
	ProjectInfo,
	PromptRequest,
	PulledValue,
	PullReply,
	PullRequest,
	PullRequestItem,
	QueueChangedMessage,
	QueueDeltaMessage,
	QueueSnapshotMessage,
	ReadFileReply,
	ReadFileRequest,
	RecoverTurnReply,
	RecoverTurnRequest,
	RenameSessionRequest,
	ReplaceMessage,
	RpcFailureReply,
	RpcHandlerVerb,
	RpcPayloadFor,
	RpcReply,
	RpcReplyFor,
	RpcReplyMap,
	RpcReplyOutcomeFor,
	RpcRequest,
	RpcRequestBody,
	RpcRequestFor,
	RpcSuccessReply,
	RpcTransitionVerb,
	RpcVerb,
	RpcVerbDrift,
	ServerMessage,
	ServerPushMessage,
	ServerReply,
	SessionActivityInfo,
	SessionAddress,
	SessionClosedMessage,
	SessionInfo,
	SessionListCursor,
	SessionLocation,
	SessionOutcome,
	SessionRef,
	SessionSettledMessage,
	SessionTarget,
	SetLabelRequest,
	SetPinnedModelsRequest,
	SetSessionLocationRequest,
	SnapshotFile,
	SnapshotState,
	TextPolishReply,
	TextPolishRequest,
	TrashSessionRequest,
	VerbReply,
	WorkerUnavailableMessage,
} from "./contract.ts";
// The refusal vocabulary: one value both crossings carry, and the one
// conversion that turns a throw into it (`failure.ts`).
export { FailureError, failure, failureFromWire, failureOf, unknownProject } from "./failure.ts";
export {
	MAX_COMPACT_INSTRUCTIONS,
	MAX_IMAGE_BASE64_LENGTH,
	MAX_IMAGES_PER_MESSAGE,
	MAX_PINNED_MODELS,
	THINKING_LEVEL_NAMES,
} from "./limits.ts";
export {
	decodeAckReply,
	decodeAsrCredentialsReply,
	decodeCompactReply,
	decodeDaemonInfoReply,
	decodeGitBaseReply,
	decodeGitDiffReply,
	decodeGitShowReply,
	decodeListDirectoryReply,
	decodeListFilesReply,
	decodeListQueueReply,
	decodeListSessionsReply,
	decodeNewSessionReply,
	decodeOpenSessionReply,
	decodePullReply,
	decodeReadFileReply,
	decodeRecoverTurnReply,
	decodeTextPolishReply,
} from "./replies.ts";
// The wire's runtime schemas travel as one namespace: the module is a large,
// flat declaration set, and naming it once keeps this door (and the layer and
// package entries above it) from restating sixty names. The types those schemas
// produce are read from `contract.ts` (`RpcPayloadFor`/`RpcReplyFor`), so there
// is no second pair to name here.
export * as wireSchema from "./wire-schema.ts";
