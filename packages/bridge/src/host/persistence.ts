// ============================================================================
// Host persistence handlers (ADR 17) — serve the conversation contracts from
// a Manager's canonical Document.
//
// Pure-ish helpers over a document entry list; the Connection wraps them in
// wire verbs. Descriptions and payloads come from the canonical entries, so
// there is no lazy-stripping at this boundary.
// ============================================================================

import type { Document, Entry, EntrySnapshot, PayloadKey, PayloadResult } from "../core/index.ts";
import { deriveIndex, descriptionOf, payloadAt, payloadKeysOf } from "../core/index.ts";

/**
 * Build descriptions for the requested entries (all when `entryIds` is
 * omitted), in index order. Sealed references carry their content revisions;
 * pending references are revisionless placeholders until the persistence
 * client tracks pending revisions.
 */
export async function deriveEntrySnapshots(
	sessionId: string,
	entries: readonly Entry[],
	entryIds?: ReadonlySet<string>,
): Promise<EntrySnapshot[]> {
	if (entries.length === 0) return [];
	const index = await deriveIndex(sessionId, entries);
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const snapshots: EntrySnapshot[] = [];
	for (const reference of index.references) {
		if (entryIds && !entryIds.has(reference.id)) continue;
		const entry = byId.get(reference.id);
		if (!entry) continue;
		const representation = reference.state === "sealed" ? reference.representation : null;
		snapshots.push({
			reference,
			description: descriptionOf(
				entry,
				reference.state,
				reference.state === "pending" ? reference.revision : 0,
				representation,
			),
		});
	}
	return snapshots;
}

/** Convenience wrapper over a canonical Document. */
export function deriveDocumentSnapshots(
	document: Document,
	sessionId: string,
	entryIds?: ReadonlySet<string>,
): Promise<EntrySnapshot[]> {
	return deriveEntrySnapshots(sessionId, Object.values(document.entries), entryIds);
}

/**
 * Resolve one payload slot. The canonical entry always holds real values, so a
 * key present in the entry's layout is `available`; a key the layout no longer
 * contains is `removed`. The revision is the pending placeholder (0) until the
 * persistence client owns revisions.
 */
export function resolvePayload(entry: Entry, key?: PayloadKey): PayloadResult {
	const keys = payloadKeysOf(entry);
	const resolved = key ?? (keys.length === 1 ? keys[0] : key);
	if (resolved === undefined) return { state: "removed" };
	if (!keys.includes(resolved)) return { state: "removed" };
	const value = payloadAt(entry, resolved);
	if (value === undefined) return { state: "removed" };
	return { state: "available", revision: 0, value };
}
