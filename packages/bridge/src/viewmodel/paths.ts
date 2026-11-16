// ============================================================================
// Cwd-relative display paths — the one place a path is shortened for reading.
//
// Two readers need it: the action summary (a path shown relative to the
// session's cwd) and the shell command chip (a leading `cd` elides by its
// relation to that cwd). It is its own module so the shell module does not
// reach back into the projection that composes it.
// ============================================================================

/** A path as the session shows it: relative to `cwd` when it is under it,
 * otherwise unchanged. */
export function displayPath(rawPath: string, cwd: string | null): string {
	if (cwd && rawPath.startsWith(cwd)) {
		const relative = rawPath.slice(cwd.length);
		return relative.startsWith("/") ? relative.slice(1) : relative;
	}
	return rawPath;
}
