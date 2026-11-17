// ============================================================================
// Path containment — the one lexical rule for "inside this directory".
//
// Boundary-aware (path-prefix, not string-prefix: a plain `startsWith` passes
// `/root-x/...` against parent `/root`). Two callers share it: the static
// asset source, which joins a request path onto an asset root, and Session
// storage, which re-checks real paths after symlink resolution. Each decides
// for itself whether its values are real paths; the rule is only the prefix.
// ============================================================================

import { sep } from "node:path";

/** True when `child` is `parent` or lies below it. Pure and lexical. */
export function isContained(parent: string, child: string): boolean {
	if (child === parent) return true;
	const base = parent.endsWith(sep) ? parent : parent + sep;
	return child.startsWith(base);
}
