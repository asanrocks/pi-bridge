// ============================================================================
// projection — Document + explicit inputs to the display-ready ViewModel.
//
// The fold pass, and the only entry: the effective leaf path is walked once and
// each entry is handed to the structure pass (turns.ts), which builds and reuses
// the turn VMs. This module decides what belongs to which turn — the open turn's
// anchor, the context reading, the carried git identity — and owns the fold
// state those decisions need. The projections it composes are separate modules:
// blocks (flatten pass), git-changes, agent-mail, timing, and usage.
//
// Identity preservation (web/architecture.md §ViewModel Projection): when the
// underlying data is unchanged, TurnVM and block VM references from `previousVM`
// are reused so React.memo stays effective across recomputations.
// ============================================================================

import { agentMessageDirection, parseAgentMessageDetails } from "../core/agent-contract.ts";
import type { Entry, MessageEntry, ToolResultEntry } from "../core/document/contract.ts";
import { GIT_STAMP_CUSTOM_TYPE, type GitIdentity, parseGitStampEntry } from "../core/git-stamp.ts";
import { computeRecoverableTurn } from "../core/recovery.ts";
import { customMessageText, mailPayload } from "./agent-mail.ts";
import type { AssistantBlockVM, InlineGitStamp, TurnRecovery, TurnVM, ViewModel, ViewModelInput } from "./contract.ts";
import { computeTurnTransitions } from "./git-changes.ts";
import {
	computeForkPoint,
	leafPathKey,
	leafStreamingKey,
	leafTextKey,
	projectLeafPath,
	resolveViewLeaf,
} from "./identity.ts";
import { assistantSeals } from "./timing.ts";
import { resolveLabels } from "./tree.ts";
import {
	type BlockRef,
	buildAgentMailTurn,
	buildAssistantTurn,
	buildGitChangeTurn,
	buildSwitchTurn,
	buildSystemTurn,
	buildUserBashTurn,
	buildUserTurn,
	promptChangeSummary,
} from "./turns.ts";
import { createUsageTracker } from "./usage.ts";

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

	const { turns: prevTurns, blocks: prevBlocks } = indexPreviousVM(previousVM);
	// Context usage along the leaf path, one reading per turn: the tracker owns
	// the previous reading (and the model it was taken under).
	const usage = createUsageTracker(input.models);
	const asstSeals = assistantSeals(doc.entries);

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
		const reading = usageRef === null ? null : usage.reading(usageRef.entry);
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
				contextPercent: reading?.percent,
				contextDeltaPercent: reading?.delta,
			},
			pendingGitStamps,
			turnRecovery,
			input.expandedActions,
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
				// its structured details rather than by parsing the body. Direction picks
				// the surface: a parent's message is a user-like turn at its arrival
				// position; mail from a sub-agent (or a sibling, or a legacy entry with no
				// recipient to compare) stays chronological in the action list.
				const mail = entry.display ? parseAgentMessageDetails(entry.details) : undefined;
				if (mail !== undefined) {
					const body = mailPayload(customMessageText(entry));
					if (agentMessageDirection(mail) === "from_parent") {
						flushSwitchTurn();
						flushPending();
						turns.push(
							buildAgentMailTurn(entry, turns.length, prevTurns, {
								sender: mail.sender,
								mailKind: mail.kind,
								body,
								...(mail.outcome === undefined ? {} : { outcome: mail.outcome }),
							}),
						);
						break;
					}
					// Sub-agent mail joins the turn that received it: it is an action in
					// the list, never folded into the spawn card that created the child.
					if (pending.length > 0) {
						pending.push({ kind: "agent", entry });
						break;
					}
					flushSwitchTurn();
					turns.push(
						buildSystemTurn(entry, turns.length, "agent_message", undefined, prevTurns, entry, {
							agentSender: mail.sender,
							agentKind: mail.kind,
							agentBody: body,
							...(mail.outcome === undefined ? {} : { agentOutcome: mail.outcome }),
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

/** The previous ViewModel indexed for reuse: turns by `kind:key`, and assistant
 * blocks by `entryId:blockIndex`. */
function indexPreviousVM(previousVM: ViewModel | undefined): {
	turns: Map<string, TurnVM>;
	blocks: Map<string, AssistantBlockVM>;
} {
	const turns = new Map<string, TurnVM>();
	const blocks = new Map<string, AssistantBlockVM>();
	if (!previousVM) return { turns, blocks };
	for (const t of previousVM.turns) {
		turns.set(`${t.kind}:${t.entryId}`, t);
		if (t.kind === "assistant") {
			for (const b of t.blocks) blocks.set(`${b.entryId}:${b.blockIndex}`, b);
		}
	}
	return { turns, blocks };
}

function buildToolResultMap(entries: Record<string, Entry>): Map<string, ToolResultEntry> {
	const map = new Map<string, ToolResultEntry>();
	for (const entry of Object.values(entries)) {
		if (entry.kind === "tool_result") {
			map.set(entry.toolCallId, entry);
		}
	}
	return map;
}
