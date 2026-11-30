// ============================================================================
// ViewModel contract — the types the pure projection and its consumers share.
//
// Type-only: the implementation lives in projection.ts, identity.ts,
// navigation.ts, summary.ts, pulls.ts, models.ts, and the sibling modules this
// file re-exports. Nothing here reaches the DOM, the store, transport, or Node.
// ============================================================================

import type { AgentMessageKind } from "../core/agent-contract.ts";
import type {
	Document,
	Entry,
	ImageContent,
	JsonValue,
	RecoverableTurnKind,
	Usage,
} from "../core/document/contract.ts";
import type { GitIdentity, GitStampAnchor } from "../core/git-stamp.ts";
import type { ModelInfo } from "../core/protocol/contract.ts";
import type { ParsedProviderError } from "./provider-error.ts";

export interface ViewModel {
	turns: TurnVM[];
	leafEntryId: string | null;
	/** Deepest entry shared by the rendered path and the live path — the
	 * divergence point. `null` when the rendered path IS the live path (no
	 * peek). Render-only orientation aid; never fed back into the pipeline. */
	forkPointId: string | null;
	/** Structural identity of the leaf path (entry ids + provisional content
	 * counts). Stable when the path is unchanged. The renderer's auto-scroll
	 * reads this instead of re-walking the document during render. */
	pathKey: string;
	/** Content-delta identity of the leaf entry: per-block `text`/`thinking`
	 * field lengths. Captures intra-block streaming growth (text_delta /
	 * thinking_delta) that `pathKey` (block counts only) misses. Excludes
	 * lazy tool arguments/results so expand/pull toggles don't fire it. The
	 * renderer gates auto-scroll on this with `isStreaming` so completed-turn
	 * lazy pulls (also text/thinking-length changes) stay excluded. */
	streamingKey: string;
	/** Readable-text identity of the leaf path (see {@link leafTextKey}): only
	 * user/assistant `text` blocks, not thinking, tool calls, or images. The
	 * jump-to-bottom notifier uses this so thinking/tool churn below the
	 * viewport does not raise the new-content dot — only text landing there
	 * does. */
	textKey: string;
}

export type TurnVM = UserTurn | AssistantTurn | SystemTurn | UserBashTurn | GitChangeTurn;

/** Review diff window (git-stamp timeline). `old` is the pinned commit in
 * effect at the window's start; `new` is the next distinct commit observed
 * later on the path, or the literal "worktree" while the live path ends
 * without a later transition. */
export interface DiffWindow {
	old: string;
	new: string | "worktree";
}

/** One observed git identity transition on the active path (host/git-stamps.md): the
 * commit in effect before an observation and the commit the stamp recorded.
 * Same-commit (branch-only) transitions are not represented — they carry no
 * content change. A turn's transitions are the non-prompt stamps observed
 * while the turn was open; prompt stamps are the next turn's baseline. */
export interface GitTransition {
	/** The stamp entry id that observed this transition (stable key). */
	entryId: string;
	/** The commit in effect before this observation. */
	old: string;
	/** The commit observed. */
	new: string;
	/** HEAD subject at observation; null for v1 stamps and failed lookups. */
	subject: string | null;
	timestamp: string;
	anchor: GitStampAnchor;
}

/** host/git-stamps.md: a boundary git identity stamp rendered as an ordered
 * transcript item (prompt / user_bash_end anchors, or a turn-anchor stamp
 * with no open turn). Mid-turn stamps (tool_end / turn_end inside a turn) do
 * not produce this — they fold into the turn's action group as
 * {@link InlineGitStamp}s. Either way it is not a conversation turn:
 * no sibling navigation, editing, or tool-result joining. */
export interface GitChangeTurn {
	kind: "gitChange";
	/** The stamp entry id (stable React key). */
	entryId: string;
	index: number;
	timestamp: string;
	/** The newly observed identity. */
	identity: GitIdentity;
	/** HEAD subject at observation; null for v1 stamps and failed lookups. */
	commitSubject: string | null;
	/** The observation boundary the stamp was taken at. */
	anchor: GitStampAnchor;
	/** First valid stamp on the path — an initial state recording, not a
	 * transition. */
	isInitial: boolean;
}

export interface UserTurn {
	kind: "user";
	entryId: string;
	index: number;
	/** Concatenated text content (wire-eager). */
	text: string;
	/** Image attachments in the user message (wire-eager, in order). */
	images: ImageContent[];
	/** Entries with same parentId (for variant pager). */
	siblings?: string[];
	currentSiblingIndex?: number;
	timestamp: string;
	/** Estimated wall-clock ms from the most recent assistant completion
	 * (across ALL branches, not just the leaf path) to this send — how long
	 * the user deliberated before replying ("thought for"). Anchoring on the
	 * previous assistant message rather than the leaf-path predecessor fixes
	 * re-edits: editing history message A into A0 forks a branch with no
	 * on-path predecessor, yet the interval runs from the old branch's leaf
	 * assistant. This is a wall-clock estimate, not a pi-recorded value, so it
	 * includes reading and typing time. Omitted when no assistant has completed
	 * before this send (the first turn). */
	thoughtForMs?: number;
	/** host/git-stamps.md git identity stamps: the effective identity at this send — the
	 * last valid stamp on the path at or before this user message, carried
	 * forward. Undefined when the path has no stamps (unknown). */
	gitIdentity?: GitIdentity;
	/** Subject of that effective identity's commit (v2 stamps only); shown as
	 * the identity chip's tooltip. Null/undefined when unknown. */
	gitCommitSubject?: string | null;
	/** host/git-stamps.md transitions observed while this turn was open (non-prompt
	 * anchors, in path order). Empty when the turn committed nothing. The
	 * chip's review menu lists these; the union window is first.old → last.new. */
	gitTransitions: GitTransition[];
	/** User-defined label resolved onto this message (pi label entries,
	 * last-write-wins — see `resolveLabels`); undefined when unlabeled.
	 * User messages are the only labeled surface; labels on other entry
	 * kinds are ignored. */
	label?: string;
}

export interface UserBashTurn {
	kind: "userBash";
	entryId: string;
	index: number;
	timestamp: string;
	command: string;
	output: string;
	exitCode: number | null;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath: string | null;
	excludeFromContext: boolean;
}

export interface AssistantTurn {
	kind: "assistant";
	/** First entry of the merged turn. */
	entryId: string;
	index: number;
	blocks: AssistantBlockVM[];
	/** From last entry in merged turn. */
	model?: string;
	/** From last entry in merged turn. */
	provider?: string;
	/** From last entry in merged turn. */
	usage?: Usage;
	/** The turn's stop reason — "stop", "toolUse", "end_turn", "error", "aborted", "length". */
	stopReason?: string;
	/** Unique turn identity. For a turn starting at block 0 of its first
	 * entry this equals `entryId`; for a turn starting mid-entry it is
	 * `${entryId}:b${blockIndex}`. With turn merging a turn always starts at
	 * block 0, so `turnKey === entryId` in practice — but React keys and the
	 * previous-VM reuse map key on this, never `entryId`, so a future split
	 * rule cannot silently break identity. */
	turnKey: string;
	/** Error/abort message when stopReason is abnormal. */
	errorMessage?: string;
	/** Parsed provider error when `errorMessage` follows the
	 * `"<status>: {json}"` shape: first-class `status`/`message` plus the
	 * remaining JSON fields as loose KV. Falls back to `{ message: raw }` for
	 * any string that does not parse (plain message, truncated JSON, trailing
	 * metadata). */
	parsedError?: ParsedProviderError;
	timestamp: string;
	/** Estimated ISO anchor for this turn's span: the seal of the path entry
	 * preceding the turn's first block (usually the user message that opened
	 * the turn). The renderer ticks the live "working for" span from it; the
	 * viewmodel uses it as the total-duration base. Undefined when the turn
	 * opens the path (for example a tail resumed with no earlier entry). */
	turnStartedAt?: string;
	/** Estimated wall-clock ms from turnStartedAt to the turn's window end —
	 * the last seal, extended past the closing entry to the latest tool result
	 * the turn's tool calls issued. Undefined while the turn streams: a
	 * provisional ref means the window end is not known yet. */
	totalMs?: number;
	/** Estimated time in tool execution (total minus Σ assistant-generation
	 * windows). Parallel tools are handled as a per-batch max (the span to the
	 * last parallel result), not a per-tool sum. Undefined while streaming. */
	toolMs?: number;
	/** Context-window occupancy when the turn's last entry was generated,
	 * as a percentage of the model's contextWindow. Fed-context basis
	 * (input + cacheRead + cacheWrite — what the model saw), matching pi's
	 * compaction skip rule: aborted/error stops and all-zero usage are
	 * untrustworthy and yield undefined. Reported on the turn whose first
	 * ref is block 0 of its entry (the turn's first entry) — one reading per
	 * turn, no duplicates. */
	contextPercent?: number;
	/** Change in context occupancy vs. the previous valid reading on the
	 * path, in percentage points. Undefined when there is no prior reading
	 * (first turn), after a model switch (different contextWindow makes the
	 * readings incomparable), or below the 1% display threshold — except a
	 * negative delta (compaction drop), which always renders. */
	contextDeltaPercent?: number;
	/** host/git-stamps.md: git changes observed while this turn was open (tool_end /
	 * turn_end anchors), folded into the turn instead of splitting it. Each
	 * inline git stamp renders as its own card inside its action group, after the action
	 * it follows, and the group summary gains a `git:` segment. */
	gitChanges?: InlineGitStamp[];
	/** Broken-tail recovery (ADR 16), present only on the turn containing
	 * the dead entry. The renderer's error row — this turn's real error/abort
	 * line, or a synthetic one for the silent interruption shapes — is the
	 * only recovery surface; the action buttons dock beside it. */
	recovery?: TurnRecovery;
}

/** Broken-tail recovery projected onto the dead turn (ADR 16). Derived in
 * `computeViewModel` via the same pure `computeRecoverableTurn` the host
 * verb gates on — idle-only, from the live leaf — so the client affordance
 * and the server gate agree by construction. */
export interface TurnRecovery {
	kind: RecoverableTurnKind;
	/** The tail run's user message — the fork-and-resend target for the Edit
	 * action. Undefined when the rendered path holds no user message. */
	editTarget?: { entryId: string; index: number; text: string };
}

/** One mid-turn git identity transition (host/git-stamps.md). */
export interface InlineGitStamp {
	/** The stamp entry id. */
	entryId: string;
	timestamp: string;
	/** The newly observed identity. */
	identity: GitIdentity;
	/** HEAD subject at observation; null for v1 stamps and failed lookups. */
	commitSubject: string | null;
	/** The observation boundary. */
	anchor: GitStampAnchor;
	/** First valid stamp on the path — an initial state recording. */
	isInitial: boolean;
	/** Render position: the last block accumulated when the stamp was
	 * observed — the card renders after the action with this key
	 * (`"${entryId}:b${blockIndex}"`). */
	afterBlockKey: string;
}

export type SystemTurnType =
	| "compaction"
	| "branch_summary"
	| "model_switch"
	| "system_prompt"
	| "extension"
	| "extension_message"
	/** An envelope another agent sent this Session: `MESSAGE`, `NEW_TASK`, or the
	 * `FINAL_ANSWER` that ends a child's turn. */
	| "agent_message"
	| "unknown";

export interface SystemTurn {
	kind: "system";
	type: SystemTurnType;
	entryId: string;
	index: number;
	/** The entry's own timestamp, for a card header (compaction). */
	timestamp?: string;
	/** Markdown, for compaction/branch_summary (wire-eager). */
	summary?: string;
	/** Compaction only: pi's estimate of the context before the summary, so the
	 * folded card can name the boundary's size. */
	tokensBefore?: number;
	/** Compaction only: usage of the summary request, for the card's cost line. */
	usage?: Usage | null;
	/** Agent mail only: the sender's canonical path, so a folded row can say who
	 * spoke without re-parsing the envelope. A renderer shortens it. */
	agentSender?: string;
	/** Agent mail only: which envelope arrived. */
	agentKind?: AgentMessageKind;
	/** Agent mail only: the envelope's payload, never its transport header. */
	agentBody?: string;
	/** Raw source entry: the prompt diff behind a `system_prompt` turn, or the
	 * detail dump of an unrecognized one. */
	detail?: Entry;
	/** Final state of a merged turn of consecutive model_change /
	 * thinking_level_change entries. pi appends these back-to-back on a
	 * model switch (setModel → appendModelChange, then the thinking re-clamp
	 * → appendThinkingLevelChange), so the turn collapses into one turn.
	 * provider/modelId are empty for a thinking-only turn; thinkingLevel is
	 * undefined when the turn didn't change the level. */
	switchTo?: { provider: string; modelId: string; thinkingLevel?: string };
}

export type AssistantBlockVM = TextBlockVM | ToolActionVM | ThinkActionVM | AgentMessageBlockVM;

/** A tool, thinking, or inter-agent message — the per-action unit inside an
 * ActionGroup. Mail is an action so it joins the list of calls that received
 * it instead of being a turn of its own. */
export type ActionVM = ToolActionVM | ThinkActionVM | AgentMessageBlockVM;

export interface TextBlockVM {
	blockType: "text";
	entryId: string;
	blockIndex: number;
	/** Always populated — wire-eager. May be stale mid-stream; the renderer
	 * subscribes to its own content slice for live text. */
	text: string;
	isProvisional: boolean;
}

export interface ToolActionVM {
	blockType: "tool";
	entryId: string;
	blockIndex: number;
	toolName: string;
	toolCallId: string;
	/** null until lazy pull. Partial object during streaming. */
	arguments: JsonValue | null;
	result: ToolResultSnapshot | null;
	/** e.g. "read: src/main.ts" */
	summary: string;
	status: "pending" | "running" | "done" | "error";
	/** Spawn only: the answers this child has sent its spawner, in arrival
	 * order, folded out of their own transcript rows. Present once the spawn's
	 * arguments and the mail are both on the projected path; until then the
	 * mail keeps its own row rather than disappearing. */
	agentReplies?: readonly AgentReplyVM[];
}

/** One `FINAL_ANSWER` a spawned child sent its spawner. */
export interface AgentReplyVM {
	/** The mail entry the body came from; the Session file keeps it. */
	readonly entryId: string;
	/** The child's canonical task path, as the envelope named it. A renderer
	 * shortens it; the join onto the spawn card needs the canonical form. */
	readonly sender: string;
	/** The child's own text: the envelope's payload, never its transport header. */
	readonly body: string;
	/** The settlement the child reported, when it was one: a failed turn is read
	 * as a failure, not as an ordinary answer. Absent for mail and interrupts. */
	readonly outcome?: "completed" | "errored";
}

/** One inter-agent message inside the action list. Its body is inline (the
 * transcript already holds it), so it needs no pull, and it has no tool result
 * or status: the envelope kind and the settlement label are all it carries. */
export interface AgentMessageBlockVM {
	blockType: "agent";
	entryId: string;
	/** Always 0: one mail entry is one block. */
	blockIndex: number;
	kind: AgentMessageKind;
	/** The sender's canonical path; a renderer shortens it. */
	sender: string;
	/** The envelope's payload, never its transport header. */
	body: string;
	outcome?: "completed" | "errored";
}

export interface ThinkActionVM {
	blockType: "thinking";
	entryId: string;
	blockIndex: number;
	/** null until lazy pull. */
	thinking: string | null;
	isProvisional: boolean;
	redacted: boolean;
}

export interface ToolResultSnapshot {
	/** ToolResultEntry id (for lazy pull paths). */
	entryId: string;
	isError: boolean;
	/** pi-recorded execution time (`ToolResultMessage.durationMs`); null when
	 * pi didn't record it. Rendered as the card's "Took" duration. */
	durationMs: number | null;
}

// ---------------------------------------------------------------------------
// Store projection input — minimal slice needed by computeViewModel
// ---------------------------------------------------------------------------

export interface ViewModelInput {
	document: Document;
	models: ModelInfo[];
	/** Rendered-leaf override (web peek): project the path from this entry
	 * instead of `status.leafId`. `null`/`undefined` follows the live leaf.
	 * Only committed entries (with `ord`) are valid targets — callers enforce
	 * this (store `setRenderLeaf`); an unknown id falls back to the live leaf
	 * so a stale override can never blank the view. */
	viewLeafId?: string | null;
	/** Whether the document was confirmed by the wire for the rendered
	 * address (an address-bearing initial sync committed, or a live patch
	 * after one). The web caller owns the flag — a cache paint and a staged
	 * navigate publish an unconfirmed document — and the pure projection
	 * trusts its input, defaulting to true. Unconfirmed documents derive no
	 * recovery: a quiesced cache tail (tool calls answered, no final
	 * assistant) would otherwise read as an interrupted run. */
	authoritative?: boolean;
	/** Expanded action keys (`"${entryId}:b${blockIndex}"`). When supplied, a
	 * collapsed thinking block on the leaf entry reports only empty vs
	 * non-empty in `streamingKey` and reuses its `ThinkActionVM` across
	 * `thinking_delta` appends, since its rendered height is fixed at one line
	 * and `ThinkActionView` reads line 1 from the store directly. */
	expandedActions?: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// computeViewModel
// ---------------------------------------------------------------------------

/**
 * Per-turn git transitions (host/git-stamps.md timeline), computed in one pass over the
 * path before the fold. A transition is a stamp whose observed commit differs
 * from the previously observed commit, attributed to the user turn open at its
 * path position. A prompt stamp is persisted before the message it labels, so
 * it is attributed to the turn it closes — the turn whose work produced the
 * commit — while its identity is carried forward as the next turn's baseline.
 * A transition with an unborn (null) end is omitted — no honest pair, no
 * content change to review.
 */

/** The complete input to one instance's projection cache. Every value that
 * can change the projection is named here; there is no store, clock, or
 * module-global fallback. */
export interface ViewModelProjectionInput {
	readonly document: Document;
	readonly models: ModelInfo[];
	/** Published document revision: same-id content replacements are invisible
	 * to the structural path keys, so the revision is a declared dependency. */
	readonly revision: number;
	/** Session scope (current stem): a session switch re-projects even onto a
	 * structurally identical document. */
	readonly scope: string | null;
	/** Lazy-pull ingest counter: a filled value can change the projection
	 * without a new path shape. */
	readonly pullTick: number;
	/** Rendered-leaf override (peek); null follows the live leaf. */
	readonly viewLeafId: string | null;
	/** Wire authority: gates the ADR 16 recovery derivation. */
	readonly authoritative: boolean;
	/** Expanded thinking keys on the rendered leaf; collapsed thinking caps
	 * its streaming identity at empty vs. non-empty. */
	readonly expandedActions: ReadonlySet<string>;
}

/** One ViewModel projection owner. The cache and the previous-ViewModel reuse
 * belong to the instance; two instances share no mutable state. */
export interface ViewModelProjection {
	/** Return the projection for `input`, reusing the previous result and its
	 * unchanged turn/block references when the inputs are unchanged. */
	project(input: ViewModelProjectionInput): ViewModel;
}

export type ActivityPhase = "thinking" | "tool" | "text";
export type TurnSegment = { kind: "text"; block: TextBlockVM } | { kind: "group"; key: string; actions: ActionVM[] };
export interface GroupGitChanges {
	/** Inline git stamps per group key (the group the stamp renders inside). */
	byGroup: Map<string, InlineGitStamp[]>;
	/** Inline git stamps with no group to fold into (a text-only turn) — the
	 * renderer falls back to standalone cards after the turn's segments. */
	unattached: InlineGitStamp[];
}
export type ActionKind = "read" | "bash" | "write" | "edit" | "think" | "agent";
export type ActionHue = "mutate" | "bash" | "think" | "read" | "agent";
export interface ModelRefLike {
	provider: string;
	id: string;
}

// Sibling modules' public types, re-exported so consumers need one import.
export type { ModelCostRow, SessionAccounting } from "./accounting.ts";
export type { ApplyPatchChunk, ApplyPatchParse, ApplyPatchSection } from "./apply-patch.ts";
export type { ParsedProviderError } from "./provider-error.ts";
export type { ShellCommandSegment, ShellPiece } from "./shell-command.ts";
export type { Fork, HistoryNode, HistoryTree, LaneLayout, Lineage, PlacedNode } from "./tree.ts";
