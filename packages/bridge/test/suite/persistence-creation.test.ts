// ADR 17 step 10: daemon-owned creation receipts at the portable client
// boundary. Admission is a retained receipt, not a local guess: equal repeat
// requests join, a lost reply is unknown (never rejected), a failed handle
// read after admission cannot relabel the prompt, and `resolveCreation`
// queries the host instead of resending.

import { describe, expect, it } from "vitest";
import type { BridgeClient, CreationReceipt, EntryReference } from "../../src/core/index.ts";
import { createPersistenceClient } from "../../src/core/index.ts";

const SESSION_REF = { projectId: "test-project", sessionId: "s1", stem: "test-session" };

interface StubState {
	newSessionCalls: Array<Record<string, unknown>>;
	newSessionReply: unknown;
	fetchSessionFails?: boolean;
	resolveCalls: string[];
	resolveReply: unknown;
}

function metadata(_index: readonly EntryReference[]) {
	return {
		ref: SESSION_REF,
		name: "session",
		model: { provider: "test", modelId: "test-model" },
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
		freshness: "current" as const,
	};
}

function stubClient(state: StubState): BridgeClient {
	return {
		addPushListener: () => () => {},
		addDisconnectListener: () => () => {},
		newSession: async (_projectId: string, _text: string, options?: Record<string, unknown>) => {
			state.newSessionCalls.push(options ?? {});
			return state.newSessionReply;
		},
		fetchSession: async () => {
			if (state.fetchSessionFails) throw new Error("transport closed");
			return { ok: true, session: SESSION_REF, metadata: metadata([]), index: [], version: 1 };
		},
		resolveCreation: async (operationId: string) => {
			state.resolveCalls.push(operationId);
			return { ok: true, receipt: state.resolveReply };
		},
		observe: async () => ({ ok: false, error: "unused" }),
		unobserve: async () => ({ ok: true }),
		detach: async () => ({ ok: true }),
		openSession: async () => ({ ok: true }),
		watchPayload: async () => ({ ok: false, error: "unused" }),
		unwatchPayload: async () => ({ ok: true }),
	} as unknown as BridgeClient;
}

const freshState = (overrides: Partial<StubState> = {}): StubState => ({
	newSessionCalls: [],
	newSessionReply: { ok: true, session: SESSION_REF },
	resolveCalls: [],
	resolveReply: null,
	...overrides,
});

describe("creation receipts (ADR 17)", () => {
	it("assigns creation operation ids unique across instances and reloads", async () => {
		// The daemon keys receipts by operation id for its whole lifetime, so two
		// tabs (or a reloaded tab) using instance-local counters would collide and
		// a conflicting prompt would be rejected as a duplicate operation.
		const first = createPersistenceClient(stubClient(freshState()));
		const second = createPersistenceClient(stubClient(freshState()));
		const ids = new Set<string>();
		for (const persistence of [first, second, first]) {
			const operation = persistence.createSession("test-project", { text: "hello" });
			expect(operation.operationId).toMatch(/^creation-/);
			ids.add(operation.operationId);
			await operation.admission;
		}
		expect(ids.size).toBe(3);
	});
	it("sends its operation id and returns an admitted operation with a read handle", async () => {
		const state = freshState();
		const persistence = createPersistenceClient(stubClient(state));
		const operation = persistence.createSession("test-project", { text: "hello" });
		expect(operation.operationId).toMatch(/^creation-/);

		const admission = await operation.admission;
		expect(admission).toMatchObject({ state: "admitted", ref: SESSION_REF });
		if (admission.state === "admitted") expect(admission.session?.ref.sessionId).toBe("s1");
		expect(state.newSessionCalls[0]?.operationId).toBe(operation.operationId);
		// Creation does not select: the receipt is independent of attachment.
		expect(persistence.selection()).toEqual({ state: "none" });
	});

	it("never labels an admitted prompt rejected when the handle read fails", async () => {
		const state = freshState({ fetchSessionFails: true });
		const persistence = createPersistenceClient(stubClient(state));
		const admission = await persistence.createSession("test-project", { text: "hello" }).admission;
		expect(admission).toMatchObject({ state: "admitted", ref: SESSION_REF });
		if (admission.state === "admitted") expect(admission.session).toBeNull();
	});

	it("reports a rejected creation and retains it locally", async () => {
		const state = freshState({ newSessionReply: { ok: false, error: "Unknown project: nope" } });
		const persistence = createPersistenceClient(stubClient(state));
		const operation = persistence.createSession("nope", { text: "hello" });
		expect(await operation.admission).toEqual({ state: "rejected", error: "Unknown project: nope" });
		// A local receipt answers without querying the host again.
		const before = state.resolveCalls.length;
		expect(await persistence.resolveCreation(operation.operationId)).toMatchObject({ state: "rejected" });
		expect(state.resolveCalls.length).toBe(before);
	});

	it("treats a lost admission reply as unknown and confirms it from the host receipt", async () => {
		const state = freshState({ newSessionReply: { ok: true } });
		const persistence = createPersistenceClient(stubClient(state));
		const operation = persistence.createSession("test-project", { text: "hello" });
		expect(await operation.admission).toEqual({
			state: "unknown",
			operationId: operation.operationId,
			reason: "confirmation_lost",
		});

		// The daemon lifetime retained the receipt: the query confirms admission
		// without resending the prompt.
		state.resolveReply = { state: "admitted", session: SESSION_REF } satisfies CreationReceipt;
		const created = state.newSessionCalls.length;
		const resolved = await persistence.resolveCreation(operation.operationId);
		expect(resolved).toMatchObject({ state: "admitted", ref: SESSION_REF });
		expect(state.newSessionCalls.length).toBe(created);
		expect(state.resolveCalls).toEqual([operation.operationId]);
	});

	it("maps a missing receipt to unknown and a pending receipt to pending", async () => {
		const state = freshState({ newSessionReply: { ok: true, session: SESSION_REF } });
		const persistence = createPersistenceClient(stubClient(state));

		// A receipt from another daemon lifetime (absent) is unknown, not rejected.
		expect(await persistence.resolveCreation("from-a-previous-daemon")).toEqual({
			state: "unknown",
			operationId: "from-a-previous-daemon",
			reason: "receipt_missing",
		});

		state.resolveReply = { state: "pending" } satisfies CreationReceipt;
		expect(await persistence.resolveCreation("still-opening")).toEqual({ state: "pending" });
	});

	it("treats a host receipt for a pending operation as pending, and a rejected one as rejected", async () => {
		const state = freshState({ newSessionReply: { ok: true } });
		const persistence = createPersistenceClient(stubClient(state));
		const operation = persistence.createSession("test-project", { text: "hello" });
		await operation.admission;

		state.resolveReply = { state: "rejected", error: "no auth" } satisfies CreationReceipt;
		expect(await persistence.resolveCreation(operation.operationId)).toEqual({
			state: "rejected",
			error: "no auth",
		});
	});
});
