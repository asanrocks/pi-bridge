// ADR 17 step 15: the selection-queue reservation. Create-and-select reserves
// its position at initiation, so a selection issued while admission is in
// flight is ordered behind the creation's selection instead of being overtaken
// by it; a cancelled reservation releases the position without selecting.

import { afterEach, describe, expect, it } from "vitest";
import type { ServerPushMessage } from "../../src/core/index.ts";
import { createPersistenceClient } from "../../src/core/index.ts";
import { createPersistenceHarness, type PersistenceHarness } from "./persistence-harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);
const ADDRESS_A = { projectId: "test-project", stem: "test-session" };
const ADDRESS_B = { projectId: "test-project", stem: "reserved-session" };
const ADDRESS_C = { projectId: "test-project", stem: "later-session" };

describe("selection reservation (ADR 17)", () => {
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

	const select = async (
		h: PersistenceHarness,
		persistence: ReturnType<typeof createPersistenceClient>,
		handle: Awaited<ReturnType<typeof open>>,
	) => {
		const pending = persistence.selectSession(handle);
		await h.flushAsync();
		return pending;
	};

	/** Barriers in arrival order: each committed selection emits one
	 *  address-bearing initial-sync frame carrying its operation id. */
	const barriers = (h: PersistenceHarness): Array<{ kind: string; selectionId?: string }> => {
		const seen: Array<{ kind: string; selectionId?: string }> = [];
		h.client.addPushListener((msg: ServerPushMessage) => {
			const frame = msg as unknown as { kind?: string; selectionId?: string };
			if (frame.kind === "replace" || frame.kind === "patch")
				seen.push({ kind: frame.kind, selectionId: frame.selectionId });
		});
		return seen;
	};

	it("holds the queue until filled, then orders a later selection behind it", async () => {
		const h = await create();
		const persistence = createPersistenceClient(h.client);
		const a = await open(h, persistence);
		await select(h, persistence, a);
		const seen = barriers(h);

		// Initiation: the position is reserved but unfilled (admission is in
		// flight). A selection issued now must wait behind it.
		const reservation = persistence.reserveSelection();
		const gate = h.holdSelection();
		const later = persistence.selectSession(await open(h, persistence, ADDRESS_C));
		await h.flushAsync();
		let laterDone = false;
		void later.then(() => {
			laterDone = true;
		});
		await h.flushAsync();
		expect(laterDone).toBe(false); // the queue is held by the reservation
		expect(seen).toHaveLength(0); // nothing committed since the listener attached

		// Admission lands: the reserved selection fills the position and runs
		// first — gated host-side preparation proves the later one still waits.
		const reserved = reservation.select(await open(h, persistence, ADDRESS_B));
		await h.flushAsync();
		expect(laterDone).toBe(false);
		expect(seen).toHaveLength(0);

		gate.release();
		await h.flushAsync();
		expect(await reserved).toMatchObject({ state: "selected" });
		expect(await later).toMatchObject({ state: "selected" });
		expect(laterDone).toBe(true);
		// Commit order: the reserved selection's barrier precedes the later
		// one's — the creation cannot be overtaken by a navigation issued
		// during admission.
		expect(seen).toHaveLength(2);
		const ids = seen.map((b) => b.selectionId);
		expect(ids[0]).toBeDefined();
		expect(ids[0]).not.toBe(ids[1]);
	});

	it("releases the position on cancel without selecting", async () => {
		const h = await create();
		const persistence = createPersistenceClient(h.client);
		const a = await open(h, persistence);
		await select(h, persistence, a);
		const seen = barriers(h);

		const reservation = persistence.reserveSelection();
		// A pre-admission rejection: the later selection must not wait behind a
		// cancelled reservation.
		const laterHandle = await open(h, persistence, ADDRESS_C);
		const later = persistence.selectSession(laterHandle);
		reservation.cancel();
		await h.flushAsync();

		expect(await later).toMatchObject({ state: "selected" });
		expect(persistence.selected()).toBe(laterHandle);
		// Exactly one new barrier: the reservation selected nothing.
		expect(seen).toHaveLength(1);

		// A settled reservation cannot be filled afterwards.
		await expect(reservation.select(laterHandle)).rejects.toThrow(/settled/);
	});
});
