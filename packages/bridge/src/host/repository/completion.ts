// ============================================================================
// Path completion — the Project-home composer's pre-send file list (ADR 12).
//
// `prefix` resolves against the Project cwd, so no Session is needed. Hidden
// entries appear only when the prefix itself starts with a dot; directories
// sort first; the sorted result is capped, so the entries dropped are always
// the alphabetically last ones. The walk is one directory, never recursive:
// completion is a hint, not a file index.
// ============================================================================

import { readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { FileCompletion } from "./contract.ts";

// A popup list is scrolled, not read top to bottom, and `readdirSync` already
// holds every name: the cap bounds the reply and the render, nothing else. At
// 200 a full directory still opens on a prefix the user has not narrowed yet.
const MAX_COMPLETIONS = 200;

/** Path completion: `prefix` resolves against the Project cwd, so the Project
 * home completes pre-send with no session attached. Directories first, then
 * name; hidden entries only when the prefix itself starts with a dot; at most
 * `MAX_COMPLETIONS` results — the first ones in that order. */
export function listFiles(prefix: string, cwd: string): FileCompletion[] {
	let searchDir: string;
	let fileFilter: string;

	if (prefix === "" || prefix === "./" || prefix === ".") {
		searchDir = cwd;
		fileFilter = "";
	} else if (prefix.startsWith("~")) {
		const home = process.env.HOME ?? process.env.USERPROFILE ?? "/";
		const rest = prefix.slice(1);
		if (rest === "" || rest === "/") {
			searchDir = home + rest;
			fileFilter = "";
		} else if (rest.endsWith("/")) {
			// A trailing slash names a directory itself; dirname would strip
			// the empty final component and list the parent instead.
			searchDir = (home + rest).replace(/\/+$/, "");
			fileFilter = "";
		} else {
			searchDir = dirname(home + rest);
			fileFilter = basename(rest);
		}
	} else if (prefix.endsWith("/")) {
		searchDir = isAbsolute(prefix) ? prefix : join(cwd, prefix);
		fileFilter = "";
	} else {
		const dir = dirname(prefix);
		fileFilter = basename(prefix);
		searchDir = dir === "." ? cwd : isAbsolute(dir) ? dir : join(cwd, dir);
	}

	try {
		const entries = readdirSync(searchDir, { withFileTypes: true });
		const results: FileCompletion[] = [];

		for (const entry of entries) {
			if (entry.name.startsWith(".") && !fileFilter.startsWith(".")) continue;
			if (fileFilter && !entry.name.toLowerCase().startsWith(fileFilter.toLowerCase())) continue;

			let isDirectory = entry.isDirectory();
			if (!isDirectory && entry.isSymbolicLink()) {
				try {
					isDirectory = statSync(join(searchDir, entry.name)).isDirectory();
				} catch {
					// broken symlink
				}
			}

			const entryPath =
				prefix.endsWith("/") || prefix === "" || prefix === "~"
					? (prefix === "~" ? "~/" : prefix) + entry.name
					: prefix.slice(0, prefix.lastIndexOf("/") + 1) + entry.name;

			results.push({ path: entryPath, isDirectory });
		}

		results.sort((a, b) => {
			if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
			return a.path.localeCompare(b.path);
		});

		return results.slice(0, MAX_COMPLETIONS);
	} catch {
		return [];
	}
}
