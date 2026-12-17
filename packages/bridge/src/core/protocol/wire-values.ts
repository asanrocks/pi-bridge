// ============================================================================
// Wire value schemas — the shapes both halves of the protocol agree on.
//
// A value that crosses the socket — the Document, an entry, a listing row, a
// credential — is declared as a TypeScript interface where its owner lives (the
// Document contract, `contract.ts`) and as a schema here, and
// `wire-conformance.ts` proves the two agree at compile time. The interface stays
// the vocabulary, because an in-process producer names it; this module is where
// the runtime check is written. Envelopes are the other case: a verb's payload
// and reply are `Static` of their schema (`wire-verbs.ts`), so they are not
// restated here or in the contract.
//
// Three decisions shape what follows.
//
//   - These are the *wire* forms, not the in-memory ones. A field typed
//     `string | undefined` for a caller that builds the value in TypeScript is
//     absent on the wire, because JSON drops an undefined property; it is
//     declared `optional` here. That is the same rule `JSON.stringify` already
//     enforces at the sending end.
//   - A closed object means closed. Every object schema forbids properties it
//     does not name, which is what makes "a frame reaches a handler as the type
//     the protocol declares" a checked statement instead of a habit.
//   - A runtime restriction the TypeScript type does not carry (a thinking
//     level drawn from a fixed set, a cap on a list) is stated here, because
//     this is where the wire is actually narrowed. Such a field is deliberately
//     narrower at run time than in its declaration, and `thinkingLevel` in
//     `wire-verbs.ts` is the one place that divergence is spelled out.
// ============================================================================

import { type TObject, type TObjectOptions, type TProperties, type TSchema, Type } from "typebox";

/** A closed object: the properties it names, and no others. TypeBox's
 * `Type.Object` does not forbid additional properties unless asked, and the wire
 * rule is that an admitted frame is exactly the declared shape — so every object
 * in these schemas is built here instead of at `Type.Object` directly. */
export function closedObject<const P extends TProperties>(properties: P, options: TObjectOptions = {}): TObject<P> {
	return Type.Object(properties, { additionalProperties: false, ...options });
}

// ============================================================================
// JSON
// ============================================================================

/** Any JSON value. Recursive by construction: an array of JSON, or a record of
 * JSON. `Type.Cyclic` is the one place TypeBox v1 still states a self-reference
 * (a `$ref` to the definition in `$defs`). */
export const JsonSchema = Type.Cyclic(
	{
		Json: Type.Union([
			Type.String(),
			Type.Number(),
			Type.Boolean(),
			Type.Null(),
			Type.Array(Type.Ref("Json")),
			Type.Record(Type.String(), Type.Ref("Json")),
		]),
	},
	"Json",
);

// ============================================================================
// Content, usage, identity
// ============================================================================

export const TextContentSchema = closedObject({
	type: Type.Literal("text"),
	text: Type.String(),
	textSignature: Type.Optional(Type.String()),
});

export const ThinkingContentSchema = closedObject({
	type: Type.Literal("thinking"),
	/** null when lazy (not pulled). */
	thinking: Type.Union([Type.String(), Type.Null()]),
	thinkingSignature: Type.Optional(Type.String()),
	redacted: Type.Optional(Type.Boolean()),
});

export const ImageContentSchema = closedObject({
	type: Type.Literal("image"),
	data: Type.String(),
	mimeType: Type.String(),
});

export const ToolCallBlockSchema = closedObject({
	type: Type.Literal("toolCall"),
	id: Type.String(),
	name: Type.String(),
	/** null when lazy (not pulled); a partial object while streaming. */
	arguments: Type.Union([JsonSchema, Type.Null()]),
	thoughtSignature: Type.Optional(Type.String()),
});

export const ContentSchema = Type.Union([
	TextContentSchema,
	ThinkingContentSchema,
	ImageContentSchema,
	ToolCallBlockSchema,
]);

export const UsageSchema = closedObject({
	input: Type.Number(),
	output: Type.Number(),
	cacheRead: Type.Number(),
	cacheWrite: Type.Number(),
	cacheWrite1h: Type.Optional(Type.Number()),
	reasoning: Type.Optional(Type.Number()),
	totalTokens: Type.Number(),
	cost: closedObject({
		input: Type.Number(),
		output: Type.Number(),
		cacheRead: Type.Number(),
		cacheWrite: Type.Number(),
		total: Type.Number(),
		totalFromProvider: Type.Optional(Type.Boolean()),
	}),
});

export const ModelRefSchema = closedObject({
	provider: Type.String(),
	modelId: Type.String(),
});

export const BuildStampSchema = closedObject({
	version: Type.String(),
	commit: Type.String(),
	date: Type.String(),
});

// ============================================================================
// Entries and the Document
// ============================================================================

/** One entry body in both lifecycle forms. `ord` is the zero-based position in
 * pi's entry list; a live form has none, and the closed object refuses one. */
const entryVariants = <P extends TProperties>(properties: P) =>
	Type.Union([
		// A live form has no position in the durable order.
		closedObject({ ...properties, isSealed: Type.Literal(false) }),
		// A persisted form always carries its position.
		closedObject({ ...properties, isSealed: Type.Literal(true), ord: Type.Integer({ minimum: 0 }) }),
	]);

const entryBaseProperties = {
	id: Type.String(),
	parentId: Type.Union([Type.String(), Type.Null()]),
	timestamp: Type.String(),
};

export const MessageEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("message"),
	role: Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("system")]),
	content: Type.Array(ContentSchema),
	sectionNames: Type.Optional(Type.Array(Type.String())),
	removedSectionNames: Type.Optional(Type.Array(Type.String())),
	/** Lazy: null until pulled. */
	sections: Type.Optional(Type.Union([JsonSchema, Type.Null()])),
	api: Type.Optional(Type.String()),
	provider: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	responseModel: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	responseId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	usage: Type.Optional(Type.Union([UsageSchema, Type.Null()])),
	stopReason: Type.Optional(Type.String()),
	errorMessage: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	durationMs: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
});

export const ToolResultEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("tool_result"),
	toolCallId: Type.String(),
	toolName: Type.String(),
	/** Lazy: null until pulled. */
	content: Type.Union([Type.Array(ContentSchema), Type.Null()]),
	/** Lazy: null until pulled. */
	details: Type.Union([JsonSchema, Type.Null()]),
	isError: Type.Boolean(),
	durationMs: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
});

export const BashExecutionEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("bash_execution"),
	command: Type.String(),
	output: Type.String(),
	/** null when the process was killed without an exit code. */
	exitCode: Type.Union([Type.Number(), Type.Null()]),
	cancelled: Type.Boolean(),
	truncated: Type.Boolean(),
	fullOutputPath: Type.Union([Type.String(), Type.Null()]),
	excludeFromContext: Type.Boolean(),
});

export const CompactionEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("compaction"),
	summary: Type.String(),
	firstKeptEntryId: Type.String(),
	tokensBefore: Type.Number(),
	usage: Type.Union([UsageSchema, Type.Null()]),
	details: Type.Union([JsonSchema, Type.Null()]),
	fromHook: Type.Boolean(),
});

export const BranchSummaryEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("branch_summary"),
	fromId: Type.String(),
	summary: Type.String(),
	details: Type.Union([JsonSchema, Type.Null()]),
	fromHook: Type.Boolean(),
});

export const ModelChangeEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("model_change"),
	provider: Type.String(),
	modelId: Type.String(),
});

export const ThinkingLevelChangeEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("thinking_level_change"),
	thinkingLevel: Type.String(),
});

export const LabelEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("label"),
	targetId: Type.String(),
	label: Type.Optional(Type.String()),
});

export const SessionInfoEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("session_info"),
	name: Type.Optional(Type.String()),
});

export const CustomEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("custom"),
	customType: Type.String(),
	data: Type.Union([JsonSchema, Type.Null()]),
});

export const CustomMessageEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("custom_message"),
	customType: Type.String(),
	content: Type.Union([Type.Array(ContentSchema), Type.Null()]),
	details: Type.Union([JsonSchema, Type.Null()]),
	display: Type.Boolean(),
});

export const UnknownEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("unknown"),
	sourceType: Type.String(),
	data: JsonSchema,
});

export const InternalEntrySchema = entryVariants({
	...entryBaseProperties,
	kind: Type.Literal("internal"),
	sourceType: Type.String(),
});

export const EntrySchema = Type.Union([
	MessageEntrySchema,
	ToolResultEntrySchema,
	BashExecutionEntrySchema,
	CompactionEntrySchema,
	BranchSummaryEntrySchema,
	ModelChangeEntrySchema,
	ThinkingLevelChangeEntrySchema,
	LabelEntrySchema,
	SessionInfoEntrySchema,
	CustomEntrySchema,
	CustomMessageEntrySchema,
	UnknownEntrySchema,
	InternalEntrySchema,
]);

export const StatsSchema = closedObject({
	tokens: closedObject({
		input: Type.Number(),
		output: Type.Number(),
		total: Type.Number(),
		cacheRead: Type.Optional(Type.Number()),
		cacheWrite: Type.Optional(Type.Number()),
	}),
	cost: closedObject({ total: Type.Number() }),
	messages: Type.Number(),
});

export const ContextUsageSchema = closedObject({
	/** Context tokens, or null if no model window is known. */
	tokens: Type.Union([Type.Number(), Type.Null()]),
	contextWindow: Type.Number(),
	percent: Type.Union([Type.Number(), Type.Null()]),
	estimated: Type.Boolean(),
});

/** Broken-tail recovery kinds (host/runtime.md): the value is a closed set the
 * host derives, not free text. */
export const RecoverableTurnKindSchema = Type.Union([
	Type.Literal("failedTurn"),
	Type.Literal("interruptedTools"),
	Type.Literal("unfinishedTurn"),
]);

export const StatusSchema = closedObject({
	leafId: Type.Union([Type.String(), Type.Null()]),
	name: Type.String(),
	/** Empty pair {"",""} = no model. */
	model: ModelRefSchema,
	thinkingLevel: Type.String(),
	isStreaming: Type.Boolean(),
	isCompacting: Type.Boolean(),
	stats: StatsSchema,
	contextUsage: Type.Union([ContextUsageSchema, Type.Null()]),
	pendingSteer: Type.Array(Type.String()),
	/** In-flight tool elapsed anchors, host monotonic clock, ephemeral. */
	inFlightTools: Type.Optional(Type.Record(Type.String(), Type.Number())),
	recoverableTurn: Type.Optional(Type.Union([RecoverableTurnKindSchema, Type.Null()])),
});

export const DocumentSchema = closedObject({
	status: StatusSchema,
	/** Committed (immutable) and in-flight entries, keyed by entry id. */
	entries: Type.Record(Type.String(), EntrySchema),
});

// ============================================================================
// Patches
// ============================================================================

export const AddOpSchema = closedObject({ op: Type.Literal("add"), path: Type.String(), value: JsonSchema });
export const RemoveOpSchema = closedObject({ op: Type.Literal("remove"), path: Type.String() });
export const ReplaceOpSchema = closedObject({ op: Type.Literal("replace"), path: Type.String(), value: JsonSchema });
export const MoveOpSchema = closedObject({ op: Type.Literal("move"), from: Type.String(), path: Type.String() });
export const AppendOpSchema = closedObject({
	op: Type.Literal("append"),
	path: Type.String(),
	value: Type.String(),
	/** True when this append targets a lazy field. */
	lazy: Type.Optional(Type.Boolean()),
});

export const PatchOpSchema = Type.Union([AddOpSchema, RemoveOpSchema, ReplaceOpSchema, MoveOpSchema, AppendOpSchema]);

// ============================================================================
// Addresses, cursors, pulls
// ============================================================================

export const SessionAddressSchema = closedObject({
	projectId: Type.String(),
	stem: Type.String(),
});

export const SessionRefSchema = closedObject({
	projectId: Type.String(),
	sessionId: Type.String(),
	stem: Type.String(),
});

export const SessionTargetSchema = closedObject({
	projectId: Type.String(),
	stem: Type.String(),
	sessionId: Type.Optional(Type.String()),
});

/** The client's committed cache prefix (core/sync.md). */
export const PrefixCursorSchema = closedObject({
	sessionId: Type.String(),
	lastKnownId: Type.String(),
	entryCount: Type.Integer({ minimum: 0 }),
});

/** The history page cursor: a total-order position, not a Document prefix. */
export const SessionListCursorSchema = closedObject({
	sortTimeMs: Type.Number(),
	stem: Type.String(),
});

export const PullRequestItemSchema = closedObject({
	entryId: Type.String(),
	fieldPath: Type.String(),
});

/** One requested field's canonical value as the browser's pull reply carries it.
 * The `live` flag in `FieldValue` below belongs to a Worker's observation (a
 * live value keeps streaming), not to the browser's reply, so the two shapes are
 * declared separately rather than reusing one for both sockets. */
export const PulledValueSchema = closedObject({
	entryId: Type.String(),
	fieldPath: Type.String(),
	value: JsonSchema,
});

/** One resolved lazy value, plus whether its entry is still live. */
export const FieldValueSchema = closedObject({
	entryId: Type.String(),
	fieldPath: Type.String(),
	value: JsonSchema,
	live: Type.Boolean(),
});

// ============================================================================
// Listings
// ============================================================================

export const SessionLocationSchema = Type.Union([
	Type.Literal("inbox"),
	Type.Literal("later"),
	Type.Literal("archive"),
]);

/** What a running Session's execution is doing right now (ADR 23); its presence
 * is the row's `running` fact. */
export const SessionActivityInfoSchema = Type.Union([
	closedObject({
		kind: Type.Literal("tool"),
		name: Type.String(),
		startedAt: Type.String(),
	}),
	closedObject({ kind: Type.Literal("responding") }),
	closedObject({ kind: Type.Literal("compacting") }),
]);

export const SessionInfoSchema = closedObject({
	projectId: Type.String(),
	sessionId: Type.String(),
	stem: Type.String(),
	location: SessionLocationSchema,
	name: Type.Optional(Type.String()),
	timestamp: Type.String(),
	firstMessageText: Type.Optional(Type.String()),
	lastMessageText: Type.Optional(Type.String()),
	lastAgentText: Type.Optional(Type.String()),
	lastActivityAt: Type.Optional(Type.String()),
	lastUserActivity: Type.Optional(Type.String()),
	lastAgentActivity: Type.Optional(Type.String()),
	/** "" is the baseline shared by records written before the store stamped a
	 * placement. */
	placedAt: Type.Optional(Type.String()),
	messageCount: Type.Optional(Type.Number()),
	activity: Type.Optional(SessionActivityInfoSchema),
});

export const ProjectInfoSchema = closedObject({
	id: Type.String(),
	cwd: Type.String(),
	defaultModel: Type.Union([ModelRefSchema, Type.Null()]),
	defaultThinkingLevel: Type.Union([Type.String(), Type.Null()]),
});

export const ModelInfoSchema = closedObject({
	provider: Type.String(),
	providerName: Type.Optional(Type.String()),
	id: Type.String(),
	name: Type.String(),
	reasoning: Type.Boolean(),
	supportedThinkingLevels: Type.Optional(Type.Array(Type.String())),
	contextWindow: Type.Optional(Type.Number()),
});

export const PinnedModelInfoSchema = closedObject({
	provider: Type.String(),
	id: Type.String(),
	name: Type.String(),
	thinkingLevel: Type.Optional(Type.String()),
});

export const PinnedModelSelectionSchema = closedObject({
	provider: Type.String(),
	id: Type.String(),
	thinkingLevel: Type.Optional(Type.String()),
});

/** The daemon's mutable aggregate: state what it serves now, never a delta.
 * The properties are named so the `getDaemonInfo` reply and the
 * `daemon_info_changed` push are built from one declaration and cannot drift. */
export const daemonInfoProperties = {
	revision: Type.Number(),
	/** Absent on a daemon older than the build check. */
	build: Type.Optional(BuildStampSchema),
	projects: Type.Array(ProjectInfoSchema),
	models: Type.Array(ModelInfoSchema),
	pinnedModels: Type.Array(PinnedModelInfoSchema),
	visibleModels: Type.Array(Type.String()),
	thinkingLevels: Type.Array(Type.String()),
};

export const DaemonInfoSchema = closedObject(daemonInfoProperties);

// ============================================================================
// Repository reads
// ============================================================================

/** A pinned object id, `head`, `index`, or `worktree`: the protocol's one
 * content-addressing vocabulary, which the host validates against the
 * repository. */
export const SnapshotStateSchema = Type.String();

export const DirectoryEntrySchema = closedObject({
	name: Type.String(),
	path: Type.String(),
	isDirectory: Type.Boolean(),
});

/** Named so the `listDirectory` reply is the same declaration plus its
 * envelope. */
export const directoryListingProperties = {
	path: Type.String(),
	state: SnapshotStateSchema,
	entries: Type.Array(DirectoryEntrySchema),
	omitted: Type.Number(),
	absent: Type.Boolean(),
};

export const DirectoryListingSchema = closedObject(directoryListingProperties);

/** One path's content at a snapshot. `absent` and `binary` are values, not
 * errors, so all three are wire frames of the same reply. Each variant's
 * properties are named so `readFile`'s reply reuses them rather than restating
 * the shape. */
export const fileSnapshotProperties = {
	kind: Type.Literal("file"),
	state: SnapshotStateSchema,
	path: Type.String(),
	content: Type.String(),
	truncated: Type.Boolean(),
	bytes: Type.Number(),
};

export const absentSnapshotProperties = {
	kind: Type.Literal("absent"),
	state: SnapshotStateSchema,
	path: Type.String(),
};

export const binarySnapshotProperties = {
	kind: Type.Literal("binary"),
	state: SnapshotStateSchema,
	path: Type.String(),
	bytes: Type.Number(),
	/** Base64 bytes for a bounded image when the request asked for
	 * `encoding: "base64"`; absent otherwise (including over-cap/unsupported). */
	content: Type.Optional(Type.String()),
	mimeType: Type.Optional(Type.String()),
};

export const SnapshotFileSchema = Type.Union([
	closedObject(fileSnapshotProperties),
	closedObject(absentSnapshotProperties),
	closedObject(binarySnapshotProperties),
]);

export const GitDiffFileStatusSchema = Type.Union([
	Type.Literal("added"),
	Type.Literal("modified"),
	Type.Literal("deleted"),
	Type.Literal("renamed"),
	Type.Literal("copied"),
	Type.Literal("typechange"),
	Type.Literal("unmerged"),
	Type.Literal("unknown"),
]);

export const GitDiffFileStatSchema = closedObject({
	path: Type.String(),
	oldPath: Type.Optional(Type.String()),
	status: GitDiffFileStatusSchema,
	additions: Type.Number(),
	deletions: Type.Number(),
	binary: Type.Boolean(),
	untracked: Type.Optional(Type.Boolean()),
});

/** The repository's HEAD as a directive query saw it. `branch` is nullable
 * because a detached HEAD is a value, not a failure. */
export const GitHeadSchema = closedObject({
	oid: Type.String(),
	branch: Type.Union([Type.String(), Type.Null()]),
});

/** One commit in the repository's history. `parents` is empty for a root
 * commit; `authoredAt` and `committedAt` are git's strict ISO-8601 times, so
 * the client decides how to phrase each instant. */
export const GitCommitSchema = closedObject({
	oid: Type.String(),
	parents: Type.Array(Type.String()),
	subject: Type.String(),
	author: Type.String(),
	authoredAt: Type.String(),
	committer: Type.String(),
	committedAt: Type.String(),
	/** Full message; only a query with `withMessage` carries it. */
	message: Type.Optional(Type.String()),
});

/** The ref kinds the repository pane lists. Remote-tracking refs are excluded:
 * a mirror-sized remote namespace is noise in a local reading surface, and the
 * pane's object is what the worktree can check out. */
export const GitRefKindSchema = Type.Union([Type.Literal("branch"), Type.Literal("tag")]);

/** One branch or tag, with the commit it names. An annotated tag reports its
 * peeled commit, so a ref and a commit row join on `oid`.
 * `current` marks the branch this worktree's HEAD is attached to. */
export const GitRefSchema = closedObject({
	kind: GitRefKindSchema,
	/** Short display name (`main`, `v1.0.0`). */
	name: Type.String(),
	/** Full ref (`refs/heads/main`); what a ref-scoped history query names. */
	ref: Type.String(),
	oid: Type.String(),
	current: Type.Boolean(),
});

/** One checkout of this repository: the main worktree or a linked one.
 * `branch` is null when the checkout is detached; `oid` is null for an unborn
 * checkout. `current` marks the worktree that contains the queried directory. */
export const GitWorktreeSchema = closedObject({
	path: Type.String(),
	oid: Type.Union([Type.String(), Type.Null()]),
	branch: Type.Union([Type.String(), Type.Null()]),
	bare: Type.Boolean(),
	current: Type.Boolean(),
});

/** The worktree scopes a history query can name. `branch` walks HEAD's
 * ancestry; `all` walks local branches and tags and HEAD's detached tip. */
export const GitHistoryScopeSchema = Type.Union([Type.Literal("branch"), Type.Literal("all")]);

// ============================================================================
// Credentials
// ============================================================================

/** The one credential shape that crosses the wire: a bearer value or a shared
 * identity, never a key. */
export const AsrCredentialSchema = Type.Union([
	closedObject({ kind: Type.Literal("device"), deviceId: Type.String() }),
	closedObject({ kind: Type.Literal("token"), token: Type.String(), expiresAt: Type.Number() }),
]);

/** Every value schema, by the name the wire uses. Exported as a table so a
 * boundary can name the values it checks without importing each schema. */
export const valueSchemas = {
	json: JsonSchema,
	content: ContentSchema,
	entry: EntrySchema,
	document: DocumentSchema,
	status: StatusSchema,
	patchOp: PatchOpSchema,
	sessionAddress: SessionAddressSchema,
	sessionRef: SessionRefSchema,
	sessionTarget: SessionTargetSchema,
	prefixCursor: PrefixCursorSchema,
	sessionListCursor: SessionListCursorSchema,
	pullRequestItem: PullRequestItemSchema,
	fieldValue: FieldValueSchema,
	sessionLocation: SessionLocationSchema,
	sessionActivity: SessionActivityInfoSchema,
	sessionInfo: SessionInfoSchema,
	projectInfo: ProjectInfoSchema,
	modelInfo: ModelInfoSchema,
	pinnedModelInfo: PinnedModelInfoSchema,
	pinnedModelSelection: PinnedModelSelectionSchema,
	daemonInfo: DaemonInfoSchema,
	snapshotFile: SnapshotFileSchema,
	directoryListing: DirectoryListingSchema,
	gitDiffFileStat: GitDiffFileStatSchema,
	gitHead: GitHeadSchema,
	gitCommit: GitCommitSchema,
	gitRef: GitRefSchema,
	gitWorktree: GitWorktreeSchema,
	gitHistoryScope: GitHistoryScopeSchema,
	asrCredential: AsrCredentialSchema,
	buildStamp: BuildStampSchema,
} satisfies Record<string, TSchema>;
