// ============================================================================
// Entry lifecycle — the one runtime classification of an Entry.
//
// Sealing is the content transition at settle: a live form is replaced under
// the same id by its authoritative persisted form. `isSealed` is the only
// authority, so callers narrow through this predicate instead of testing the
// optional flag (which would treat an absent flag as a third lifecycle).
// ============================================================================

import type { Entry, PersistedEntry } from "./contract.ts";

/** The one lifecycle predicate: `isSealed` is the only seal authority. */
export function isEntrySealed(entry: Entry): entry is PersistedEntry {
	return entry.isSealed;
}
