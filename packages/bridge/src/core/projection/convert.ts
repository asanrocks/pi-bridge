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
	Usage,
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
	const role = msg.role as "user" | "assistant" | "system";
	const msgRaw = msg as unknown as AnyRecord;
	const rawContent = msgRaw.content;
	const contentBlocks: Content[] =
		typeof rawContent === "string"
			? [{ type: "text", text: rawContent }]
			: ((rawContent as unknown[]) ?? []).map(toContent);
	const base = {
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		kind: "message" as const,
		role,
		content: contentBlocks,
	};

	if (role === "assistant") {
		const am = msg as unknown as AnyRecord;
		return {
			...base,
			api: am.api as string,
			provider: am.provider as string,
			model: am.model as string,
			responseModel: (am.responseModel as string | undefined) ?? null,
			responseId: (am.responseId as string | undefined) ?? null,
			usage: am.usage as JsonValue,
			stopReason: am.stopReason as string,
			errorMessage: (am.errorMessage as string | undefined) ?? null,
			durationMs: typeof am.durationMs === "number" ? am.durationMs : null,
		} as unknown as MessageEntryBody;
	}
	if (role === "system") {
		// The prompt diff: eager section names for the collapsed summary, the
		// section text lazily (see LAZY_FIELD_PATTERNS).
		const sections = (msgRaw.sections as JsonValue | undefined) ?? null;
		const { set, removed } = splitSectionNames(sections);
		return {
			...base,
			sectionNames: set,
			removedSectionNames: removed,
			sections,
		} as unknown as MessageEntryBody;
	}
	return base;
}

function toToolResultEntry(msg: unknown, entry: SessionMessageEntry): ToolResultEntryBody {
	const m = msg as AnyRecord;
	return {
		kind: "tool_result",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		toolCallId: m.toolCallId as string,
		toolName: m.toolName as string,
		content: ((m.content as unknown[]) ?? []).map(toContent),
		// Normalize absent details to {} (core/data-model.md §Lazy values: a wire `null`
		// means "not pulled").
		details: jsonValue(m.details) ?? {},
		isError: (m.isError as boolean) ?? false,
		durationMs: typeof m.durationMs === "number" ? m.durationMs : null,
	};
}

function toBashExecutionEntry(msg: unknown, entry: SessionMessageEntry): BashExecutionEntryBody {
	const m = msg as AnyRecord;
	return {
		kind: "bash_execution",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		command: (m.command as string) ?? "",
		output: (m.output as string) ?? "",
		exitCode: typeof m.exitCode === "number" ? m.exitCode : null,
		cancelled: (m.cancelled as boolean) ?? false,
		truncated: (m.truncated as boolean) ?? false,
		fullOutputPath: (m.fullOutputPath as string | undefined) ?? null,
		excludeFromContext: (m.excludeFromContext as boolean) ?? false,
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
		usage: (entry.usage as unknown as Usage) ?? null,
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
		typeof entry.content === "string"
			? [{ type: "text", text: entry.content }]
			: (entry.content as unknown[]).map(toContent);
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
	return { ...toEntry(entry), isSealed: true, ord } as PersistedEntry;
}

export function toEntry(entry: SessionEntry): EntryBody {
	if (entry.type === "message") {
		const msg = entry.message;
		if (msg.role === "toolResult") {
			return toToolResultEntry(msg, entry);
		}
		if ((msg as { role?: string }).role === "bashExecution") {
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
