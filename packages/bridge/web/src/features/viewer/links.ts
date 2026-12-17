// ============================================================================
// links — classify markdown link hrefs for click handling.
//
// LLM-authored markdown links are a mix of real URLs and filesystem paths
// (absolute, cwd-relative, `~`-relative, `file://` URIs, and heading
// fragments). Streamdown's default link renderer treats every href as an
// external URL (link-safety modal → window.open), so a `./README.md` link
// would navigate to a 404 on the daemon origin. Classification decides the
// click target: URLs keep the external-link flow; paths go to the in-app
// browser via the readFile verb; heading fragments scroll within the rendered
// Markdown.
// The path is absolute-ized client-side (against the containing Markdown file
// in the browser, or the Project cwd for tool cards). A POSIX `/...` path in a
// rendered file is repository-relative: it is tried from the browser root down
// to the containing directory so the topmost existing file wins. A `~`-rooted
// path is left as written for the host, which owns HOME.
// ============================================================================

import { markdownPathCandidates } from "../../infra/lib/markdown.ts";

/** A classified link href. `file` paths are raw (unresolved). `line` is a
 * `path:98` / `path:98:12` suffix or a GitHub-style `#L98` fragment;
 * `heading` is another fragment (`file.md#section`) naming a heading to scroll
 * to. A fragment-only href is its own kind because it stays inside the
 * document that rendered it. */
export type HrefTarget =
	| { kind: "url"; url: string }
	| { kind: "file"; path: string; line?: number; heading?: string }
	| { kind: "heading"; heading: string };

/** Streamdown's placeholder href for a link whose markdown is still
 * streaming (the label exists, the target doesn't yet). Not clickable. */
const INCOMPLETE_LINK_HREF = "streamdown:incomplete-link";

/** URL scheme per RFC 3986: letter followed by letters/digits/+/-/. and a
 * colon. Matched case-insensitively, so `HTTPS://` classifies as a URL too. */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

export function classifyHref(href: string): HrefTarget | null {
	const raw = href.trim();
	if (raw === "" || raw === INCOMPLETE_LINK_HREF) return null;

	if (raw.startsWith("file://")) {
		// Malformed percent-escapes throw — fall back to the raw path.
		let decoded = raw.slice("file://".length);
		try {
			decoded = decodeURIComponent(decoded);
		} catch {
			// keep raw
		}
		const parsed = parseFragment(decoded);
		if (parsed.path === "") return parsed.heading === undefined ? null : { kind: "heading", heading: parsed.heading };
		return {
			kind: "file",
			path: parsed.path,
			...(parsed.line === undefined ? {} : { line: parsed.line }),
			...(parsed.heading === undefined ? {} : { heading: parsed.heading }),
		};
	}

	// A trailing `path:98[:12]` suffix is an editor-idiom line anchor, not a
	// URL scheme — strip it before the scheme check so `foo.ts:98` classifies
	// as a file. If the remainder turns out to be a real URL (scheme + port
	// at the end, e.g. `http://host:8080`), the suffix was a port: return the
	// original href untouched.
	const lineSuffix = LINE_SUFFIX_RE.exec(raw);
	if (lineSuffix) {
		const remainder = raw.slice(0, raw.length - lineSuffix[0].length);
		if (!(SCHEME_RE.test(remainder) && remainder.indexOf(":") > 1)) {
			const parsed = parseFragment(remainder);
			return parsed.path === ""
				? null
				: {
						kind: "file",
						path: parsed.path,
						line: Number(lineSuffix[1]),
						...(parsed.heading === undefined ? {} : { heading: parsed.heading }),
					};
		}
		return { kind: "url", url: raw };
	}

	// Single-letter "schemes" are Windows drive letters (C:\x, c:/x) — not URLs.
	if (SCHEME_RE.test(raw) && raw.indexOf(":") > 1) return { kind: "url", url: raw };

	const parsed = parseFragment(raw);
	if (parsed.path === "") return parsed.heading === undefined ? null : { kind: "heading", heading: parsed.heading };
	return {
		kind: "file",
		path: parsed.path,
		...(parsed.line === undefined ? {} : { line: parsed.line }),
		...(parsed.heading === undefined ? {} : { heading: parsed.heading }),
	};
}

/** Candidate paths for a file link inside one Markdown document: relative
 * paths resolve against the document's directory, `~` stays for the host, and
 * a POSIX `/...` path is repository-relative when a root is supplied — tried
 * from the root down to the document's directory, topmost first. */
export function resolveMarkdownPaths(sourcePath: string, path: string, root?: string | null): string[] {
	return markdownPathCandidates(sourcePath, path, root);
}

/** The preferred (topmost) resolved path for a file link. */
export function resolveMarkdownPath(sourcePath: string, path: string, root?: string | null): string {
	return resolveMarkdownPaths(sourcePath, path, root)[0] ?? path;
}

/** Trailing line/column anchor: `:98` or `:98:12` at end of string. The
 * first number is the line; the optional second is a column (stripped). */
const LINE_SUFFIX_RE = /:(\d+)(?::\d+)?$/;

function decodeFragment(fragment: string): string {
	try {
		return decodeURIComponent(fragment);
	} catch {
		return fragment;
	}
}

/** Split a path into its path prefix, line anchor, or heading fragment.
 * GitHub-style `#L98` is the one fragment form carrying a line; every other
 * non-empty fragment names a Markdown heading. `#` is legal in filenames but
 * far more often a heading anchor in a file link. Query strings stay. */
function parseFragment(path: string): { path: string; line?: number; heading?: string } {
	const hash = path.indexOf("#");
	if (hash < 0) return { path };
	const base = path.slice(0, hash);
	const fragment = path.slice(hash + 1);
	const lineMatch = /^L(\d+)$/.exec(fragment);
	if (lineMatch) return { path: base, line: Number(lineMatch[1]) };
	const heading = decodeFragment(fragment);
	return heading === "" ? { path: base } : { path: base, heading };
}
