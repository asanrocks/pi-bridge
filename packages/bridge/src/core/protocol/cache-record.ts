// ============================================================================
// Cache record — the persistence projection of an entry, and its decoder.
//
// The browser cache (core/sync.md §Cache projection policy) stores a stripped
// projection of a persisted entry: sealed, `ord`-keyed, every lazy field null.
// IndexedDB is a trust boundary — an older format, another tab, or a corrupt
// row can hand back anything — so a record is checked before it enters model
// state.
//
// The check is the *wire entry schema, narrowed*, not a second field-by-field
// copy of it: every cache variant is the persisted arm of the entry schema it
// projects, intersected with the stripped fields. That is ADR 26's rule that a
// projection is not a second model — the entry declaration stays in
// `wire-values.ts`, and this file adds only what the projection takes away.
//
// This decoder lives with the schemas because a component that owns no schema
// machinery cannot express the projection without transcribing it, and a door
// that forces a second expression of a value is a misplaced door (ADR 26). The
// Replication component owns the policy that *produces* records; this module
// owns the one that decides a stored value is still one of them.
// ============================================================================

import { type TProperties, type TSchema, Type } from "typebox";
import type { CacheEntry, CacheEntryRecord } from "../replication/contract.ts";
import { checkSchema } from "./schema-check.ts";
import {
	BashExecutionEntrySchema,
	BranchSummaryEntrySchema,
	CompactionEntrySchema,
	CustomEntrySchema,
	CustomMessageEntrySchema,
	closedObject,
	ImageContentSchema,
	InternalEntrySchema,
	LabelEntrySchema,
	MessageEntrySchema,
	ModelChangeEntrySchema,
	SessionInfoEntrySchema,
	TextContentSchema,
	ThinkingContentSchema,
	ThinkingLevelChangeEntrySchema,
	ToolCallBlockSchema,
	ToolResultEntrySchema,
	UnknownEntrySchema,
} from "./wire-values.ts";

/** A constraint added on top of an existing declaration. Deliberately *open*:
 * the base arm is a closed object that already forbids unknown keys, and a
 * closed override here would forbid the base's own fields instead. */
function override<const P extends TProperties>(properties: P) {
	return Type.Object(properties);
}

/** A cached content block: text and images travel eager, thinking text and
 * tool-call arguments are the stripped null forms. Narrowing the two lazy
 * blocks is what makes a cache record distinguishable from a pulled entry. */
const strippedThinkingSchema = Type.Intersect([ThinkingContentSchema, override({ thinking: Type.Null() })]);
const strippedToolCallSchema = Type.Intersect([ToolCallBlockSchema, override({ arguments: Type.Null() })]);

const CacheContentBlockSchema = Type.Union([
	TextContentSchema,
	ImageContentSchema,
	strippedThinkingSchema,
	strippedToolCallSchema,
]);

/** The persisted arm of an entry schema, plus the fields the cache projection
 * strips. Intersecting rather than rebuilding keeps one declaration per entry
 * kind: the live form is excluded by the seal, the position by `ord`. Both
 * parameters stay generic so the composed schema keeps its static type — an
 * erased `TSchema` there would make the whole union `unknown` and the
 * conformance assertion vacuous. */
function persistedEntry<S extends TSchema, const P extends TProperties>(schema: S, stripped: P) {
	return Type.Intersect([
		schema,
		override({ isSealed: Type.Literal(true), ord: Type.Integer({ minimum: 0 }), ...stripped }),
	]);
}

export const CacheEntrySchema = Type.Union([
	persistedEntry(MessageEntrySchema, {
		content: Type.Array(CacheContentBlockSchema),
		// A system-prompt diff's text is lazy; its cache record carries the null
		// form, never a filled summary.
		sections: Type.Optional(Type.Null()),
	}),
	persistedEntry(ToolResultEntrySchema, { content: Type.Null(), details: Type.Null() }),
	persistedEntry(CustomMessageEntrySchema, {
		content: Type.Union([Type.Array(CacheContentBlockSchema), Type.Null()]),
	}),
	persistedEntry(BashExecutionEntrySchema, {}),
	persistedEntry(CompactionEntrySchema, {}),
	persistedEntry(BranchSummaryEntrySchema, {}),
	persistedEntry(ModelChangeEntrySchema, {}),
	persistedEntry(ThinkingLevelChangeEntrySchema, {}),
	persistedEntry(LabelEntrySchema, {}),
	persistedEntry(SessionInfoEntrySchema, {}),
	persistedEntry(CustomEntrySchema, {}),
	persistedEntry(UnknownEntrySchema, {}),
	persistedEntry(InternalEntrySchema, {}),
]);

/** True for a value that is a complete cache projection of an entry. */
export function isCacheEntry(value: unknown): value is CacheEntry {
	return checkSchema(CacheEntrySchema, value);
}

/** One stored record: the storage key, and the projection it addresses. */
export const CacheEntryRecordSchema = closedObject({
	sessionId: Type.String(),
	ord: Type.Integer({ minimum: 0 }),
	entryId: Type.String(),
	entry: CacheEntrySchema,
});

/** Validate one stored record and its key invariants. `sessionId` is the
 * session the caller asked for: a row from another session is dropped rather
 * than trusted because the store returned it. The cross-field rules (the key
 * repeated inside the entry) stay here, because no shape states a relation
 * between two fields. */
export function decodeCacheRecord(sessionId: string, value: unknown): CacheEntryRecord | null {
	// IndexedDB is a trust boundary: a value that is not a record of today's
	// format is dropped, never cast into the typed projection.
	if (!checkSchema(CacheEntryRecordSchema, value)) return null;
	const record = value as CacheEntryRecord;
	if (record.sessionId !== sessionId) return null;
	if (record.entry.id !== record.entryId) return null;
	if (record.entry.ord !== record.ord) return null;
	return record;
}

/** Decode a session's records, dropping every row that cannot be trusted. */
export function decodeCacheRecords(sessionId: string, values: readonly unknown[]): CacheEntryRecord[] {
	const records: CacheEntryRecord[] = [];
	for (const value of values) {
		const record = decodeCacheRecord(sessionId, value);
		if (record !== null) records.push(record);
	}
	return records;
}
