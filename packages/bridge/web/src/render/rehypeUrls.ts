// ============================================================================
// rehypeUrls — path-aware URL policy for Markdown links and images.
//
// Streamdown's default rehype-harden pass is URL-origin oriented: it blocks
// bare relative paths and rewrites `./x` and `../x` to `/x`, which conflicts
// with the repository-path semantics the file browser resolves itself. This
// pass preserves every repository-relative path verbatim and only strips
// dangerous schemes from links and images; rehype-sanitize still handles raw
// HTML, and the app's Markdown components handle opening/fetching.
// ============================================================================

interface HastNode {
	type?: string;
	tagName?: string;
	properties?: Record<string, unknown>;
	children?: Array<HastNode | null | undefined>;
}

const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;

function schemeOf(value: string): string | null {
	const cleaned = value.replace(/[\u0000-\u0020]+/g, "");
	if (WINDOWS_DRIVE.test(cleaned)) return null;
	const match = /^([a-z][a-z0-9+.-]*):/i.exec(cleaned);
	return match?.[1]?.toLowerCase() ?? null;
}

/** Links may use URLs or repository paths; script/data schemes are stripped.
 * Relative paths (bare, `./`, `../`, `/`, `//`, `~`, Windows drive) have no
 * dangerous scheme and are preserved verbatim. */
export function isSafeMarkdownHref(value: string): boolean {
	const scheme = schemeOf(value);
	return scheme !== "javascript" && scheme !== "vbscript" && scheme !== "data";
}

/** Images allow repository paths, http(s)/blob/file URLs, and `data:image/*`;
 * other schemes and non-image data URLs are stripped. */
export function isSafeMarkdownImageSrc(value: string): boolean {
	const cleaned = value.replace(/[\u0000-\u0020]+/g, "");
	if (/^data:/i.test(cleaned)) return /^data:image\//i.test(cleaned);
	if (cleaned.startsWith("//")) return true;
	const scheme = schemeOf(value);
	if (scheme === null) return true;
	return scheme === "http" || scheme === "https" || scheme === "blob" || scheme === "file";
}

function visit(node: HastNode | null | undefined): void {
	if (node === null || node === undefined) return;
	if (node.type === "element" && node.properties !== undefined) {
		if (node.tagName === "a") {
			const href = node.properties.href;
			if (typeof href === "string" && !isSafeMarkdownHref(href)) delete node.properties.href;
		} else if (node.tagName === "img") {
			const src = node.properties.src;
			if (typeof src === "string" && !isSafeMarkdownImageSrc(src)) delete node.properties.src;
		}
	}
	if (node.children !== undefined) {
		for (const child of node.children) visit(child);
	}
}

/** Rehype pass replacing Streamdown's harden step: preserves relative paths
 * verbatim and deletes dangerous link/image URLs from the HAST tree. */
export function rehypeUrlPolicy(tree: HastNode): void {
	visit(tree);
}
