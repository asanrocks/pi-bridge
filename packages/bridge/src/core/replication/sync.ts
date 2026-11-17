// ============================================================================
// Initial sync construction — pure, browser-safe (core/sync.md).
//
// buildInitialSync consumes the projection's typed view: persisted entries in
// file order, live forms, and the canonical Document. It never re-projects pi's
// entry list, so a stale or partially-refreshed read cannot invent an entry.
// A valid prefix cursor yields one address-bearing delta patch; anything else
// yields a full replace snapshot. Both carry the session reference.
// ============================================================================

import type { Entry, JsonValue, PatchOp, PersistedEntry } from "../document/contract.ts";
import { entryPath, stripLazyFields } from "../document/index.ts";
import type { ProjectionView } from "../projection/index.ts";
import type { InitialSyncFrame, PrefixCursor, SessionRef } from "../protocol/contract.ts";

/**
 * Server-side cursor check (core/sync.md §PrefixCursor). The projection view is the
 * server's file-order truth: a cursor is valid only when its session id, length,
 * and anchor agree with the persisted prefix it claims to hold. Not
 * authentication — it does not prove arbitrary client storage contents.
 */
export function validateCursor(persisted: readonly PersistedEntry[], cursor: PrefixCursor, sessionId: string): boolean {
	if (cursor.sessionId !== sessionId) return false;
	if (!Number.isInteger(cursor.entryCount) || cursor.entryCount <= 0) return false;
	if (cursor.entryCount > persisted.length) return false;
	return persisted[cursor.entryCount - 1].id === cursor.lastKnownId;
}

/** The one explicit client conversion: a canonical entry becomes its wire form.
 * Cached records use the same lazy projection with a persisted lifecycle. */
function wireEntry(entry: Entry): Entry {
	return stripLazyFields(entry);
}

/**
 * Build the initial-sync frame from the projection view. A valid cursor yields
 * one ordinary multi-op patch: adds for the persisted suffix, adds for current
 * live forms, and complete status. Anything else yields a full replace.
 */
export function buildInitialSync(
	view: ProjectionView,
	session: SessionRef,
	cursor: PrefixCursor | null,
): InitialSyncFrame {
	const valid = cursor !== null && validateCursor(view.persisted, cursor, session.sessionId);
	const status = view.document.status;

	if (!valid) {
		const entries: Record<string, Entry> = {};
		for (const persisted of view.persisted) entries[persisted.id] = wireEntry(persisted);
		// Lifecycle partitions the view, so a persisted entry and a live form can
		// never share an id here: refresh replaces the live form it seals.
		for (const live of view.live) entries[live.id] = wireEntry(live);
		return { kind: "replace", session, document: { status, entries } };
	}

	const ops: PatchOp[] = [];
	for (const persisted of view.persisted) {
		if (persisted.ord < cursor.entryCount) continue;
		ops.push({ op: "add", path: entryPath(persisted.id), value: wireEntry(persisted) as unknown as JsonValue });
	}
	for (const live of view.live) {
		ops.push({ op: "add", path: entryPath(live.id), value: wireEntry(live) as unknown as JsonValue });
	}
	ops.push({ op: "replace", path: "/status", value: status as unknown as JsonValue });
	return { kind: "patch", session, ops };
}
