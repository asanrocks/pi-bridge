// ============================================================================
// markdown — pure helpers shared by the Markdown renderer and the file browser:
// heading slugs for fragment jumps and image-source resolution for relative
// repository illustrations.
// ============================================================================

import { isAbsolutePath, isHomePath, isUnder, parentDirectory, resolveAgainst } from "./paths.ts";

/** GitHub-style heading slug: lower-case, markup/punctuation removed, spaces
 * to hyphens, Unicode letters and numbers kept. */
export function slugifyHeading(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/<[^>]*>/g, "")
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s+/g, "-");
}

/** Slugs for one document's headings in DOM order, suffixing repeated slugs
 * with `-1`, `-2`, ... so two identically named headings stay addressable. */
export function headingSlugs(texts: readonly string[]): string[] {
	const counts = new Map<string, number>();
	return texts.map((text) => {
		const base = slugifyHeading(text) || "section";
		const seen = counts.get(base) ?? 0;
		counts.set(base, seen + 1);
		return seen === 0 ? base : `${base}-${seen}`;
	});
}

/** Candidate paths for one Markdown file reference. Relative paths resolve
 * against the containing file; `~` and Windows/UNC absolute paths stay literal.
 * A POSIX `/...` path is repository-relative: with a root it is tried from the
 * root down to the containing file's directory, so the topmost existing file
 * wins (e.g. `/AGENTS.md`). Without a root it keeps its literal path. */
export function markdownPathCandidates(sourcePath: string, path: string, root?: string | null): string[] {
	if (isHomePath(path)) return [path];
	if (path.startsWith("/") && !path.startsWith("//") && root !== undefined && root !== null) {
		const rel = path.replace(/^\/+/, "");
		const sourceDir = parentDirectory(sourcePath);
		if (!isUnder(root, sourceDir)) return [resolveAgainst(root, rel)];
		const dirs: string[] = [root];
		for (let dir = sourceDir; dir !== root; ) {
			dirs.splice(1, 0, dir);
			const parent = parentDirectory(dir);
			if (parent === dir) break;
			dir = parent;
		}
		const candidates: string[] = [];
		for (const dir of dirs) {
			const candidate = resolveAgainst(dir, rel);
			if (isUnder(root, candidate) && !candidates.includes(candidate)) candidates.push(candidate);
		}
		return candidates.length > 0 ? candidates : [root];
	}
	if (isAbsolutePath(path)) return [path];
	return [resolveAgainst(parentDirectory(sourcePath), path)];
}

/** Where a Markdown image reference resolves: a directly loadable URL, or
 * repository paths to try in order (topmost first for `/...` references). */
export type MarkdownImageTarget = { kind: "url"; url: string } | { kind: "file"; paths: string[] };

/** Where a Markdown image reference resolves to its preferred path. */
export type MarkdownImageSource = { kind: "url"; url: string } | { kind: "file"; path: string };

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;

function decodePath(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

/** Resolve one Markdown image `src` to its candidate paths. Absolute URLs and
 * data/blob/CDN URLs stay direct; relative paths resolve against the containing
 * Markdown file when a source path is known; `/...` paths try root down to the
 * containing directory when a root is supplied. Without a source path a
 * relative src stays a URL so the browser keeps its existing behavior. */
export function markdownImageTargets(
	src: string,
	sourcePath: string | null,
	root?: string | null,
): MarkdownImageTarget | null {
	const raw = src.trim();
	if (raw === "") return null;
	if (raw.startsWith("//") || raw.startsWith("data:") || raw.startsWith("blob:")) {
		return { kind: "url", url: raw };
	}
	if (raw.startsWith("file://")) {
		const path = decodePath(raw.slice("file://".length));
		if (path === "" || sourcePath === null) return path === "" ? null : { kind: "url", url: raw };
		const resolved =
			isAbsolutePath(path) || isHomePath(path) ? path : resolveAgainst(parentDirectory(sourcePath), path);
		return { kind: "file", paths: [resolved] };
	}
	if (URL_SCHEME.test(raw) && !WINDOWS_DRIVE.test(raw)) return { kind: "url", url: raw };
	if (sourcePath === null) return { kind: "url", url: raw };
	const path = decodePath(raw);
	if (path === "") return null;
	return { kind: "file", paths: markdownPathCandidates(sourcePath, path, root) };
}

/** Resolve one Markdown image `src` to its preferred (topmost) path. */
export function classifyMarkdownImage(
	src: string,
	sourcePath: string | null,
	root?: string | null,
): MarkdownImageSource | null {
	const target = markdownImageTargets(src, sourcePath, root);
	if (target === null) return null;
	if (target.kind === "url") return target;
	return { kind: "file", path: target.paths[0] ?? "" };
}
