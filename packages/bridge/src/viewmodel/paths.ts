// ============================================================================
// Display paths — the one place a path is shortened for reading.
//
// Two kinds: a filesystem path relative to the session's cwd (the action
// summary and the shell command chip, whose leading `cd` elides by that
// relation), and an agent tree path (`/root/a/b`), whose canonical form is a
// storage address rather than a name. It is its own module so no renderer
// formats a path ad hoc.
// ============================================================================

/** The canonical root segment of the agent tree: every path starts with it. */
const ROOT_SEGMENT = "root";

/** An agent path as a person reads it: the canonical `/root/a/b` is a storage
 * address, not a name. The tree root is `root`, and the segments below it are
 * joined with a spaced slash, so a grandchild reads `a / b` instead of
 * `/root/a/b`. The canonical string stays available for a tooltip and for the
 * joins that need it — never for display.
 *
 * Trust boundary: the path comes from an envelope this bridge wrote, but a
 * malformed one must not throw. A string outside the tree is returned without
 * its leading slash, and an empty one stays empty. */
export function displayAgentPath(path: string): string {
	const trimmed = path.replace(/^\/+/, "");
	if (trimmed === ROOT_SEGMENT || trimmed.startsWith(`${ROOT_SEGMENT}/`)) {
		const rest = trimmed.slice(ROOT_SEGMENT.length).replace(/^\/+/, "");
		return rest === "" ? ROOT_SEGMENT : rest.split("/").join(" / ");
	}
	return trimmed;
}

/** A path as the session shows it: relative to `cwd` when it is under it,
 * otherwise unchanged. */
export function displayPath(rawPath: string, cwd: string | null): string {
	if (cwd && rawPath.startsWith(cwd)) {
		const relative = rawPath.slice(cwd.length);
		return relative.startsWith("/") ? relative.slice(1) : relative;
	}
	return rawPath;
}
