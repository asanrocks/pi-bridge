// ============================================================================
// turns — structure pass: accumulated refs become one turn VM.
//
// A turn is keyed by its first block and only ever grows until a non-assistant
// entry flushes it; consecutive assistant entries merge into one turn because
// text does not split it. Every builder ends with the same check: if the derived
// fields match the previous VM for that key, the previous object is returned, so
// an unchanged turn keeps its identity (and its React memo) across
// recomputations.
// ============================================================================

import { type AgentMessageKind, parseAgentMessageDetails } from "../core/agent-contract.ts";
import type {
	BashExecutionEntry,
	CustomMessageEntry,
	Entry,
	ImageContent,
	MessageEntry,
	ToolResultEntry,
} from "../core/document/contract.ts";
import { isEntrySealed } from "../core/document/index.ts";
import { type GitIdentity, type parseGitStampEntry, sameGitIdentity } from "../core/git-stamp.ts";
import { customMessageText, mailPayload } from "./agent-mail.ts";
import { buildBlockVM, reuseBlock } from "./blocks.ts";
import type {
	AgentMailTurn,
	AssistantBlockVM,
	AssistantTurn,
	GitChangeTurn,
	GitTransition,
	InlineGitStamp,
	SystemTurn,
	SystemTurnType,
	TurnRecovery,
	TurnVM,
	UserBashTurn,
	UserTurn,
} from "./contract.ts";
import { sameGitStamps, sameGitTransitions } from "./git-changes.ts";
import { parseProviderError } from "./provider-error.ts";
import { computeToolMs, diffMs, lowerBound } from "./timing.ts";

/** One accumulated unit of an assistant turn: a content block of one assistant
 * entry, or a whole inter-agent message. Mail is accumulated like a block so a
 * turn that receives it keeps one list: the assistant entries after the mail are
 * the same turn's continuation, not a new turn split at the boundary. */
export type BlockRef =
	| { readonly kind: "block"; readonly entry: MessageEntry; readonly blockIndex: number }
	| { readonly kind: "agent"; readonly entry: CustomMessageEntry };

/** A parent message as a turn of its own: chronological at the entry's path
 * position, with the same reuse discipline as every other turn builder. */
export function buildAgentMailTurn(
	entry: CustomMessageEntry,
	index: number,
	prevTurns: Map<string, TurnVM>,
	mail: {
		readonly sender: string;
		readonly mailKind: AgentMessageKind;
		readonly body: string;
		readonly outcome?: "completed" | "errored";
	},
): AgentMailTurn {
	const turn: AgentMailTurn = {
		kind: "agentMail",
		entryId: entry.id,
		index,
		timestamp: entry.timestamp,
		sender: mail.sender,
		mailKind: mail.mailKind,
		body: mail.body,
		...(mail.outcome === undefined ? {} : { outcome: mail.outcome }),
	};
	const prev = prevTurns.get(`agentMail:${entry.id}`);
	if (
		prev &&
		prev.kind === "agentMail" &&
		prev.index === turn.index &&
		prev.timestamp === turn.timestamp &&
		prev.sender === turn.sender &&
		prev.mailKind === turn.mailKind &&
		prev.body === turn.body &&
		prev.outcome === turn.outcome
	) {
		return prev;
	}
	return turn;
}

export function buildUserTurn(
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

/** Variant-pager info: every user message sharing this one's parent, oldest
 * first, and which of them is the entry being projected. */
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

/** Element-wise image comparison for VM reuse (data/mimeType are the only fields). */
function sameImages(a: ImageContent[], b: ImageContent[]): boolean {
	if (a.length !== b.length) return false;
	return a.every((img, i) => img.data === b[i].data && img.mimeType === b[i].mimeType);
}

function sameStringArray(a: string[] | undefined, b: string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((v, i) => v === b[i]);
}

export function buildAssistantTurn(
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
				body: mailPayload(customMessageText(ref.entry)),
				...(mail.outcome === undefined ? {} : { outcome: mail.outcome }),
			});
			continue;
		}
		const { entry, blockIndex } = ref;
		const isProvisional = !isEntrySealed(entry);
		const vm = buildBlockVM(entry.id, blockIndex, entry.content[blockIndex], isProvisional, toolResultMap);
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
		toolMs = computeToolMs(
			refs.filter((ref): ref is Extract<BlockRef, { kind: "block" }> => ref.kind === "block"),
			toolResultMap,
			turnStartedAt,
			endTs,
		);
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

export function buildGitChangeTurn(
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

export function buildUserBashTurn(entry: BashExecutionEntry, index: number): UserBashTurn {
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

export function buildSystemTurn(
	entry: Entry,
	index: number,
	type: SystemTurnType,
	summary: string | undefined,
	prevTurns: Map<string, TurnVM>,
	detail?: Entry,
	extra?: Pick<SystemTurn, "tokensBefore" | "usage" | "agentSender" | "agentKind" | "agentBody" | "agentOutcome">,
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
		prev.agentBody === turn.agentBody &&
		prev.agentOutcome === turn.agentOutcome &&
		prev.detail === turn.detail
	) {
		return prev;
	}
	return turn;
}

export function buildSwitchTurn(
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

/** The named prompt sections a system message changes: a string value sets or
 * replaces a section, `null` removes it. Returns a compact summary of the
 * changed names, or undefined when the payload carries no readable sections. */
export function promptChangeSummary(entry: MessageEntry): string | undefined {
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
