// Session-storage exclusion (ADR 18): a lock is bound to a live process, not
// to a Daemon registration, so a disconnected Worker that keeps executing
// still excludes a second owner. These tests use real database locks and a real
// child process because an in-memory registry cannot prove either property.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireStorageLock, storageLockPath } from "../../src/host/storage-lock.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

function tempRoot(): { root: string; agentDir: string; sessionDir: string } {
	const root = mkdtempSync(join(tmpdir(), "pi-bridge-lock-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const sessionDir = join(agentDir, "sessions", "--project--");
	mkdirSync(sessionDir, { recursive: true });
	return { root, agentDir, sessionDir };
}

describe("Session storage lock", () => {
	it("excludes a second owner of one Session directory", async () => {
		const { sessionDir } = tempRoot();
		const path = storageLockPath(sessionDir);
		const first = await acquireStorageLock(sessionDir);
		cleanups.push(() => first.release());

		await expect(acquireStorageLock(sessionDir)).rejects.toThrow(/already served by a live/);

		// Release frees the directory for a successor. The database file remains:
		// it is coordination state, not ownership.
		await first.release();
		expect(existsSync(path)).toBe(true);
		const second = await acquireStorageLock(sessionDir);
		await second.release();
	});

	it("does not confuse distinct storage roots", async () => {
		// Two isolated execution environments do not contend, even when their
		// layouts look alike.
		const one = tempRoot();
		const two = tempRoot();
		const first = await acquireStorageLock(one.sessionDir);
		const second = await acquireStorageLock(two.sessionDir);
		cleanups.push(() => first.release());
		cleanups.push(() => second.release());
		await first.release();
		await second.release();
	});

	it("keeps the lock path independent of TMPDIR", () => {
		const { root, sessionDir } = tempRoot();
		const before = storageLockPath(sessionDir);
		const previous = process.env.TMPDIR;
		process.env.TMPDIR = join(root, "elsewhere");
		try {
			expect(storageLockPath(sessionDir)).toBe(before);
			expect(before).toContain("pi-bridge-locks");
			expect(before).not.toContain(join(root, "elsewhere"));
		} finally {
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
		}
	});

	it("contends for one storage reached through a symlink", async () => {
		// The lock names the storage, not the path spelling: a symlinked Project
		// or agent root must not produce a second owner.
		const { root, sessionDir } = tempRoot();
		const alias = join(root, "alias");
		symlinkSync(sessionDir, alias, "dir");

		const first = await acquireStorageLock(sessionDir);
		cleanups.push(() => first.release());
		await expect(acquireStorageLock(alias)).rejects.toThrow(/already served by a live/);
		await first.release();
	});

	it("refuses an entry that is not a lock database", async () => {
		// A regular file at the lock path is not an owner; a corrupt or foreign
		// file must fail startup instead of being treated as a stale lock.
		const { sessionDir } = tempRoot();
		const path = storageLockPath(sessionDir);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, "not a lock");

		await expect(acquireStorageLock(sessionDir)).rejects.toThrow(/Could not acquire Session storage lock/);
		expect(existsSync(path)).toBe(true);
	});

	it("refuses a non-regular lock entry", async () => {
		const { sessionDir } = tempRoot();
		const path = storageLockPath(sessionDir);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		mkdirSync(path);

		await expect(acquireStorageLock(sessionDir)).rejects.toThrow(/not a regular file/);
	});

	it("acquires the lock of a process that died while holding it", async () => {
		// A killed process leaves the database file behind; the kernel releases the
		// file lock. Treating the file's existence as ownership would permanently
		// lock the directory out after a crash.
		const { sessionDir } = tempRoot();
		const path = storageLockPath(sessionDir);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

		const child = spawn(
			process.execPath,
			[
				"-e",
				"const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN EXCLUSIVE'); console.log('ready'); setInterval(() => {}, 1000);",
				path,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		cleanups.push(() => {
			child.kill("SIGKILL");
		});
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("lock holder did not start")), 5000);
			child.stdout?.on("data", (chunk: Buffer) => {
				if (!chunk.toString().includes("ready")) return;
				clearTimeout(timer);
				resolve();
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`lock holder exited early: ${code}`));
			});
		});
		await expect(acquireStorageLock(sessionDir)).rejects.toThrow(/already served by a live/);

		const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		child.kill("SIGKILL");
		await exited;
		// The dead owner's database remains until the next owner opens it.
		expect(existsSync(path)).toBe(true);

		const lock = await acquireStorageLock(sessionDir);
		await lock.release();
		expect(existsSync(path)).toBe(true);
	}, 15000);
});
