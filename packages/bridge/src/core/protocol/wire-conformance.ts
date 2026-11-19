// ============================================================================
// Conformance — the compile-time proof that the schemas are the contract.
//
// The wire's vocabulary stays in `contract.ts` (and the Document contract): a
// hundred files name those interfaces, so they remain the source of the type
// every caller reads. The schemas are the source of the *runtime* check. This
// module holds the two together with type-level assertions, so a field added,
// renamed, or retyped on either side fails to compile instead of becoming a
// refusal at run time.
//
// Two kinds of assertion, because they mean different things:
//
//   - `Exact` — the schema accepts precisely the declared type.
//   - `Narrow` — the schema accepts a subset the protocol deliberately narrows,
//     which the TypeScript type cannot express. Each use names the restriction:
//     a thinking level drawn from the fixed set, an acknowledgement whose `ok`
//     is the literal `true` where the declared type says `boolean`.
//
// Nothing here runs; the file exists to be checked.
// ============================================================================

import type { Static } from "typebox";
import type { BuildStamp } from "../build-identity.ts";
import type {
	BashExecutionEntry,
	BranchSummaryEntry,
	CompactionEntry,
	Content,
	CustomEntry,
	CustomMessageEntry,
	Document,
	Entry,
	InternalEntry,
	JsonValue,
	LabelEntry,
	MessageEntry,
	ModelChangeEntry,
	ModelRef,
	PatchOp,
	SessionInfoEntry,
	Status,
	ThinkingLevelChangeEntry,
	ToolResultEntry,
	UnknownEntry,
	Usage,
} from "../document/contract.ts";
import type { CacheEntry, CacheEntryRecord } from "../replication/contract.ts";
import type { CacheEntryRecordSchema, CacheEntrySchema } from "./cache-record.ts";
import type {
	AsrCredential,
	DaemonInfo,
	DaemonInfoChangedMessage,
	DirectoryListing,
	FieldValue,
	GitDiffFileStat,
	ModelInfo,
	PatchMessage,
	PinnedModelInfo,
	PinnedModelSelection,
	PrefixCursor,
	ProjectInfo,
	PulledValue,
	PullRequestItem,
	QueueChangedMessage,
	ReplaceMessage,
	RpcFailureReply,
	RpcPayloadFor,
	RpcReplyFor,
	RpcVerb,
	ServerPushMessage,
	SessionActivityInfo,
	SessionAddress,
	SessionClosedMessage,
	SessionInfo,
	SessionListCursor,
	SessionLocation,
	SessionRef,
	SessionSettledMessage,
	SessionTarget,
	SnapshotFile,
	WorkerUnavailableMessage,
} from "./contract.ts";
import type {
	DaemonInfoChangedMessageSchema,
	PatchMessageSchema,
	QueueDeltaMessageSchema,
	QueueSnapshotMessageSchema,
	ReplaceMessageSchema,
	ServerPushMessageSchema,
	SessionClosedMessageSchema,
	SessionSettledMessageSchema,
	WorkerUnavailableMessageSchema,
} from "./wire-pushes.ts";
import type {
	AsrCredentialSchema,
	BashExecutionEntrySchema,
	BranchSummaryEntrySchema,
	BuildStampSchema,
	CompactionEntrySchema,
	ContentSchema,
	CustomEntrySchema,
	CustomMessageEntrySchema,
	DaemonInfoSchema,
	DirectoryListingSchema,
	DocumentSchema,
	EntrySchema,
	FieldValueSchema,
	GitDiffFileStatSchema,
	InternalEntrySchema,
	JsonSchema,
	LabelEntrySchema,
	MessageEntrySchema,
	ModelChangeEntrySchema,
	ModelInfoSchema,
	ModelRefSchema,
	PatchOpSchema,
	PinnedModelInfoSchema,
	PinnedModelSelectionSchema,
	PrefixCursorSchema,
	ProjectInfoSchema,
	PullRequestItemSchema,
	SessionActivityInfoSchema,
	SessionAddressSchema,
	SessionInfoEntrySchema,
	SessionInfoSchema,
	SessionListCursorSchema,
	SessionLocationSchema,
	SessionRefSchema,
	SessionTargetSchema,
	SnapshotFileSchema,
	StatusSchema,
	ThinkingLevelChangeEntrySchema,
	ToolResultEntrySchema,
	UnknownEntrySchema,
	UsageSchema,
} from "./wire-values.ts";
import type { RpcFailureReplySchema, RpcVerbName, replySchemas, requestSchemas } from "./wire-verbs.ts";

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Narrow<A, B> = [A] extends [B] ? true : false;
type Assert<T extends true> = T;
/** Every entry of a table must be `true`; the failing key is named in the error. */
type AllTrue<T extends Record<string, true>> = T;

// ============================================================================
// Values
// ============================================================================

type _Json = Assert<Exact<Static<typeof JsonSchema>, JsonValue>>;
type _Content = Assert<Exact<Static<typeof ContentSchema>, Content>>;
type _Usage = Assert<Exact<Static<typeof UsageSchema>, Usage>>;
type _ModelRef = Assert<Exact<Static<typeof ModelRefSchema>, ModelRef>>;
type _BuildStamp = Assert<Exact<Static<typeof BuildStampSchema>, BuildStamp>>;
type _Status = Assert<Exact<Static<typeof StatusSchema>, Status>>;
type _PatchOp = Assert<Exact<Static<typeof PatchOpSchema>, PatchOp>>;
type _SessionAddress = Assert<Exact<Static<typeof SessionAddressSchema>, SessionAddress>>;
type _SessionRef = Assert<Exact<Static<typeof SessionRefSchema>, SessionRef>>;
type _SessionTarget = Assert<Exact<Static<typeof SessionTargetSchema>, SessionTarget>>;
type _PrefixCursor = Assert<Exact<Static<typeof PrefixCursorSchema>, PrefixCursor>>;
type _SessionListCursor = Assert<Exact<Static<typeof SessionListCursorSchema>, SessionListCursor>>;
type _PullRequestItem = Assert<Exact<Static<typeof PullRequestItemSchema>, PullRequestItem>>;
type _PulledValue = Assert<Exact<Static<typeof import("./wire-values.ts").PulledValueSchema>, PulledValue>>;
type _FieldValue = Assert<Exact<Static<typeof FieldValueSchema>, FieldValue>>;
type _SessionLocation = Assert<Exact<Static<typeof SessionLocationSchema>, SessionLocation>>;
type _SessionActivity = Assert<Exact<Static<typeof SessionActivityInfoSchema>, SessionActivityInfo>>;
type _SessionInfo = Assert<Exact<Static<typeof SessionInfoSchema>, SessionInfo>>;
type _ProjectInfo = Assert<Exact<Static<typeof ProjectInfoSchema>, ProjectInfo>>;
type _ModelInfo = Assert<Exact<Static<typeof ModelInfoSchema>, ModelInfo>>;
type _PinnedModelInfo = Assert<Exact<Static<typeof PinnedModelInfoSchema>, PinnedModelInfo>>;
type _PinnedModelSelection = Assert<Exact<Static<typeof PinnedModelSelectionSchema>, PinnedModelSelection>>;
type _DaemonInfo = Assert<Exact<Static<typeof DaemonInfoSchema>, DaemonInfo>>;
type _SnapshotFile = Assert<Exact<Static<typeof SnapshotFileSchema>, SnapshotFile>>;
type _DirectoryListing = Assert<Exact<Static<typeof DirectoryListingSchema>, DirectoryListing>>;
type _GitDiffFileStat = Assert<Exact<Static<typeof GitDiffFileStatSchema>, GitDiffFileStat>>;
type _AsrCredential = Assert<Exact<Static<typeof AsrCredentialSchema>, AsrCredential>>;

// ============================================================================
// Entries, one variant at a time
//
// A mismatch then names the variant instead of the whole union. Every variant is
// exact: the two labels a Session carries (`label`, `name`) are declared
// optional, which is the one spelling that agrees with a wire form where the key
// may be absent.
// ============================================================================

type _MessageEntry = Assert<Exact<Static<typeof MessageEntrySchema>, MessageEntry>>;
type _ToolResultEntry = Assert<Exact<Static<typeof ToolResultEntrySchema>, ToolResultEntry>>;
type _BashExecutionEntry = Assert<Exact<Static<typeof BashExecutionEntrySchema>, BashExecutionEntry>>;
type _CompactionEntry = Assert<Exact<Static<typeof CompactionEntrySchema>, CompactionEntry>>;
type _BranchSummaryEntry = Assert<Exact<Static<typeof BranchSummaryEntrySchema>, BranchSummaryEntry>>;
type _ModelChangeEntry = Assert<Exact<Static<typeof ModelChangeEntrySchema>, ModelChangeEntry>>;
type _ThinkingLevelChangeEntry = Assert<Exact<Static<typeof ThinkingLevelChangeEntrySchema>, ThinkingLevelChangeEntry>>;
type _LabelEntry = Assert<Exact<Static<typeof LabelEntrySchema>, LabelEntry>>;
type _SessionInfoEntry = Assert<Exact<Static<typeof SessionInfoEntrySchema>, SessionInfoEntry>>;
type _CustomEntry = Assert<Exact<Static<typeof CustomEntrySchema>, CustomEntry>>;
type _CustomMessageEntry = Assert<Exact<Static<typeof CustomMessageEntrySchema>, CustomMessageEntry>>;
type _UnknownEntry = Assert<Exact<Static<typeof UnknownEntrySchema>, UnknownEntry>>;
type _InternalEntry = Assert<Exact<Static<typeof InternalEntrySchema>, InternalEntry>>;

type _Entry = Assert<Exact<Static<typeof EntrySchema>, Entry>>;
type _Document = Assert<Exact<Static<typeof DocumentSchema>, Document>>;

// The cache record's schema is a *narrowing* of the entry declaration, not an
// equal: it selects the persisted arm (the sealed literal, the required `ord`)
// and the stripped lazy forms. `Narrow` states that direction, so a widened
// cache schema (one that admits a live or pulled entry) fails here.
type _CacheEntry = Assert<Narrow<Static<typeof CacheEntrySchema>, CacheEntry>>;
type _CacheEntryRecord = Assert<Narrow<Static<typeof CacheEntryRecordSchema>, CacheEntryRecord>>;
/** Every entry kind the cache projection covers is in the schema: a kind added
 * to the model fails here until its cache projection is composed too. */
type _CacheEntryKinds = Assert<Exact<Static<typeof CacheEntrySchema>["kind"], CacheEntry["kind"]>>;

// ============================================================================
// Requests, by verb
// ============================================================================

/** Requests whose schema deliberately narrows the declared type. A thinking
 * level is drawn from the protocol's fixed set (`THINKING_LEVEL_NAMES`), which
 * the interface types as `string`: pi would cast an unknown name straight into
 * its own state, so the wire refuses it instead. */
type RestrictedRequestVerb = "newSession" | "prompt" | "setPinnedModels";

type RequestConformance = {
	[V in RpcVerbName]: V extends RestrictedRequestVerb
		? Narrow<Static<(typeof requestSchemas)[V]>, RpcPayloadFor<V>>
		: Exact<Static<(typeof requestSchemas)[V]>, RpcPayloadFor<V>>;
};

type _Requests = AllTrue<RequestConformance>;

/** The request table and the declared verbs name each other: a verb with a
 * request and no reply (or the reverse) has no handler table to appear in. */
type _VerbSets = Assert<Exact<keyof typeof requestSchemas, RpcVerb>>;

// ============================================================================
// Replies, by verb
// ============================================================================

/** Verbs whose declared reply is the shared acknowledgement (`ok: boolean`).
 * Their schema states the literal a success frame carries. */
type AcknowledgementVerb =
	| "abort"
	| "console"
	| "detach"
	| "discardSteer"
	| "navigate"
	| "prompt"
	| "renameSession"
	| "setLabel"
	| "setPinnedModels"
	| "setSessionLocation"
	| "trashSession";

type ReplyConformance = {
	[V in RpcVerbName]: V extends AcknowledgementVerb
		? Narrow<Static<(typeof replySchemas)[V]>, RpcReplyFor<V>>
		: Exact<Static<(typeof replySchemas)[V]>, RpcReplyFor<V>>;
};

type _Replies = AllTrue<ReplyConformance>;

type _Failure = Assert<Exact<Static<typeof RpcFailureReplySchema>, RpcFailureReply>>;

// ============================================================================
// Pushes
// ============================================================================

type _Replace = Assert<Exact<Static<typeof ReplaceMessageSchema>, ReplaceMessage>>;
type _Patch = Assert<Exact<Static<typeof PatchMessageSchema>, PatchMessage>>;
/** Each queue frame is one member of the declared two-member union, so each is
 * a subset and the union itself is what must be exact. */
type _QueueSnapshot = Assert<Narrow<Static<typeof QueueSnapshotMessageSchema>, QueueChangedMessage>>;
type _QueueDelta = Assert<Narrow<Static<typeof QueueDeltaMessageSchema>, QueueChangedMessage>>;
type _Settled = Assert<Exact<Static<typeof SessionSettledMessageSchema>, SessionSettledMessage>>;
type _DaemonInfoChanged = Assert<Exact<Static<typeof DaemonInfoChangedMessageSchema>, DaemonInfoChangedMessage>>;
type _WorkerUnavailable = Assert<Exact<Static<typeof WorkerUnavailableMessageSchema>, WorkerUnavailableMessage>>;
type _SessionClosed = Assert<Exact<Static<typeof SessionClosedMessageSchema>, SessionClosedMessage>>;
type _Pushes = Assert<Exact<Static<typeof ServerPushMessageSchema>, ServerPushMessage>>;
