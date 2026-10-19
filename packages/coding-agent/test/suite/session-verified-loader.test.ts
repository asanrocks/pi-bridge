// ADR 17 commit 6: verified reopening. A complete session file must parse and
// validate record-by-record; only a provably incomplete final fragment after a
// valid prefix may be repaired, with an exact recovery copy. Complete but
// malformed or reference-broken records refuse the open and are left untouched.

import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	classifyJsonFragment,
	loadEntriesVerified,
	migrateSessionEntries,
	normalizeFinalDelimiter,
	SessionLoadError,
	SessionManager,
	truncateRejectedTail,
	validateMigratedEntries,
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

	it("refuses a malformed unterminated final record instead of truncating evidence", () => {
		const path = tempFile();
		const original = `${HEADER}\n${USER}\n{"type":"message","id":nope`;
		writeFileSync(path, original);
		expect(() => loadEntriesVerified(path)).toThrow(/Malformed unterminated final record/);
		expect(readFileSync(path, "utf8")).toBe(original);
	});

	it("repairs a fragment truncated in a string, number, or literal", () => {
		for (const tail of ['{"type":"message","id":"ab', '{"type":"message","n":12', '{"x":tru']) {
			const path = tempFile();
			writeFileSync(path, `${HEADER}\n${USER}\n${tail}`);
			const result = loadEntriesVerified(path);
			expect(result.entries).toHaveLength(2);
			expect(result.repair?.discardedBytes).toBeGreaterThan(0);
		}
	});

	it("refuses a repair when the file changed after it was read", () => {
		const path = tempFile();
		const original = `${HEADER}\n${USER}\n{"type":"message","id":"ab`;
		writeFileSync(path, original);
		// Another writer appends between the read and the truncation.
		writeFileSync(path, `${original} more`);
		expect(() => truncateRejectedTail(path, original, original.length)).toThrow(/changed during repair/);
	});

	it("refuses to normalize a delimiter when the file changed after it was read", () => {
		const path = tempFile();
		const original = `${HEADER}\n${USER}\n${ASSISTANT}`;
		writeFileSync(path, original);
		writeFileSync(path, `${original}\n`);
		expect(() => normalizeFinalDelimiter(path, original)).toThrow(/changed during normalization/);
	});

	it("preserves a complete final record and appends after normalizing it", () => {
		const path = tempFile();
		writeFileSync(path, `${HEADER}\n${USER}\n${ASSISTANT}`);
		expect(loadEntriesVerified(path).entries).toHaveLength(3);

		appendFileSync(
			path,
			`${JSON.stringify({
				type: "message",
				id: "user-2",
				parentId: "asst-1",
				timestamp: "2026-01-01T00:00:03.000Z",
				message: { role: "user", content: [{ type: "text", text: "next" }], timestamp: 3 },
			})}\n`,
		);
		expect(loadEntriesVerified(path).entries).toHaveLength(4);
	});
});

describe("classifyJsonFragment (ADR 17)", () => {
	it("distinguishes incomplete prefixes from malformed input", () => {
		expect(classifyJsonFragment('{"a":')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":1')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":[1,2')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":"x')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":-')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":1.')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":1e')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":tru')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":"\\')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":"\\u12')).toBe("incomplete");

		expect(classifyJsonFragment('{"a": nope')).toBe("invalid");
		expect(classifyJsonFragment('{"a":1,')).toBe("incomplete");
		expect(classifyJsonFragment('{"a":1}}')).toBe("invalid");
		expect(classifyJsonFragment('{"a":"\\q"}')).toBe("invalid");
		expect(classifyJsonFragment("[]extra")).toBe("invalid");
		expect(classifyJsonFragment("   ")).toBe("invalid");
		expect(classifyJsonFragment('{"a":1}')).toBe("complete");
	});

	it("treats a trailing comma as still incomplete rather than malformed", () => {
		// `{"a":1,` can still become a member, so it is a truncation, not corruption.
		expect(classifyJsonFragment('{"a":1,')).toBe("incomplete");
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

	it("allows an omitted branch-summary source but rejects an empty fromId", () => {
		const base = [entry({ type: "message", id: "a", parentId: null, timestamp: "t" })];
		// A branched/exported file may omit the abandoned path entirely.
		expect(
			validateSessionReferences([
				...base,
				entry({ type: "branch_summary", id: "b", parentId: "a", timestamp: "t", fromId: "gone", summary: "s" }),
			]),
		).toBeNull();
		expect(
			validateSessionReferences([
				...base,
				entry({ type: "branch_summary", id: "c", parentId: "a", timestamp: "t", fromId: "root", summary: "s" }),
			]),
		).toBeNull();
		expect(
			validateSessionReferences([
				...base,
				entry({ type: "branch_summary", id: "d", parentId: "a", timestamp: "t", fromId: "", summary: "s" }),
			]),
		).toMatch(/empty fromId/);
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

	it("refuses a failed store before mutating the loaded session", () => {
		const dir = tempFile("first.jsonl");
		writeFileSync(dir, `${HEADER}\n${USER}\n`);
		const other = tempFile("second.jsonl");
		writeFileSync(other, `${HEADER}\n${USER}\n${ASSISTANT}\n`);

		const manager = SessionManager.inMemory("/tmp/verified");
		manager.setSessionFile(dir, { verified: true });
		// Latch a failure, then attempt a switch: the refused switch must not
		// leave the manager holding the other session's entries.
		(manager as unknown as { _latchStoreFailure: (error: unknown) => Error })._latchStoreFailure(
			new Error("disk full"),
		);
		expect(() => manager.setSessionFile(other, { verified: true })).toThrow("disk full");
		expect(manager.getEntries()).toHaveLength(1);
	});
});

describe("verified migration (ADR 17)", () => {
	const V1_HEADER = JSON.stringify({
		type: "session",
		version: 1,
		id: "22222222-2222-2222-2222-222222222222",
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd: "/tmp/verified",
	});

	it("validates migration output before rewriting a v1 file", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-migrate-"));
		tempDirs.push(dir);
		const path = join(dir, "v1.jsonl");
		// The label's target never exists, which only reference validation can see.
		const original = `${V1_HEADER}\n${JSON.stringify({ type: "label", timestamp: "2026-01-01T00:00:01.000Z", targetId: "ghost", label: "x" })}\n`;
		writeFileSync(path, original);

		const manager = SessionManager.create(dir, join(dir, "sessions"));
		expect(() => manager.setSessionFile(path, { verified: true })).toThrow(/missing or forward entry/);
		// The refused migration left the version-1 evidence untouched.
		expect(readFileSync(path, "utf8")).toBe(original);
	});

	it("migrates and validates a sound v1 file once", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-migrate-"));
		tempDirs.push(dir);
		const path = join(dir, "v1.jsonl");
		const v1 = [
			V1_HEADER,
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
			}),
		];
		writeFileSync(path, `${v1.join("\n")}\n`);

		const manager = SessionManager.create(dir, join(dir, "sessions"));
		manager.setSessionFile(path, { verified: true });
		expect(manager.getEntries()).toHaveLength(1);

		const rewritten = readFileSync(path, "utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(rewritten[0].version).toBe(3);
		expect(typeof rewritten[1].id).toBe("string");
		// Migration is idempotent on the rewritten file.
		expect(loadEntriesVerified(path).entries).toHaveLength(2);
	});

	it("validates envelope and ids on migrated entries", () => {
		const entries = [
			JSON.parse(V1_HEADER),
			{ type: "message", timestamp: "t", message: { role: "user", content: [], timestamp: 1 } },
		];
		expect(migrateSessionEntries(entries)).toBe(true);
		expect(validateMigratedEntries(entries)).toBeNull();

		const broken = [JSON.parse(V1_HEADER), { type: "bogus", timestamp: "t" }];
		expect(migrateSessionEntries(broken)).toBe(true);
		expect(validateMigratedEntries(broken)).toMatch(/unsupported type/);
	});
});
