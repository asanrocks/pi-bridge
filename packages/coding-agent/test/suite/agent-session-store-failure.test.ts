// ADR 17 commit 5 (2b-iii): terminal store failure. A persistence error rolls
// the candidate append back and latches the store read-only; AgentSession then
// refuses every further append/publication/reconcile, aborts the run, and
// publishes exactly one source failure.

import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

	it("rolls back an initial write failure and reopens the partial file", () => {
		const dir = tempDir();
		const manager = SessionManager.create(dir, join(dir, "sessions"));
		const path = manager.getSessionFile();
		if (!path) throw new Error("expected an allocated session file");

		// The initial flush creates the file. Simulate a write that reaches disk
		// partially, then throws.
		const headerLine = JSON.stringify({
			type: "session",
			version: 3,
			id: manager.getSessionId(),
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: dir,
		});
		(manager as unknown as { _persist: (entry: unknown) => void })._persist = () => {
			writeFileSync(path, `${headerLine}\n{"type":"message","id":"pending","parentId":null,"timest`);
			throw new Error("disk full");
		};

		expect(() => manager.appendMessage(user("hello"))).toThrow("disk full");
		expect(manager.getEntries()).toHaveLength(0);
		expect(manager.getLeafId()).toBeNull();
		expect(manager.isStoreFailed()).toBe(true);

		// Verified reopen repairs the provably incomplete tail and appends again.
		const reopened = SessionManager.create(dir, join(dir, "sessions"));
		reopened.setSessionFile(path, { verified: true });
		expect(reopened.getEntries()).toHaveLength(0);
		expect(readdirSync(join(dir, "sessions")).some((name) => name.includes(".corrupt-"))).toBe(true);

		const id = reopened.appendMessage(user("recovered"));
		expect(reopened.getEntries()).toHaveLength(1);
		expect(reopened.getEntry(id)).toBeDefined();
	});

	it("rolls back a later append failure and reopens the partial tail", () => {
		const dir = tempDir();
		const manager = SessionManager.create(dir, join(dir, "sessions"));
		const firstId = manager.appendMessage(user("first"));
		const path = manager.getSessionFile();
		if (!path) throw new Error("expected an allocated session file");

		(manager as unknown as { _persist: (entry: unknown) => void })._persist = () => {
			appendFileSync(path, '{"type":"message","id":"tail","parentId":');
			throw new Error("disk full");
		};

		expect(() => manager.appendMessage(user("second"))).toThrow("disk full");
		expect(manager.getEntries()).toHaveLength(1);
		expect(manager.getLeafId()).toBe(firstId);

		const reopened = SessionManager.create(dir, join(dir, "sessions"));
		reopened.setSessionFile(path, { verified: true });
		expect(reopened.getEntries()).toHaveLength(1);
		expect(reopened.getLeafId()).toBe(firstId);
		expect(reopened.appendMessage(user("third"))).toBeTruthy();
	});

	it("keeps a complete record from a failed write only for verified reopen", () => {
		const dir = tempDir();
		const manager = SessionManager.create(dir, join(dir, "sessions"));
		manager.appendMessage(user("first"));
		const path = manager.getSessionFile();
		if (!path) throw new Error("expected an allocated session file");

		// The record reaches disk, then the call throws. Memory still rolls back:
		// what actually persisted is decided by verified reopen.
		const originalPersist = (manager as unknown as { _persist: (entry: unknown) => void })._persist.bind(manager);
		(manager as unknown as { _persist: (entry: unknown) => void })._persist = (entry) => {
			originalPersist(entry);
			throw new Error("sync failed");
		};

		expect(() => manager.appendMessage(user("written"))).toThrow("sync failed");
		expect(manager.getEntries()).toHaveLength(1);
		expect(readFileSync(path, "utf8")).toContain("written");

		const reopened = SessionManager.create(dir, join(dir, "sessions"));
		reopened.setSessionFile(path, { verified: true });
		expect(reopened.getEntries()).toHaveLength(2);
		expect(reopened.getEntries()[1]?.type).toBe("message");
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
