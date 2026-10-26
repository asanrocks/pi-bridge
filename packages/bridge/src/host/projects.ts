// ============================================================================
// Project configuration and session addressing (ADR 11) — Node-only.
//
// A Project is one allowlisted cwd plus its pi session storage namespace. A
// session is addressed by `(projectId, stem)`, where `stem` is the relative
// path of its file under the Project's session directory, minus `.jsonl`.
// ============================================================================

import { existsSync, mkdirSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getDefaultSessionDir } from "@earendil-works/pi-coding-agent";

/**
 * Reserved first path component of a Project's session namespace: an archived
 * Session's file lives under `<sessionDir>/.archive/`. Neither pi's resume
 * discovery (`listSessionsFromDir`) nor the daemon's scanner enumerates it,
 * and `normalizeStem` refuses to address it, so an archive is invisible until
 * a manual filesystem move puts the file back.
 */
export const ARCHIVE_DIR = ".archive";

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

/** One configured Project before its public name is assigned. A Worker
 * advertises these; the serving Daemon claims names atomically (ADR 18), so
 * naming must happen before the Project map is built. */
export interface PlannedProject {
	cwd: string;
	/** The name the entry asks for: explicit (`<id>=<path>`) or derived from
	 * the directory basename. */
	suggestedName: string;
	/** True when the user supplied the name. A conflict then fails instead of
	 * being renamed. */
	explicit: boolean;
}

/**
 * Canonicalize `--allow` entries into Projects that still need a public name.
 * Rejects unaddressable suggestions (empty, `.`/`..`, `@`-prefixed) and two
 * explicit entries that ask for the same name — that is a configuration error,
 * not something to rename around.
 */
export function planProjects(entries: string[]): PlannedProject[] {
	const planned: PlannedProject[] = [];
	const explicitNames = new Set<string>();
	const cwds = new Set<string>();

	for (const entry of entries) {
		const { id: explicitId, path } = parseAllowEntry(entry);
		const cwd = canonicalizeCwd(path);
		// Two entries for one directory are a duplicate Project, not a naming
		// collision: suffixing would create two addresses sharing one namespace.
		if (cwds.has(cwd)) throw new Error(`Duplicate project: ${cwd}`);
		cwds.add(cwd);
		const suggestedName = validateProjectId(explicitId ?? deriveProjectId(cwd));
		if (explicitId !== undefined) {
			if (explicitNames.has(suggestedName)) throw new Error(`Duplicate project id: ${suggestedName}`);
			explicitNames.add(suggestedName);
		}
		planned.push({ cwd, suggestedName, explicit: explicitId !== undefined });
	}

	return planned;
}

/**
 * Turn planned Projects plus their claimed public names into the Worker's
 * Project list. Rejects names the URL layer cannot carry, names colliding with
 * reserved web-asset segments, and two Projects resolving to the same pi
 * session storage namespace.
 */
export function materializeProjects(
	planned: PlannedProject[],
	names: string[],
	agentDir: string,
	reservedIds?: Iterable<string> | null,
): ProjectConfig[] {
	if (planned.length !== names.length) {
		throw new Error("Project naming returned the wrong number of names");
	}
	const projects: ProjectConfig[] = [];
	const ids = new Set<string>();
	const sessionDirs = new Map<string, string>();
	const reserved = reservedIds ? new Set(reservedIds) : null;

	for (const [index, plan] of planned.entries()) {
		const id = validateProjectId(names[index]!);

		if (ids.has(id)) throw new Error(`Duplicate project id: ${id}`);
		ids.add(id);
		// A Project id is also the first URL path segment, and real files win
		// over routes — a colliding id would make the Project's page unreachable.
		if (reserved?.has(id)) {
			throw new Error(`Project id "${id}" is reserved (collides with a web asset path)`);
		}

		const sessionDir = getDefaultSessionDir(plan.cwd, agentDir);
		const owner = sessionDirs.get(sessionDir);
		if (owner !== undefined) {
			throw new Error(`Projects "${owner}" and "${id}" share a session storage directory: ${sessionDir}`);
		}
		sessionDirs.set(sessionDir, id);

		projects.push({ id, cwd: plan.cwd, sessionDir });
	}

	return projects;
}

/** Plan and name Projects without a registry — the identity naming rule. Used
 * when a Worker runs without a serving Daemon to claim names. */
export function buildProjects(entries: string[], agentDir: string, reservedIds?: Iterable<string>): ProjectConfig[] {
	const planned = planProjects(entries);
	return materializeProjects(
		planned,
		planned.map((plan) => plan.suggestedName),
		agentDir,
		reservedIds,
	);
}

/** True for a canonical stem under the reserved archive prefix. */
export function isArchivedStem(stem: string): boolean {
	return stem === ARCHIVE_DIR || stem.startsWith(`${ARCHIVE_DIR}/`);
}

/**
 * Normalize and validate a client-supplied stem. Returns the canonical form
 * (forward slashes, no empty/`.`/`..` components, no leading/trailing slash,
 * no `.jsonl` extension). Throws on anything that could escape the Project's
 * session directory, or that names the reserved archive namespace.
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
	if (isArchivedStem(canonical)) throw new Error("Session stem is reserved for the archive");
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
 * Project's session namespace (ADR 11 security boundary).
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
 * Archive a durable Session file: move `<sessionDir>/<stem>.jsonl` to the
 * reserved `<sessionDir>/.archive/` prefix, preserving the stem's relative
 * structure. Returns the destination path.
 *
 * The caller must close the Session first (`Daemon.archiveSession`):
 * disposal finalizes the in-flight turn, which can create or advance the
 * file, so moving before disposal could leave a file at the old address.
 *
 * Both endpoints are containment-checked — the source through
 * `containedSessionFile`, the destination directory before and after
 * creation — so a symlinked `.archive` cannot redirect the move outside the
 * Project's namespace. Throws when the source is missing, the stem is
 * already archived, or the destination exists (a rename would silently
 * clobber it).
 */
export function archiveStemFile(sessionDir: string, stem: string): string {
	if (isArchivedStem(stem)) throw new Error(`Session is already archived: ${stem}`);
	const real = containedSessionFile(sessionDir, resolveStemPath(sessionDir, stem));
	if (real === null) throw new Error(`Session has no file to archive: ${stem}`);

	const dirReal = realpathOrSelf(sessionDir);
	const archiveRoot = join(sessionDir, ARCHIVE_DIR);
	if (existsSync(archiveRoot) && !isContained(dirReal, realpathSync(archiveRoot))) {
		throw new Error("Archive directory escapes the project directory");
	}

	const parts = stem.split("/");
	const destDir = join(archiveRoot, ...parts.slice(0, -1));
	mkdirSync(destDir, { recursive: true });
	const destDirReal = realpathSync(destDir);
	if (!isContained(dirReal, destDirReal)) throw new Error("Archive directory escapes the project directory");

	const dest = join(destDirReal, `${parts[parts.length - 1]}.jsonl`);
	if (existsSync(dest)) throw new Error(`Archived session already exists: ${stem}`);
	renameSync(real, dest);
	return dest;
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
