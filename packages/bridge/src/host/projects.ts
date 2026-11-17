// ============================================================================
// Project configuration and session addressing (architecture.md §2) — Node-only.
//
// A Project is one allowlisted cwd plus its pi session storage namespace. A
// session is addressed by `(projectId, stem)`, where `stem` is the relative
// path of its file under the Project's session directory, minus `.jsonl`.
// ============================================================================

import { closeSync, existsSync, mkdirSync, openSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getDefaultSessionDir } from "@earendil-works/pi-coding-agent";

/**
 * Reserved first path component of a Project's session namespace: a trashed
 * Session's file lives under `<sessionDir>/.trash/`. Neither pi's resume
 * discovery (`listSessionsFromDir`) nor the daemon's scanner enumerates it,
 * and `normalizeStem` refuses to address it, so a trash is invisible until a
 * manual filesystem move puts the file back.
 */
export const TRASH_DIR = ".trash";

/** The namespace this one replaced, when "archive" still meant "move the file
 * away". Read once, at Worker start, to fold old trashes in. */
const LEGACY_TRASH_DIR = ".archive";

export interface ProjectConfig {
	id: string;
	/** Canonical absolute cwd. */
	cwd: string;
	/** pi's cwd-derived session storage directory. Internal — never on the wire. */
	sessionDir: string;
}

/**
 * Split `--allow <path>` / `--allow <id>=<path>` at the first `=` only, so a
 * path may itself contain `=`.
 */
export function parseAllowEntry(entry: string): { id?: string; path: string } {
	const eq = entry.indexOf("=");
	if (eq > 0) return { id: entry.slice(0, eq), path: entry.slice(eq + 1) };
	return { path: entry };
}

/** Resolve and realpath a cwd, rejecting missing and non-directory paths. */
export function canonicalizeCwd(path: string): string {
	const abs = resolve(path);
	let real: string;
	try {
		real = realpathSync(abs);
	} catch {
		throw new Error(`--allow path does not exist: ${path}`);
	}
	if (!statSync(real).isDirectory()) throw new Error(`--allow path is not a directory: ${path}`);
	return real;
}

/**
 * Canonical Project id: the canonical cwd's basename in NFC form. The id is a
 * URL path segment and the daemon's address key, never a filesystem path, so
 * it keeps the directory's own name; the URL layer's restrictions are the only
 * ones that remain, and `validateProjectId` enforces them.
 */
export function deriveProjectId(cwd: string): string {
	return basename(cwd).normalize("NFC");
}

/**
 * Reject the id shapes the URL layer cannot carry and return the NFC form. An
 * empty id (a filesystem root) and the relative segments `.`/`..` are resolved
 * away before the client ever reads the address; an `@` prefix names the alias
 * namespace (ADR 13). Uniqueness, root-asset collisions, and shared session
 * storage are enforced by `buildProjects`.
 */
export function validateProjectId(id: string): string {
	const canonical = id.normalize("NFC");
	if (canonical === "") throw new Error(`Invalid project id "${id}": empty (use --allow <id>=<path>)`);
	if (canonical === "." || canonical === "..") throw new Error(`Invalid project id "${id}": relative path segment`);
	if (canonical.startsWith("@")) throw new Error(`Invalid project id "${id}": "@" is the alias namespace`);
	return canonical;
}

/**
 * Materialize the daemon's Project list from `--allow` entries. Rejects
 * unaddressable ids (empty, `.`/`..`, `@`-prefixed), duplicate ids, ids
 * colliding with reserved web-asset path segments, and two Projects
 * resolving to the same pi session storage namespace.
 */
export function buildProjects(entries: string[], agentDir: string, reservedIds?: Iterable<string>): ProjectConfig[] {
	const projects: ProjectConfig[] = [];
	const ids = new Set<string>();
	const sessionDirs = new Map<string, string>();
	const reserved = reservedIds ? new Set(reservedIds) : null;

	for (const entry of entries) {
		const { id: explicitId, path } = parseAllowEntry(entry);
		const cwd = canonicalizeCwd(path);
		const id = validateProjectId(explicitId ?? deriveProjectId(cwd));

		if (ids.has(id)) throw new Error(`Duplicate project id: ${id}`);
		ids.add(id);
		// A Project id is also the first URL path segment, and real files win
		// over routes — a colliding id would make the Project's page unreachable.
		if (reserved?.has(id)) {
			throw new Error(`Project id "${id}" is reserved (collides with a web asset path)`);
		}

		const sessionDir = getDefaultSessionDir(cwd, agentDir);
		const owner = sessionDirs.get(sessionDir);
		if (owner !== undefined) {
			throw new Error(`Projects "${owner}" and "${id}" share a session storage directory: ${sessionDir}`);
		}
		sessionDirs.set(sessionDir, id);

		projects.push({ id, cwd, sessionDir });
	}

	return projects;
}

/** True for a canonical stem under the reserved trash prefix. */
export function isTrashedStem(stem: string): boolean {
	return stem === TRASH_DIR || stem.startsWith(`${TRASH_DIR}/`);
}

/**
 * Normalize and validate a client-supplied stem. Returns the canonical form
 * (forward slashes, no empty/`.`/`..` components, no leading/trailing slash,
 * no `.jsonl` extension). Throws on anything that could escape the Project's
 * session directory, or that names the reserved trash namespace.
 */
export function normalizeStem(stem: string): string {
	if (stem === "") throw new Error("Empty session stem");
	if (stem.includes("\0")) throw new Error("Invalid session stem");
	if (isAbsolute(stem) || /^[A-Za-z]:/.test(stem) || stem.startsWith("\\")) {
		throw new Error("Session stem must be relative");
	}
	if (stem.startsWith("/") || stem.endsWith("/")) throw new Error("Invalid session stem");
	const parts = stem.split("/");
	for (const part of parts) {
		if (part === "" || part === "." || part === "..") throw new Error("Invalid session stem");
	}
	const canonical = parts.join("/");
	if (isTrashedStem(canonical)) throw new Error("Session stem is reserved for the trash");
	if (parts[parts.length - 1].endsWith(".jsonl")) throw new Error("Session stem must not include .jsonl");
	return canonical;
}

/** `realpathSync` when the path exists, else the input unchanged. A Project's
 * session directory may not exist yet (no sessions), so containment checks
 * need a non-throwing canonical base. */
function realpathOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Boundary-aware containment (path-prefix, not string-prefix: a plain
 * `startsWith` passes `/root-x/...` against parent `/root`). Exported for
 * the daemon's HTTP static server, which must apply the same rule to
 * request paths after `join()` resolves any `..` components. */
export function isContained(parent: string, child: string): boolean {
	if (child === parent) return true;
	const base = parent.endsWith(sep) ? parent : parent + sep;
	return child.startsWith(base);
}

/**
 * Canonicalize a candidate session file inside `sessionDir` and verify it is a
 * regular file that stays contained. Returns the real path, or null when the
 * candidate is missing, not a regular file, or escapes via symlink. Used by
 * the session scanner so a symlinked `.jsonl` cannot expose a file outside the
 * Project's session namespace (architecture.md §2, the security boundary).
 */
export function containedSessionFile(sessionDir: string, candidate: string): string | null {
	let real: string;
	try {
		real = realpathSync(candidate);
	} catch {
		return null;
	}
	if (!isContained(realpathOrSelf(sessionDir), real)) return null;
	try {
		if (!statSync(real).isFile()) return null;
	} catch {
		return null;
	}
	return real;
}

/**
 * Resolve a canonical stem to an absolute `.jsonl` path inside `sessionDir`.
 * Containment is enforced by filesystem resolution, not lexical normalization:
 * an existing target is realpath'd and re-checked, so intermediate and final
 * symlinks cannot escape.
 */
export function resolveStemPath(sessionDir: string, stem: string): string {
	const candidate = `${join(sessionDir, ...stem.split("/"))}.jsonl`;
	const lexicalDir = sessionDir.endsWith(sep) ? sessionDir : sessionDir + sep;
	if (!candidate.startsWith(lexicalDir)) throw new Error("Session stem escapes the project directory");
	const dirReal = realpathOrSelf(sessionDir);
	if (existsSync(candidate)) {
		const real = realpathSync(candidate);
		if (!isContained(dirReal, real)) throw new Error("Session stem escapes the project directory");
		return real;
	}
	// Non-existent file: canonicalize the parent so an intermediate symlink
	// cannot redirect the (later) write outside the namespace.
	let parentReal: string | null;
	try {
		parentReal = realpathSync(dirname(candidate));
	} catch {
		parentReal = null;
	}
	if (parentReal !== null) {
		if (!isContained(dirReal, parentReal)) throw new Error("Session stem escapes the project directory");
		return join(parentReal, basename(candidate));
	}
	return candidate;
}

/**
 * Claim a Session address by creating its file exclusively, and return the
 * reserved path.
 *
 * The filesystem is the reservation: a live Session, a closed one, and a spawn
 * that crashed all hold their name, so two concurrent callers cannot both take
 * one address and a retry cannot silently land on a transcript that already
 * exists. Callers release an unused claim by removing the file. Throws
 * `EEXIST` when the address is held.
 */
export function reserveSessionFile(sessionDir: string, stem: string): string {
	const canonical = normalizeStem(stem);
	mkdirSync(dirname(resolveStemPath(sessionDir, canonical)), { recursive: true });
	// Resolve after creating the directory: `resolveStemPath` realpaths an existing
	// parent, so the file created is the one containment checked.
	const path = resolveStemPath(sessionDir, canonical);
	closeSync(openSync(path, "wx"));
	return path;
}

/**
 * Fold a pre-rename `.archive/` namespace into `.trash/`: the files were moved
 * away when "archive" meant exactly what "trash" means now, so the word moved
 * and the storage followed. Both directories existing at once is reported and
 * left alone — merging two trees risks a clobber, and the old files stay
 * recoverable by hand.
 *
 * Renaming the directory, never its contents: a symlinked legacy directory
 * moves the link, not what it points at.
 */
export function migrateLegacyTrashDir(sessionDir: string, onWarning: (message: string) => void): void {
	const legacy = join(sessionDir, LEGACY_TRASH_DIR);
	if (!existsSync(legacy)) return;
	const current = join(sessionDir, TRASH_DIR);
	if (existsSync(current)) {
		onWarning(
			`Both ${LEGACY_TRASH_DIR} and ${TRASH_DIR} exist in ${sessionDir}; ` +
				`leaving ${LEGACY_TRASH_DIR} untouched (merge it into ${TRASH_DIR} by hand).`,
		);
		return;
	}
	try {
		renameSync(legacy, current);
	} catch (error) {
		onWarning(
			`Could not rename ${legacy} to ${current} ` +
				`(${error instanceof Error ? error.message : String(error)}); those trashed sessions stay undiscovered.`,
		);
	}
}

/**
 * Trash a durable Session file: move `<sessionDir>/<stem>.jsonl` to the
 * reserved `<sessionDir>/.trash/` prefix, preserving the stem's relative
 * structure. Returns the destination path.
 *
 * The caller must end the Session's runtime first (`Daemon.trashSession`):
 * disposal finalizes the in-flight turn, which can create or advance the
 * file, so moving before disposal could leave a file at the old address.
 *
 * Both endpoints are containment-checked — the source through
 * `containedSessionFile`, the destination directory before and after
 * creation — so a symlinked `.trash` cannot redirect the move outside the
 * Project's namespace. Throws when the source is missing, the stem is
 * already trashed, or the destination exists (a rename would silently
 * clobber it).
 */
export function trashStemFile(sessionDir: string, stem: string): string {
	if (isTrashedStem(stem)) throw new Error(`Session is already trashed: ${stem}`);
	const real = containedSessionFile(sessionDir, resolveStemPath(sessionDir, stem));
	if (real === null) throw new Error(`Session has no file to trash: ${stem}`);

	const dirReal = realpathOrSelf(sessionDir);
	const trashRoot = join(sessionDir, TRASH_DIR);
	if (existsSync(trashRoot) && !isContained(dirReal, realpathSync(trashRoot))) {
		throw new Error("Trash directory escapes the project directory");
	}

	const parts = stem.split("/");
	const destDir = join(trashRoot, ...parts.slice(0, -1));
	mkdirSync(destDir, { recursive: true });
	const destDirReal = realpathSync(destDir);
	if (!isContained(dirReal, destDirReal)) throw new Error("Trash directory escapes the project directory");

	const dest = join(destDirReal, `${parts[parts.length - 1]}.jsonl`);
	if (existsSync(dest)) throw new Error(`Trashed session already exists: ${stem}`);
	renameSync(real, dest);
	return dest;
}

/** The stem itself and every stem stored beneath it, deepest first. A spawned
 * Session lives under a directory named after its spawner, so trashing a parent
 * takes its subtree: a child left behind would keep a parent address that no
 * longer resolves, and would keep running with no one to report to. */
export function subtreeStemsUnder(stems: Iterable<string>, stem: string): string[] {
	return (
		[...new Set(stems)]
			.filter((candidate) => candidate === stem || candidate.startsWith(`${stem}/`))
			// Children first: no child outlives the stop that ends its parent.
			.sort((left, right) => right.length - left.length)
	);
}

/** The inverse of `resolveStemPath`: a session file's canonical stem. */
export function stemFromSessionPath(sessionDir: string, file: string): string {
	const rel = relative(sessionDir, file);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Session file outside the project directory: ${file}`);
	}
	const stem = rel.split(sep).join("/");
	return stem.endsWith(".jsonl") ? stem.slice(0, -".jsonl".length) : stem;
}
