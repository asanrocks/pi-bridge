// ============================================================================
// Session-storage lock — one execution owner per Session directory.
//
// A registration is a transport relationship: it ends when the Daemon link
// drops, while the Worker keeps executing. Storage exclusion therefore cannot
// live in the Daemon registry. It lives here, next to the filesystem the
// execution writes.
//
// The lock is an exclusive SQLite transaction on a small database file. SQLite
// uses the operating system's file lock, so acquisition is atomic, the lock is
// released by the kernel when the process dies, and there is no stale owner to
// probe or reclaim. A leftover database file is ordinary coordination state:
// the next owner opens it and takes the lock.
//
// The database path is a hash of the canonical Session directory plus the
// directory's filesystem identity (device and inode). AF_UNIX is not involved,
// so path length is not a constraint; the digest keeps lock state out of the
// Session storage directory and survives symlinked spellings. Including the
// device and inode means equal path strings in isolated filesystems normally do
// not contend, while aliases reaching the same directory do. Bind mounts,
// network filesystems, and storage shared across hosts remain unsupported (see
// docs/host/runtime.md#storage-ownership-scope). The runtime directory is
// per-user and must survive for the process lifetime; a cleaner that removes
// the lock database while the owner executes breaks exclusion.
// ============================================================================

import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** One owned Session-storage directory. Release is idempotent and safe to call
 * after a failed acquisition. */
export interface StorageLock {
	/** The database file this lock owns, for diagnostics and tests. */
	readonly path: string;
	/** Stop owning the storage: end the exclusive transaction and close the
	 * database. The file itself remains as harmless coordination state. */
	release(): Promise<void>;
}

/**
 * The lock database for one Session directory. The directory is canonicalized
 * and its filesystem identity (device and inode) is part of the digest, so
 * symlinked spellings of one directory contend while equal paths in isolated
 * filesystems normally do not.
 */
export function storageLockPath(sessionDir: string): string {
	const canonicalSession = realpathSync(sessionDir);
	const identity = statSync(canonicalSession);
	const digest = createHash("sha256")
		.update(`${canonicalSession}\0${identity.dev}\0${identity.ino}`)
		.digest("hex")
		.slice(0, 32);
	const uid = typeof process.getuid === "function" ? process.getuid() : "user";
	// A fixed POSIX runtime path is independent of TMPDIR.
	const base = process.platform === "win32" ? tmpdir() : "/tmp";
	return join(base, `pi-bridge-locks-${uid}`, `${digest}.db`);
}

/**
 * Acquire exclusive execution ownership of `sessionDir`.
 *
 * Throws when a live process already holds the database, and when the lock path
 * cannot be opened or locked: a runtime that cannot establish exclusion must
 * not fall back to serving the same files unsynchronized.
 */
export async function acquireStorageLock(sessionDir: string): Promise<StorageLock> {
	const path = storageLockPath(sessionDir);
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	verifyLockDirectory(dir);
	verifyLockEntry(path);

	let database: DatabaseSync | null = null;
	try {
		database = new DatabaseSync(path, { timeout: 0 });
		// Never wait for a live owner. A busy database is a refusal, not a queue.
		database.exec("PRAGMA busy_timeout = 0");
		database.exec("BEGIN EXCLUSIVE");
	} catch (err) {
		try {
			database?.close();
		} catch {
			// The failed connection owns nothing.
		}
		if (isLockedError(err)) {
			throw new Error(`Session storage is already served by a live bridge process: ${sessionDir}`);
		}
		throw new Error(
			`Could not acquire Session storage lock (${path}): ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	let released = false;
	return {
		path,
		async release() {
			if (released) return;
			released = true;
			try {
				database?.exec("ROLLBACK");
			} catch {
				// The transaction may already have been rolled back by an error.
			}
			try {
				database?.close();
			} catch {
				// Closing an already-closed connection is harmless.
			}
			database = null;
		},
	};
}

/** The runtime directory coordinates processes; it must be private to this
 * user. An existing directory with another owner or a permissive mode is a
 * configuration error, not something to write locks through. */
function verifyLockDirectory(dir: string): void {
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new Error(`Session lock directory is not a directory: ${dir}`);
	}
	if (typeof process.getuid !== "function" || process.platform === "win32") return;
	if (stat.uid !== process.getuid()) {
		throw new Error(`Session lock directory is owned by another user: ${dir}`);
	}
	if ((stat.mode & 0o077) !== 0) {
		try {
			chmodSync(dir, 0o700);
		} catch (err) {
			throw new Error(
				`Session lock directory must be private to this user (${dir}): ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	if ((lstatSync(dir).mode & 0o077) !== 0) {
		throw new Error(`Session lock directory must be private to this user: ${dir}`);
	}
}

/** Only a regular file may be a lock database. A stale socket, FIFO, directory,
 * or symlink at the path is a configuration error, not an owner. */
function verifyLockEntry(path: string): void {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.isSymbolicLink()) {
			throw new Error(`Session lock path is not a regular file: ${path}`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
		throw err;
	}
}

function isLockedError(err: unknown): boolean {
	if (err === null || typeof err !== "object") return false;
	const record = err as { errcode?: unknown; message?: unknown };
	// SQLITE_BUSY and SQLITE_LOCKED.
	if (record.errcode === 5 || record.errcode === 6) return true;
	const message = typeof record.message === "string" ? record.message : "";
	return message.includes("database is locked") || message.includes("database table is locked");
}
