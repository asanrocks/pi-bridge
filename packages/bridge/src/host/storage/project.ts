// ============================================================================
// Project configuration — `--allow` parsing, canonical cwd, and the validated
// Project id.
//
// A Project is static daemon configuration: one allowlisted cwd plus its pi
// session storage namespace. The id is a URL path segment and the daemon's
// address key, never a filesystem path; the session directory is internal and
// never on the wire.
// ============================================================================

import { realpathSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { getDefaultSessionDir } from "@earendil-works/pi-coding-agent";
import type { ProjectConfig } from "./contract.ts";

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
