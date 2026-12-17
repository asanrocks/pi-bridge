// ============================================================================
// AppMarkdown — the app-wide Markdown with link and image handling wired in.
//
// render/Markdown stays app-agnostic (Streamdown defaults); this wrapper is
// where the app's policy lives: file-path hrefs and relative images resolve
// against the containing file when a source is supplied, heading fragments
// scroll inside it, URLs keep the external-link confirm step. The `components`
// object is module-level so its identity is stable across renders (Streamdown
// memoizes on it).
// ============================================================================

import { Markdown } from "../../render/markdown.tsx";
import { MarkdownImage } from "./MarkdownImage.tsx";
import { MarkdownLink } from "./MarkdownLink.tsx";
import { type MarkdownSource, MarkdownSourceContext } from "./markdownSource.ts";

const components = { a: MarkdownLink, img: MarkdownImage };

export function AppMarkdown({
	text,
	mode,
	className,
	source,
}: {
	text: string;
	mode?: "streaming" | "static";
	className?: string;
	/** The file this Markdown came from, when it is file content rather than a
	 * chat turn or tool-card snippet. */
	source?: MarkdownSource;
}) {
	const content = <Markdown text={text} mode={mode} components={components} className={className} />;
	if (source === undefined) return content;
	return <MarkdownSourceContext.Provider value={source}>{content}</MarkdownSourceContext.Provider>;
}
