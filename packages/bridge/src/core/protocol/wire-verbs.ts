// ============================================================================
// Verb schemas — one declaration per RPC verb: its payload and its reply.
//
// The verb list is `RpcReplyMap` in `contract.ts`; this module states the same
// verbs as data, and `conformance.ts` fails to compile when the two disagree.
// That is what lets a boundary decode a frame without a hand-written arm per
// verb: the schemas are checked once, outside the request path, and a verb that
// exists in one place and not the other is a type error rather than a runtime
// surprise.
//
// Payload schemas exclude the correlation `id`. It is not part of any verb's
// payload — a frame with no usable id is discarded because nothing could be
// correlated with the refusal — so the socket boundary owns it and joins it
// after the payload is admitted. Reply schemas include it, because a reply is
// only meaningful addressed to a caller.
//
// A refusal is not in the map: every verb can fail, so one schema states it.
// ============================================================================

import { type Static, type TSchema, Type } from "typebox";
import {
	MAX_COMPACT_INSTRUCTIONS,
	MAX_IMAGE_BASE64_LENGTH,
	MAX_IMAGES_PER_MESSAGE,
	MAX_PINNED_MODELS,
	THINKING_LEVEL_NAMES,
} from "./limits.ts";
import {
	AsrCredentialSchema,
	absentSnapshotProperties,
	binarySnapshotProperties,
	closedObject,
	daemonInfoProperties,
	directoryListingProperties,
	fileSnapshotProperties,
	GitDiffFileStatSchema,
	JsonSchema,
	PrefixCursorSchema,
	PulledValueSchema,
	PullRequestItemSchema,
	SessionInfoSchema,
	SessionListCursorSchema,
	SessionLocationSchema,
	SessionRefSchema,
} from "./wire-values.ts";

// ============================================================================
// Shared request pieces
// ============================================================================

/** An address component: the protocol refuses an empty one, so the schema does
 * too. The *message* a client sees stays the socket boundary's ("Missing
 * `projectId`"), because clients match on that vocabulary. */
const addressPart = () => Type.String({ minLength: 1 });

/** Prose: content is required, whitespace alone is not text. */
const prose = () => Type.String({ pattern: "\\S" });

const thinkingLevel = () => Type.Union(THINKING_LEVEL_NAMES.map((name) => Type.Literal(name)));

/** Optional image attachments: the wire's `ImageContent`, bounded by the caps.
 * `type` is required here because the protocol declares it required; the socket
 * boundary no longer has to re-state it on the way through. */
const images = () =>
	Type.Array(
		closedObject({
			type: Type.Literal("image"),
			data: Type.String({ maxLength: MAX_IMAGE_BASE64_LENGTH }),
			mimeType: Type.String(),
		}),
		{ maxItems: MAX_IMAGES_PER_MESSAGE },
	);

/** The optional carries a prompt and a creation share: images, a model, and a
 * thinking level. A factory, so both verbs — and the Worker's second socket,
 * which relays the same payload — admit exactly these three with the same caps
 * instead of restating them. */
export const messageCarries = () => ({
	images: Type.Optional(images()),
	model: Type.Optional(
		closedObject({
			provider: Type.String({ minLength: 1 }),
			modelId: Type.String({ minLength: 1 }),
		}),
	),
	thinkingLevel: Type.Optional(thinkingLevel()),
});

// ============================================================================
// Request payloads, by verb
// ============================================================================

export const PromptRequestSchema = closedObject({
	verb: Type.Literal("prompt"),
	text: Type.String(),
	...messageCarries(),
});

export const AbortRequestSchema = closedObject({ verb: Type.Literal("abort") });
export const DiscardSteerRequestSchema = closedObject({ verb: Type.Literal("discardSteer") });

export const CompactRequestSchema = closedObject({
	verb: Type.Literal("compact"),
	customInstructions: Type.Optional(Type.String({ maxLength: MAX_COMPACT_INSTRUCTIONS })),
});

export const RenameSessionRequestSchema = closedObject({
	verb: Type.Literal("renameSession"),
	name: Type.String(),
});

export const SetLabelRequestSchema = closedObject({
	verb: Type.Literal("setLabel"),
	entryId: Type.String(),
	label: Type.String(),
});

export const NavigateRequestSchema = closedObject({
	verb: Type.Literal("navigate"),
	entryId: Type.Union([Type.String(), Type.Null()]),
});

export const RecoverTurnRequestSchema = closedObject({ verb: Type.Literal("recoverTurn") });

export const OpenSessionRequestSchema = closedObject({
	verb: Type.Literal("openSession"),
	projectId: addressPart(),
	stem: addressPart(),
	cursor: Type.Optional(PrefixCursorSchema),
});

/** The creation's payload. The property order is the order a refusal reports a
 * missing field in (`text` identifies the creation before `operationId` names
 * it), because the socket boundary reports the schema's first failure. */
export const NewSessionRequestSchema = closedObject({
	verb: Type.Literal("newSession"),
	projectId: addressPart(),
	text: prose(),
	operationId: addressPart(),
	...messageCarries(),
});

export const DetachRequestSchema = closedObject({ verb: Type.Literal("detach") });

export const TrashSessionRequestSchema = closedObject({
	verb: Type.Literal("trashSession"),
	projectId: addressPart(),
	stem: addressPart(),
});

export const ListSessionsRequestSchema = closedObject({
	verb: Type.Literal("listSessions"),
	projectId: addressPart(),
	max: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
	cursor: Type.Optional(Type.Union([SessionListCursorSchema, Type.Null()])),
});

export const ListQueueRequestSchema = closedObject({ verb: Type.Literal("listQueue") });

export const SetSessionLocationRequestSchema = closedObject({
	verb: Type.Literal("setSessionLocation"),
	projectId: addressPart(),
	stem: addressPart(),
	location: SessionLocationSchema,
});

export const GetDaemonInfoRequestSchema = closedObject({ verb: Type.Literal("getDaemonInfo") });

export const SetPinnedModelsRequestSchema = closedObject({
	verb: Type.Literal("setPinnedModels"),
	models: Type.Array(
		closedObject({
			provider: addressPart(),
			id: addressPart(),
			thinkingLevel: Type.Optional(thinkingLevel()),
		}),
		{ maxItems: MAX_PINNED_MODELS },
	),
});

export const AsrCredentialsRequestSchema = closedObject({ verb: Type.Literal("asrCredentials") });

export const TextPolishRequestSchema = closedObject({
	verb: Type.Literal("textPolish"),
	text: prose(),
});

export const PullRequestSchema = closedObject({
	verb: Type.Literal("pull"),
	requests: Type.Array(PullRequestItemSchema),
});

export const ListFilesRequestSchema = closedObject({
	verb: Type.Literal("listFiles"),
	prefix: Type.String(),
	projectId: addressPart(),
});

export const ReadFileRequestSchema = closedObject({
	verb: Type.Literal("readFile"),
	path: addressPart(),
	state: Type.Optional(Type.String({ minLength: 1 })),
});

export const ListDirectoryRequestSchema = closedObject({
	verb: Type.Literal("listDirectory"),
	path: addressPart(),
	state: Type.Optional(Type.String({ minLength: 1 })),
});

export const GitShowRequestSchema = closedObject({
	verb: Type.Literal("gitShow"),
	commit: addressPart(),
});

export const GitBaseRequestSchema = closedObject({
	verb: Type.Literal("gitBase"),
	directory: addressPart(),
	commit: addressPart(),
});

export const GitDiffRequestSchema = closedObject({
	verb: Type.Literal("gitDiff"),
	directory: addressPart(),
	old: Type.String(),
	new: Type.String(),
});

export const ConsoleRequestSchema = closedObject({
	verb: Type.Literal("console"),
	level: Type.Union([Type.Literal("log"), Type.Literal("warn"), Type.Literal("error")]),
	args: Type.Array(JsonSchema),
});

/** Every request payload, by verb. This table is the protocol's verb list on the
 * request side: the socket boundary looks a verb up here instead of switching
 * over hand-written arms. */
export const requestSchemas = {
	abort: AbortRequestSchema,
	asrCredentials: AsrCredentialsRequestSchema,
	compact: CompactRequestSchema,
	console: ConsoleRequestSchema,
	detach: DetachRequestSchema,
	discardSteer: DiscardSteerRequestSchema,
	getDaemonInfo: GetDaemonInfoRequestSchema,
	gitBase: GitBaseRequestSchema,
	gitDiff: GitDiffRequestSchema,
	gitShow: GitShowRequestSchema,
	listDirectory: ListDirectoryRequestSchema,
	listFiles: ListFilesRequestSchema,
	listQueue: ListQueueRequestSchema,
	listSessions: ListSessionsRequestSchema,
	navigate: NavigateRequestSchema,
	newSession: NewSessionRequestSchema,
	openSession: OpenSessionRequestSchema,
	prompt: PromptRequestSchema,
	pull: PullRequestSchema,
	readFile: ReadFileRequestSchema,
	recoverTurn: RecoverTurnRequestSchema,
	renameSession: RenameSessionRequestSchema,
	setLabel: SetLabelRequestSchema,
	setPinnedModels: SetPinnedModelsRequestSchema,
	setSessionLocation: SetSessionLocationRequestSchema,
	textPolish: TextPolishRequestSchema,
	trashSession: TrashSessionRequestSchema,
} as const satisfies Record<string, TSchema>;

/** The declared verb names, in one list. A frame whose `verb` is not one of
 * these names no handler. */
export const rpcVerbNames = Object.keys(requestSchemas) as Array<keyof typeof requestSchemas>;

export type RpcVerbName = keyof typeof requestSchemas;

/** Any admitted request payload: the union of the per-verb schemas, tagged by
 * `verb`. `Type.Union` checks by the tag, so only the named verb's branch runs. */
export const RpcRequestBodySchema = Type.Union(
	rpcVerbNames.map((verb) => requestSchemas[verb]) as [
		(typeof requestSchemas)[RpcVerbName],
		...(typeof requestSchemas)[RpcVerbName][],
	],
);

// ============================================================================
// Replies, by verb
// ============================================================================

const okEnvelope = { id: Type.String(), ok: Type.Literal(true) };

/** The acknowledgement most verbs answer with: `error` when the host completed
 * the call but has something to report about it. */
export const VerbReplySchema = closedObject({
	id: Type.String(),
	ok: Type.Boolean(),
	error: Type.Optional(Type.String()),
});

/** The routing envelope every reply shares: the correlation id, the outcome,
 * and the host's reason when it refused. Deliberately open — the verb's own
 * fields follow it, and the verb's decoder is what validates those. A client
 * resolving a pending call needs only this much to route the reply.
 */
export const ReplyEnvelopeSchema = Type.Object({
	id: Type.String(),
	ok: Type.Boolean(),
	error: Type.Optional(Type.String()),
});

/** A refusal: the id it answers, `ok: false`, and the reason when there is one. */
export const RpcFailureReplySchema = closedObject({
	id: Type.String(),
	ok: Type.Literal(false),
	error: Type.Optional(Type.String()),
});

export const OpenSessionReplySchema = Type.Union([
	closedObject({ id: Type.String(), ok: Type.Literal(true), session: SessionRefSchema }),
	closedObject({ id: Type.String(), ok: Type.Literal(false), error: Type.Optional(Type.String()) }),
]);

export const NewSessionReplySchema = Type.Union([
	closedObject({
		id: Type.String(),
		ok: Type.Literal(true),
		session: SessionRefSchema,
		operationId: Type.String(),
	}),
	closedObject({ id: Type.String(), ok: Type.Literal(false), error: Type.Optional(Type.String()) }),
]);

export const CompactReplySchema = closedObject({
	...okEnvelope,
	tokensBefore: Type.Number(),
	estimatedTokensAfter: Type.Optional(Type.Number()),
});

export const RecoverTurnReplySchema = closedObject({
	...okEnvelope,
	action: Type.Union([Type.Literal("retry"), Type.Literal("continue")]),
});

export const PullReplySchema = closedObject({
	...okEnvelope,
	values: Type.Array(PulledValueSchema),
	/** The attachment generation the values describe; required, because a
	 * client whose mirror advanced drops them. */
	generation: Type.Number(),
});

export const ListSessionsReplySchema = closedObject({
	...okEnvelope,
	sessions: Type.Array(SessionInfoSchema),
	hasMore: Type.Optional(Type.Boolean()),
	nextCursor: Type.Optional(SessionListCursorSchema),
});

export const ListQueueReplySchema = closedObject({
	...okEnvelope,
	sessions: Type.Array(SessionInfoSchema),
});

export const ListFilesReplySchema = closedObject({
	...okEnvelope,
	entries: Type.Array(closedObject({ path: Type.String(), isDirectory: Type.Boolean() })),
});

export const ReadFileReplySchema = Type.Union([
	closedObject({ ...okEnvelope, ...fileSnapshotProperties }),
	closedObject({ ...okEnvelope, ...absentSnapshotProperties }),
	closedObject({ ...okEnvelope, ...binarySnapshotProperties }),
]);

export const ListDirectoryReplySchema = closedObject({ ...okEnvelope, ...directoryListingProperties });

export const GitShowReplySchema = closedObject({
	...okEnvelope,
	output: Type.String(),
	truncated: Type.Boolean(),
});

export const GitBaseReplySchema = closedObject({ ...okEnvelope, baseline: Type.String() });

export const GitDiffReplySchema = closedObject({
	...okEnvelope,
	files: Type.Array(GitDiffFileStatSchema),
	filesOmitted: Type.Optional(Type.Number()),
	untrackedOmitted: Type.Optional(Type.Number()),
});

export const GetDaemonInfoReplySchema = closedObject({
	...okEnvelope,
	...daemonInfoProperties,
	devMode: Type.Boolean(),
});

export const AsrCredentialsReplySchema = closedObject({ ...okEnvelope, auth: AsrCredentialSchema });

export const TextPolishReplySchema = closedObject({ ...okEnvelope, text: Type.String() });

/** Every verb's successful reply, by verb. Same key set as `requestSchemas`;
 * `conformance.ts` checks that, so a verb cannot gain a request without a reply
 * or the reverse. */
export const replySchemas = {
	abort: VerbReplySchema,
	asrCredentials: AsrCredentialsReplySchema,
	compact: CompactReplySchema,
	console: VerbReplySchema,
	detach: VerbReplySchema,
	discardSteer: VerbReplySchema,
	getDaemonInfo: GetDaemonInfoReplySchema,
	gitBase: GitBaseReplySchema,
	gitDiff: GitDiffReplySchema,
	gitShow: GitShowReplySchema,
	listDirectory: ListDirectoryReplySchema,
	listFiles: ListFilesReplySchema,
	listQueue: ListQueueReplySchema,
	listSessions: ListSessionsReplySchema,
	navigate: VerbReplySchema,
	newSession: NewSessionReplySchema,
	openSession: OpenSessionReplySchema,
	prompt: VerbReplySchema,
	pull: PullReplySchema,
	readFile: ReadFileReplySchema,
	recoverTurn: RecoverTurnReplySchema,
	renameSession: VerbReplySchema,
	setLabel: VerbReplySchema,
	setPinnedModels: VerbReplySchema,
	setSessionLocation: VerbReplySchema,
	textPolish: TextPolishReplySchema,
	trashSession: VerbReplySchema,
} as const satisfies Record<RpcVerbName, TSchema>;

/** Any reply frame: a verb's success shape or a refusal. */
export const ServerReplySchema = Type.Union([RpcFailureReplySchema, ...Object.values(replySchemas)]);

/** The verbs whose request changes the Connection's attachment. The socket
 * boundary runs them on its serialized line rather than in the handler table;
 * the list is stated here because a decoder that admits a frame must know it. */
export const transitionVerbNames = ["openSession", "newSession", "detach"] as const;

export type TransitionVerbName = (typeof transitionVerbNames)[number];

// ============================================================================
// Schema-derived types
// ============================================================================

export type WireRequestBody = Static<typeof RpcRequestBodySchema>;
/** The request payload one verb declares. */
export type WireRequest<V extends RpcVerbName> = Static<(typeof requestSchemas)[V]>;
/** The success reply one verb declares. */
export type WireReply<V extends RpcVerbName> = Static<(typeof replySchemas)[V]>;
export type WireRequestFor<V extends RpcVerbName> = Static<(typeof requestSchemas)[V]>;
export type WireReplyFor<V extends RpcVerbName> = Static<(typeof replySchemas)[V]>;
export type WireFailureReply = Static<typeof RpcFailureReplySchema>;
export type WireServerReply = Static<typeof ServerReplySchema>;
export type WireVerbReply = Static<typeof VerbReplySchema>;
