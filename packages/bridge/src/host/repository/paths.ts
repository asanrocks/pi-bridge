// ============================================================================
// Wire paths — the one acceptance rule for a path a read addresses.
//
// The client may send `~`, which only the host can expand (the browser has no
// HOME, and Markdown links use the form). Everything else must be absolute,
// with no NUL and no option-style leading dash, because the value is
// interpolated into a git argument.
// ============================================================================

import { isAbsolute } from "node:path";

/** Expand a leading `~` — the one non-absolute form accepted from the wire. */
function expandTilde(path: string): string {
	if (path !== "~" && !path.startsWith("~/") && !path.startsWith("~\\")) return path;
	return (process.env.HOME ?? process.env.USERPROFILE ?? "") + path.slice(1);
}

/** Expand and validate one wire path, returning the absolute form. Throws
 * `Invalid path` on anything a git argument cannot take. */
export function absolutePathOf(path: string): string {
	const abs = expandTilde(path);
	if (abs === "" || abs.includes("\0") || abs.startsWith("-")) throw new Error("Invalid path");
	if (!isAbsolute(abs)) throw new Error("Invalid path");
	return abs;
}
