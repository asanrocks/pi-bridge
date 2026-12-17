// ============================================================================
// Verb schemas — the declaration per RPC verb: its payload and its reply.
//
// This module is where the verb list lives. `contract.ts` derives every payload
// and reply type from these tables (`RpcPayloadFor`, `RpcReplyMap`), so a
// boundary decodes a frame without a hand-written arm per verb and a handler
// reads the type of the frame it was handed. A verb that exists in one table and
// not the other is a type error rather than a runtime surprise (`_VerbSets` in
// `wire-conformance.ts`).
//
// Payload schemas exclude the correlation `id`. It is not part of any verb's
// payload — a frame with no usable id is discarded because nothing could be
// correlated with the refusal — so the socket boundary owns it and joins it
// after the payload is admitted. Reply schemas include it, because a reply is
// only meaningful addressed to a caller.
//
// A refusal is not in the map: every verb can fail, so one schema states it.
// ============================================================================

import { type TSchema, Type } from "typebox";
import {
	MAX_COMPACT_INSTRUCTIONS,
	MAX_GIT_HISTORY_OFFSET,
	MAX_GIT_HISTORY_PAGE,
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
	GitCommitSchema,
	GitDiffFileStatSchema,
	GitHeadSchema,
	GitHistoryScopeSchema,
	GitRefSchema,
	GitWorktreeSchema,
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

/** A thinking level the host accepts, drawn from the fixed set pi knows. The
 * schema is the runtime refusal; the declared type stays `string`, because the
 * value reaches the socket from pi's own vocabulary and a wire type that
 * re-spelled it would push a cast into every caller that already holds a name.
 * Stated as the schema JSON rather than `Type.Union`, whose `Static` collapses
 * to `never` for a set built from a `string[]` table. */
const thinkingLevel = () =>
	Type.Unsafe<string>({
		anyOf: THINKING_LEVEL_NAMES.map((name) => ({ const: name, type: "string" })),
	});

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
 * instead of restating them.
 *
 * A carried model is applied to pi's session before the turn — recorded as a
 * `model_change` on the path — and pi re-derives the thinking level for the
 * switch unless one is carried too. Both apply only while the session is idle;
 * a queued steer keeps the running model. The level is applied after the model,
 * which clamps it to the levels it supports, and is appended to the path only
 * when it changes the effective level. */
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
	/** Optional client cache prefix cursor (core/sync.md). */
	cursor: Type.Optional(PrefixCursorSchema),
});

/** The creation's payload. The property order is the order a refusal reports a
 * missing field in (`text` identifies the creation before `operationId` names
 * it), because the socket boundary reports the schema's first failure.
 *
 * `text` is required and non-empty: it is admitted server-side before the
 * Connection attaches, so the initial sync the client navigates into already
 * carries the in-flight turn, and a refused prompt disposes the fresh
 * activation — no empty session is ever created.
 *
 * `operationId` is minted by the client's selection owner and names the
 * *operation*, not the resulting Session (whose address is unknown until the
 * reply): the initial-sync frame and the reply carry it back, so the client can
 * admit the frame only while that intent still owns the view. An unattributed
 * creation is refused. */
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
	/** A page bound; absent or null asks for the host's default. */
	max: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
	/** The continuation a previous page returned; absent or null starts over. */
	cursor: Type.Optional(Type.Union([SessionListCursorSchema, Type.Null()])),
	/** The directory hint (architecture.md §2): the stem of a Session whose
	 * spawned children the client needs. Present turns the query into a whole,
	 * unpaged read of that one directory, and `max`/`cursor` do not apply. */
	parentStem: Type.Optional(Type.Union([Type.String(), Type.Null()])),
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
	/** The whole draft, as the field shows it: the host completes the last path. */
	prefix: Type.String(),
	/** Relative paths resolve against this Project's cwd, so path completion
	 * works before a session is attached (the Project home, ADR 12). */
	projectId: addressPart(),
});

export const ReadFileRequestSchema = closedObject({
	verb: Type.Literal("readFile"),
	path: addressPart(),
	/** A repository state to read at; absent reads the working tree. */
	state: Type.Optional(Type.String({ minLength: 1 })),
	/** Ask the host to return a bounded known image as base64 bytes with a
	 * media type. Text reads and ordinary binary/file reads omit it. */
	encoding: Type.Optional(Type.Literal("base64")),
});

export const ListDirectoryRequestSchema = closedObject({
	verb: Type.Literal("listDirectory"),
	path: addressPart(),
	/** A repository state to list at; absent lists the working tree. */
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
	/** Absolute directory whose repository owns the states. */
	directory: addressPart(),
	/** The review base: a state written by `gitBase`. */
	old: Type.String(),
	/** The reviewed state. */
	new: Type.String(),
});

export const GitHistoryRequestSchema = closedObject({
	verb: Type.Literal("gitHistory"),
	/** Absolute directory inside the repository whose log is read. */
	directory: addressPart(),
	/** `branch` walks HEAD's ancestry; `all` walks local branches and tags. */
	scope: Type.Optional(GitHistoryScopeSchema),
	/** A full ref (`refs/heads/main`) whose ancestry is the log. Takes
	 * precedence over `scope`. */
	ref: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
	/** Page size; absent asks the host's default. */
	max: Type.Optional(Type.Number({ minimum: 1, maximum: MAX_GIT_HISTORY_PAGE })),
	/** Commits already read; the page starts after them. */
	skip: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_GIT_HISTORY_OFFSET })),
	/** Include each commit's full message. A list page omits it; a
	 * one-commit query (ref = oid, max = 1) reads one message on demand. */
	withMessage: Type.Optional(Type.Boolean()),
});

export const GitRefsRequestSchema = closedObject({
	verb: Type.Literal("gitRefs"),
	/** Absolute directory inside the repository whose refs are read. */
	directory: addressPart(),
});

export const GitResetPreviewRequestSchema = closedObject({
	verb: Type.Literal("gitResetPreview"),
	/** Absolute directory inside the worktree the reset would rewrite. */
	directory: addressPart(),
	/** The destination commit: an object id, as `gitRefs` and the log print
	 * it. A ref name would leave the host guessing which commit a moving ref
	 * named between the preview and the write. */
	target: addressPart(),
});

export const GitResetRequestSchema = closedObject({
	verb: Type.Literal("gitReset"),
	/** Absolute directory inside the worktree to reset. */
	directory: addressPart(),
	/** The destination commit, exactly as previewed. */
	target: addressPart(),
	/** Also remove untracked files (`git clean -fd`); ignored files stay. */
	clean: Type.Boolean(),
	/** The HEAD `gitResetPreview` reported. The host refuses a worktree that
	 * moved since, because there is no backup: the guard is the only thing
	 * between a stale confirmation and silently discarded work. */
	expectedHead: addressPart(),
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
	gitHistory: GitHistoryRequestSchema,
	gitRefs: GitRefsRequestSchema,
	gitReset: GitResetRequestSchema,
	gitResetPreview: GitResetPreviewRequestSchema,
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

/** One refusal, as a reply carries it: the kind a caller branches on and the
 * word a human reads (`failure.ts` owns the set and who decides each member).
 *
 * Optional on the wire, required in the value a decoder hands back: a refusal
 * that states nothing is still an answer a pending call must receive, so the
 * decoders default it to `internal` rather than failing the frame and leaving
 * the caller to a transport error.
 */
export const FailureSchema = closedObject({
	kind: Type.Union([
		Type.Literal("unknown_project"),
		Type.Literal("unknown_session"),
		Type.Literal("unavailable"),
		Type.Literal("invalid"),
		Type.Literal("internal"),
	]),
	message: Type.String(),
});

/** A refusal's envelope: the id it answers, and the failure it states. */
export const refusalEnvelope = {
	id: Type.String(),
	ok: Type.Literal(false),
	failure: Type.Optional(FailureSchema),
};

/** The acknowledgement most verbs answer with: the call completed. It carries
 * no reason and states success, because the host either did the work or refused
 * it, and a refusal is its own shape below. */
export const VerbReplySchema = closedObject({ id: Type.String(), ok: Type.Literal(true) });

/** The routing envelope every reply shares: the correlation id, the outcome,
 * and the failure when it refused. Deliberately open — the verb's own fields
 * follow it, and the verb's decoder is what validates those. A client resolving
 * a pending call needs only this much to route the reply.
 */
export const ReplyEnvelopeSchema = Type.Object({
	id: Type.String(),
	ok: Type.Boolean(),
	failure: Type.Optional(FailureSchema),
});

/** A refusal: the id it answers, `ok: false`, and the failure it states. */
export const RpcFailureReplySchema = closedObject(refusalEnvelope);

/** An attachment reply names the attachment it established, by the same
 * `generation` every observation frame of that attach carries: the reply and the
 * frame describe one attachment, not two events whose order the client infers. */
export const OpenSessionReplySchema = Type.Union([
	closedObject({
		id: Type.String(),
		ok: Type.Literal(true),
		session: SessionRefSchema,
		generation: Type.Number(),
	}),
	closedObject(refusalEnvelope),
]);

export const NewSessionReplySchema = Type.Union([
	closedObject({
		id: Type.String(),
		ok: Type.Literal(true),
		session: SessionRefSchema,
		generation: Type.Number(),
		operationId: Type.String(),
	}),
	closedObject(refusalEnvelope),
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
	/** Present and true when the page stops before the last row. */
	hasMore: Type.Optional(Type.Boolean()),
	/** The continuation to send back as the next request's `cursor`. */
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
	/** The repository's HEAD at query time: the branch and ref the header
	 * names. Null for an unborn HEAD (no commits yet). */
	head: Type.Union([GitHeadSchema, Type.Null()]),
	/** Changed files left out by the host's list cap. Present only when some
	 * were left out, so the review can report a partial list honestly. */
	filesOmitted: Type.Optional(Type.Number()),
	/** Untracked files discovered beyond the inclusion cap. Present only when
	 * some were left out, so the summary can stay honest. */
	untrackedOmitted: Type.Optional(Type.Number()),
});

/** One page of the commit log. `hasMore` says whether the walk continues past
 * this page, so a client never infers the end from a short page. */
export const GitHistoryReplySchema = closedObject({
	...okEnvelope,
	commits: Type.Array(GitCommitSchema),
	hasMore: Type.Boolean(),
});

/** The refs one repository serves: branches, tags, and every worktree
 * checkout. `head` is null for an unborn HEAD. */
export const GitRefsReplySchema = closedObject({
	...okEnvelope,
	refs: Type.Array(GitRefSchema),
	worktrees: Type.Array(GitWorktreeSchema),
	head: Type.Union([GitHeadSchema, Type.Null()]),
});

/** One bounded path sample: what the dialog names, and the exact count it was
 * sampled from, so a long list cannot read as a short one. */
const ResetPathSampleSchema = closedObject({
	paths: Type.Array(Type.String()),
	count: Type.Number(),
});

/** What a reset would change, read before the confirmation dialog: the worktree
 * it moves, the commit it moves to, the commits the branch loses (and how many
 * of those no other ref reaches), the tracked files it rewrites, and the
 * uncommitted paths it discards. */
export const GitResetPreviewReplySchema = closedObject({
	...okEnvelope,
	/** HEAD at read time; null for an unborn HEAD. The write is held to this. */
	head: Type.Union([GitHeadSchema, Type.Null()]),
	target: closedObject({ oid: Type.String(), subject: Type.String() }),
	commits: closedObject({
		/** Commits `target..HEAD`: what the branch loses. */
		leaving: Type.Number(),
		/** Of those, the commits no other ref or worktree checkout reaches. */
		unreachable: Type.Number(),
		/** Newest-first subjects, bounded. */
		subjects: Type.Array(Type.String()),
	}),
	files: closedObject({
		/** Tracked paths the reset changes on disk, bounded. */
		paths: Type.Array(Type.String()),
		/** The exact count: updated + removed + restored. */
		changing: Type.Number(),
		/** Paths whose content is replaced. */
		updated: Type.Number(),
		/** Paths only the worktree has: the reset deletes them. */
		removed: Type.Number(),
		/** Paths only the target has: the reset writes them back. */
		restored: Type.Number(),
	}),
	uncommitted: closedObject({
		staged: ResetPathSampleSchema,
		unstaged: ResetPathSampleSchema,
		untracked: ResetPathSampleSchema,
	}),
});

/** A completed reset: the new HEAD and how many untracked paths the clean
 * removed. */
export const GitResetReplySchema = closedObject({
	...okEnvelope,
	head: Type.Union([GitHeadSchema, Type.Null()]),
	cleaned: Type.Number(),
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
	gitHistory: GitHistoryReplySchema,
	gitRefs: GitRefsReplySchema,
	gitReset: GitResetReplySchema,
	gitResetPreview: GitResetPreviewReplySchema,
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
