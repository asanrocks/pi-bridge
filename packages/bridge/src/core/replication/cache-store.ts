// ============================================================================
// In-memory cache store — the injected storage seam without a browser.
//
// Test seam and fallback when IndexedDB is unavailable. It mirrors the
// IndexedDB adapter's semantics: one map per session keyed by ord, hint
// last-write-wins. The component owns no storage implementation beyond this;
// the browser adapter is the web layer's.
// ============================================================================

import type { CacheEntryRecord, EntryCacheStore, SessionStatusHint } from "./contract.ts";

export class InMemoryEntryCacheStore implements EntryCacheStore {
	private sessions = new Map<string, { records: Map<number, CacheEntryRecord>; hint: SessionStatusHint | null }>();

	async loadSession(sessionId: string): Promise<{ records: CacheEntryRecord[]; hint: SessionStatusHint | null }> {
		const session = this.sessions.get(sessionId);
		if (!session) return { records: [], hint: null };
		const records = [...session.records.values()].sort((a, b) => a.ord - b.ord);
		return { records, hint: session.hint };
	}

	async writeEntries(sessionId: string, records: CacheEntryRecord[], hint?: SessionStatusHint): Promise<void> {
		if (records.length === 0 && hint === undefined) return;
		const session = this.sessions.get(sessionId) ?? { records: new Map(), hint: null };
		for (const record of records) session.records.set(record.ord, record);
		if (hint !== undefined) session.hint = hint;
		this.sessions.set(sessionId, session);
	}

	async replaceSession(sessionId: string, records: CacheEntryRecord[], hint?: SessionStatusHint): Promise<void> {
		const next = new Map<number, CacheEntryRecord>();
		for (const record of records) next.set(record.ord, record);
		this.sessions.set(sessionId, { records: next, hint: hint ?? null });
	}
}
