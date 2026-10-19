// ADR 17 step 9: atomic selection, cancellation, and reconnect over the
// serialized link. A selection prepares the target while the current
// attachment stays live, commits on the address-bearing barrier, suspends the
// previous handle's demand instead of releasing it, and is cancellable before
// or after the swap. A lost outcome is unconfirmed, never an implicit success.

import { afterEach, describe, expect, it } from "vitest";
import type { ServerPushMessage } from "../../src/core/index.ts";
import { createPersistenceClient } from "../../src/core/index.ts";
import { createPersistenceHarness, type PersistenceHarness } from "./persistence-harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);
const ADDRESS_A = { projectId: "test-project", stem: "test-session" };
const ADDRESS_B = { projectId: "test-project", stem: "other-session" };

describe("atomic selection (ADR 17)", () => {
	const harnesses: PersistenceHarness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const create = async (): Promise<PersistenceHarness> => {
		const h = await createPersistenceHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(h);
		return h;
	};

	const open = async (
		h: PersistenceHarness,
		persistence: ReturnType<typeof createPersistenceClient>,
		address = ADDRESS_A,
	) => {
		const pending = persistence.fetchSession(address);
		await h.flushAsync();
		return pending;
	};

	const barriers = (h: PersistenceHarness): Array<{ kind: string; selectionId?: string }> => {
		const seen: Array<{ kind: string; selectionId?: string }> = [];
		h.client.addPushListener((msg: ServerPushMessage) => {
			const frame = msg as unknown as { kind?: string; selectionId?: string };
			if (frame.kind === "replace" || frame.kind === "patch")
				seen.push({ kind: frame.kind, selectionId: frame.selectionId });
		});
		return seen;
	};

	it("commits on the barrier naming its own selection operation", async () => {
		const h = await create();
		const persistence = createPersistenceClient(h.client);
		const a = await open(h, persistence);
		const seen = barriers(h);

		const result = persistence.selectSession(a);
		await h.flushAsync();
		expect(await result).toMatchObject({ state: "selected" });
		expect(seen).toHaveLength(1);
		expect(seen[0]?.selectionId).toBeDefined();

		const selection = persistence.selection();
		expect(selection.state).toBe("active");
		if (selection.state === "active") {
			expect(selection.selectionId).toBe(seen[0]?.selectionId);
			expect(selection.generation).toBe(1);
		}
		// The client believes it is attached, and the host agrees.
		expect(h.connection.attachedManager).not.toBeNull();
	});

	it("prepares the next session while the current one stays attached, then swaps", async () => {
		const h = await create();
		const persistence = createPersistenceClient(h.client);
		const a = await open(h, persistence);
		const selectedA = persistence.selectSession(a);
		await h.flushAsync();
		await selectedA;

		const b = await open(h, persistence, ADDRESS_B);
		const gate = h.holdSelection();
		const selecting = persistence.selectSession(b);
		await h.flushAsync();

		// Preparation is in flight: A is still the selected, attached session.
		expect(persistence.selected()).toBe(a);
		expect(h.connection.attachedManager).not.toBeNull();
		expect(persistence.selection()).toMatchObject({ state: "active" });

		gate.release();
		await h.flushAsync();
		expect(await selecting).toMatchObject({ state: "selected" });

		// The swap suspended A's demand without releasing it.
		expect(persistence.selected()).toBe(b);
		expect(a.released).toBe(false);
		expect(a.snapshot().metadata.freshness).toBe("suspended");
		// Reselecting A refreshes rather than resuming stale state.
		const back = persistence.selectSession(a);
		await h.flushAsync();
		expect(await back).toMatchObject({ state: "selected" });
		expect(a.snapshot().metadata.freshness).toBe("current");
	});

	it("cancels an attempt before the swap when its target is released", async () => {
		const h = await create();
		const persistence = createPersistenceClient(h.client);
		const a = await open(h, persistence);
		const first = persistence.selectSession(a);
		await h.flushAsync();
		await first;

		const b = await open(h, persistence, ADDRESS_B);
		const gate = h.holdSelection();
		const selecting = persistence.selectSession(b);
		await h.flushAsync();
		b.release();
		await h.flushAsync();

		gate.release();
		await h.flushAsync();
		const result = await selecting;
		expect(result).toMatchObject({ state: "cancelled", stage: "before_commit" });
		// A was never disturbed: still selected and current.
		expect(persistence.selected()).toBe(a);
		expect(a.snapshot().metadata.freshness).toBe("current");
	});

	it("detaches and selects nothing when the selected handle is released", async () => {
		const h = await create();
		const persistence = createPersistenceClient(h.client);
		const a = await open(h, persistence);
		const selecting = persistence.selectSession(a);
		await h.flushAsync();
		await selecting;

		a.release();
		await h.flushAsync();
		expect(persistence.selected()).toBeNull();
		expect(persistence.selection()).toEqual({ state: "none" });
		expect(h.connection.attachedManager).toBeNull();
		// The run is not cancelled: the handle never aborts the session.
		expect(h.manager.document.status.isStreaming).toBe(false);
	});

	it("suspends the previous handle when selecting null, and keeps it readable", async () => {
		const h = await create();
		const persistence = createPersistenceClient(h.client);
		const a = await open(h, persistence);
		const selecting = persistence.selectSession(a);
		await h.flushAsync();
		await selecting;

		const detached = persistence.selectSession(null);
		await h.flushAsync();
		expect(await detached).toMatchObject({ state: "detached" });
		expect(persistence.selection()).toEqual({ state: "none" });
		expect(a.released).toBe(false);
		expect(a.snapshot().metadata.freshness).toBe("suspended");
		expect(a.snapshot().index.length).toBeGreaterThan(0);
		await expect(a.fetchEntries([a.snapshot().index[0]!])).resolves.toBeDefined();
	});

	it("reports an unconfirmed outcome on transport loss during a selection and blocks retries", async () => {
		const h = await create();
		const persistence = createPersistenceClient(h.client);
		const a = await open(h, persistence);
		const first = persistence.selectSession(a);
		await h.flushAsync();
		await first;

		const b = await open(h, persistence, ADDRESS_B);
		const gate = h.holdSelection();
		const selecting = persistence.selectSession(b);
		await h.flushAsync();
		// The transport drops while the host is preparing: the outcome is unknown.
		h.client.disconnect();
		const result = await selecting;
		expect(result.state).toBe("unconfirmed");
		expect(persistence.selection()).toMatchObject({ state: "unconfirmed" });

		// Further attempts are refused until the caller resolves the uncertainty.
		const blocked = await persistence.selectSession(b);
		expect(blocked.state).toBe("unconfirmed");
		persistence.resolveSelection();
		gate.release();
		await h.flushAsync();
		// Reconciliation restores the confirmed selection it still holds.
		expect(persistence.selection()).toMatchObject({ state: "active" });
	});

	it("rejects a command from a superseded attachment before it has any effect", async () => {
		const h = await create();
		const persistence = createPersistenceClient(h.client);
		const a = await open(h, persistence);
		const selecting = persistence.selectSession(a);
		await h.flushAsync();
		await selecting;
		const firstSelection = persistence.selection();
		const staleId = firstSelection.state === "active" ? firstSelection.selectionId : undefined;
		expect(staleId).toBeDefined();

		// A second selection commits a new attachment.
		const b = await open(h, persistence, ADDRESS_B);
		const gate = h.holdSelection();
		const switching = persistence.selectSession(b);
		await h.flushAsync();
		gate.release();
		await h.flushAsync();
		await switching;

		// A command still carrying the superseded selection id is refused.
		const call = (h.client as unknown as { call: (body: unknown) => Promise<unknown> }).call.bind(h.client);
		const reply = (await call({ verb: "prompt", text: "stale", selectionId: staleId })) as unknown as {
			ok: boolean;
			error?: string;
		};
		expect(reply.ok).toBe(false);
		expect(reply.error).toContain("Selection changed");
	});
});
