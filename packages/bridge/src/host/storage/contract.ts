// ============================================================================
// Session storage — the component's public value types.
//
// A `ProjectConfig` is the validated namespace every Session-file operation
// addresses: a caller passes the Project, never a bare directory. A
// `StorageLock` is the exclusion claim a Worker holds for one Session
// directory's lifetime.
//
// This file is type-only by contract (the boundary check enforces it): a
// consumer that names these types does not load the filesystem half.
// ============================================================================

export interface ProjectConfig {
	id: string;
	/** Canonical absolute cwd. */
	cwd: string;
	/** pi's cwd-derived session storage directory. Internal — never on the wire. */
	sessionDir: string;
}

export interface StorageLock {
	/** The directory this lock excludes. */
	readonly directory: string;
	/** The lock file's absolute path (diagnostics and tests). */
	readonly path: string;
	/** Release the lock. Idempotent; a lock no longer owned by this holder is
	 * left alone. */
	release(): Promise<void>;
}

export interface AcquireStorageLockOptions {
	/** How long to wait for another owner to release before giving up. */
	readonly timeoutMs?: number;
	readonly pollMs?: number;
	/** Test seam: pid liveness probe. Defaults to `process.kill(pid, 0)`. */
	readonly isPidAlive?: (pid: number) => boolean;
}
