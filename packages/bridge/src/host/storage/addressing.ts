// ============================================================================
// Session addressing — the stem grammar, containment, and the file operations
// one Session address names.
//
// A stem is the canonical forward-slash relative path under a Project's
// Session directory, minus `.jsonl`. Every operation takes the validated
// Project rather than a bare directory, so a caller cannot address a namespace
// the daemon did not configure. Containment is enforced by filesystem
// resolution, not lexical normalization: an existing target is realpath'd and
// re-checked, so intermediate and final symlinks cannot escape
// (architecture.md §2, the security boundary).
// ============================================================================

import { closeSync, existsSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isContained } from "../path-containment.ts";
import type { ProjectConfig } from "./contract.ts";

/**
 * Reserved first path component of a Project's session namespace: a trashed
 * Session's file lives under `<sessionDir>/.trash/`. Neither pi's resume
 * discovery (`listSessionsFromDir`) nor the daemon's scanner enumerates it,
 * and `normalizeStem` refuses to address it, so a trash is invisible until a
 * manual filesystem move puts the file back.
 */
export const TRASH_DIR = ".trash";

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
 * need a non-throwing canonical base. Also used by the trash move, whose
 * destination chain is created before it is re-checked. */
export function realpathOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * Canonicalize a candidate session file inside a Project's session directory
 * and verify it is a regular file that stays contained. Returns the real path,
 * or null when the candidate is missing, not a regular file, or escapes via
 * symlink. Used by the session scanner so a symlinked `.jsonl` cannot expose a
 * file outside the Project's session namespace.
 */
export function containedSessionFile(project: ProjectConfig, candidate: string): string | null {
	let real: string;
	try {
		real = realpathSync(candidate);
	} catch {
		return null;
	}
	if (!isContained(realpathOrSelf(project.sessionDir), real)) return null;
	try {
		if (!statSync(real).isFile()) return null;
	} catch {
		return null;
	}
	return real;
}

/**
 * Resolve a canonical stem to an absolute `.jsonl` path inside the Project's
 * session directory. Containment is enforced by filesystem resolution, not
 * lexical normalization: an existing target is realpath'd and re-checked, so
 * intermediate and final symlinks cannot escape.
 */
export function resolveStemPath(project: ProjectConfig, stem: string): string {
	const sessionDir = project.sessionDir;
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
export function reserveSessionFile(project: ProjectConfig, stem: string): string {
	const canonical = normalizeStem(stem);
	mkdirSync(dirname(resolveStemPath(project, canonical)), { recursive: true });
	// Resolve after creating the directory: `resolveStemPath` realpaths an existing
	// parent, so the file created is the one containment checked.
	const path = resolveStemPath(project, canonical);
	closeSync(openSync(path, "wx"));
	return path;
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
export function stemFromSessionPath(project: ProjectConfig, file: string): string {
	const rel = relative(project.sessionDir, file);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Session file outside the project directory: ${file}`);
	}
	const stem = rel.split(sep).join("/");
	return stem.endsWith(".jsonl") ? stem.slice(0, -".jsonl".length) : stem;
}
