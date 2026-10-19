// conversation controller — the create/submission lifecycle (ADR 17 step 15).
// These tests drive createAndSelect and the durable submission records with a
// scriptable persistence: admission, selection, and draft consumption are
// separate outcomes; the record resolves a lost outcome by receipt query
// without resending; and an admitted prompt never returns as unsent. The
// queue reservation orders an explicit navigation behind the creation's
// selection instead of being overtaken by it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ConversationPersistence,
	CreationAdmission,
	CreationOperation,
	CreationResolution,
	FirstPrompt,
	SelectionReservation,
	SelectionResult,
	SelectionState,
	SessionAddress,
	SessionHandle,
	SessionMetadata,
	SessionRef,
} from "../../../../src/core/index.ts";
import { clearSubmission, findSubmission, loadSubmissions, recordSubmission } from "../persist/submissions.ts";
import {
	bindPersistence,
	cancelPendingCreateView,
	checkSubmission,
	createAndSelect,
	moveSubmissionToDraft,
} from "./conversation.ts";
import { getStore } from "./store.tsx";

// ---------------------------------------------------------------------------
// Environment stubs: route writes, the republish scheduler, localStorage.
// ---------------------------------------------------------------------------

const replaceState = vi.fn();
const raf = vi.fn((cb: () => void) => {
	cb();
	return 1;
});

class MemoryLocalStorage {
	private map = new Map<string, string>();
	get length(): number {
		return this.map.size;
	}
	key(index: number): string | null {
		return [...this.map.keys()][index] ?? null;
	}
	getItem(key: string): string | null {
		return this.map.get(key) ?? null;
	}
	setItem(key: string, value: string): void {
		this.map.set(key, value);
	}
	removeItem(key: string): void {
		this.map.delete(key);
	}
	clear(): void {
		this.map.clear();
	}
}

let storage: MemoryLocalStorage;

beforeEach(() => {
	(globalThis as { window?: unknown }).window = {
		location: { pathname: "/" },
		history: { replaceState },
	};
	(globalThis as { document?: unknown }).document = { hidden: false };
	(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = raf;
	storage = new MemoryLocalStorage();
	(globalThis as { localStorage?: unknown }).localStorage = storage;
	// The store is a module singleton shared across tests; the submission
	// notices and the draft are per-test state.
	getStore().setState({ submissionNotices: [] });
	getStore().getState().setDraft({ kind: "idle" });
	raf.mockClear();
	replaceState.mockClear();
});

afterEach(() => {
	bindPersistence(null);
	delete (globalThis as { localStorage?: unknown }).localStorage;
});

// ---------------------------------------------------------------------------
// Scriptable persistence
// ---------------------------------------------------------------------------

const SESSION_REF: SessionRef = { projectId: "p", sessionId: "s-new", stem: "new-session" };

function metadataOf(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
	return {
		ref: SESSION_REF,
		leafId: null,
		name: "session",
		model: { provider: "test", modelId: "m" },
		thinkingLevel: "medium",
		isStreaming: false,
		isCompacting: false,
		stats: {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: { total: 0 },
			messages: 0,
		},
		contextUsage: null,
		pendingSteer: [],
		recoverableTurn: null,
		freshness: "current",
		...overrides,
	};
}

function makeHandle(address: SessionAddress): SessionHandle {
	const ref: SessionRef = { projectId: address.projectId, sessionId: "s-new", stem: address.stem };
	return {
		address,
		ref,
		snapshot: () => ({ metadata: metadataOf({ ref }), index: [] }),
		observe: () => () => {},
		async fetchEntries() {
			return [];
		},
		async fetchPayload() {
			return { state: "unavailable", revision: 0 };
		},
		watchPayload: () => () => {},
		async resume() {},
		async settled() {},
		release() {},
	} as unknown as SessionHandle;
}

/** A ConversationPersistence that records the lifecycle-relevant calls and
 *  lets each test settle admissions on its own schedule. */
class ScriptedPersistence implements ConversationPersistence {
	readonly events: string[] = [];
	private nextOp = 0;
	private readonly admissions = new Map<string, (admission: CreationAdmission) => void>();
	selectionState: SelectionState = { state: "none" };
	/** Override for selectSession / a filled reservation. */
	selectOutcome: SelectionResult | null = null;
	/** When set, fetchSession throws (a lost handle read). */
	fetchError = false;
	/** Reply factory for resolveCreation. */
	resolveReply: ((operationId: string) => CreationResolution) | null = null;

	async fetchSession(address: SessionAddress): Promise<SessionHandle> {
		this.events.push(`fetch:${address.stem}`);
		if (this.fetchError) throw new Error("fetch failed");
		return makeHandle(address);
	}

	async restoreSession(): Promise<SessionHandle | null> {
		return null;
	}

	createSession(_projectId: string, _firstPrompt: FirstPrompt): CreationOperation {
		const operationId = `op-${++this.nextOp}`;
		this.events.push(`create:${operationId}`);
		let settle!: (admission: CreationAdmission) => void;
		const admission = new Promise<CreationAdmission>((resolve) => {
			settle = resolve;
		});
		this.admissions.set(operationId, settle);
		return { operationId, admission };
	}

	/** Settle a pending creation's admission. */
	settle(operationId: string, admission: CreationAdmission): void {
		const settle = this.admissions.get(operationId);
		if (!settle) throw new Error(`no pending admission ${operationId}`);
		settle(admission);
	}

	async resolveCreation(operationId: string): Promise<CreationResolution> {
		this.events.push(`resolve:${operationId}`);
		return this.resolveReply?.(operationId) ?? { state: "pending" };
	}

	selected(): SessionHandle | null {
		return null;
	}

	selection(): SelectionState {
		return this.selectionState;
	}

	async resolveSelection(): Promise<SelectionResult | null> {
		return null;
	}

	private async doSelect(session: SessionHandle | null): Promise<SelectionResult> {
		if (this.selectOutcome) return this.selectOutcome;
		if (session === null) return { state: "detached", previous: null };
		this.selectionState = { state: "active", session, generation: 1, selectionId: "select-1" };
		return { state: "selected", session, generation: 1 };
	}

	async selectSession(session: SessionHandle | null): Promise<SelectionResult> {
		this.events.push(`select:${session === null ? "null" : session.ref.stem}`);
		return this.doSelect(session);
	}

	reserveSelection(): SelectionReservation {
		this.events.push("reserve");
		let settled = false;
		let resolveEntry!: (value: SelectionResult) => void;
		const entry = new Promise<SelectionResult>((resolve) => {
			resolveEntry = resolve;
		});
		return {
			select: (session) => {
				if (settled) return Promise.reject(new Error("Selection reservation was already settled"));
				settled = true;
				this.events.push(`reserved-select:${session === null ? "null" : session.ref.stem}`);
				void this.doSelect(session).then(resolveEntry, resolveEntry);
				return entry;
			},
			cancel: () => {
				if (settled) return;
				settled = true;
				this.events.push("reserve-cancel");
			},
		};
	}
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Seed the project's draft slot as the composer would have left it: the
 *  submitted text is removed before the request leaves; newer edits
 *  re-persist over it. */
function seedDraftSlot(projectId: string, text: string | null): void {
	const key = `pi-bridge:draft:p:${projectId}`;
	if (text === null) storage.removeItem(key);
	else storage.setItem(key, text);
}

const draftSlot = (projectId: string): string => `pi-bridge:draft:p:${projectId}`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("create/submission lifecycle (ADR 17)", () => {
	it("records the submission at initiation and consumes it on admission", async () => {
		const p = new ScriptedPersistence();
		bindPersistence(p);
		seedDraftSlot("p", null); // cleared before the request left

		const created = createAndSelect("p", "hello");
		await flushMicrotasks();
		// The record was written before admission settled, with the submitted
		// draft scope and revision.
		const record = findSubmission("op-1");
		expect(record).toMatchObject({ projectId: "p", scope: "p:p", text: "hello" });

		p.settle("op-1", { state: "admitted", ref: SESSION_REF, session: await p.fetchSession(SESSION_REF) });
		const outcome = await created;
		expect(outcome).toEqual({ state: "admitted" });
		// Admitted: the record is gone and the selection ran through the
		// reserved position.
		expect(loadSubmissions()).toEqual([]);
		expect(p.events).toEqual(["reserve", "create:op-1", "fetch:new-session", "reserved-select:new-session"]);
	});

	it("preserves newer draft edits on admission: only the submitted revision is consumed", async () => {
		const p = new ScriptedPersistence();
		bindPersistence(p);
		seedDraftSlot("p", null);

		const created = createAndSelect("p", "hello");
		await flushMicrotasks();
		// The user typed more while admission was in flight: the newer text is
		// newer work in the same slot.
		seedDraftSlot("p", "newer work");
		p.settle("op-1", { state: "admitted", ref: SESSION_REF, session: await p.fetchSession(SESSION_REF) });
		await created;

		expect(loadSubmissions()).toEqual([]);
		expect(storage.getItem(draftSlot("p"))).toBe("newer work");
	});

	it("rejects: the record clears and the draft restores only into a vacant slot", async () => {
		const p = new ScriptedPersistence();
		bindPersistence(p);
		seedDraftSlot("p", null);

		const created = createAndSelect("p", "hello");
		await flushMicrotasks();
		p.settle("op-1", { state: "rejected", error: "no auth" });
		expect(await created).toEqual({ state: "rejected", error: "no auth" });
		expect(loadSubmissions()).toEqual([]);
		// Vacant slot: the submitted text returns for retry.
		expect(storage.getItem(draftSlot("p"))).toBe("hello");

		// Newer work in the slot is never overwritten by the older text.
		const second = createAndSelect("p", "second prompt");
		await flushMicrotasks();
		seedDraftSlot("p", "newer work");
		p.settle("op-2", { state: "rejected", error: "no auth" });
		await second;
		expect(storage.getItem(draftSlot("p"))).toBe("newer work");
	});

	it("unknown admission keeps the record and surfaces the uncertainty", async () => {
		const p = new ScriptedPersistence();
		bindPersistence(p);
		seedDraftSlot("p", null);

		const created = createAndSelect("p", "hello");
		await flushMicrotasks();
		p.settle("op-1", { state: "unknown", operationId: "op-1", reason: "confirmation_lost" });
		expect(await created).toEqual({ state: "unknown" });

		// The record stands (a receipt query resolves it without resending) and
		// the reservation was released without selecting.
		expect(findSubmission("op-1")).toMatchObject({ text: "hello" });
		expect(p.events).toContain("reserve-cancel");
		expect(p.events).not.toContainEqual(expect.stringMatching(/^reserved-select/));
		const notice = getStore()
			.getState()
			.submissionNotices.find((n) => n.operationId === "op-1");
		expect(notice).toMatchObject({ kind: "unconfirmed", projectId: "p", preview: "hello" });
	});

	it("admitted but unopenable never returns the prompt as unsent", async () => {
		const p = new ScriptedPersistence();
		bindPersistence(p);
		seedDraftSlot("p", null);

		// The handle read was lost and the plain open fails too.
		p.fetchError = true;
		p.selectOutcome = { state: "failed", error: "prepare failed", previous: null };
		const created = createAndSelect("p", "hello");
		await flushMicrotasks();
		p.fetchError = false;
		p.settle("op-1", { state: "admitted", ref: SESSION_REF, session: null });
		const outcome = await created;
		// Admitted with the address: the draft is consumed and the session is
		// surfaced as openable instead.
		expect(outcome).toEqual({ state: "admitted", ref: SESSION_REF });
		expect(loadSubmissions()).toEqual([]);
		expect(storage.getItem(draftSlot("p"))).toBeNull();
		const notice = getStore()
			.getState()
			.submissionNotices.find((n) => n.operationId === "op-1");
		expect(notice).toMatchObject({ kind: "admitted-unopened", stem: SESSION_REF.stem });
	});

	it("cancelling the view intent during admission preserves the admitted run", async () => {
		const p = new ScriptedPersistence();
		bindPersistence(p);
		seedDraftSlot("p", null);

		const created = createAndSelect("p", "hello");
		await flushMicrotasks();
		// The user navigates while admission is in flight: the view intent is
		// cancelled, not the creation.
		cancelPendingCreateView();
		expect(p.events).toContain("reserve-cancel");
		p.settle("op-1", { state: "admitted", ref: SESSION_REF, session: await p.fetchSession(SESSION_REF) });
		const outcome = await created;

		// Nothing was selected for the new session; the prompt is in and the
		// session stays openable.
		expect(outcome).toEqual({ state: "admitted", ref: SESSION_REF });
		expect(p.events).not.toContainEqual(expect.stringMatching(/^reserved-select/));
		expect(p.events).not.toContainEqual(expect.stringMatching(/^select:/));
		expect(loadSubmissions()).toEqual([]);
		expect(storage.getItem(draftSlot("p"))).toBeNull();
		expect(
			getStore()
				.getState()
				.submissionNotices.find((n) => n.operationId === "op-1"),
		).toMatchObject({ kind: "admitted-unopened" });
	});

	it("resolves a reloaded submission by receipt query without resending", async () => {
		// A previous tab recorded the submission and died before the outcome.
		recordSubmission({
			operationId: "op-old",
			projectId: "p",
			scope: "p:p",
			text: "hello",
			submittedAt: 1,
		});
		seedDraftSlot("p", null);
		const p = new ScriptedPersistence();
		bindPersistence(p); // triggers the resolution loop

		await flushMicrotasks();
		expect(p.events).toContain("resolve:op-old");
		expect(p.events).not.toContainEqual(expect.stringMatching(/^create:/));

		// The daemon's receipt confirms admission: the record clears and the
		// session is surfaced as openable.
		p.resolveReply = () => ({ state: "admitted", ref: SESSION_REF, session: null });
		await checkSubmission("op-old");
		expect(findSubmission("op-old")).toBeNull();
		expect(
			getStore()
				.getState()
				.submissionNotices.find((n) => n.operationId === "op-old"),
		).toMatchObject({ kind: "admitted-unopened" });
	});

	it("a reload-time rejection restores the draft only where its revision applies", async () => {
		recordSubmission({
			operationId: "op-old",
			projectId: "p",
			scope: "p:p",
			text: "hello",
			submittedAt: 1,
		});
		seedDraftSlot("p", null);
		const p = new ScriptedPersistence();
		p.resolveReply = () => ({ state: "rejected", error: "no auth" });
		bindPersistence(p);
		await flushMicrotasks();

		expect(findSubmission("op-old")).toBeNull();
		expect(storage.getItem(draftSlot("p"))).toBe("hello");
	});

	it("a missing receipt after a daemon restart stays visibly unconfirmed", async () => {
		recordSubmission({
			operationId: "op-old",
			projectId: "p",
			scope: "p:p",
			text: "hello",
			submittedAt: 1,
		});
		const p = new ScriptedPersistence();
		// No receipt in this daemon lifetime: unknown, never rejected.
		p.resolveReply = () => ({
			state: "unknown",
			operationId: "op-old",
			reason: "receipt_missing",
		});
		bindPersistence(p);
		await flushMicrotasks();

		expect(findSubmission("op-old")).toMatchObject({ text: "hello" });
		expect(
			getStore()
				.getState()
				.submissionNotices.find((n) => n.operationId === "op-old"),
		).toMatchObject({ kind: "unconfirmed" });
	});

	it("move to draft acknowledges the loss: the text returns only into empty work", async () => {
		recordSubmission({
			operationId: "op-old",
			projectId: "p",
			scope: "p:p",
			text: "hello",
			submittedAt: 1,
		});
		getStore().getState().upsertSubmissionNotice({
			kind: "unconfirmed",
			operationId: "op-old",
			projectId: "p",
			preview: "hello",
			at: 1,
		});
		seedDraftSlot("p", null);
		// The tab sits on the project's home with an empty input.
		getStore().getState().setCurrentSession("p", null);

		moveSubmissionToDraft("op-old");
		expect(findSubmission("op-old")).toBeNull();
		expect(getStore().getState().submissionNotices).toEqual([]);
		// The project home with an empty input receives the text.
		const draft = getStore().getState().draft;
		expect(draft).toEqual({ kind: "compose", text: "hello" });

		// With newer work in the input, the older text does not displace it.
		recordSubmission({
			operationId: "op-2",
			projectId: "p",
			scope: "p:p",
			text: "second",
			submittedAt: 2,
		});
		getStore().getState().setDraft({ kind: "compose", text: "newer work" });
		moveSubmissionToDraft("op-2");
		expect(getStore().getState().draft).toEqual({ kind: "compose", text: "newer work" });
		expect(storage.getItem(draftSlot("p"))).toBeNull(); // nothing displaced
		clearSubmission("op-2");
	});
});
