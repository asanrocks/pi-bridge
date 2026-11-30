// ============================================================================
// Persisted-entry conversion: pi's SessionEntry → bridge entry body.
//
// The body has no lifecycle form. Only the projection attaches `isSealed` and
// `ord`, so a caller cannot convert its way into an authoritative entry.
// ============================================================================

import type {
	BranchSummaryEntry as PiBranchSummaryEntry,
	CompactionEntry as PiCompactionEntry,
	CustomEntry as PiCustomEntry,
	CustomMessageEntry as PiCustomMessageEntry,
	SessionInfoEntry as PiSessionInfoEntry,
	SessionEntry,
	SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import type {
	BashExecutionEntryBody,
	CompactionEntryBody,
	Content,
	EntryBody,
	JsonValue,
	MessageEntryBody,
	PersistedEntry,
	ToolResultEntryBody,
} from "../document/contract.ts";

export function jsonValue(v: unknown): JsonValue {
	try {
		return JSON.parse(JSON.stringify(v)) as JsonValue;
	} catch {
		return null;
	}
}

type AnyRecord = Record<string, unknown>;

export function toContent(block: unknown): Content {
	const b = block as AnyRecord;
	switch (b.type) {
		case "text":
			return {
				type: "text",
				text: b.text as string,
				textSignature: b.textSignature as string | undefined,
			};
		case "thinking":
			return {
				type: "thinking",
				// Normalize absent text (e.g. redacted blocks) to "" so wire `null`
				// has exactly one meaning: "not pulled" (core/data-model.md §Lazy values).
				thinking: (b.thinking as string | undefined) ?? "",
				thinkingSignature: b.thinkingSignature as string | undefined,
				redacted: b.redacted as boolean | undefined,
			};
		case "image":
			return {
				type: "image",
				data: b.data as string,
				mimeType: b.mimeType as string,
			};
		case "toolCall":
			return {
				type: "toolCall",
				id: b.id as string,
				name: b.name as string,
				// Store the partial arguments object directly — no serialization.
				// The wire contract: null = not pulled, object = partial or final.
				arguments: b.arguments as JsonValue,
				thoughtSignature: b.thoughtSignature as string | undefined,
			};
		default:
			// An unrecognized content block: a labeled placeholder, never the
			// object's string form.
			return { type: "text", text: `[unsupported ${b.type ?? "content"} block]` };
	}
}

/** Names of the prompt sections a diff sets vs removes (a string sets or
 * replaces, `null` removes). */
function splitSectionNames(sections: JsonValue | null): { set: string[]; removed: string[] } {
	const set: string[] = [];
	const removed: string[] = [];
	if (sections !== null && typeof sections === "object" && !Array.isArray(sections)) {
		for (const [name, value] of Object.entries(sections)) {
			if (value === null) removed.push(name);
			else set.push(name);
		}
	}
	return { set, removed };
}

function toMessageEntry(entry: SessionMessageEntry): MessageEntryBody {
	const msg = entry.message;
	const base = { id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp };
	if (msg.role === "assistant") {
		// pi's own message type: every field below is checked at construction, so a
		// value the wire refuses (a null `stopReason`, say) cannot be written here.
		return {
			...base,
			kind: "message",
			role: "assistant",
			content: msg.content.map(toContent),
			api: msg.api,
			provider: msg.provider,
			model: msg.model,
			responseModel: msg.responseModel ?? null,
			responseId: msg.responseId ?? null,
			usage: msg.usage,
			stopReason: msg.stopReason,
			errorMessage: msg.errorMessage ?? null,
			durationMs: msg.durationMs ?? null,
		};
	}
	if (msg.role === "system") {
		// The prompt diff: eager section names for the collapsed summary, the
		// section text lazily (see LAZY_FIELD_PATTERNS).
		const sections: JsonValue = msg.sections ?? null;
		const { set, removed } = splitSectionNames(sections);
		return {
			...base,
			kind: "message",
			role: "system",
			content: typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content.map(toContent),
			sectionNames: set,
			removedSectionNames: removed,
			sections,
		};
	}
	if (msg.role === "user") {
		return {
			...base,
			kind: "message",
			role: "user",
			content: typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content.map(toContent),
		};
	}
	// pi's remaining message roles (custom, branchSummary, compactionSummary,
	// bashExecution) never reach this function from a `message` session entry:
	// the first three persist as their own entry types and the last is dispatched
	// above. The branch keeps the entry addressable if an older file disagrees.
	return { ...base, kind: "message", role: "user", content: [] };
}

type ToolResultLifecycleMessage = Extract<SessionMessageEntry["message"], { role: "toolResult" }>;

function toToolResultEntry(msg: ToolResultLifecycleMessage, entry: SessionMessageEntry): ToolResultEntryBody {
	return {
		kind: "tool_result",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		toolCallId: msg.toolCallId,
		toolName: msg.toolName,
		content: msg.content.map(toContent),
		// Normalize absent details to {} (core/data-model.md §Lazy values: a wire `null`
		// means "not pulled").
		details: jsonValue(msg.details) ?? {},
		isError: msg.isError,
		durationMs: msg.durationMs ?? null,
	};
}

type BashExecutionLifecycleMessage = Extract<SessionMessageEntry["message"], { role: "bashExecution" }>;

/** pi's shell-run message is one of the custom roles coding-agent registers by
 * declaration merging, so the union has no discriminant to narrow on: the role
 * name is the only fact to compare. */
function isBashExecutionMessage(msg: SessionMessageEntry["message"]): msg is BashExecutionLifecycleMessage {
	return (msg as { role: string }).role === "bashExecution";
}

function toBashExecutionEntry(msg: BashExecutionLifecycleMessage, entry: SessionMessageEntry): BashExecutionEntryBody {
	return {
		kind: "bash_execution",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		command: msg.command,
		output: msg.output,
		exitCode: msg.exitCode ?? null,
		cancelled: msg.cancelled,
		truncated: msg.truncated,
		fullOutputPath: msg.fullOutputPath ?? null,
		excludeFromContext: msg.excludeFromContext ?? false,
	};
}

function toCompactionEntry(entry: PiCompactionEntry): CompactionEntryBody {
	return {
		kind: "compaction",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		summary: entry.summary,
		firstKeptEntryId: entry.firstKeptEntryId,
		tokensBefore: entry.tokensBefore,
		usage: entry.usage ?? null,
		details: jsonValue(entry.details),
		fromHook: entry.fromHook ?? false,
	};
}

function toBranchSummaryEntry(entry: PiBranchSummaryEntry): EntryBody {
	return {
		kind: "branch_summary",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		fromId: entry.fromId,
		summary: entry.summary,
		details: jsonValue(entry.details),
		fromHook: entry.fromHook ?? false,
	};
}

function toModelChangeEntry(entry: {
	id: string;
	parentId: string | null;
	timestamp: string;
	provider: string;
	modelId: string;
}): EntryBody {
	return {
		kind: "model_change",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		provider: entry.provider,
		modelId: entry.modelId,
	};
}

function toThinkingLevelChangeEntry(entry: {
	id: string;
	parentId: string | null;
	timestamp: string;
	thinkingLevel: string;
}): EntryBody {
	return {
		kind: "thinking_level_change",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		thinkingLevel: entry.thinkingLevel,
	};
}

function toLabelEntry(entry: {
	id: string;
	parentId: string | null;
	timestamp: string;
	targetId: string;
	label: string | undefined;
}): EntryBody {
	return {
		kind: "label",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		targetId: entry.targetId,
		label: entry.label,
	};
}

function toSessionInfoEntry(entry: PiSessionInfoEntry): EntryBody {
	return {
		kind: "session_info",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		name: entry.name,
	};
}

function toCustomEntry(entry: PiCustomEntry): EntryBody {
	return {
		kind: "custom",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		customType: entry.customType,
		data: jsonValue(entry.data),
	};
}

function toCustomMessageEntry(entry: PiCustomMessageEntry): EntryBody {
	const msgContent: Content[] =
		typeof entry.content === "string" ? [{ type: "text", text: entry.content }] : entry.content.map(toContent);
	return {
		kind: "custom_message",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		customType: entry.customType,
		content: msgContent,
		details: jsonValue(entry.details),
		display: entry.display,
	};
}

/** Project a persisted SessionEntry as an authoritative bridge Entry: sealed,
 * with its file position. The projection owns this call; a caller cannot pass
 * a body without a position. */
export function projectEntry(entry: SessionEntry, ord: number): PersistedEntry {
	return { ...toEntry(entry), isSealed: true, ord };
}

export function toEntry(entry: SessionEntry): EntryBody {
	if (entry.type === "message") {
		const msg = entry.message;
		if (msg.role === "toolResult") {
			return toToolResultEntry(msg, entry);
		}
		if (isBashExecutionMessage(msg)) {
			return toBashExecutionEntry(msg, entry);
		}
		return toMessageEntry(entry);
	}
	switch (entry.type) {
		case "compaction":
			return toCompactionEntry(entry);
		case "branch_summary":
			return toBranchSummaryEntry(entry);
		case "model_change":
			return toModelChangeEntry(entry);
		case "thinking_level_change":
			return toThinkingLevelChangeEntry(entry);
		case "label":
			return toLabelEntry(entry);
		case "session_info":
			return toSessionInfoEntry(entry);
		case "custom":
			return toCustomEntry(entry);
		case "custom_message":
			return toCustomMessageEntry(entry);
		case "context_edit":
		case "usage":
			return toInternalEntry(entry);
		default: {
			const e = entry as unknown as { id: string; parentId: string | null; timestamp: string; type: string };
			return {
				kind: "unknown" as const,
				id: e.id,
				parentId: e.parentId,
				timestamp: e.timestamp,
				sourceType: e.type,
				// Preserve the raw entry so the unrecognized fallback can show its
				// fields instead of only its type name.
				data: entry as unknown as JsonValue,
			};
		}
	}
}

function toInternalEntry(entry: { id: string; parentId: string | null; timestamp: string; type: string }): EntryBody {
	return {
		kind: "internal",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		sourceType: entry.type,
	};
}
