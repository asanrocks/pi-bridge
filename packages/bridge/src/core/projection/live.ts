// ============================================================================
// Live entry reconciliation: pi lifecycle events → ordered entry Patch ops.
//
// An event opens or streams the form of the item in flight. It never writes a
// sealed entry, and it never decides persistence: refresh installs the
// authoritative suffix and settle removes forms that never persisted.
// ============================================================================

import { computeObjectDiff, getAtPath } from "../document.ts";
import { entryPath } from "../document-path.ts";
import type { Document, JsonValue, LiveEntry, Patch, PatchOp } from "../types.ts";
import type { SessionLifecycleEvent } from "./contract.ts";
import { jsonValue, toContent } from "./convert.ts";

type AnyRecord = Record<string, unknown>;

// ============================================================================
// applyEvent — consume the session lifecycle, produce Patch
// ============================================================================

/**
 * A lifecycle event for an item pi persists carries the id it will be stored
 * as — the identity pi reserved before the item became observable. A content
 * event without that id violates the identity contract: it is dropped rather
 * than addressed under an invented identity, because a fabricated id cannot
 * be sealed (the persisted entry arrives under its own, different id) and the
 * fabricated entry would never settle away. The one exception is a nested
 * tool call (`parentToolCallId`), which legitimately owns no entry: its
 * outcome is recorded on the result of the call that issued it.
 */
export function applyEvent(doc: Document, event: SessionLifecycleEvent): Patch | null {
	const ops: PatchOp[] = [];

	switch (event.type) {
		case "message_start": {
			const msg = event.message;
			if (event.entryId === undefined) break;
			const id = event.entryId;
			if (msg.role === "user") {
				ops.push({
					op: "add",
					path: entryPath(id),
					value: userMessageSkeleton(id, doc.status.leafId, msg as unknown as AnyRecord) as unknown as JsonValue,
				});
			} else if (msg.role === "assistant") {
				ops.push({
					op: "add",
					path: entryPath(id),
					value: assistantMessageSkeleton(
						id,
						doc.status.leafId,
						msg as unknown as AnyRecord,
					) as unknown as JsonValue,
				});
				ops.push({ op: "replace", path: "/status/leafId", value: id });
			}
			break;
		}

		case "message_update": {
			if (event.entryId === undefined) break;
			const ame = event.assistantMessageEvent;
			const entryId = event.entryId;
			const prefix = entryPath(entryId);

			switch (ame.type) {
				case "text_start":
					ops.push({
						op: "add",
						path: `${prefix}/content/${ame.contentIndex}`,
						value: { type: "text", text: "" } as JsonValue,
					});
					break;
				case "text_delta":
					ops.push({
						op: "append",
						path: `${prefix}/content/${ame.contentIndex}/text`,
						value: ame.delta,
					});
					break;
				case "text_end":
					ops.push({
						op: "replace",
						path: `${prefix}/content/${ame.contentIndex}/text`,
						value: ame.content,
					});
					break;
				case "thinking_start":
					ops.push({
						op: "add",
						path: `${prefix}/content/${ame.contentIndex}`,
						value: { type: "thinking", thinking: null } as JsonValue,
					});
					break;
				case "thinking_delta":
					ops.push({
						op: "append",
						path: `${prefix}/content/${ame.contentIndex}/thinking`,
						value: ame.delta,
					});
					break;
				case "thinking_end":
					ops.push({
						op: "replace",
						path: `${prefix}/content/${ame.contentIndex}/thinking`,
						value: ame.content,
					});
					break;
				case "toolcall_start": {
					// The partial message carries the tool call with name, id, and
					// arguments populated immediately from the LLM stream start event.
					// Pi's LLM adapters reconstruct the partial arguments object from
					// streaming JSON fragments — we store it directly as JsonValue.
					// The wire contract: null = not pulled, object = partial or final.
					const partial = ame.partial as unknown as
						| { content: Array<{ type: string; id: string; name: string; arguments: Record<string, unknown> }> }
						| undefined;
					const block = partial?.content[ame.contentIndex];
					const name = block?.type === "toolCall" ? block.name : "";
					const id = block?.type === "toolCall" ? block.id : "";
					const args = block?.type === "toolCall" ? (block.arguments as JsonValue) : null;
					ops.push({
						op: "add",
						path: `${prefix}/content/${ame.contentIndex}`,
						value: { type: "toolCall", id, name, arguments: args } as JsonValue,
					});
					break;
				}
				case "toolcall_delta": {
					// Diff the current arguments object against the new partial
					// from pi's parseStreamingJson. Emit granular json-patch ops
					// (add/replace/append on sub-paths) so the client mirror
					// always holds a valid partial object — no serialization.
					const partial = ame.partial as unknown as
						| { content: Array<{ type: string; arguments: Record<string, unknown> }> }
						| undefined;
					const block = partial?.content[ame.contentIndex];
					if (block?.type === "toolCall") {
						const argsPath = `${prefix}/content/${ame.contentIndex}/arguments`;
						const currentArgs = getAtPath(doc, argsPath) as Record<string, unknown> | undefined;
						ops.push(
							...computeObjectDiff(currentArgs ?? {}, block.arguments as Record<string, unknown>, argsPath),
						);
					}
					break;
				}
				case "toolcall_end": {
					const tc = ame.toolCall as unknown as {
						id: string;
						name: string;
						arguments: Record<string, unknown>;
						thoughtSignature?: string;
					};
					ops.push({
						op: "replace",
						path: `${prefix}/content/${ame.contentIndex}`,
						value: toolCallBlockToJson(tc),
					});
					break;
				}
				case "done":
				case "error":
					break;
			}
			break;
		}

		case "message_end": {
			const msg = event.message;
			if (msg.role === "assistant") {
				if (event.entryId === undefined) break;
				const am = msg as unknown as AnyRecord;
				const prefix = entryPath(event.entryId);
				ops.push({ op: "replace", path: `${prefix}/api`, value: am.api as string });
				ops.push({ op: "replace", path: `${prefix}/provider`, value: am.provider as string });
				ops.push({ op: "replace", path: `${prefix}/model`, value: am.model as string });
				if (am.responseModel)
					ops.push({ op: "replace", path: `${prefix}/responseModel`, value: am.responseModel as string });
				if (am.responseId)
					ops.push({ op: "replace", path: `${prefix}/responseId`, value: am.responseId as string });
				ops.push({ op: "replace", path: `${prefix}/stopReason`, value: am.stopReason as string });
				if (am.errorMessage)
					ops.push({ op: "replace", path: `${prefix}/errorMessage`, value: am.errorMessage as string });
				if (am.usage) ops.push({ op: "replace", path: `${prefix}/usage`, value: am.usage as JsonValue });
				if (typeof am.durationMs === "number")
					ops.push({ op: "replace", path: `${prefix}/durationMs`, value: am.durationMs });
				ops.push({ op: "replace", path: "/status/leafId", value: event.entryId });
			} else if (event.entryId !== undefined && doc.entries[event.entryId]) {
				// A user/system/tool-result message advances the leaf to its own
				// entry. The id names it, so no lookup by role is needed.
				ops.push({ op: "replace", path: "/status/leafId", value: event.entryId });
			}
			break;
		}

		case "tool_execution_start": {
			// A nested call (made through ctx.executeTool) owns no entry — its
			// outcome is recorded on the result of the call that issued it.
			if (event.parentToolCallId !== undefined) break;
			if (event.entryId === undefined) break;
			const id = event.entryId;
			ops.push({
				op: "add",
				path: entryPath(id),
				value: toolResultSkeleton(id, doc.status.leafId, event.toolCallId, event.toolName) as unknown as JsonValue,
			});
			break;
		}

		case "tool_execution_update": {
			if (event.parentToolCallId !== undefined) break;
			if (event.entryId === undefined) break;
			const id = event.entryId;
			const prefix = entryPath(id);
			if (event.partialResult?.content !== undefined) {
				// The bounded encoding first: a progressively growing single-text
				// body appends only its suffix, so the wire cost of a streamed tool
				// result is linear in the body, not quadratic in the update count
				// (a full-content replace per update re-sends everything so far).
				const streamed = streamedToolContentOp(doc, id, event.partialResult.content);
				if (streamed !== null) {
					ops.push(streamed);
				} else {
					ops.push({ op: "replace", path: `${prefix}/content`, value: jsonValue(event.partialResult.content) });
				}
			}
			if (event.partialResult?.details !== undefined) {
				ops.push({ op: "replace", path: `${prefix}/details`, value: jsonValue(event.partialResult.details) });
			}
			break;
		}

		case "tool_execution_end": {
			if (event.parentToolCallId !== undefined) break;
			if (event.entryId === undefined) break;
			const id = event.entryId;
			const prefix = entryPath(id);
			if (event.result?.content !== undefined) {
				const content = Array.isArray(event.result.content)
					? (event.result.content as unknown[]).map(toContent)
					: jsonValue(event.result.content);
				ops.push({ op: "replace", path: `${prefix}/content`, value: content as JsonValue });
			}
			if (event.result?.details !== undefined) {
				ops.push({ op: "replace", path: `${prefix}/details`, value: jsonValue(event.result.details) });
			}
			ops.push({ op: "replace", path: `${prefix}/isError`, value: event.isError });
			if (typeof event.durationMs === "number")
				ops.push({ op: "replace", path: `${prefix}/durationMs`, value: event.durationMs });
			break;
		}

		case "entry_appended":
			// An invalidation hint, not content: the entry is installed from pi's
			// entry list by the following refresh, in file order. Applying the
			// payload here would publish a child before the parent it names.
			break;

		// Events with no entry effect. Runtime status (streaming, compaction,
		// thinking level, pending steer, session name) belongs to the Manager.
		case "turn_end":
		case "agent_end":
		case "turn_start":
		case "auto_retry_start":
		case "auto_retry_end":
			break;
	}

	return ops.length > 0 ? { ops } : null;
}

// ============================================================================
// Skeleton factories (for applyEvent)
// ============================================================================

function assistantMessageSkeleton(id: string, parentId: string | null, msg: AnyRecord): LiveEntry {
	return {
		kind: "message",
		id,
		parentId,
		timestamp: "",
		isSealed: false,
		role: "assistant",
		content: [],
		api: msg.api,
		provider: msg.provider,
		model: msg.model,
		responseModel: msg.responseModel ?? null,
		responseId: null,
		usage: null,
		stopReason: null,
		errorMessage: null,
		durationMs: null,
	} as unknown as LiveEntry;
}

function userMessageSkeleton(id: string, parentId: string | null, msg: AnyRecord): LiveEntry {
	return {
		kind: "message",
		id,
		parentId,
		timestamp: "",
		isSealed: false,
		role: "user",
		content:
			typeof msg.content === "string"
				? [{ type: "text", text: msg.content }]
				: (msg.content as unknown[]).map(toContent),
	} as unknown as LiveEntry;
}

function streamedToolContentOp(doc: Document, id: string, content: unknown): PatchOp | null {
	const entry = doc.entries[id];
	if (entry === undefined || entry.kind !== "tool_result") return null;
	const blocks = entry.content;
	// The live form starts with a null content (the skeleton) and falls back
	// to the wholesale replace until the first update installs a single text
	// block.
	if (blocks === null || blocks.length !== 1 || blocks[0]?.type !== "text") return null;
	const existing = blocks[0].text;
	if (!Array.isArray(content) || content.length !== 1) return null;
	const block = content[0] as { type?: string; text?: unknown };
	if (block.type !== "text" || typeof block.text !== "string") return null;
	const next = block.text;
	if (existing === "" ? next !== "" : !next.startsWith(existing)) return null;
	return {
		op: "append",
		path: entryPath(id, "content", 0, "text"),
		value: next.slice(existing.length),
		lazy: true,
	};
}

function toolResultSkeleton(id: string, parentId: string | null, toolCallId: string, toolName: string): LiveEntry {
	return {
		kind: "tool_result",
		id,
		parentId,
		timestamp: "",
		isSealed: false,
		toolCallId,
		toolName,
		content: null,
		details: null,
		isError: false,
		durationMs: null,
	} as unknown as LiveEntry;
}

function toolCallBlockToJson(tc: {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	thoughtSignature?: string;
}): JsonValue {
	return {
		type: "toolCall",
		id: tc.id,
		name: tc.name,
		// The final arguments object — already a Record from pi's parser.
		// Store it directly as JsonValue, no serialization.
		arguments: tc.arguments as unknown as JsonValue,
		thoughtSignature: tc.thoughtSignature ?? null,
	} as unknown as JsonValue;
}
