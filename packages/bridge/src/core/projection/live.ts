// ============================================================================
// Live entry reconciliation: pi lifecycle events → ordered entry Patch ops.
//
// An event opens or streams the form of the item in flight. It never writes a
// sealed entry, and it never decides persistence: refresh installs the
// authoritative suffix and settle removes forms that never persisted.
// ============================================================================

import type { Document, JsonValue, LiveEntry, Patch, PatchOp } from "../document/contract.ts";
import { computeObjectDiff, entryAddOp, entryPath, getAtPath, statusOp } from "../document/index.ts";
import type { SessionLifecycleEvent } from "./contract.ts";
import { jsonValue, toContent } from "./convert.ts";

// pi's own payload types, derived from the lifecycle contract the component
// already names: the projection consumes them field by field instead of
// re-typing them as bags and casting back. The derivation keeps pi-ai out of
// this component's outside world (see scripts/bridge-manifest.mjs).
type LifecycleMessage = Extract<SessionLifecycleEvent, { type: "message_start" }>["message"];
type AssistantLifecycleMessage = Extract<LifecycleMessage, { role: "assistant" }>;
type UserLifecycleMessage = Extract<LifecycleMessage, { role: "user" }>;
type LifecycleToolCall = Extract<AssistantLifecycleMessage["content"][number], { type: "toolCall" }>;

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
				ops.push(entryAddOp(userMessageSkeleton(id, doc.status.leafId, msg)));
			} else if (msg.role === "assistant") {
				ops.push(entryAddOp(assistantMessageSkeleton(id, doc.status.leafId, msg)));
				ops.push(statusOp("leafId", id));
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
						value: { type: "text", text: "" },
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
						value: { type: "thinking", thinking: null },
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
					const block = ame.partial.content[ame.contentIndex];
					const name = block?.type === "toolCall" ? block.name : "";
					const id = block?.type === "toolCall" ? block.id : "";
					const args = block?.type === "toolCall" ? (block.arguments as JsonValue) : null;
					ops.push({
						op: "add",
						path: `${prefix}/content/${ame.contentIndex}`,
						value: { type: "toolCall", id, name, arguments: args },
					});
					break;
				}
				case "toolcall_delta": {
					// Diff the current arguments object against the new partial
					// from pi's parseStreamingJson. Emit granular json-patch ops
					// (add/replace/append on sub-paths) so the client mirror
					// always holds a valid partial object — no serialization.
					const block = ame.partial.content[ame.contentIndex];
					if (block?.type === "toolCall") {
						const argsPath = `${prefix}/content/${ame.contentIndex}/arguments`;
						const currentArgs = getAtPath(doc, argsPath) as Record<string, unknown> | undefined;
						ops.push(...computeObjectDiff(currentArgs ?? {}, block.arguments, argsPath));
					}
					break;
				}
				case "toolcall_end":
					ops.push({
						op: "replace",
						path: `${prefix}/content/${ame.contentIndex}`,
						value: toolCallBlock(ame.toolCall),
					});
					break;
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
				const prefix = entryPath(event.entryId);
				ops.push({ op: "replace", path: `${prefix}/api`, value: msg.api });
				ops.push({ op: "replace", path: `${prefix}/provider`, value: msg.provider });
				ops.push({ op: "replace", path: `${prefix}/model`, value: msg.model });
				if (msg.responseModel !== undefined)
					ops.push({ op: "replace", path: `${prefix}/responseModel`, value: msg.responseModel });
				if (msg.responseId !== undefined)
					ops.push({ op: "replace", path: `${prefix}/responseId`, value: msg.responseId });
				ops.push({ op: "replace", path: `${prefix}/stopReason`, value: msg.stopReason });
				if (msg.errorMessage !== undefined)
					ops.push({ op: "replace", path: `${prefix}/errorMessage`, value: msg.errorMessage });
				ops.push({ op: "replace", path: `${prefix}/usage`, value: jsonValue(msg.usage) });
				if (msg.durationMs !== undefined)
					ops.push({ op: "replace", path: `${prefix}/durationMs`, value: msg.durationMs });
				ops.push(statusOp("leafId", event.entryId));
			} else if (event.entryId !== undefined && doc.entries[event.entryId]) {
				// A user/system/tool-result message advances the leaf to its own
				// entry. The id names it, so no lookup by role is needed.
				ops.push(statusOp("leafId", event.entryId));
			}
			break;
		}

		case "tool_execution_start": {
			// A nested call (made through ctx.executeTool) owns no entry — its
			// outcome is recorded on the result of the call that issued it.
			if (event.parentToolCallId !== undefined) break;
			if (event.entryId === undefined) break;
			const id = event.entryId;
			ops.push(entryAddOp(toolResultSkeleton(id, doc.status.leafId, event.toolCallId, event.toolName)));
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

function assistantMessageSkeleton(id: string, parentId: string | null, msg: AssistantLifecycleMessage): LiveEntry {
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
		responseId: msg.responseId ?? null,
		usage: null,
		// No stop reason yet, and the field is optional: a live form omits what it
		// cannot state instead of writing null, which the wire refuses.
		errorMessage: null,
		durationMs: null,
	};
}

function userMessageSkeleton(id: string, parentId: string | null, msg: UserLifecycleMessage): LiveEntry {
	return {
		kind: "message",
		id,
		parentId,
		timestamp: "",
		isSealed: false,
		role: "user",
		content: typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content.map(toContent),
	};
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
	};
}

function toolCallBlock(tc: LifecycleToolCall): JsonValue {
	return {
		type: "toolCall",
		id: tc.id,
		name: tc.name,
		// The final arguments object — already a record from pi's parser, stored
		// without serialization. pi spells JSON arrays readonly where the bridge's
		// `JsonValue` mutates; that spelling is the only difference.
		arguments: tc.arguments as JsonValue,
		// Omitted, not nulled: only some providers report a thought signature, and
		// the field is optional on the wire.
		...(tc.thoughtSignature === undefined ? {} : { thoughtSignature: tc.thoughtSignature }),
	};
}
