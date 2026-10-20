// ============================================================================
// Persistence derivation (ADR 17) — browser-safe.
//
// Turns the canonical Document's entries into the persistence contracts:
// content revisions (representation + cumulative prefix fingerprints), index
// references, descriptions, and payload keys. Pure functions over an Entry;
// hashing uses WebCrypto (`globalThis.crypto`), available in browsers and
// Node 22, so this module stays browser-safe.
// ============================================================================

import type {
	BlockLayout,
	EntryDescription,
	EntryReference,
	EntryReferenceBase,
	EntryRole,
	PayloadKey,
	PendingEntryReference,
	PrefixFingerprint,
	RepresentationFingerprint,
	RepresentationVersion,
	SealedEntryReference,
} from "./persistence.ts";
import {
	contentPayloadKey,
	SYSTEM_SECTIONS_PAYLOAD_KEY,
	TOOL_RESULT_CONTENT_PAYLOAD_KEY,
	TOOL_RESULT_DETAILS_PAYLOAD_KEY,
} from "./persistence.ts";
import type { Entry, JsonValue } from "./types.ts";

/** Representation version whose canonical JSON a fingerprint covers. Schema
 * changes advance it; old fingerprints then cannot fill new records. */
export const REPRESENTATION_VERSION: RepresentationVersion = 1;

/** The preview length history rows use (the existing 80-character rule). */
const PREVIEW_LENGTH = 80;

// ---------------------------------------------------------------------------
// Canonical JSON and fingerprints
// ---------------------------------------------------------------------------

function sortValue(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(sortValue);
	if (value !== null && typeof value === "object") {
		const out: Record<string, JsonValue> = {};
		for (const key of Object.keys(value).sort()) {
			const child = (value as Record<string, JsonValue>)[key];
			if (child !== undefined) out[key] = sortValue(child);
		}
		return out;
	}
	return value;
}

/** Deterministic JSON: object keys sorted recursively, array order preserved.
 * `undefined` properties are dropped (JSON semantics). */
export function canonicalJson(value: JsonValue): string {
	return JSON.stringify(sortValue(value));
}

/**
 * The canonical bytes a representation fingerprint covers: the complete bridge
 * representation, object keys sorted, `ord` excluded (file position is sync
 * metadata, not content). Deferred payload slots are part of the value.
 */
export function representationJson(entry: Entry): string {
	const record = { ...(entry as unknown as Record<string, JsonValue>) };
	delete record.ord;
	return canonicalJson(record as JsonValue);
}

async function sha256Hex(input: string): Promise<string> {
	const bytes = new TextEncoder().encode(input);
	const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
	let hex = "";
	for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

/** SHA-256 over `representationJson(entry)` plus the representation version. */
export async function representationFingerprint(
	entry: Entry,
	version: RepresentationVersion = REPRESENTATION_VERSION,
): Promise<RepresentationFingerprint> {
	return (await sha256Hex(`${version}\u0000${representationJson(entry)}`)) as RepresentationFingerprint;
}

/**
 * Extend the cumulative prefix chain with one sealed entry. Seeds with the
 * session id and version; each link adds the ordinal, entry id, and
 * representation fingerprint using unambiguous field separators.
 */
export async function prefixFingerprint(
	sessionId: string,
	previous: PrefixFingerprint | null,
	ord: number,
	entryId: string,
	representation: RepresentationFingerprint,
	version: RepresentationVersion = REPRESENTATION_VERSION,
): Promise<PrefixFingerprint> {
	return (await sha256Hex(
		`${version}\u0000${sessionId}\u0000${previous ?? ""}\u0000${ord}\u0000${entryId}\u0000${representation}`,
	)) as PrefixFingerprint;
}

/** A derived index: the ordered sealed references (with content revisions)
 * followed by the current pending references. */
export interface DerivedIndex {
	readonly references: readonly EntryReference[];
	/** Representation fingerprint per sealed entry id. */
	readonly representations: ReadonlyMap<string, RepresentationFingerprint>;
}

/**
 * Derive an index from a canonical entry list (ADR 17). Sealed entries are
 * walked in file order (`ord`); the cumulative prefix chain is recomputed so an
 * unchanged reopen reproduces every fingerprint. Entries without `ord` are
 * pending and carry no position.
 */
export async function deriveIndex(
	sessionId: string,
	entries: readonly Entry[],
	version: RepresentationVersion = REPRESENTATION_VERSION,
): Promise<DerivedIndex> {
	const sealed = entries
		.filter((entry) => entry.ord !== undefined)
		.slice()
		.sort((a, b) => (a.ord as number) - (b.ord as number));
	const references: EntryReference[] = [];
	const representations = new Map<string, RepresentationFingerprint>();
	let prefix: PrefixFingerprint | null = null;
	for (const entry of sealed) {
		const representation = await representationFingerprint(entry, version);
		prefix = await prefixFingerprint(sessionId, prefix, entry.ord as number, entry.id, representation, version);
		representations.set(entry.id, representation);
		references.push(sealedReference(entry, entry.ord as number, representation, prefix));
	}
	for (const entry of entries) {
		if (entry.ord === undefined) references.push(pendingReference(entry, 0));
	}
	return { references, representations };
}

// ---------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------

export function roleOf(entry: Entry): EntryRole | null {
	return entry.kind === "message" ? entry.role : null;
}

function referenceBase(entry: Entry): EntryReferenceBase {
	return {
		id: entry.id,
		kind: entry.kind,
		role: roleOf(entry),
		parentId: entry.parentId,
		timestamp: entry.timestamp || null,
	};
}

/** A pending entry reference: provisional parent/timestamp, no `ord`. */
export function pendingReference(entry: Entry, revision: number): PendingEntryReference {
	return { ...referenceBase(entry), state: "pending", revision };
}

/** A sealed entry reference: authoritative timestamp, file position, and the
 * content revisions that validate it. */
export function sealedReference(
	entry: Entry,
	ord: number,
	representation: RepresentationFingerprint,
	prefix: PrefixFingerprint,
): SealedEntryReference {
	return {
		...referenceBase(entry),
		state: "sealed",
		timestamp: entry.timestamp,
		ord,
		representation,
		prefix,
	};
}

// ---------------------------------------------------------------------------
// Layout, payload keys, payload values
// ---------------------------------------------------------------------------

function messageLayout(entry: Extract<Entry, { kind: "message" }>): BlockLayout[] {
	return entry.content.map((block, index) => ({ key: contentPayloadKey(index), type: block.type }));
}

/** The content slots an entry's description exposes, in order. Positional keys
 * identify positions, not block identity. */
export function layoutOf(entry: Entry): BlockLayout[] {
	if (entry.kind === "message") return messageLayout(entry);
	if (entry.kind === "tool_result") return [{ key: TOOL_RESULT_CONTENT_PAYLOAD_KEY, type: "text" }];
	if (entry.kind === "custom_message") {
		return entry.content
			? entry.content.map((block, index) => ({ key: contentPayloadKey(index), type: block.type }))
			: [];
	}
	return [];
}

/** Every payload key the entry can serve: the layout keys plus non-content
 * lazy fields (tool-result details, system-prompt sections). */
export function payloadKeysOf(entry: Entry): PayloadKey[] {
	const keys = layoutOf(entry).map((block) => block.key);
	if (entry.kind === "tool_result") keys.push(TOOL_RESULT_DETAILS_PAYLOAD_KEY);
	if (entry.kind === "message" && entry.role === "system") keys.push(SYSTEM_SECTIONS_PAYLOAD_KEY);
	return keys;
}

/** Resolve one payload from the canonical entry. `undefined` means the key is
 * not part of this entry; a JSON null is a loaded value. */
/** Every payload key a description's complete representation needs: its layout
 * slots plus the fixed non-content fields (tool-result content/details,
 * system-prompt sections). */
export function requiredPayloadKeys(description: {
	readonly kind: Entry["kind"];
	readonly role?: EntryRole | null;
	readonly layout: readonly { readonly key: PayloadKey }[];
}): PayloadKey[] {
	const keys = description.layout.map((slot) => slot.key);
	if (description.kind === "tool_result") {
		keys.push(TOOL_RESULT_CONTENT_PAYLOAD_KEY, TOOL_RESULT_DETAILS_PAYLOAD_KEY);
	}
	if (description.kind === "message" && description.role === "system") keys.push(SYSTEM_SECTIONS_PAYLOAD_KEY);
	return keys;
}

/** Every payload value of one canonical entry, keyed by its slot. A complete
 * map decodes back into the entry (the round-trip contract). */
export function payloadsOf(entry: Entry): Map<PayloadKey, JsonValue> {
	const map = new Map<PayloadKey, JsonValue>();
	for (const key of payloadKeysOf(entry)) {
		const value = payloadAt(entry, key);
		if (value !== undefined) map.set(key, value);
	}
	return map;
}

export function payloadAt(entry: Entry, key: PayloadKey): JsonValue | undefined {
	if (entry.kind === "message" && entry.role === "system" && key === SYSTEM_SECTIONS_PAYLOAD_KEY) {
		return (entry.sections ?? null) as JsonValue;
	}
	if (entry.kind === "tool_result") {
		if (key === TOOL_RESULT_CONTENT_PAYLOAD_KEY) return (entry.content ?? null) as JsonValue;
		if (key === TOOL_RESULT_DETAILS_PAYLOAD_KEY) return (entry.details ?? null) as JsonValue;
	}
	if (entry.kind === "message" || entry.kind === "custom_message") {
		const prefix = "block:";
		if (key.startsWith(prefix)) {
			const index = Number(key.slice(prefix.length));
			const content = entry.kind === "message" ? entry.content : entry.content;
			return (content?.[index] ?? undefined) as JsonValue | undefined;
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Descriptions
// ---------------------------------------------------------------------------

function firstTextPreview(entry: Entry): string | null {
	if (entry.kind === "message") {
		for (const block of entry.content) {
			if (block.type === "text" && block.text !== null && block.text.length > 0) return clampPreview(block.text);
		}
	}
	if (entry.kind === "bash_execution") return clampPreview(entry.command);
	return null;
}

function clampPreview(text: string): string {
	const line = text.split(/\r?\n/, 1)[0] ?? "";
	return line.length > PREVIEW_LENGTH ? line.slice(0, PREVIEW_LENGTH) : line;
}

function toolCallsOf(entry: Entry): EntryDescription["toolCalls"] {
	if (entry.kind !== "message") return undefined;
	const calls = entry.content
		.filter((block) => block.type === "toolCall")
		.map((block) => (block.type === "toolCall" ? { id: block.id, name: block.name } : null))
		.filter((call): call is { id: string; name: string } => call !== null);
	return calls.length > 0 ? calls : undefined;
}

function hasAssistantText(entry: Entry): boolean | undefined {
	if (entry.kind !== "message" || entry.role !== "assistant") return undefined;
	return entry.content.some((block) => block.type === "text" && block.text !== null && block.text.length > 0);
}

/**
 * The entry's kind-specific non-body fields, JSON-safe. This is the decode
 * authority: `decodeEntry` overlays payload bodies onto exactly this record, so
 * a new entry field is carried automatically, and the round-trip test fails
 * loudly if a body field is not excluded. Structural keys (identity, ancestry,
 * position, kind) come from the reference instead.
 */
export function fieldsOf(entry: Entry): JsonValue {
	const out: Record<string, JsonValue> = {};
	for (const [key, value] of Object.entries(entry)) {
		if (key === "id" || key === "parentId" || key === "timestamp" || key === "ord" || key === "kind") continue;
		// Body fields travel as payloads, never as description fields.
		if (
			key === "content" &&
			(entry.kind === "message" || entry.kind === "tool_result" || entry.kind === "custom_message")
		) {
			continue;
		}
		if (key === "details" && entry.kind === "tool_result") continue;
		if (key === "sections" && entry.kind === "message" && entry.role === "system") continue;
		out[key] = value as JsonValue;
	}
	return out;
}

/**
 * Kind-specific metadata and layout, without bodies. `state` and `revision`
 * mirror the reference the description belongs to.
 */
export function descriptionOf(
	entry: Entry,
	state: "pending" | "sealed",
	revision: number,
	representation: RepresentationFingerprint | null,
): EntryDescription {
	const base = {
		id: entry.id,
		kind: entry.kind,
		role: roleOf(entry),
		state,
		revision,
		representation,
		layout: layoutOf(entry),
		fields: fieldsOf(entry),
	} satisfies EntryDescription;

	if (entry.kind === "message") {
		return {
			...base,
			stopReason: entry.stopReason ?? null,
			errorMessage: entry.errorMessage ?? null,
			hasText: hasAssistantText(entry),
			usage: entry.usage ?? null,
			model: entry.model ?? null,
			toolCalls: toolCallsOf(entry),
			preview: firstTextPreview(entry),
			name: entry.role === "system" ? (entry.sectionNames?.join(", ") ?? null) : null,
		};
	}
	if (entry.kind === "tool_result") {
		return {
			...base,
			toolResult: { toolCallId: entry.toolCallId, toolName: entry.toolName, isError: entry.isError },
			preview: null,
		};
	}
	if (entry.kind === "label") {
		return { ...base, label: entry.label ?? null };
	}
	if (entry.kind === "session_info") {
		return { ...base, name: entry.name ?? null };
	}
	if (entry.kind === "compaction" || entry.kind === "branch_summary") {
		return { ...base, summary: entry.summary };
	}
	if (entry.kind === "custom") {
		return { ...base, sourceType: entry.customType };
	}
	if (entry.kind === "custom_message") {
		return { ...base, sourceType: entry.customType, preview: null };
	}
	if (entry.kind === "unknown" || entry.kind === "internal") {
		return { ...base, sourceType: entry.sourceType };
	}
	return { ...base, preview: firstTextPreview(entry) };
}
