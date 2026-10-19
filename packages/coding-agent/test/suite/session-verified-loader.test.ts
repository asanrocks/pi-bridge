// ADR 17 commit 6: verified reopening. A complete session file must parse and
// validate record-by-record; only a provably incomplete final fragment after a
// valid prefix may be repaired, with an exact recovery copy. Complete but
// malformed or reference-broken records refuse the open and are left untouched.

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	loadEntriesVerified,
	SessionLoadError,
	SessionManager,
	validateSessionReferences,
} from "../../src/core/session-manager.ts";

const tempDirs: string[] = [];
function tempFile(name = "session.jsonl"): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-verified-"));
	tempDirs.push(dir);
	return join(dir, name);
}

const HEADER = JSON.stringify({
	type: "session",
	version: 3,
	id: "11111111-1111-1111-1111-111111111111",
	timestamp: "2026-01-01T00:00:00.000Z",
	cwd: "/tmp/verified",
});
const USER = JSON.stringify({
	type: "message",
	id: "user-1",
	parentId: null,
	timestamp: "2026-01-01T00:00:01.000Z",
	message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
});
const ASSISTANT = JSON.stringify({
	type: "message",
	id: "asst-1",
	parentId: "user-1",
	timestamp: "2026-01-01T00:00:02.000Z",
	message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 },
});

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("loadEntriesVerified (ADR 17)", () => {
	it("loads a valid file", () => {
		const path = tempFile();
		writeFileSync(path, `${HEADER}\n${USER}\n${ASSISTANT}\n`);
		const result = loadEntriesVerified(path);
		expect(result.entries).toHaveLength(3);
		expect(result.repair).toBeUndefined();
	});

	it("refuses a malformed complete line and leaves the file untouched", () => {
		const path = tempFile();
		const original = `${HEADER}\n${USER}\n{"type":"message", broken\n`;
		writeFileSync(path, original);
		expect(() => loadEntriesVerified(path)).toThrow(SessionLoadError);
		expect(readFileSync(path, "utf8")).toBe(original);
	});

	it("refuses an invalid header", () => {
		const path = tempFile();
		writeFileSync(path, `${JSON.stringify({ type: "not-session" })}\n`);
		expect(() => loadEntriesVerified(path)).toThrow(/no valid header/);
	});

	it("refuses duplicate ids", () => {
		const path = tempFile();
		writeFileSync(path, `${HEADER}\n${USER}\n${USER}\n`);
		expect(() => loadEntriesVerified(path)).toThrow(/Duplicate session entry id/);
	});

	it("refuses a structurally invalid complete final record instead of repairing it", () => {
		const path = tempFile();
		const original = `${HEADER}\n${USER}\n{"type":"bogus"}`;
		writeFileSync(path, original);
		expect(() => loadEntriesVerified(path)).toThrow(/unsupported type/);
		expect(readFileSync(path, "utf8")).toBe(original);
	});

	it("preserves a complete final record without a newline and normalizes the delimiter", () => {
		const path = tempFile();
		writeFileSync(path, `${HEADER}\n${USER}\n${ASSISTANT}`);
		const result = loadEntriesVerified(path);
		expect(result.entries).toHaveLength(3);
		expect(result.repair).toBeUndefined();
		expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
	});

	it("repairs only an incomplete unterminated final fragment, with a recovery copy", () => {
		const path = tempFile();
		writeFileSync(path, `${HEADER}\n${USER}\n{"type":"message","id":"asst-1","parentId":"user-1"`);
		const result = loadEntriesVerified(path);
		expect(result.entries).toHaveLength(2);
		expect(result.repair).toBeDefined();
		expect(result.repair?.discardedBytes).toBeGreaterThan(0);
		expect(readFileSync(result.repair?.backupPath as string, "utf8")).toContain("asst-1");
		expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
		// The backup is not a `.jsonl` file, so discovery does not see it.
		const names = readdirSync(join(path, ".."));
		expect(names.some((name) => name.endsWith(".jsonl") && name !== "session.jsonl")).toBe(false);
	});
});

describe("validateSessionReferences (ADR 17)", () => {
	const entry = (over: Record<string, unknown>): never => over as never;

	it("accepts sound references", () => {
		const entries = [
			entry({ type: "message", id: "a", parentId: null, timestamp: "t" }),
			entry({ type: "message", id: "b", parentId: "a", timestamp: "t" }),
			entry({ type: "label", id: "c", parentId: "b", timestamp: "t", targetId: "a", label: "x" }),
		];
		expect(validateSessionReferences(entries)).toBeNull();
	});

	it("rejects a missing or forward parent", () => {
		const entries = [
			entry({ type: "message", id: "a", parentId: null, timestamp: "t" }),
			entry({ type: "message", id: "b", parentId: "missing", timestamp: "t" }),
		];
		expect(validateSessionReferences(entries)).toMatch(/missing or forward parent/);
	});

	it("rejects a label targeting a future entry", () => {
		const entries = [
			entry({ type: "label", id: "l", parentId: null, timestamp: "t", targetId: "later", label: "x" }),
			entry({ type: "message", id: "later", parentId: "l", timestamp: "t" }),
		];
		expect(validateSessionReferences(entries)).toMatch(/targets a missing or forward entry/);
	});

	it("rejects an off-path compaction boundary", () => {
		const entries = [
			entry({ type: "message", id: "a", parentId: null, timestamp: "t" }),
			entry({ type: "message", id: "b", parentId: "a", timestamp: "t" }),
			entry({ type: "compaction", id: "c", parentId: "a", timestamp: "t", firstKeptEntryId: "b" }),
		];
		expect(validateSessionReferences(entries)).toMatch(/off-path firstKeptEntryId/);
	});
});

describe("SessionManager verified resume (ADR 17)", () => {
	it("refuses a malformed file without replacing it with an empty session", () => {
		const path = tempFile();
		const original = `${HEADER}\n${USER}\nnot json\n`;
		writeFileSync(path, original);
		const manager = SessionManager.inMemory("/tmp/verified");
		expect(() => manager.setSessionFile(path, { verified: true })).toThrow(SessionLoadError);
		expect(readFileSync(path, "utf8")).toBe(original);
	});

	it("loads a valid file and rejects broken references", () => {
		const good = tempFile("good.jsonl");
		writeFileSync(good, `${HEADER}\n${USER}\n${ASSISTANT}\n`);
		const manager = SessionManager.inMemory("/tmp/verified");
		manager.setSessionFile(good, { verified: true });
		expect(manager.getEntries()).toHaveLength(2);

		const broken = tempFile("broken.jsonl");
		writeFileSync(broken, `${HEADER}\n${USER}\n${JSON.stringify({ ...JSON.parse(ASSISTANT), parentId: "ghost" })}\n`);
		const other = SessionManager.inMemory("/tmp/verified");
		expect(() => other.setSessionFile(broken, { verified: true })).toThrow(/missing or forward parent/);
	});
});
