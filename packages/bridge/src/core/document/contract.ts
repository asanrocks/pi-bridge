// ============================================================================
// Document component contract: the type-only public surface.
//
// The Document, its Entry model, and the Patch that changes it. Wire envelopes,
// cache adapters, and pi's own entry types are outside this component by
// design: the canonical model is browser-safe and its transformations are pure.
// ============================================================================

// ---------------------------------------------------------------------------
// JSON value (for projection of `unknown` fields from SessionEntry)
// ---------------------------------------------------------------------------
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

// ---------------------------------------------------------------------------
// Content blocks (wire-safe projections)
// ---------------------------------------------------------------------------
export interface TextContent {
	type: "text";
	text: string;
	textSignature?: string;
}

export interface ThinkingContent {
	type: "thinking";
	/** null when lazy (not pulled). */
	thinking: string | null;
	thinkingSignature?: string;
	redacted?: boolean;
}

export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface ToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	/** null when lazy (not pulled). Partial object during streaming. */
	arguments: JsonValue | null;
	thoughtSignature?: string;
}

export type Content = TextContent | ThinkingContent | ImageContent | ToolCallBlock;

// ---------------------------------------------------------------------------
// Usage / cost (subset of pi-ai Usage)
// ---------------------------------------------------------------------------
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
		totalFromProvider?: boolean;
	};
}

// ---------------------------------------------------------------------------
// Model identity
// ---------------------------------------------------------------------------
/**
 * Identity pair for the active model. Carries provider alongside modelId so
 * same-id models offered by multiple providers (e.g. "claude-sonnet-4-5" under
 * both Anthropic and an OpenRouter-compatible provider) stay disambiguated.
 * Mirrors the { provider, modelId } shape of ModelChangeEntry, which is the
 * entry deriveModel projects from.
 */
export interface ModelRef {
	provider: string;
	modelId: string;
}

// ---------------------------------------------------------------------------
// Entry union (wire-safe projection of SessionEntry)
// ---------------------------------------------------------------------------
export interface EntryBase {
	id: string; // stable identity from the entry's first event; never reused
	parentId: string | null; // set at seal for streamed entries
	timestamp: string; // set at seal for streamed entries
}

/** The live form of an entry: the item in flight, not yet authoritative.
 * `ord` is forbidden because only pi's file order supplies a position, and a
 * live form has none. */
export interface LiveEntryLifecycle {
	isSealed: false;
	ord?: never;
}

/** The authoritative persisted form of an entry. `ord` is the zero-based
 * position in SessionManager.getEntries(), assigned with the seal. */
export interface PersistedEntryLifecycle {
	isSealed: true;
	ord: number;
}

export type EntryLifecycle = LiveEntryLifecycle | PersistedEntryLifecycle;

/** Distribute a lifecycle form over an entry-body union, so `kind` stays a
 * usable discriminant on the resulting union instead of an intersection of
 * unions. */
type WithLifecycle<T, L> = T extends unknown ? T & L : never;

export interface MessageEntryBody extends EntryBase {
	kind: "message";
	/** `system` entries are pi's per-turn system-prompt diffs; the viewmodel
	 * renders them as a system-prompt turn (they are not conversation turns). */
	role: "user" | "assistant" | "system";
	content: Content[];
	/** System-prompt diff (role `system` only), eager: the section names this
	 * boundary sets and removes, so the collapsed card summarizes without the
	 * text. */
	sectionNames?: string[];
	removedSectionNames?: string[];
	/** System-prompt diff text (role `system` only): a string sets or replaces
	 * a named section, `null` removes it. Lazy — `null` until pulled. */
	sections?: JsonValue | null;
	// assistant-only fields. Optional metadata is normalized to `null` when
	// absent (never `undefined`) so the streaming skeleton, the file
	// projection, and cache records all produce one deterministic shape.
	api?: string;
	provider?: string;
	model?: string;
	responseModel?: string | null;
	responseId?: string | null;
	usage?: Usage | null;
	stopReason?: string;
	errorMessage?: string | null;
	/** Milliseconds the generation took (pi `AssistantMessage.durationMs`),
	 * persisted with the message. `null` when pi didn't record it (legacy or
	 * deferred results). Not part of LLM context. */
	durationMs?: number | null;
}

export interface ToolResultEntryBody extends EntryBase {
	kind: "tool_result";
	toolCallId: string;
	toolName: string;
	/** null when lazy (not pulled). */
	content: Content[] | null;
	/** null when lazy (not pulled). Projected to JsonValue. */
	details: JsonValue | null;
	isError: boolean;
	/** Milliseconds the tool's execution took (pi `ToolResultMessage.durationMs`),
	 * persisted with the message. `null` when pi didn't record it (legacy
	 * results, or a tool that never ran). Not part of LLM context. */
	durationMs?: number | null;
}

export interface CompactionEntryBody extends EntryBase {
	kind: "compaction";
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Usage of the LLM request that produced the summary, when pi recorded it.
	 * The session ledger counts it: a summary is a billed request. It carries no
	 * provider/model identity (pi's entry does not), so it joins the totals but
	 * not the per-model breakdown. */
	usage: Usage | null;
	details: JsonValue | null;
	fromHook: boolean;
}

export interface BranchSummaryEntryBody extends EntryBase {
	kind: "branch_summary";
	fromId: string;
	summary: string;
	details: JsonValue | null;
	fromHook: boolean;
}

export interface ModelChangeEntryBody extends EntryBase {
	kind: "model_change";
	provider: string;
	modelId: string;
}

export interface ThinkingLevelChangeEntryBody extends EntryBase {
	kind: "thinking_level_change";
	thinkingLevel: string;
}

export interface LabelEntryBody extends EntryBase {
	kind: "label";
	targetId: string;
	/** Absent when the label was cleared. Declared optional, not
	 * `string | undefined`: `undefined` has no wire form, and the two spellings
	 * disagree about whether the key may be missing, which is exactly what a
	 * patch or a cache record has to decide. */
	label?: string;
}

export interface SessionInfoEntryBody extends EntryBase {
	kind: "session_info";
	/** Absent when the Session has no name; see `LabelEntryBody.label`. */
	name?: string;
}

export interface CustomEntryBody extends EntryBase {
	kind: "custom";
	customType: string;
	data: JsonValue | null;
}

export interface CustomMessageEntryBody extends EntryBase {
	kind: "custom_message";
	customType: string;
	content: Content[] | null;
	details: JsonValue | null;
	display: boolean;
}

/** An upstream entry type the projection cannot classify. Carries the raw
 * entry so the unrecognized fallback can show its fields. */
export interface UnknownEntryBody extends EntryBase {
	kind: "unknown";
	sourceType: string;
	data: JsonValue;
}

/** A named upstream entry type the bridge deliberately does not render
 * (context edits, usage records). Named rather than dropped so the silence is
 * an explicit, compiler-checked decision. */
export interface InternalEntryBody extends EntryBase {
	kind: "internal";
	sourceType: string;
}

export interface BashExecutionEntryBody extends EntryBase {
	kind: "bash_execution";
	/** The command the user ran (the `!` / `!!` composer prefix). */
	command: string;
	/** Full output, wire-eager (bounded by the executor's truncation). */
	output: string;
	/** null when the process was killed without an exit code. */
	exitCode: number | null;
	cancelled: boolean;
	truncated: boolean;
	/** Temp file holding the full output when truncated. */
	fullOutputPath: string | null;
	/** `!!` runs are excluded from the LLM context; the card renders muted. */
	excludeFromContext: boolean;
}

/** The body of every entry variant, without its lifecycle form. */
export type EntryBody =
	| MessageEntryBody
	| ToolResultEntryBody
	| BashExecutionEntryBody
	| CompactionEntryBody
	| BranchSummaryEntryBody
	| ModelChangeEntryBody
	| ThinkingLevelChangeEntryBody
	| LabelEntryBody
	| SessionInfoEntryBody
	| CustomEntryBody
	| CustomMessageEntryBody
	| UnknownEntryBody
	| InternalEntryBody;

/** One entry variant in either lifecycle form. */
export type MessageEntry = WithLifecycle<MessageEntryBody, EntryLifecycle>;
export type ToolResultEntry = WithLifecycle<ToolResultEntryBody, EntryLifecycle>;
export type BashExecutionEntry = WithLifecycle<BashExecutionEntryBody, EntryLifecycle>;
export type CompactionEntry = WithLifecycle<CompactionEntryBody, EntryLifecycle>;
export type BranchSummaryEntry = WithLifecycle<BranchSummaryEntryBody, EntryLifecycle>;
export type ModelChangeEntry = WithLifecycle<ModelChangeEntryBody, EntryLifecycle>;
export type ThinkingLevelChangeEntry = WithLifecycle<ThinkingLevelChangeEntryBody, EntryLifecycle>;
export type LabelEntry = WithLifecycle<LabelEntryBody, EntryLifecycle>;
export type SessionInfoEntry = WithLifecycle<SessionInfoEntryBody, EntryLifecycle>;
export type CustomEntry = WithLifecycle<CustomEntryBody, EntryLifecycle>;
export type CustomMessageEntry = WithLifecycle<CustomMessageEntryBody, EntryLifecycle>;
export type UnknownEntry = WithLifecycle<UnknownEntryBody, EntryLifecycle>;
export type InternalEntry = WithLifecycle<InternalEntryBody, EntryLifecycle>;

export type Entry =
	| MessageEntry
	| ToolResultEntry
	| BashExecutionEntry
	| CompactionEntry
	| BranchSummaryEntry
	| ModelChangeEntry
	| ThinkingLevelChangeEntry
	| LabelEntry
	| SessionInfoEntry
	| CustomEntry
	| CustomMessageEntry
	| UnknownEntry
	| InternalEntry;

/** Every live form: `isSealed: false` and no `ord`. */
export type LiveEntry = WithLifecycle<EntryBody, LiveEntryLifecycle>;

/** Every authoritative persisted entry: `isSealed: true` and an `ord`. */
export type PersistedEntry = WithLifecycle<EntryBody, PersistedEntryLifecycle>;

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
export interface Stats {
	tokens: {
		input: number;
		output: number;
		total: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
	cost: { total: number };
	messages: number;
}

export interface ContextUsage {
	/** Context tokens, or null if no model window is known. */
	tokens: number | null;
	contextWindow: number;
	/** Context usage as a percentage of the window, or null if tokens is null. */
	percent: number | null;
	/** True when `tokens`/`percent` are the host's projection estimate rather
	 * than usage a provider reported. pi answers "unknown" after a compaction
	 * (its last trusted usage predates the boundary) and reports the projection
	 * estimate only as the run's result; the host publishes that estimate here
	 * so the readout keeps a number, and the next settled response clears the
	 * flag with measured usage. */
	estimated: boolean;
}

/** Broken-tail recovery kinds (ADR 16). `failedTurn`: the tail run ended in
 * an error assistant message (failed on its own) or an aborted one (user
 * Stop or the bridge's own dispose-abort — indistinguishable on disk).
 * `interruptedTools`: the tail run's tool calls were left without results
 * (process death mid-execution) — a transcript no provider accepts as-is.
 * `unfinishedTurn`: the tail run's tool calls are all answered but the run
 * never reached its final assistant message (death between tool results and
 * the next completion — or a run a tool deliberately terminated; the two
 * are indistinguishable on disk). */
export type RecoverableTurnKind = "failedTurn" | "interruptedTools" | "unfinishedTurn";

export interface Status {
	leafId: string | null;
	name: string;
	/** Active model identity (provider + modelId). Empty pair {"",""} = no model. */
	model: ModelRef;
	thinkingLevel: string;
	isStreaming: boolean;
	isCompacting: boolean;
	stats: Stats;
	/** Context window usage, synced from AgentSession.getContextUsage(). null when unknown (post-compaction, no response yet). */
	contextUsage: ContextUsage | null;
	/** Pending steer messages queued during streaming (AgentSession queue_update). FIFO; drained as subsequent user turns. Wire-eager — not a lazy field. */
	pendingSteer: string[];
	/** In-flight tool elapsed anchors, keyed by toolCallId: milliseconds the tool
	 * had already run when this status value was produced (host monotonic clock).
	 * Ephemeral, host-owned, never persisted or cached; absent means no tool is
	 * in flight. The client rebases it onto its own clock on receipt, so a
	 * browser whose clock differs from the daemon's still shows the right
	 * elapsed; a reconnecting client recovers the anchor from the initial sync. */
	inFlightTools?: Record<string, number>;
	/** Broken-tail recovery (ADR 16): the recovery kind of the leaf path's tail
	 * run, or null when the tail is not recoverable (normal stop, user abort,
	 * or work appended after the failure). Host-recomputed at every idle
	 * boundary and on navigate; wire-eager. */
	recoverableTurn?: RecoverableTurnKind | null;
}

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------
export interface Document {
	status: Status;
	/** All entries, committed (immutable) + in-flight (provisional id). */
	entries: Record<string, Entry>;
}

// ---------------------------------------------------------------------------
// Patch / operations
// ---------------------------------------------------------------------------
export interface AddOp {
	op: "add";
	path: string;
	value: JsonValue;
}

export interface RemoveOp {
	op: "remove";
	path: string;
}

export interface ReplaceOp {
	op: "replace";
	path: string;
	value: JsonValue;
}

export interface MoveOp {
	op: "move";
	from: string;
	path: string;
}

export interface AppendOp {
	op: "append";
	path: string;
	value: string;
	/** True when this append targets a lazy field (a streamed tool body):
	 * the emitting Connection withholds it from unsubscribed clients exactly
	 * like the full-field replace it stands in for, matching the subscription
	 * against the op's path and its ancestors. Appends without it (message
	 * text and thinking deltas ride those too) are eager by path. */
	lazy?: boolean;
}

export type PatchOp = AddOp | RemoveOp | ReplaceOp | MoveOp | AppendOp;

export interface Patch {
	ops: PatchOp[];
}
