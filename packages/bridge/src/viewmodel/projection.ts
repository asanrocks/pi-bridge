// ============================================================================
// projection — Document + explicit inputs to the display-ready ViewModel.
//
// The flatten → structure pipeline (web/architecture.md), with reference reuse for
// unchanged turns and blocks. Pure and browser-safe.
// ============================================================================

import { parseAgentMessageDetails } from "../core/agent-contract.ts";
import type {
	BashExecutionEntry,
	Content,
	CustomMessageEntry,
	Entry,
	ImageContent,
	JsonValue,
	MessageEntry,
	ToolResultEntry,
	Usage,
} from "../core/document/contract.ts";
import { isEntrySealed } from "../core/document/index.ts";
import { GIT_STAMP_CUSTOM_TYPE, type GitIdentity, parseGitStampEntry, sameGitIdentity } from "../core/git-stamp.ts";
import { computeRecoverableTurn } from "../core/recovery.ts";
import type {
	AgentMessageBlockVM,
	AgentReplyVM,
	AssistantBlockVM,
	AssistantTurn,
	GitChangeTurn,
	GitTransition,
	InlineGitStamp,
	SystemTurn,
	SystemTurnType,
	TextBlockVM,
	ThinkActionVM,
	ToolActionVM,
	ToolResultSnapshot,
	TurnRecovery,
	TurnVM,
	UserBashTurn,
	UserTurn,
	ViewModel,
	ViewModelInput,
} from "./contract.ts";
import {
	computeForkPoint,
	leafPathKey,
	leafStreamingKey,
	leafTextKey,
	projectLeafPath,
	resolveViewLeaf,
} from "./identity.ts";
import { parseProviderError } from "./provider-error.ts";
import { buildActionSummary } from "./summary.ts";
import { resolveLabels } from "./tree.ts";

function computeTurnTransitions(path: Entry[]): Map<string, GitTransition[]> {
	const byTurn = new Map<string, GitTransition[]>();
	let currentUserId: string | null = null;
	let prevCommit: string | null = null;
	for (const e of path) {
		if (e.kind === "message" && e.role === "user") {
			currentUserId = e.id;
			continue;
		}
		if (e.kind !== "custom" || e.customType !== GIT_STAMP_CUSTOM_TYPE) continue;
		const stamp = parseGitStampEntry(e);
		if (!stamp) continue;
		if (currentUserId !== null && prevCommit !== null && stamp.commit !== null && stamp.commit !== prevCommit) {
			const transition: GitTransition = {
				entryId: e.id,
				old: prevCommit,
				new: stamp.commit,
				subject: stamp.v === 2 ? stamp.commitSubject : null,
				timestamp: e.timestamp,
				anchor: stamp.anchor,
			};
			const list = byTurn.get(currentUserId);
			if (list) list.push(transition);
			else byTurn.set(currentUserId, [transition]);
		}
		prevCommit = stamp.commit;
	}
	return byTurn;
}

/** Element-wise equality for per-turn transition array reuse. */
function sameGitTransitions(a: GitTransition[] | undefined, b: GitTransition[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((t, i) => {
		const o = b[i]!;
		return (
			t.entryId === o.entryId &&
			t.old === o.old &&
			t.new === o.new &&
			t.subject === o.subject &&
			t.timestamp === o.timestamp &&
			t.anchor === o.anchor
		);
	});
}

/**
 * Project a Document into a display-ready ViewModel.
 *
 * 1. Leaf-path projection — walk from status.leafId up via parentId, reverse.
 * 2. Structure — collapse the path into turns. Consecutive assistant
 *    entries merge into one turn; the turn closes at a user message, a
 *    system turn (compaction, branch_summary, model switch), a user bash
 *    execution, or the end of the path. Text blocks do NOT split the turn:
 *    the per-message split experiment (8386faacf) multiplied turns ~5x on
 *    real sessions (54 → 271 on before-compaction.jsonl) for a cosmetic
 *    gain — segmentBlocks already renders interleaved text/action groups
 *    in order within a turn. tool_result and other invisible entries
 *    neither render nor break the turn accumulation.
 * 3. Flatten — each assistant entry's content becomes block descriptors;
 *    tool calls join their ToolResultEntry by toolCallId.
 * 4. Siblings — user messages get variant-pager info by parentId.
 *
 * Identity preservation (web/architecture.md §ViewModel Projection): when the underlying data is
 * unchanged, TurnVM and block VM references from `previousVM` are reused so
 * React.memo stays effective across recomputations.
 */
export function computeViewModel(input: ViewModelInput, previousVM?: ViewModel): ViewModel {
	const { document: doc } = input;
	const viewLeaf = resolveViewLeaf(doc, input.viewLeafId);
	const path = projectLeafPath(doc, viewLeaf);
	const toolResultMap = buildToolResultMap(doc.entries);
	const turnTransitions = computeTurnTransitions(path);
	// User-defined labels (pi label entries), resolved once for the whole
	// document — labels are global metadata keyed by entry id, so a label
	// entry appended on any branch still labels its target on the path.
	const userLabels = resolveLabels(doc.entries);
	// ADR 16: the live tail's recovery, projected below onto the turn
	// containing the dead entry. Derived from the live leaf — never the
	// peeked rendering — and only while the document is idle and
	// wire-confirmed: during a run the tail is provisional and streaming
	// tool calls would misread as interruption; an unconfirmed document (a
	// cache seed, a staged navigate over the previous session's document)
	// is a local guess about the server's tail, not a claim about it. The
	// recoverTurn verb re-derives host-side and refuses on mismatch, so
	// the projected affordance and the server gate agree by construction.
	const recovery =
		input.authoritative !== false && !doc.status.isStreaming && !doc.status.isCompacting
			? computeRecoverableTurn(doc)
			: null;

	// A child's final answer belongs to the spawn card that created it; the
	// answer's own row is skipped. The claim needs the spawn's lazy `arguments`,
	// so before they land the mail keeps its own row — the fallback is the
	// previous rendering, never a dropped entry.
	const { byAction: agentReplies, claimed: claimedAgentMail } = claimAgentReplies(path);

	const prevTurns = new Map<string, TurnVM>();
	const prevBlocks = new Map<string, AssistantBlockVM>();
	if (previousVM) {
		for (const t of previousVM.turns) {
			prevTurns.set(`${t.kind}:${t.entryId}`, t);
			if (t.kind === "assistant") {
				for (const b of t.blocks) prevBlocks.set(`${b.entryId}:${b.blockIndex}`, b);
			}
		}
	}

	const turns: TurnVM[] = [];
	// Turn accumulator: (entry, blockIndex) refs for the assistant blocks of
	// the current turn. Refs — not entries — are the accumulation unit, so a
	// future mid-entry split rule would not need a rewrite.
	let pending: BlockRef[] = [];
	// Accumulator for a turn of consecutive model_change/thinking_level_change
	// entries (see SystemTurn.switchTo). Flushed when any other turn-producing
	// entry appears or at the end of the path.
	let switchTurn: { firstId: string; provider: string; modelId: string; thinkingLevel: string } | null = null;
	const flushSwitchTurn = () => {
		if (switchTurn === null) return;
		turns.push(buildSwitchTurn(switchTurn, turns.length, prevTurns));
		switchTurn = null;
	};

	// Turn-span estimate anchors. `pendingAnchor` is the seal of the last path
	// entry seen before the turn's first block (usually the user send). Both
	// are wall-clock reads, hence an estimate: pi records per-message and
	// per-tool durations but no turn total, and the turn span is the only
	// number that answers "how long did this take".
	let prevSealTs = "";
	let pendingAnchor = "";

	// Context-usage tracking along the leaf path. Each assistant entry's
	// usage measures the context the model saw at that generation (fed
	// context: input + cacheRead + cacheWrite — cumulative by construction,
	// no summation needed). prevReading carries the last valid reading
	// (percent + the model it was taken under); a model switch invalidates
	// the delta comparison (different contextWindow) but not the absolute
	// percent chain: the new model's turns still get their own percent, the
	// first one just carries no delta.
	let prevReading: { percent: number; model: string } | null = null;
	// host/git-stamps.md fold state: the effective git identity carried forward from the
	// last valid stamp on the leaf path, with that commit's subject (the
	// tooltip on a user turn's identity chip). Stamps are transitions, so every
	// user turn after a stamp inherits it until the next transition.
	let carriedGit: { identity: GitIdentity; subject: string | null } | null = null;
	// True once any valid stamp has been seen on the path — the next stamp is
	// a transition rather than an initial state recording.
	let seenGitStamp = false;
	// host/git-stamps.md: mid-turn stamps (tool_end/turn_end observed while a turn is
	// open) folded into the pending turn; attached to the turn at flushPending.
	let pendingGitStamps: InlineGitStamp[] = [];
	const modelList = input.models;
	const contextWindowOf = (provider: string | undefined, model: string | undefined): number | undefined => {
		if (!model) return undefined;
		const m = modelList.find((x) => x.id === model && (provider ? x.provider === provider : true));
		return m?.contextWindow && m.contextWindow > 0 ? m.contextWindow : undefined;
	};

	// Sorted ascending seals of assistant messages across ALL branches (not
	// just the leaf path). A user turn's "thought for" anchors on the most
	// recent assistant completion in wall-clock, so re-editing history message
	// A into A0 (a fork whose leaf-path predecessor is absent) still anchors on
	// the old branch's leaf assistant rather than on nothing.
	const asstSeals: string[] = [];
	for (const id in doc.entries) {
		const e = doc.entries[id];
		if (e.kind === "message" && e.role === "assistant" && e.timestamp) asstSeals.push(e.timestamp);
	}
	asstSeals.sort();

	const flushPending = () => {
		if (pending.length === 0) return;
		// Context usage: report the entry's usage reading on the turn that
		// STARTS at block 0 of the entry — the turn's first entry — one reading
		// per turn. The entry's usage is "what the model saw when generating
		// that response". Invalid usage (aborted/error stop, all-zero) is
		// skipped, matching pi's compaction skip rule.
		const firstRef = pending[0];
		// A turn opens at block 0 of an assistant entry; a mail-first turn (only
		// possible when the address was resumed mid-turn) carries no reading.
		const usageRef = firstRef.kind === "block" && firstRef.blockIndex === 0 ? firstRef : null;
		let contextPercent: number | undefined;
		let contextDeltaPercent: number | undefined;
		if (usageRef !== null) {
			const e = usageRef.entry;
			const usage = validUsage(e);
			const window = usage ? contextWindowOf(e.provider, e.model) : undefined;
			if (usage && window) {
				contextPercent = ((usage.input + usage.cacheRead + usage.cacheWrite) / window) * 100;
				const prev = prevReading;
				const sameModel = prev !== null && e.model !== undefined && prev.model === e.model;
				const delta = contextPercent - (sameModel && prev ? prev.percent : contextPercent);
				// Display threshold: |delta| < 1pp is noise; a negative delta
				// (compaction drop) always renders — it marks the boundary.
				if (delta <= -0.5 || delta >= 0.95) contextDeltaPercent = delta;
				prevReading = { percent: contextPercent, model: e.model ?? "" };
			} else {
				prevReading = null; // unknown window / invalid usage breaks the delta chain
			}
		}
		// ADR 16: attach the tail-run recovery to the turn containing the dead
		// entry. The Edit target is the run's user message — the last user
		// turn emitted before this one.
		let turnRecovery: TurnRecovery | undefined;
		if (recovery !== null) {
			const deadId = recovery.entryId;
			if (pending.some((r) => r.entry.id === deadId)) {
				let editTarget: TurnRecovery["editTarget"];
				for (let i = turns.length - 1; i >= 0; i--) {
					const t = turns[i]!;
					if (t.kind === "user") {
						editTarget = { entryId: t.entryId, index: t.index, text: t.text };
						break;
					}
				}
				turnRecovery = { kind: recovery.kind, editTarget };
			}
		}
		const t = buildAssistantTurn(
			pending,
			turns.length,
			toolResultMap,
			prevTurns,
			prevBlocks,
			pendingAnchor,
			{
				contextPercent,
				contextDeltaPercent,
			},
			pendingGitStamps,
			turnRecovery,
			input.expandedActions,
			agentReplies,
		);
		turns.push(t);
		pending = [];
		pendingGitStamps = [];
	};

	for (const entry of path) {
		switch (entry.kind) {
			case "message":
				if (entry.role === "assistant") {
					flushSwitchTurn();
					// All blocks accumulate into the pending turn — text does not
					// split. Turn evolution stays append-only by construction: a
					// turn is keyed by its first block and only ever grows until
					// a non-assistant entry flushes it. stopReason/errorMessage
					// ride the turn-closing turn (its last ref is the entry's last
					// block), so an error line renders once per turn.
					for (let i = 0; i < entry.content.length; i++) {
						if (pending.length === 0) pendingAnchor = i > 0 ? entry.timestamp : prevSealTs;
						pending.push({ kind: "block", entry, blockIndex: i });
					}
					// Entry with no content blocks but an error/abort stop reason:
					// produce a block carrying the error message even though there
					// is nothing to render in the block stream. It merges into the
					// pending turn like any other entry; the next flush (user turn,
					// system turn, or turn end) emits it.
					if (entry.content.length === 0 && (entry.stopReason === "error" || entry.stopReason === "aborted")) {
						const synthetic: MessageEntry = { ...entry, content: [{ type: "text", text: "" }] };
						if (pending.length === 0) pendingAnchor = prevSealTs;
						pending.push({ kind: "block", entry: synthetic, blockIndex: 0 });
					}
				} else if (entry.role === "user") {
					flushSwitchTurn();
					flushPending();
					const t = buildUserTurn(
						entry,
						turns.length,
						doc.entries,
						prevTurns,
						asstSeals,
						carriedGit?.identity,
						carriedGit?.subject,
						turnTransitions.get(entry.id) ?? [],
						userLabels.get(entry.id),
					);
					turns.push(t);
				} else if (entry.role === "system") {
					// The system prompt diff: the named sections this boundary sets,
					// replaces, or removes. It is not a conversation turn, but it is a
					// real prompt change — render it as its own system turn naming the
					// sections, with the full section text behind the collapsed detail.
					flushSwitchTurn();
					flushPending();
					turns.push(
						buildSystemTurn(entry, turns.length, "system_prompt", promptChangeSummary(entry), prevTurns, entry),
					);
				} else {
					// A future upstream role. Render it as an unrecognized turn rather
					// than coercing it into a user turn; the duplicated-user-turn bug
					// was exactly that coercion.
					flushSwitchTurn();
					flushPending();
					turns.push(buildSystemTurn(entry, turns.length, "unknown", entry.role, prevTurns, entry));
				}
				break;
			case "compaction":
				flushSwitchTurn();
				flushPending();
				turns.push(
					buildSystemTurn(entry, turns.length, "compaction", entry.summary, prevTurns, undefined, {
						tokensBefore: entry.tokensBefore,
						usage: entry.usage,
					}),
				);
				break;
			case "branch_summary":
				flushSwitchTurn();
				flushPending();
				turns.push(buildSystemTurn(entry, turns.length, "branch_summary", entry.summary, prevTurns));
				break;
			case "bash_execution":
				// A user-initiated shell run (! command) — its own turn between
				// user/assistant turns, chronologically where it ran.
				flushSwitchTurn();
				flushPending();
				turns.push(buildUserBashTurn(entry, turns.length));
				break;
			case "model_change":
			case "thinking_level_change":
				flushPending();
				if (switchTurn === null) {
					switchTurn = { firstId: entry.id, provider: "", modelId: "", thinkingLevel: "" };
				}
				if (entry.kind === "model_change") {
					switchTurn.provider = entry.provider;
					switchTurn.modelId = entry.modelId;
				} else {
					switchTurn.thinkingLevel = entry.thinkingLevel;
				}
				break;
			case "custom": {
				// host/git-stamps.md: a valid git stamp updates the carried identity. Mid-turn
				// stamps (tool_end/turn_end while a turn is open) fold into the turn
				// — the turn does NOT split; the stamp rides the pending refs and
				// renders inside its action group. A prompt-anchored stamp renders
				// nothing on its own: its identity is the next user message's
				// header chip. Other boundary stamps (user_bash_end, or a turn
				// anchor with no open turn) render as standalone cards at their
				// path position, flushing the turn first so the order holds.
				if (entry.customType === GIT_STAMP_CUSTOM_TYPE) {
					const stamp = parseGitStampEntry(entry);
					if (stamp) {
						const identity = { commit: stamp.commit, branch: stamp.branch };
						const subject = stamp.v === 2 ? stamp.commitSubject : null;
						if (pending.length > 0 && (stamp.anchor === "tool_end" || stamp.anchor === "turn_end")) {
							const last = pending[pending.length - 1]!;
							pendingGitStamps.push({
								entryId: entry.id,
								timestamp: entry.timestamp,
								identity,
								commitSubject: subject,
								anchor: stamp.anchor,
								isInitial: !seenGitStamp,
								afterBlockKey: `${last.entry.id}:b${last.kind === "block" ? last.blockIndex : 0}`,
							});
						} else if (stamp.anchor !== "prompt") {
							flushSwitchTurn();
							flushPending();
							turns.push(buildGitChangeTurn(entry, turns.length, identity, stamp, !seenGitStamp, prevTurns));
						}
						carriedGit = { identity, subject };
						seenGitStamp = true;
					}
				} else {
					// Not a git stamp: an extension-owned entry. The bridge does not
					// interpret extension state, but never drops it — render it as an
					// extension turn named by its custom type.
					flushSwitchTurn();
					flushPending();
					turns.push(buildSystemTurn(entry, turns.length, "extension", entry.customType, prevTurns, entry));
				}
				break;
			}
			case "unknown": {
				// An upstream entry type the projection cannot classify. Render it as
				// an unrecognized turn rather than dropping it.
				flushSwitchTurn();
				flushPending();
				turns.push(buildSystemTurn(entry, turns.length, "unknown", entry.sourceType, prevTurns, entry));
				break;
			}
			case "custom_message": {
				// Agent mail: an inter-agent envelope the human can audit, classified by
				// its structured details rather than by parsing the body.
				const mail = entry.display ? parseAgentMessageDetails(entry.details) : undefined;
				if (mail !== undefined) {
					// A final answer the spawn card owns renders inside that card, so it is
					// invisible at its path position and does not split the assistant turn.
					if (claimedAgentMail.has(entry.id)) break;
					// Other mail joins the turn that received it: the reply belongs to the
					// action list, not to a turn of its own. Only when no assistant turn is
					// open — the Session has not answered since the human's last prompt —
					// is there nothing to fold into, and the row stands alone.
					if (pending.length > 0) {
						pending.push({ kind: "agent", entry });
						break;
					}
					flushSwitchTurn();
					turns.push(
						buildSystemTurn(entry, turns.length, "agent_message", customMessageText(entry), prevTurns, entry, {
							agentSender: mail.sender,
							agentKind: mail.kind,
						}),
					);
					break;
				}
				// An extension message: rendered only when it asks to be displayed.
				if (entry.display) {
					flushSwitchTurn();
					flushPending();
					turns.push(
						buildSystemTurn(
							entry,
							turns.length,
							"extension_message",
							customMessageText(entry) || entry.customType,
							prevTurns,
							entry,
						),
					);
				}
				break;
			}
			case "tool_result":
			case "label":
			case "session_info":
			case "internal":
				// tool_result joins into its action; label, session_info, and named
				// internal types are deliberately not conversation content.
				break;
			default: {
				// Compile-time exhaustiveness: a new Entry kind fails this
				// assignment. Only wire/cache skew reaches it at runtime, so
				// render the fallback rather than dropping or crashing.
				const unhandled: never = entry;
				flushSwitchTurn();
				flushPending();
				turns.push(
					buildSystemTurn(
						unhandled,
						turns.length,
						"unknown",
						(unhandled as Entry).kind,
						prevTurns,
						unhandled as Entry,
					),
				);
				break;
			}
		}
		if (entry.timestamp) prevSealTs = entry.timestamp;
	}
	flushPending();
	flushSwitchTurn();

	return {
		turns,
		leafEntryId: viewLeaf,
		forkPointId: viewLeaf === null || viewLeaf === doc.status.leafId ? null : computeForkPoint(doc, viewLeaf),
		pathKey: leafPathKey(doc, viewLeaf),
		streamingKey: leafStreamingKey(doc, viewLeaf, input.expandedActions),
		textKey: leafTextKey(doc, viewLeaf),
	};
}

// ============================================================================
// Structure pass — turn builders (with identity preservation)
// ============================================================================

/** Element-wise image comparison for VM reuse (data/mimeType are the only fields). */
function sameImages(a: ImageContent[], b: ImageContent[]): boolean {
	if (a.length !== b.length) return false;
	return a.every((img, i) => img.data === b[i].data && img.mimeType === b[i].mimeType);
}

function buildUserTurn(
	entry: MessageEntry,
	index: number,
	entries: Record<string, Entry>,
	prevTurns: Map<string, TurnVM>,
	asstSeals: string[],
	gitIdentity?: GitIdentity,
	gitCommitSubject?: string | null,
	gitTransitions: GitTransition[] = [],
	label?: string,
): UserTurn {
	const text = entry.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n");
	const images = entry.content.filter((c): c is ImageContent => c.type === "image");
	const siblings = computeSiblings(entry, entries);

	// "Thought for" = wall-clock from the most recent ASSISTANT completion
	// (across all branches) to this send; see UserTurn.thoughtForMs.
	let thoughtForMs: number | undefined;
	const before = lowerBound(asstSeals, entry.timestamp);
	if (before > 0) {
		const d = diffMs(entry.timestamp, asstSeals[before - 1]!);
		if (d >= 0) thoughtForMs = d;
	}

	const turn: UserTurn = {
		kind: "user",
		entryId: entry.id,
		index,
		text,
		images,
		siblings: siblings.ids,
		currentSiblingIndex: siblings.currentIndex,
		timestamp: entry.timestamp,
		thoughtForMs,
		gitIdentity,
		gitCommitSubject,
		gitTransitions,
		label,
	};

	const prev = prevTurns.get(`user:${entry.id}`);
	if (prev?.kind === "user" && sameImages(prev.images, images)) {
		// Reuse the previous array so VM object identity is stable across recomputes.
		turn.images = prev.images;
	}
	if (
		prev &&
		prev.kind === "user" &&
		prev.index === turn.index &&
		prev.text === turn.text &&
		prev.images === turn.images &&
		prev.timestamp === turn.timestamp &&
		prev.currentSiblingIndex === turn.currentSiblingIndex &&
		prev.thoughtForMs === turn.thoughtForMs &&
		prev.label === turn.label &&
		sameStringArray(prev.siblings, turn.siblings) &&
		prev.gitCommitSubject === turn.gitCommitSubject &&
		sameGitTransitions(prev.gitTransitions, turn.gitTransitions) &&
		((prev.gitIdentity === undefined && gitIdentity === undefined) ||
			(prev.gitIdentity !== undefined &&
				gitIdentity !== undefined &&
				sameGitIdentity(prev.gitIdentity, gitIdentity)))
	) {
		return prev;
	}
	return turn;
}

/** One accumulated unit of an assistant turn: a content block of one assistant
 * entry, or a whole inter-agent message. Mail is accumulated like a block so a
 * turn that receives it keeps one list: the assistant entries after the mail are
 * the same turn's continuation, not a new turn split at the boundary. */
type BlockRef =
	| { readonly kind: "block"; readonly entry: MessageEntry; readonly blockIndex: number }
	| { readonly kind: "agent"; readonly entry: CustomMessageEntry };

/** Usage valid for context accounting. Mirrors pi's compaction skip rule
 *  (compaction.ts): aborted/error stops and all-zero usage are untrustworthy. */
function validUsage(e: MessageEntry): Usage | null {
	if (e.stopReason === "aborted" || e.stopReason === "error") return null;
	const u = e.usage;
	if (!u) return null;
	if (u.input === 0 && u.output === 0 && u.cacheRead === 0 && u.cacheWrite === 0) return null;
	return u;
}

function buildAssistantTurn(
	refs: BlockRef[],
	index: number,
	toolResultMap: Map<string, ToolResultEntry>,
	prevTurns: Map<string, TurnVM>,
	prevBlocks: Map<string, AssistantBlockVM>,
	turnStartedAt: string,
	context: { contextPercent?: number; contextDeltaPercent?: number },
	gitChanges: InlineGitStamp[] = [],
	recovery: TurnRecovery | undefined = undefined,
	expandedActions?: ReadonlySet<string>,
	agentReplies?: ReadonlyMap<string, readonly AgentReplyVM[]>,
): AssistantTurn {
	// Flatten pass: one descriptor per accumulated ref, in order.
	const blocks: AssistantBlockVM[] = [];
	for (const ref of refs) {
		if (ref.kind === "agent") {
			const mail = parseAgentMessageDetails(ref.entry.details);
			if (mail === undefined) continue;
			blocks.push({
				blockType: "agent",
				entryId: ref.entry.id,
				blockIndex: 0,
				kind: mail.kind,
				sender: mail.sender,
				text: customMessageText(ref.entry),
				...(mail.outcome === undefined ? {} : { outcome: mail.outcome }),
			});
			continue;
		}
		const { entry, blockIndex } = ref;
		const isProvisional = !isEntrySealed(entry);
		const vm = buildBlockVM(
			entry.id,
			blockIndex,
			entry.content[blockIndex],
			isProvisional,
			toolResultMap,
			agentReplies,
		);
		if (vm) blocks.push(reuseBlock(prevBlocks, vm, expandedActions));
	}

	const last = refs[refs.length - 1].entry;
	// Display timestamp: the last *sealed* entry among the refs. A turn's
	// refs are contiguous, and entries seal in order, so the newest sealed
	// entry is the last ref's entry with a timestamp; using it directly
	// would toggle the header time off while a provisional entry streams
	// last (the MsgTime flicker during streaming).
	let displayTimestamp = "";
	for (let i = refs.length - 1; i >= 0; i--) {
		if (refs[i].entry.timestamp) {
			displayTimestamp = refs[i].entry.timestamp;
			break;
		}
	}

	const first = refs[0];
	const lastMessage = [...refs]
		.reverse()
		.find((ref): ref is Extract<BlockRef, { kind: "block" }> => ref.kind === "block")?.entry;
	const lastRef = refs[refs.length - 1];
	// The turn-span estimate. A turn is sealed once its last ref's entry has a
	// seal (entries seal in order, so a provisional last entry means the turn
	// is still streaming); tool calls execute after their entry seals, so the
	// window extends to the latest sealed tool result. Totals resolve only when
	// every tool call in the turn has a sealed result — otherwise the window
	// end is still unknown.
	const sealed = isEntrySealed(last) && last.timestamp !== "";
	let endTs = last.timestamp;
	let toolsPending = false;
	for (const ref of refs) {
		if (ref.kind === "agent") continue;
		const block = ref.entry.content[ref.blockIndex];
		if (block?.type === "toolCall") {
			const tr = toolResultMap.get(block.id);
			// A seal is what makes a timestamp real, so an empty timestamp on the
			// result means the call is still running (or its arguments are still
			// streaming) and the window end is unknown.
			if (!tr || !tr.timestamp) toolsPending = true;
			else if (tr.timestamp > endTs) endTs = tr.timestamp;
		}
	}
	let totalMs: number | undefined;
	let toolMs: number | undefined;
	if (sealed && !toolsPending && turnStartedAt) {
		const t = diffMs(endTs, turnStartedAt);
		if (t >= 0) totalMs = t;
		toolMs = computeToolMs(refs, toolResultMap, turnStartedAt, endTs);
	}
	// stopReason/errorMessage only when the turn's last ref closes its entry's
	// content: an error/abort line renders once per turn. A trailing mail ref
	// leaves the turn open, so it reports no stop.
	const closesEntry = lastRef.kind === "block" && lastRef.blockIndex === lastRef.entry.content.length - 1;

	const turn: AssistantTurn = {
		kind: "assistant",
		// entryId = the first entry of the turn — App.tsx lookups
		// (focus/navigation) match the FIRST turn of an entry.
		entryId: first.entry.id,
		turnKey:
			first.kind === "agent" || first.blockIndex === 0 ? first.entry.id : `${first.entry.id}:b${first.blockIndex}`,
		index,
		blocks,
		model: lastMessage?.model,
		provider: lastMessage?.provider,
		usage: lastMessage?.usage ?? undefined,
		stopReason: closesEntry && lastRef.kind === "block" ? lastRef.entry.stopReason : undefined,
		errorMessage: closesEntry && lastRef.kind === "block" ? (lastRef.entry.errorMessage ?? undefined) : undefined,
		parsedError:
			closesEntry && lastRef.kind === "block" && lastRef.entry.errorMessage
				? parseProviderError(lastRef.entry.errorMessage)
				: undefined,
		timestamp: displayTimestamp,
		turnStartedAt: turnStartedAt || undefined,
		totalMs,
		toolMs,
		contextPercent: context.contextPercent,
		contextDeltaPercent: context.contextDeltaPercent,
		gitChanges: gitChanges.length > 0 ? gitChanges : undefined,
		recovery,
	};

	const prev = prevTurns.get(`assistant:${turn.turnKey}`);
	if (
		prev &&
		prev.kind === "assistant" &&
		prev.index === turn.index &&
		prev.model === turn.model &&
		prev.provider === turn.provider &&
		prev.usage === turn.usage &&
		prev.stopReason === turn.stopReason &&
		prev.errorMessage === turn.errorMessage &&
		prev.timestamp === turn.timestamp &&
		prev.turnStartedAt === turn.turnStartedAt &&
		prev.totalMs === turn.totalMs &&
		prev.toolMs === turn.toolMs &&
		prev.contextPercent === turn.contextPercent &&
		prev.contextDeltaPercent === turn.contextDeltaPercent &&
		sameGitStamps(prev.gitChanges, turn.gitChanges) &&
		sameRecovery(prev.recovery, turn.recovery) &&
		prev.blocks.length === turn.blocks.length &&
		prev.blocks.every((b, i) => b === turn.blocks[i])
	) {
		return prev;
	}
	return turn;
}

/** Value equality for the projected ADR 16 recovery (VM reuse). */
function sameRecovery(a: TurnRecovery | undefined, b: TurnRecovery | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.kind !== b.kind) return false;
	const ae = a.editTarget;
	const be = b.editTarget;
	if (!!ae !== !!be) return false;
	return !ae || !be || (ae.entryId === be.entryId && ae.index === be.index && ae.text === be.text);
}

/** Element-wise comparison for AssistantTurn.gitChanges reuse. */
function sameGitStamps(a: InlineGitStamp[] | undefined, b: InlineGitStamp[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((m, i) => {
		const o = b[i]!;
		return (
			m.entryId === o.entryId &&
			m.timestamp === o.timestamp &&
			m.commitSubject === o.commitSubject &&
			m.anchor === o.anchor &&
			m.isInitial === o.isInitial &&
			m.afterBlockKey === o.afterBlockKey &&
			sameGitIdentity(m.identity, o.identity)
		);
	});
}

function buildGitChangeTurn(
	entry: Entry,
	index: number,
	identity: GitIdentity,
	stamp: NonNullable<ReturnType<typeof parseGitStampEntry>>,
	isInitial: boolean,
	prevTurns: Map<string, TurnVM>,
): GitChangeTurn {
	const turn: GitChangeTurn = {
		kind: "gitChange",
		entryId: entry.id,
		index,
		timestamp: entry.timestamp,
		identity,
		commitSubject: stamp.v === 2 ? stamp.commitSubject : null,
		anchor: stamp.anchor,
		isInitial,
	};
	const prev = prevTurns.get(`gitChange:${entry.id}`);
	if (
		prev &&
		prev.kind === "gitChange" &&
		prev.index === turn.index &&
		prev.timestamp === turn.timestamp &&
		prev.commitSubject === turn.commitSubject &&
		prev.anchor === turn.anchor &&
		prev.isInitial === turn.isInitial &&
		sameGitIdentity(prev.identity, identity)
	) {
		return prev;
	}
	return turn;
}

function buildUserBashTurn(entry: BashExecutionEntry, index: number): UserBashTurn {
	return {
		kind: "userBash",
		entryId: entry.id,
		index,
		timestamp: entry.timestamp,
		command: entry.command,
		output: entry.output,
		exitCode: entry.exitCode,
		cancelled: entry.cancelled,
		truncated: entry.truncated,
		fullOutputPath: entry.fullOutputPath,
		excludeFromContext: entry.excludeFromContext,
	};
}

/** The named prompt sections a system message changes: a string value sets or
 * replaces a section, `null` removes it. Returns a compact summary of the
 * changed names, or undefined when the payload carries no readable sections. */
function promptChangeSummary(entry: MessageEntry): string | undefined {
	const set = entry.sectionNames ?? [];
	const removed = entry.removedSectionNames ?? [];
	if (set.length === 0 && removed.length === 0) {
		// Fallback for a record with eager section text but no name fields
		// (a hand-built entry, or a cache record that predates them).
		const raw = entry.sections;
		if (raw !== null && raw !== undefined && typeof raw === "object" && !Array.isArray(raw)) {
			for (const [name, value] of Object.entries(raw)) {
				if (value === null) removed.push(name);
				else set.push(name);
			}
		}
	}
	const parts: string[] = [];
	if (set.length > 0) parts.push(set.join(", "));
	if (removed.length > 0) parts.push(`removed: ${removed.join(", ")}`);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The text a custom message carries: pi allows string content or blocks, and
 * only text blocks are conversation. */
function customMessageText(entry: Entry): string {
	if (entry.kind !== "custom_message") return "";
	return (entry.content ?? [])
		.filter((content) => content.type === "text")
		.map((content) => content.text)
		.join("\n");
}

/** Fold each final answer into the spawn card of the child that sent it.
 *
 * The join key is structural: a child's canonical path is its spawner's path
 * plus the task name the spawn was called with, and the envelope's `Sender` is
 * that same string. The spawner's path comes from the mail's own `recipient`, so
 * no Session identity is needed. The spawn's `arguments` are a lazy field: while
 * they are unpulled there is no key, and the answer keeps its own row rather
 * than vanishing. */
function claimAgentReplies(path: readonly Entry[]): {
	byAction: Map<string, AgentReplyVM[]>;
	claimed: Set<string>;
} {
	const spawns: Array<{ key: string; taskName: string; order: number }> = [];
	const answers: Array<{
		entryId: string;
		sender: string;
		text: string;
		outcome?: "completed" | "errored";
		order: number;
	}> = [];
	let spawnerPath: string | undefined;
	for (let position = 0; position < path.length; position++) {
		const entry = path[position]!;
		if (entry.kind === "message" && entry.role === "assistant") {
			for (let index = 0; index < entry.content.length; index++) {
				const block = entry.content[index];
				if (block?.type !== "toolCall" || block.name !== "spawn_agent" || block.arguments === null) continue;
				if (typeof block.arguments !== "object" || Array.isArray(block.arguments)) continue;
				const taskName = (block.arguments as Record<string, JsonValue>).task_name;
				if (typeof taskName !== "string") continue;
				spawns.push({ key: `${entry.id}:b${index}`, taskName, order: position });
			}
			continue;
		}
		if (entry.kind !== "custom_message" || entry.display !== true) continue;
		const mail = parseAgentMessageDetails(entry.details);
		if (mail === undefined) continue;
		spawnerPath ??= mail.recipient;
		if (mail.kind === "final_answer") {
			answers.push({
				entryId: entry.id,
				sender: mail.sender,
				text: customMessageText(entry),
				...(mail.outcome === undefined ? {} : { outcome: mail.outcome }),
				order: position,
			});
		}
	}
	const byAction = new Map<string, AgentReplyVM[]>();
	const claimed = new Set<string>();
	if (spawnerPath === undefined) return { byAction, claimed };
	for (const answer of answers) {
		// The nearest preceding spawn owns the answer: a task name is reusable once
		// its file is trashed, so the same path can appear twice on one path.
		let spawn: { key: string } | undefined;
		for (let index = spawns.length - 1; index >= 0; index--) {
			const candidate = spawns[index]!;
			if (candidate.order >= answer.order) continue;
			if (`${spawnerPath}/${candidate.taskName}` === answer.sender) {
				spawn = candidate;
				break;
			}
		}
		if (spawn === undefined) continue;
		const reply: AgentReplyVM = {
			entryId: answer.entryId,
			sender: answer.sender,
			text: answer.text,
			...(answer.outcome === undefined ? {} : { outcome: answer.outcome }),
		};
		const replies = byAction.get(spawn.key);
		if (replies === undefined) byAction.set(spawn.key, [reply]);
		else replies.push(reply);
		claimed.add(answer.entryId);
	}
	return { byAction, claimed };
}

/** Element-wise equality for the folded answers, so an unchanged spawn card
 * keeps its VM (and its React memo) across recomputations. */
function sameAgentReplies(a: readonly AgentReplyVM[] | undefined, b: readonly AgentReplyVM[] | undefined): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined || a.length !== b.length) return false;
	return a.every((reply, index) => {
		const other = b[index];
		return (
			other !== undefined &&
			reply.entryId === other.entryId &&
			reply.sender === other.sender &&
			reply.text === other.text &&
			reply.outcome === other.outcome
		);
	});
}

function buildSystemTurn(
	entry: Entry,
	index: number,
	type: SystemTurnType,
	summary: string | undefined,
	prevTurns: Map<string, TurnVM>,
	detail?: Entry,
	extra?: Pick<SystemTurn, "tokensBefore" | "usage" | "agentSender" | "agentKind">,
): SystemTurn {
	const turn: SystemTurn = {
		kind: "system",
		type,
		entryId: entry.id,
		index,
		timestamp: entry.timestamp,
		summary,
		detail,
		...(extra ?? {}),
	};
	const prev = prevTurns.get(`system:${entry.id}`);
	if (
		prev &&
		prev.kind === "system" &&
		prev.type === turn.type &&
		prev.index === turn.index &&
		prev.timestamp === turn.timestamp &&
		prev.summary === turn.summary &&
		prev.tokensBefore === turn.tokensBefore &&
		prev.usage === turn.usage &&
		prev.agentSender === turn.agentSender &&
		prev.agentKind === turn.agentKind &&
		prev.detail === turn.detail
	) {
		return prev;
	}
	return turn;
}

function buildSwitchTurn(
	switchData: { firstId: string; provider: string; modelId: string; thinkingLevel: string },
	index: number,
	prevTurns: Map<string, TurnVM>,
): SystemTurn {
	const switchTo = {
		provider: switchData.provider,
		modelId: switchData.modelId,
		thinkingLevel: switchData.thinkingLevel !== "" ? switchData.thinkingLevel : undefined,
	};
	const turn: SystemTurn = { kind: "system", type: "model_switch", entryId: switchData.firstId, index, switchTo };
	// Keyed by the turn's first entry id: when the turn extends (a new entry
	// appended to the doc), the key is stable but switchTo differs, so the
	// dedup still yields a fresh turn.
	const prev = prevTurns.get(`system:${switchData.firstId}`);
	if (prev?.kind === "system" && prev.type === "model_switch" && prev.index === turn.index && prev.switchTo) {
		const p = prev.switchTo;
		if (
			p.provider === switchTo.provider &&
			p.modelId === switchTo.modelId &&
			p.thinkingLevel === switchTo.thinkingLevel
		) {
			return prev;
		}
	}
	return turn;
}

// ============================================================================
// Flatten pass — block VM construction
// ============================================================================

function buildBlockVM(
	entryId: string,
	blockIndex: number,
	block: Content,
	isProvisional: boolean,
	toolResultMap: Map<string, ToolResultEntry>,
	agentReplies?: ReadonlyMap<string, readonly AgentReplyVM[]>,
): AssistantBlockVM | null {
	switch (block.type) {
		case "text":
			return { blockType: "text", entryId, blockIndex, text: block.text, isProvisional };
		case "thinking":
			return {
				blockType: "thinking",
				entryId,
				blockIndex,
				thinking: block.thinking,
				isProvisional,
				redacted: block.redacted === true,
			};
		case "toolCall": {
			const resultEntry = toolResultMap.get(block.id) ?? null;
			const result: ToolResultSnapshot | null = resultEntry
				? { entryId: resultEntry.id, isError: resultEntry.isError, durationMs: resultEntry.durationMs ?? null }
				: null;
			let status: ToolActionVM["status"];
			if (resultEntry) {
				// A provisional result entry (pending: prefix) is created at
				// tool_execution_start and lives until tool_execution_end seals
				// it to a durable id — so provisional means the tool is running,
				// not done.
				if (!isEntrySealed(resultEntry)) {
					status = "running";
				} else {
					status = resultEntry.isError ? "error" : "done";
				}
			} else {
				// "running" = arguments present (tool dispatched) but no result yet.
				status = block.arguments !== null ? "running" : "pending";
			}
			const replies = block.name === "spawn_agent" ? agentReplies?.get(`${entryId}:b${blockIndex}`) : undefined;
			return {
				blockType: "tool",
				entryId,
				blockIndex,
				toolName: block.name,
				toolCallId: block.id,
				arguments: block.arguments,
				result,
				summary: buildActionSummary(block),
				status,
				...(replies === undefined ? {} : { agentReplies: replies }),
			};
		}
		case "image":
			// Assistant image output: not a first-class card, but never dropped —
			// render a visible placeholder so the block is accounted for.
			return { blockType: "text", entryId, blockIndex, text: "[image output]", isProvisional };
		default: {
			// Compile-time exhaustiveness: a new Content type fails this
			// assignment. Only wire skew reaches it at runtime.
			const unhandled: never = block;
			return {
				blockType: "text",
				entryId,
				blockIndex,
				text: `[unsupported ${(unhandled as { type?: string }).type ?? "content"} block]`,
				isProvisional,
			};
		}
	}
}

/** Reuse the previous block VM object when all derived fields are unchanged. */
function reuseBlock(
	prevBlocks: Map<string, AssistantBlockVM>,
	vm: AssistantBlockVM,
	expandedActions?: ReadonlySet<string>,
): AssistantBlockVM {
	const prev = prevBlocks.get(`${vm.entryId}:${vm.blockIndex}`);
	if (!prev || prev.blockType !== vm.blockType) return vm;
	switch (vm.blockType) {
		case "text": {
			const p = prev as TextBlockVM;
			return p.text === vm.text && p.isProvisional === vm.isProvisional ? p : vm;
		}
		case "thinking": {
			const p = prev as ThinkActionVM;
			const isCollapsed = expandedActions !== undefined && !expandedActions.has(`${vm.entryId}:b${vm.blockIndex}`);
			const sameThinking = isCollapsed
				? (p.thinking === null ? 0 : p.thinking.length > 0 ? 2 : 1) ===
					(vm.thinking === null ? 0 : vm.thinking.length > 0 ? 2 : 1)
				: p.thinking === vm.thinking;
			return sameThinking && p.isProvisional === vm.isProvisional && p.redacted === vm.redacted ? p : vm;
		}
		case "tool": {
			const p = prev as ToolActionVM;
			const sameResult =
				p.result === vm.result ||
				(p.result !== null &&
					vm.result !== null &&
					p.result.entryId === vm.result.entryId &&
					p.result.isError === vm.result.isError &&
					p.result.durationMs === vm.result.durationMs);
			return p.toolName === vm.toolName &&
				p.toolCallId === vm.toolCallId &&
				p.arguments === vm.arguments &&
				p.summary === vm.summary &&
				p.status === vm.status &&
				sameResult &&
				sameAgentReplies(p.agentReplies, vm.agentReplies)
				? p
				: vm;
		}
		case "agent": {
			const p = prev as AgentMessageBlockVM;
			return p.kind === vm.kind && p.sender === vm.sender && p.text === vm.text && p.outcome === vm.outcome ? p : vm;
		}
	}
}

// ============================================================================
// Tool result map
// ============================================================================

function buildToolResultMap(entries: Record<string, Entry>): Map<string, ToolResultEntry> {
	const map = new Map<string, ToolResultEntry>();
	for (const entry of Object.values(entries)) {
		if (entry.kind === "tool_result") {
			map.set(entry.toolCallId, entry);
		}
	}
	return map;
}

function computeSiblings(entry: MessageEntry, entries: Record<string, Entry>): { ids: string[]; currentIndex: number } {
	const parentId = entry.parentId;
	const siblings: MessageEntry[] = [];

	for (const e of Object.values(entries)) {
		if (e.kind === "message" && e.role === "user" && e.parentId === parentId) {
			siblings.push(e);
		}
	}

	// Sort by timestamp
	siblings.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));

	const ids = siblings.map((e) => e.id);
	const currentIndex = ids.indexOf(entry.id);
	return { ids, currentIndex: currentIndex >= 0 ? currentIndex : 0 };
}

function sameStringArray(a: string[] | undefined, b: string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((v, i) => v === b[i]);
}

// ============================================================================
// Turn span — pure estimate helpers
// ============================================================================

/** Wall-clock ms between two ISO timestamps (end − start). NaN when either is
 * empty or invalid; callers gate on that to omit the field. */
function diffMs(endIso: string, startIso: string): number {
	if (!endIso || !startIso) return Number.NaN;
	const end = new Date(endIso).getTime();
	const start = new Date(startIso).getTime();
	if (Number.isNaN(end) || Number.isNaN(start)) return Number.NaN;
	return end - start;
}

/** Index of the first element >= `x` in a sorted-ascending array (lower_bound).
 * ISO strings in the fixed toISOString form sort lexicographically =
 * chronologically, so this is the wall-clock ordering: the most recent
 * assistant seal strictly before a user send is `arr[i - 1]`. */
function lowerBound(arr: string[], x: string): number {
	let lo = 0;
	let hi = arr.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (arr[mid]! < x) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Estimated time in tool execution across a sealed assistant turn.
 *
 * Computed as total − Σ(assistant-generation windows), so parallel tools are
 * handled correctly: each batch's tool window is the wall-clock span from the
 * calling entry's seal to the LAST parallel result's seal (the max), not a
 * per-tool sum. The generation windows telescope into the total minus the
 * inter-batch gaps, which are exactly the tool-execution spans.
 *
 * `trigger_1 = turnStartedAt` (the user send); `trigger_{k>1} = max toolResult
 * seal of batch k-1`. `gen_k = asst_k_seal − trigger_k`. A provisional entry
 * (no seal) aborts the walk and returns undefined — the turn is still
 * streaming, so the split cannot resolve. */
function computeToolMs(
	refs: BlockRef[],
	toolResultMap: Map<string, ToolResultEntry>,
	turnStartedAt: string,
	endTs: string,
): number | undefined {
	if (!endTs) return undefined;
	const total = diffMs(endTs, turnStartedAt);
	if (Number.isNaN(total)) return undefined;

	// Only assistant content blocks take part in the generation walk: mail has
	// no tool call and its seal is not a generation boundary.
	const blocks = refs.filter((ref): ref is Extract<BlockRef, { kind: "block" }> => ref.kind === "block");
	// Group blocks by entry (consecutive refs share an entry) and walk the
	// generation/tool chain: each entry's generation runs from the previous
	// chain point to its seal; the next chain point is the latest parallel
	// tool-result seal of that entry's tool calls in this turn.
	let triggerTs = turnStartedAt;
	let totalGen = 0;
	let i = 0;
	while (i < blocks.length) {
		const entry = blocks[i]!.entry;
		if (!entry.timestamp) return undefined; // provisional — the split cannot resolve
		let j = i;
		let maxTool = "";
		while (j < blocks.length && blocks[j]!.entry === entry) {
			const block = entry.content[blocks[j]!.blockIndex];
			if (block?.type === "toolCall") {
				const tr = toolResultMap.get(block.id);
				if (tr?.timestamp && tr.timestamp > maxTool) maxTool = tr.timestamp;
			}
			j++;
		}
		const gen = diffMs(entry.timestamp, triggerTs);
		if (!Number.isNaN(gen) && gen > 0) totalGen += gen;
		// Next batch's trigger = the latest parallel result in THIS batch. No
		// tools → generation chains directly to the next entry's seal.
		triggerTs = maxTool || entry.timestamp;
		i = j;
	}
	const toolMs = total - totalGen;
	return toolMs >= 0 ? toolMs : undefined;
}
