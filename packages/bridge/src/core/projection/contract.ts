// ============================================================================
// Entry-projection contract: what a caller may observe, never how it mutates.
//
// A transition carries the next Document and the Patch that produced it in one
// value, so applying the patch and installing the state cannot diverge.
// ============================================================================

import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Document, LiveEntry, Patch, PersistedEntry } from "../document/contract.ts";

/** One lifecycle event for an item pi persists. `entryId` is the identity pi
 * reserved before the item became observable; a content event without it is
 * dropped rather than addressed under an invented identity. A nested tool call
 * (`parentToolCallId`) owns no entry at all. */
export type SessionLifecycleEvent = AgentSessionEvent & {
	entryId?: string;
};

/** One synchronous read of pi's entry list: see `SessionManager.readEntries`. */
export interface EntrySnapshot {
	/** The appended authoritative entries, in file order, starting at `from`. */
	entries: SessionEntry[];
	/** The position to read from next. */
	next: number;
	/** The leaf pi currently selects. */
	leafId: string | null;
	/** Changes when the ordered list is replaced wholesale. */
	version: number;
}

/** A projection step: the next canonical Document and its patch together. */
export interface ProjectionTransition {
	document: Document;
	/** Null when the step changed nothing. */
	patch: Patch | null;
}

/** A Document partitioned by lifecycle, in file order for persisted entries.
 * Sync and cache consume this typed view; they never re-project pi entries. */
export interface ProjectionView {
	document: Document;
	persisted: PersistedEntry[];
	live: LiveEntry[];
}

export interface EntryProjection {
	/** Apply a live event. Never writes an entry that already sealed. */
	applyEvent(document: Document, event: SessionLifecycleEvent): ProjectionTransition;
	/** Install authoritative entries, derive status, and select pi's leaf. */
	refresh(document: Document, snapshot: EntrySnapshot): ProjectionTransition;
	/** Read through `read` and refresh. A version change re-reads from zero,
	 * because a suffix read from the old position describes a list that no
	 * longer exists. */
	refreshFrom(document: Document, read: (from: number) => EntrySnapshot): ProjectionTransition;
	/** Remove live forms that have no authoritative entry. */
	settle(document: Document): ProjectionTransition;
	/** The position the next refresh must read from. */
	readonly position: number;
}
