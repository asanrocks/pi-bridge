// ADR 17 commit 1: a real Manager over a real SessionManager file. A store
// failure must roll back the candidate append, publish one source failure,
// write nothing further (including non-writing disposal), and leave a file
// that verified reopening can repair before a later append succeeds.

import { appendFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { type BridgeHarness, createBridgeHarness } from "./harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);

interface Harness {
	bridge: BridgeHarness;
	failures: Error[];
}

/** Replace the session store's write path for the next append(s). */
function injectPersistFailure(bridge: BridgeHarness, onWrite: () => void): void {
	(bridge.sessionManager as unknown as { _persist: (entry: unknown) => void })._persist = () => {
		onWrite();
		throw new Error("disk full");
	};
}

describe("store failure and verified reopen (ADR 17)", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) {
			const harness = harnesses.pop();
			if (!harness) continue;
			// A failed store must not take the ordinary dispose path (it would
			// emit a write-capable shutdown); disposeNonWriting is idempotent.
			await harness.bridge.manager.disposeNonWriting().catch(() => {});
			harness.bridge.faux.unregister();
			rmSync(harness.bridge.tempCwd, { recursive: true, force: true });
		}
	});

	const create = async (): Promise<Harness> => {
		const bridge = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("after failure")],
		});
		const failures: Error[] = [];
		bridge.manager.onSourceFailure((error) => failures.push(error));
		const harness = { bridge, failures };
		harnesses.push(harness);
		return harness;
	};

	const sessionPath = (bridge: BridgeHarness): string => {
		const path = bridge.sessionManager.getSessionFile();
		if (!path) throw new Error("expected a persisted session file");
		return path;
	};

	it("rolls back, reports once, and writes nothing more after a failed append", async () => {
		const { bridge, failures } = await create();
		const path = sessionPath(bridge);
		const before = readFileSync(path);
		const entriesBefore = Object.keys(bridge.manager.document.entries).length;

		let persistCalls = 0;
		injectPersistFailure(bridge, () => {
			persistCalls++;
		});

		await expect(bridge.manager.prompt("hello")).rejects.toThrow("disk full");

		expect(persistCalls).toBe(1);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.message).toBe("disk full");
		expect(bridge.sessionManager.isStoreFailed()).toBe(true);
		// The failed user message never becomes a rendered phantom entry.
		expect(Object.keys(bridge.manager.document.entries)).toHaveLength(entriesBefore);
		expect(
			Object.values(bridge.manager.document.entries).some(
				(entry) => entry.kind === "message" && JSON.stringify(entry.content).includes("hello"),
			),
		).toBe(false);
		// A later prompt is refused before any work.
		await expect(bridge.manager.prompt("again")).rejects.toThrow("disk full");
		expect(persistCalls).toBe(1);
		// No second session-file write may follow the failure.
		expect(readFileSync(path).equals(before)).toBe(true);

		// Non-writing disposal writes nothing either.
		await bridge.manager.disposeNonWriting();
		expect(readFileSync(path).equals(before)).toBe(true);
		expect(failures).toHaveLength(1);
	});

	it("repairs a partial tail on reopen and appends after it", async () => {
		const { bridge, failures } = await create();
		const path = sessionPath(bridge);
		const entriesBefore = bridge.sessionManager.getEntries().length;

		injectPersistFailure(bridge, () => {
			appendFileSync(path, '{"type":"message","id":"tail","parentId":');
		});

		await expect(bridge.manager.prompt("hello")).rejects.toThrow("disk full");
		expect(failures).toHaveLength(1);
		expect(bridge.sessionManager.getEntries()).toHaveLength(entriesBefore);
		expect(readFileSync(path, "utf8")).toContain('"id":"tail","parentId":');

		await bridge.manager.disposeNonWriting();

		// Verified reopen repairs the provably incomplete tail and keeps history.
		const reopened = await bridge.createManagerFor(path);
		try {
			expect(Object.keys(reopened.document.entries).length).toBe(entriesBefore);
			expect(readdirSync(dirname(path)).some((name) => name.includes(".corrupt-"))).toBe(true);

			const lengthBefore = readFileSync(path, "utf8").length;
			await reopened.prompt("recovered");
			expect(readFileSync(path, "utf8").length).toBeGreaterThan(lengthBefore);
		} finally {
			await reopened.dispose();
		}
	});

	it("reports a refused reopen instead of creating an empty session", async () => {
		const { bridge } = await create();
		const path = sessionPath(bridge);
		const original = readFileSync(path, "utf8");

		await bridge.manager.disposeNonWriting();

		// A complete but malformed record is corruption, never a truncation.
		appendFileSync(path, '{"type":"message", broken\n');

		await expect(bridge.createManagerFor(path)).rejects.toThrow(/Malformed session record/);
		expect(readFileSync(path, "utf8").startsWith(original)).toBe(true);
	});
});
