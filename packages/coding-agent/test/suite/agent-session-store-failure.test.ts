// ADR 17 commit 5 (2b-iii): terminal store failure. A persistence error rolls
// the candidate append back and latches the store read-only; AgentSession then
// refuses every further append/publication/reconcile, aborts the run, and
// publishes exactly one source failure.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-store-failure-"));
	dirs.push(dir);
	return dir;
}

function user(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

afterEach(() => {
	while (dirs.length > 0) {
		const dir = dirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("SessionManager store failure (ADR 17)", () => {
	it("rolls back the candidate append and latches the first failure", () => {
		const dir = tempDir();
		const manager = SessionManager.create(dir, join(dir, "sessions"));
		manager.appendMessage(user("first"));

		const leafBefore = manager.getLeafId();
		const entriesBefore = manager.getEntries().length;
		let persistCalls = 0;
		(manager as unknown as { _persist: (entry: unknown) => void })._persist = () => {
			persistCalls++;
			throw new Error("disk full");
		};

		expect(() => manager.appendMessage(user("second"))).toThrow("disk full");
		expect(persistCalls).toBe(1);
		expect(manager.getEntries()).toHaveLength(entriesBefore);
		expect(manager.getLeafId()).toBe(leafBefore);
		expect(manager.isStoreFailed()).toBe(true);
		expect(manager.getStoreFailure()?.message).toBe("disk full");

		// Read-only: further appends fail with the latched error, no new write.
		expect(() => manager.appendMessage(user("third"))).toThrow("disk full");
		expect(persistCalls).toBe(1);
		expect(manager.getEntries()).toHaveLength(entriesBefore);
	});
});

describe("AgentSession store failure (ADR 17)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("latches, reports one source failure, and refuses further work", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		const manager = harness.sessionManager as unknown as {
			appendMessage: (message: { role?: string }, id?: string) => string;
		};
		const original = manager.appendMessage.bind(harness.sessionManager);
		manager.appendMessage = (message, id) => {
			if (message.role === "assistant") throw new Error("write failed");
			return original(message, id);
		};

		harness.setResponses([fauxAssistantMessage("hello")]);
		await expect(harness.session.prompt("hi")).rejects.toThrow("write failed");

		const failures = harness.eventsOfType("source_failure");
		const abandonments = harness.eventsOfType("entries_abandoned");
		expect(harness.session.isStoreFailed()).toBe(true);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.error).toBe("write failed");
		// The assistant reservation was abandoned and no durable assistant entry
		// was recorded by this turn.
		expect(abandonments.length).toBeGreaterThanOrEqual(1);
		expect(
			harness.sessionManager
				.getEntries()
				.some((entry) => entry.type === "message" && entry.message.role === "assistant"),
		).toBe(false);

		// A later prompt is refused before any work.
		await expect(harness.session.prompt("again")).rejects.toThrow("write failed");
		expect(failures).toHaveLength(1);
	});
});
