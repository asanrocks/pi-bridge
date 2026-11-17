// ============================================================================
// Generic Document tools: status derivation, immutable Patch application, lazy
// projection/filtering, and the JSON object diff.
//
// Entry lifecycle (persisted conversion, live events, sealing, settle) belongs
// to core/projection; this module only moves Documents around.
// Browser-safe: no Node, no fs, no DOM.
// ============================================================================

import { entryIdOf, isContentBlockPath, isLazyFieldPath, isSubscribedPath, splitPath } from "./document-path.ts";
import {
	type CompactionEntryBody,
	type ContextUsage,
	type Document,
	type Entry,
	isEntrySealed,
	type JsonValue,
	type ModelRef,
	type PatchOp,
	type Stats,
	type Status,
	type Usage,
} from "./types.ts";

type AnyRecord = Record<string, unknown>;

// ============================================================================
// Status derivation
// ============================================================================

export function deriveStatus(
	entries: Record<string, Entry>,
	overrides?: {
		leafId?: string | null;
		name?: string;
		model?: ModelRef;
		thinkingLevel?: string;
		isStreaming?: boolean;
		isCompacting?: boolean;
		contextUsage?: ContextUsage | null;
	},
): Status {
	const leafId = overrides?.leafId ?? deriveLeafId(entries);
	return {
		leafId,
		name: overrides?.name ?? deriveName(entries),
		model: overrides?.model ?? deriveModel(entries),
		thinkingLevel: overrides?.thinkingLevel ?? deriveThinkingLevel(entries),
		isStreaming: overrides?.isStreaming ?? false,
		isCompacting: overrides?.isCompacting ?? false,
		stats: deriveStats(entries, leafId),
		/* contextUsage is set externally by the Manager — never derived from entries */
		contextUsage: overrides?.contextUsage ?? null,
		/* pendingSteer is event-driven (queue_update) — never derived from entries */
		pendingSteer: [],
		/* inFlightTools is host-owned in-flight timing — never derived from entries */
		inFlightTools: {},
		/* recoverableTurn is host-derived at idle boundaries (ADR 16) — never
		 * derived from entries here */
		recoverableTurn: null,
	};
}

/** The sealed entry with the highest file position that `matches` accepts.
 *
 * `ord` is the only order authority over an entry map: JavaScript enumerates
 * integer-like keys (an all-digit entry id, ~2% of 8-hex ids) before every
 * string key, so a map's key order is neither insertion nor file order.
 * "The latest entry" must be selected by `ord`, never by key position. */
function latestByOrd(entries: Record<string, Entry>, matches: (entry: Entry) => boolean): Entry | null {
	let latest: Entry | null = null;
	for (const entry of Object.values(entries)) {
		if (!isEntrySealed(entry) || entry.ord === undefined) continue;
		if (!matches(entry)) continue;
		if (latest === null || entry.ord > (latest.ord as number)) latest = entry;
	}
	return latest;
}

function deriveLeafId(entries: Record<string, Entry>): string | null {
	return latestByOrd(entries, () => true)?.id ?? null;
}

function deriveModel(entries: Record<string, Entry>): ModelRef {
	const latest = latestByOrd(entries, (e) => e.kind === "model_change");
	if (latest !== null && latest.kind === "model_change") {
		return { provider: latest.provider, modelId: latest.modelId };
	}
	return { provider: "", modelId: "" };
}

function deriveThinkingLevel(entries: Record<string, Entry>): string {
	const latest = latestByOrd(entries, (e) => e.kind === "thinking_level_change");
	if (latest !== null && latest.kind === "thinking_level_change") {
		return latest.thinkingLevel;
	}
	return "off";
}

function deriveName(entries: Record<string, Entry>): string {
	const latest = latestByOrd(entries, (e) => e.kind === "session_info" && e.name !== undefined);
	if (latest !== null && latest.kind === "session_info") {
		return latest.name ?? "";
	}
	return "";
}

/** The session name implied by a complete entry map: the latest sealed
 * `session_info` by file position (an empty name clears). Exported for the
 * entry projection, which installs authoritative entries and must publish a
 * name the live session never announced — a reopened session's title. */
export function deriveSessionName(entries: Record<string, Entry>): string {
	return deriveName(entries);
}

/** Aggregate usage/cost/message counts for one complete entry map and leaf. */
export function deriveStatsForEntries(entries: Record<string, Entry>, leafId: string | null): Stats {
	return deriveStats(entries, leafId);
}

function deriveStats(entries: Record<string, Entry>, leafId: string | null): Stats {
	// Walk the branch path from leafId → root via parentId
	const path: Entry[] = [];
	let cursor = leafId;
	while (cursor && entries[cursor]) {
		path.push(entries[cursor]);
		cursor = entries[cursor].parentId;
	}
	path.reverse(); // root → leaf

	// Walk along the path, accumulating usage. When a compaction entry is
	// encountered, skip entries before its firstKeptEntryId — they were
	// compacted away and no longer contribute to the current context.
	// This mirrors buildContextEntries() in pi's session-manager.ts.
	let compaction: CompactionEntryBody | undefined;
	for (let i = path.length - 1; i >= 0; i--) {
		if (path[i].kind === "compaction") {
			compaction = path[i] as unknown as CompactionEntryBody;
			break;
		}
	}

	const contextEntryIds = new Set<string>();
	if (compaction) {
		const compactionIdx = (path as unknown[]).indexOf(compaction);
		contextEntryIds.add(compaction.id);
		let foundFirstKept = false;
		for (let i = 0; i < compactionIdx; i++) {
			if (path[i].id === compaction.firstKeptEntryId) {
				foundFirstKept = true;
			}
			if (foundFirstKept) {
				contextEntryIds.add(path[i].id);
			}
		}
		for (let i = compactionIdx + 1; i < path.length; i++) {
			contextEntryIds.add(path[i].id);
		}
	} else {
		for (const e of path) {
			contextEntryIds.add(e.id);
		}
	}

	// Usage is per-request: each assistant's usage.input is the *total*
	// prompt for that request, not a delta. Summing across messages would
	// double-count. Only the last assistant's usage reflects the current
	// input context. output and cost.total are genuinely additive.
	let lastUsage: Usage | undefined;
	let output = 0;
	let costTotal = 0;
	let msgs = 0;

	for (const e of path) {
		if (!contextEntryIds.has(e.id)) continue;
		if (e.kind === "message" && e.usage) {
			lastUsage = e.usage;
			output += e.usage.output;
			costTotal += e.usage.cost.total;
			msgs++;
		}
	}

	let input = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let total = 0;

	if (lastUsage) {
		input = lastUsage.input;
		cacheRead = lastUsage.cacheRead;
		cacheWrite = lastUsage.cacheWrite;
		total = lastUsage.totalTokens;
	}

	const tokens: { input: number; output: number; total: number; cacheRead?: number; cacheWrite?: number } = {
		input,
		output,
		total,
	};
	if (cacheRead !== 0) tokens.cacheRead = cacheRead;
	if (cacheWrite !== 0) tokens.cacheWrite = cacheWrite;

	return {
		tokens,
		cost: { total: costTotal },
		messages: msgs,
	};
}

// ============================================================================
// applyPatch — produce a new Document by applying a Patch with structural sharing
// ============================================================================

// ============================================================================
// Invariant guard — enabled by tests via harness; zero-cost when off.
// The O(1) root-flip check in applyPatch/setAtPath is always on: it is the
// property the web projection's React selectors depend on (web/architecture.md).
// The O(n) sibling-sharing checks in cloneSet/cloneRemove are gated behind this
// flag.
// ============================================================================

let _invariantChecks = false;

/** Enable O(n) structural-sharing invariant checks. Called by test harness. */
export function __enableInvariantChecks(): void {
	_invariantChecks = true;
}

// ============================================================================
// applyPatch — produce a new Document by applying a Patch with structural sharing
// ============================================================================

/**
 * Apply a Patch (ordered list of PatchOps) to a Document.
 * Returns a new Document root with structural sharing: only the touched
 * path and its ancestors are shallow-copied; everything else keeps its
 * object reference.
 *
 * A thrown op leaves the caller's root at the pre-Patch value — no
 * half-applied Patch.
 */
export function applyPatch(root: Document, ops: PatchOp[]): Document {
	const input = root;
	for (const op of ops) {
		root = applyOp(root, op);
	}
	// Invariant (ADR 08 §4): non-empty ops must produce a new root reference.
	// This is the property React selectors depend on for change detection.
	// Always on — O(1) reference compare, zero overhead.
	if (ops.length > 0 && root === input) {
		throw new Error("invariant violation: applyPatch with non-empty ops must return a new root");
	}
	return root;
}

function applyOp(root: Document, op: PatchOp): Document {
	switch (op.op) {
		case "add":
		case "replace":
			return setAtPath(root, op.path, op.value);
		case "remove":
			return removeAtPath(root, op.path);
		case "move":
			return moveAtPath(root, op.from, op.path);
		case "append":
			return appendAtPath(root, op.path, op.value);
		default:
			throw new Error(`Unknown patch op: ${(op as PatchOp).op}`);
	}
}

export function getAtPath(obj: unknown, path: string): unknown {
	const keys = splitPath(path);
	let cur = obj;
	for (const key of keys) {
		if (cur === null || cur === undefined) return undefined;
		cur = (cur as AnyRecord)[key];
	}
	return cur;
}

/**
 * Return a new root with `value` set at `path`, structurally sharing
 * everything not on the path.
 */
export function setAtPath(root: Document, path: string, value: unknown): Document {
	const keys = splitPath(path);
	if (keys.length === 0) return value as Document;
	const result = cloneSet(root, keys, value) as Document;
	// Invariant (ADR 08 §4): a path-based set must produce a new root.
	if (result === root) {
		throw new Error("invariant violation: setAtPath must return a new root");
	}
	return result;
}

/** shallow-clone every object along `keys`, set `value` at the leaf. */
function cloneSet(obj: unknown, keys: string[], value: unknown): unknown {
	const [head, ...tail] = keys;
	if (Array.isArray(obj)) {
		const idx = Number(head);
		const clone = [...obj];
		clone[idx] = tail.length === 0 ? value : cloneSet(clone[idx], tail, value);
		return clone;
	}
	if (obj && typeof obj === "object") {
		const rec = obj as AnyRecord;
		const clone = { ...rec };
		clone[head] = tail.length === 0 ? value : cloneSet(rec[head] ?? autoCreate(tail), tail, value);
		// Invariant (ADR 08 §5): sibling keys share references with original.
		// O(n) check — gated behind test-only flag.
		if (_invariantChecks) {
			for (const key of Object.keys(rec)) {
				if (key !== head && clone[key] !== rec[key]) {
					throw new Error("invariant violation: cloneSet must structurally share sibling object keys");
				}
			}
		}
		return clone;
	}
	// obj is null/undefined/primitive — auto-create path
	if (tail.length === 0) return { [head]: value };
	return { [head]: cloneSet(autoCreate(tail), tail, value) };
}

/** Guess whether the next key wants an array or object (used when path doesn't exist). */
function autoCreate(keys: string[]): unknown {
	if (keys.length === 0) return {};
	return /^\d+$/.test(keys[0]) ? [] : {};
}

/** Return a new root with the key at `path` removed. */
function removeAtPath(root: Document, path: string): Document {
	const keys = splitPath(path);
	if (keys.length === 0) return root;
	return cloneRemove(root, keys) as Document;
}

function cloneRemove(obj: unknown, keys: string[]): unknown {
	if (keys.length === 1) {
		const last = keys[0];
		if (Array.isArray(obj)) {
			const clone = [...obj];
			clone.splice(Number(last), 1);
			return clone;
		}
		if (obj && typeof obj === "object") {
			const rec = obj as AnyRecord;
			const { [last]: _, ...rest } = rec;
			// Invariant (ADR 08 §5): sibling keys share references.
			// O(n) check — gated behind test-only flag.
			if (_invariantChecks) {
				for (const key of Object.keys(rest)) {
					if (rest[key] !== rec[key]) {
						throw new Error("invariant violation: cloneRemove must structurally share sibling object keys");
					}
				}
			}
			return rest;
		}
		return obj;
	}
	const [head, ...tail] = keys;
	if (Array.isArray(obj)) {
		const idx = Number(head);
		const clone = [...obj];
		clone[idx] = cloneRemove(clone[idx], tail);
		return clone;
	}
	if (obj && typeof obj === "object") {
		const rec = obj as AnyRecord;
		if (!(head in rec)) return obj;
		const clone = { ...rec };
		clone[head] = cloneRemove(rec[head], tail);
		// Invariant (ADR 08 §5): sibling keys share references.
		// O(n) check — gated behind test-only flag.
		if (_invariantChecks) {
			for (const key of Object.keys(rec)) {
				if (key !== head && clone[key] !== rec[key]) {
					throw new Error("invariant violation: cloneRemove must structurally share sibling object keys");
				}
			}
		}
		return clone;
	}
	return obj;
}

function moveAtPath(root: Document, from: string, to: string): Document {
	const value = getAtPath(root, from);
	const afterRemove = removeAtPath(root, from);
	return setAtPath(afterRemove, to, value);
}

function appendAtPath(root: Document, path: string, value: string): Document {
	const existing = getAtPath(root, path);
	if (typeof existing === "string") {
		return setAtPath(root, path, existing + value);
	}
	return setAtPath(root, path, value);
}

// ============================================================================
// snapshotForWire — strip lazy fields for the wire (Init message)
// ============================================================================

export function snapshotForWire(doc: Document): Document {
	const entries: Record<string, Entry> = {};
	for (const [id, entry] of Object.entries(doc.entries)) {
		entries[id] = stripLazyFields(entry);
	}
	return { status: doc.status, entries };
}

export function stripLazyFields(entry: Entry): Entry {
	const clone = { ...entry } as AnyRecord;
	if (clone.kind === "message" && clone.sections != null) {
		// System-prompt diff text is lazy — pulled on card expansion.
		clone.sections = null;
	}
	if ("content" in clone) {
		const content = clone.content;
		if (clone.kind === "tool_result") {
			// Tool result content is lazy — null the entire array
			clone.content = null;
		} else if (Array.isArray(content)) {
			clone.content = content.map((block: AnyRecord) => {
				const b = { ...block };
				if (b.type === "thinking" && "thinking" in b) b.thinking = null;
				if (b.type === "toolCall" && "arguments" in b) b.arguments = null;
				return b;
			});
		}
	}
	if ("details" in clone && clone.kind === "tool_result") {
		clone.details = null;
	}
	return clone as unknown as Entry;
}

// ============================================================================
// filterPatchForSocket — drop ops on lazy paths the socket hasn't subscribed
// to, and sanitize lazy content embedded in parent-path op values (core/sync.md).
// ============================================================================

export function filterPatchForSocket(ops: PatchOp[], subscriptions: Set<string>): PatchOp[] {
	const result: PatchOp[] = [];
	for (const op of ops) {
		const path = op.op === "move" ? op.from : op.path;
		// A lazy-marked append (a streamed tool body) is withheld exactly like
		// the full-field replace it encodes: delivered only to a client whose
		// subscription covers the op's path or an ancestor of it.
		if (op.op === "append" && op.lazy === true) {
			if (isSubscribedPath(path, subscriptions)) result.push(op);
			continue;
		}
		if (isLazyFieldPath(path)) {
			if (isSubscribedPath(path, subscriptions)) result.push(op);
			continue;
		}
		// Non-lazy path: the op itself passes, but its value may embed lazy
		// content (entry-root add from a refresh, block-level
		// replace from toolcall_end). Strip unsubscribed lazy subfields.
		if ((op.op === "add" || op.op === "replace") && op.value !== null && typeof op.value === "object") {
			const sanitized = sanitizeOpValue(op.path, op.value as AnyRecord, subscriptions);
			if (sanitized !== op.value) {
				result.push({ ...op, value: sanitized as unknown as JsonValue });
				continue;
			}
		}
		result.push(op);
	}
	return result;
}

/**
 * Strip lazy subfields embedded in a parent-path op value, honoring
 * subscriptions. Returns the original reference when nothing changes —
 * never mutates the input.
 */
function sanitizeOpValue(path: string, value: AnyRecord, subscriptions: Set<string>): AnyRecord {
	if (entryIdOf(path) !== null) return sanitizeEntryValue(path, value, subscriptions);
	if (isContentBlockPath(path)) return sanitizeBlockValue(path, value, subscriptions);
	return value;
}

function sanitizeEntryValue(path: string, entry: AnyRecord, subscriptions: Set<string>): AnyRecord {
	if (entry.kind === "tool_result") {
		// Tool result content/details are lazy as whole fields.
		const stripContent = entry.content != null && !isSubscribedPath(`${path}/content`, subscriptions);
		const stripDetails = entry.details != null && !isSubscribedPath(`${path}/details`, subscriptions);
		if (!stripContent && !stripDetails) return entry;
		const clone = { ...entry };
		if (stripContent) clone.content = null;
		if (stripDetails) clone.details = null;
		return clone;
	}
	let result = entry;
	// System-prompt diff text is lazy as a whole field.
	if (entry.kind === "message" && entry.sections != null && !isSubscribedPath(`${path}/sections`, subscriptions)) {
		result = { ...result, sections: null };
	}
	const content = result.content;
	if (Array.isArray(content)) {
		let changed = false;
		const sanitizedContent = content.map((block, i) => {
			const sanitized = sanitizeBlockValue(`${path}/content/${i}`, block as AnyRecord, subscriptions);
			if (sanitized !== block) changed = true;
			return sanitized;
		});
		if (changed) result = { ...result, content: sanitizedContent };
	}
	return result;
}

function sanitizeBlockValue(path: string, block: AnyRecord, subscriptions: Set<string>): AnyRecord {
	if (block.type === "thinking" && block.thinking != null && !isSubscribedPath(`${path}/thinking`, subscriptions)) {
		return { ...block, thinking: null };
	}
	if (block.type === "toolCall" && block.arguments != null && !isSubscribedPath(`${path}/arguments`, subscriptions)) {
		return { ...block, arguments: null };
	}
	return block;
}

// ============================================================================
// Object diff — compute granular json-patch ops between two partial objects
// ============================================================================

/**
 * Diff two partial arguments objects and produce granular json-patch ops.
 * For string values that grow by appending (common during LLM streaming),
 * detect prefix matches and emit `append` for the suffix. Recurses into
 * nested objects *and* arrays: when an array element's string field grows
 * by a suffix (e.g. a streamed `edits[].newText`), emits `append` on the
 * element's sub-path instead of replacing the whole array. New trailing
 * elements emit `add` at the new last index (applyPatch's `add` sets index
 * == length, which appends); removals are emitted high-to-low so
 * splice-shifts don't corrupt lower indices.
 */
/** Exported for testing. Diff two partial objects into granular json-patch ops. */
export function computeObjectDiff(
	oldObj: Record<string, unknown>,
	newObj: Record<string, unknown>,
	basePath: string,
): PatchOp[] {
	const ops: PatchOp[] = [];
	const allKeys = new Set([...Object.keys(oldObj), ...Object.keys(newObj)]);

	for (const key of allKeys) {
		const keyPath = `${basePath}/${key}`;
		const oldVal = (oldObj as AnyRecord)[key];
		const newVal = (newObj as AnyRecord)[key];

		if (!(key in newObj)) {
			ops.push({ op: "remove", path: keyPath });
		} else if (!(key in oldObj)) {
			ops.push({ op: "add", path: keyPath, value: newVal as JsonValue });
		} else if (oldVal !== newVal) {
			ops.push(...diffValue(oldVal, newVal, keyPath));
		}
	}

	return ops;
}

/** Diff two values that both exist at the same path. Strings get suffix
 * detection; plain objects and arrays recurse; anything else (mismatched
 * types, primitives, null) replaces. `null` is `typeof "object"` in JS, so
 * it is handled before the object branches. */
function diffValue(oldVal: unknown, newVal: unknown, path: string): PatchOp[] {
	if (oldVal === newVal) return [];

	if (oldVal === null || newVal === null || typeof oldVal !== "object" || typeof newVal !== "object") {
		// At least one side is primitive (or null). Strings get suffix detection;
		// everything else replaces.
		if (typeof oldVal === "string" && typeof newVal === "string") {
			if (newVal.startsWith(oldVal) && newVal.length > oldVal.length) {
				return [{ op: "append", path, value: newVal.slice(oldVal.length) }];
			}
			return [{ op: "replace", path, value: newVal as JsonValue }];
		}
		return [{ op: "replace", path, value: newVal as JsonValue }];
	}

	// Both non-null objects.
	const oldIsArray = Array.isArray(oldVal);
	const newIsArray = Array.isArray(newVal);
	if (oldIsArray && newIsArray) {
		return diffArray(oldVal as unknown[], newVal as unknown[], path);
	}
	if (!oldIsArray && !newIsArray) {
		return computeObjectDiff(oldVal as Record<string, unknown>, newVal as Record<string, unknown>, path);
	}
	// One is array, other is object — structural type change.
	return [{ op: "replace", path, value: newVal as JsonValue }];
}

/** Diff two arrays element-wise: in-place diffs for shared indices, then
 * removals (high-to-low) for shrunk tails, then adds (low-to-high) for grown
 * tails. applyPatch applies ops sequentially, so add-at-index == current
 * length appends; remove-at-index splices and shifts, hence the ordering. */
function diffArray(oldArr: unknown[], newArr: unknown[], basePath: string): PatchOp[] {
	const ops: PatchOp[] = [];
	const minLen = Math.min(oldArr.length, newArr.length);

	for (let i = 0; i < minLen; i++) {
		ops.push(...diffValue(oldArr[i], newArr[i], `${basePath}/${i}`));
	}
	for (let i = oldArr.length - 1; i >= newArr.length; i--) {
		ops.push({ op: "remove", path: `${basePath}/${i}` });
	}
	for (let i = oldArr.length; i < newArr.length; i++) {
		ops.push({ op: "add", path: `${basePath}/${i}`, value: newArr[i] as JsonValue });
	}

	return ops;
}

/** The bounded encoding for a streamed tool body: when the update's
 * content is a single text block that prefix-extends the live form's single
 * text block, the patch appends only the suffix. The op is marked `lazy` so
 * the Connection withholds it from unsubscribed clients exactly like the
 * full-content replace it replaces (tool-result content is a lazy field as
 * a whole). A first update, a non-text or multi-block body, or a body that
 * does not extend the previous one keeps the wholesale replace. */
