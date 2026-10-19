// ============================================================================
// submissions — durable first-prompt submission records (ADR 17). A creation
// is sent before its outcome is known, and the outcome can be lost to a
// transport drop or a reload. The record bridges the two: it persists the
// operation id, the draft scope the prompt consumed, and the submitted text
// before anything can drop the tab, so a later session resolves the daemon's
// receipt without resending and restores the draft only where its revision
// still applies.
//
// Attachments are deliberately not recorded (localStorage quota vs base64
// payloads, the same rule as draft persistence): an unconfirmed submission's
// uncertainty stays visible even though image recovery is limited.
// ============================================================================

import { DRAFT_PREFIX } from "./draftPersistence.ts";

const SUBMISSION_PREFIX = "pi-bridge:submission:";

export interface SubmissionRecord {
	readonly operationId: string;
	readonly projectId: string;
	/** The draft slot the prompt was submitted from (`p:<projectId>`). */
	readonly scope: string;
	readonly text: string;
	readonly submittedAt: number;
}

/** Record a submission before its outcome can be lost. Written synchronously
 *  at creation initiation, so a reload always finds it. */
export function recordSubmission(record: SubmissionRecord): void {
	try {
		localStorage.setItem(SUBMISSION_PREFIX + record.operationId, JSON.stringify(record));
	} catch {
		// Quota / private mode: the in-flight create still resolves this
		// submission live; only reload recovery is degraded.
	}
}

/** Every unresolved submission, oldest first. Unparseable entries are
 *  skipped: a corrupt record must not wedge the resolution loop. */
export function loadSubmissions(): SubmissionRecord[] {
	try {
		const records: SubmissionRecord[] = [];
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (key === null || !key.startsWith(SUBMISSION_PREFIX)) continue;
			const raw = localStorage.getItem(key);
			if (raw === null) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw);
			} catch {
				continue;
			}
			const record = parsed as Partial<SubmissionRecord>;
			if (
				typeof record.operationId === "string" &&
				typeof record.projectId === "string" &&
				typeof record.scope === "string" &&
				typeof record.text === "string" &&
				typeof record.submittedAt === "number"
			) {
				records.push(record as SubmissionRecord);
			}
		}
		return records.sort((a, b) => a.submittedAt - b.submittedAt);
	} catch {
		return [];
	}
}

export function findSubmission(operationId: string): SubmissionRecord | null {
	return loadSubmissions().find((record) => record.operationId === operationId) ?? null;
}

/** Drop a record once its outcome is definite (admitted or rejected). */
export function clearSubmission(operationId: string): void {
	try {
		localStorage.removeItem(SUBMISSION_PREFIX + operationId);
	} catch {
		// Ignore — a stale record only re-resolves to a known outcome.
	}
}

// ---------------------------------------------------------------------------
// Draft-slot interplay
// ---------------------------------------------------------------------------

/** The submitted draft was removed from its slot before the request left (the
 *  composer clears early so the slot switch cannot re-persist it). Anything
 *  the slot holds now is newer work: a restore may only fill a vacant slot,
 *  never overwrite newer text. */
export function restoreDraftIfVacant(record: SubmissionRecord): boolean {
	try {
		const key = DRAFT_PREFIX + record.scope;
		const current = localStorage.getItem(key);
		if (current !== null && current.length > 0) return false; // newer work stands
		localStorage.setItem(key, record.text);
		return true;
	} catch {
		return false;
	}
}
