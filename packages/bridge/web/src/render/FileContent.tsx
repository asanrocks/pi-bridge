// ============================================================================
// FileContent — the shared "read one file" body: one surface, one code size,
// one line-number gutter, one truncation notice, and the wrap/markdown display
// toggles. The browser's file pane and its review sections' whole-file view render
// through it, so a file looks the same wherever it is opened.
//
// `language` is passed in rather than derived here: the decision belongs to
// `./lang.ts` (`highlightLanguageFor`, one table shared with the tool cards and
// the review sections) and this module only decides markdown-versus-code from
// `path`.
// ============================================================================

import { type ReactNode, useCallback, useEffect, useMemo, useRef } from "react";
import type { SnapshotState } from "../../../src/model/index.ts";
import { AppMarkdown } from "../features/viewer/AppMarkdown.tsx";
import { headingSlugs, slugifyHeading } from "../infra/lib/markdown.ts";
import { useStore } from "../infra/state/react.ts";
import { CodeSnippet } from "./CodeSnippet.tsx";
import styles from "./FileContent.module.css";
import { MarkdownIcon, WrapIcon } from "./icons.tsx";

interface FileContentProps {
	path: string;
	content: string;
	/** Repository state the content was read at; relative Markdown links and
	 * images resolve against the same state. */
	state?: SnapshotState;
	/** Browser root: `/...` Markdown links and images resolve from this root
	 * down to the containing file's directory, topmost first. */
	root?: string;
	/** Shiki language id; "" disables highlighting. */
	language?: string;
	/** The server's 256 KB cap clipped this content. */
	truncated?: boolean;
	/** Render a line-number gutter. */
	lineNumbers?: boolean;
	/** 1-based line to mark active (the viewer's `path:98` scroll anchor). */
	highlightLine?: number;
	/** Heading fragment to scroll to once the Markdown preview renders. */
	heading?: string;
}

/** Find a heading in rendered prose by its GitHub-style slug, applying the
 * same duplicate suffixing the document order implies. */
function findHeading(container: HTMLElement, target: string): HTMLElement | null {
	const headings = [...container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")];
	const slugs = headingSlugs(headings.map((heading) => heading.textContent ?? ""));
	const wanted = slugifyHeading(target);
	const index = slugs.indexOf(target) >= 0 ? slugs.indexOf(target) : slugs.indexOf(wanted);
	return index < 0 ? null : (headings[index] ?? null);
}

export function FileContent({
	path,
	content,
	state,
	root,
	language,
	truncated,
	lineNumbers,
	highlightLine,
	heading,
}: FileContentProps) {
	const cardWrap = useStore((s) => s.cardWrap);
	const toggleCardWrap = useStore((s) => s.toggleCardWrap);
	const cardMarkdown = useStore((s) => s.cardMarkdown);
	const toggleCardMarkdown = useStore((s) => s.toggleCardMarkdown);
	const isMarkdown = path.toLowerCase().endsWith(".md");
	const containerRef = useRef<HTMLDivElement>(null);
	const markdownState = state ?? "worktree";

	const scrollToHeading = useCallback((target: string) => {
		const container = containerRef.current;
		if (container === null) return;
		findHeading(container, target)?.scrollIntoView({ block: "start" });
	}, []);

	useEffect(() => {
		if (heading === undefined || !isMarkdown || !cardMarkdown) return;
		const container = containerRef.current;
		if (container === null) return;
		const deadline = Date.now() + 2000;
		let raf = 0;
		const seek = () => {
			const element = findHeading(container, heading);
			if (element !== null) {
				element.scrollIntoView({ block: "start" });
				return;
			}
			if (Date.now() < deadline) raf = requestAnimationFrame(seek);
		};
		raf = requestAnimationFrame(seek);
		return () => cancelAnimationFrame(raf);
	}, [heading, isMarkdown, cardMarkdown]);

	const source = useMemo(
		() => ({ path, root, state: markdownState, onHeading: scrollToHeading }),
		[path, root, markdownState, scrollToHeading],
	);

	let body: ReactNode;
	if (isMarkdown) {
		body = cardMarkdown ? (
			<AppMarkdown text={content} mode="static" source={source} />
		) : (
			<CodeSnippet
				code={content}
				language="markdown"
				wrap={cardWrap}
				lineNumbers={lineNumbers}
				highlightLine={highlightLine}
			/>
		);
	} else {
		body = (
			<CodeSnippet
				code={content}
				language={language}
				wrap={cardWrap}
				lineNumbers={lineNumbers}
				highlightLine={highlightLine}
			/>
		);
	}

	return (
		<div className={styles.fileContent} ref={containerRef}>
			<div className={styles.controls}>
				{isMarkdown ? (
					<button
						type="button"
						className={styles.control}
						data-on={cardMarkdown || undefined}
						aria-pressed={cardMarkdown}
						aria-label="Toggle markdown preview"
						title="Toggle markdown preview"
						onClick={toggleCardMarkdown}
					>
						<MarkdownIcon size={14} />
					</button>
				) : (
					<button
						type="button"
						className={styles.control}
						data-on={cardWrap || undefined}
						aria-pressed={cardWrap}
						aria-label="Toggle line wrap"
						title="Toggle line wrap"
						onClick={toggleCardWrap}
					>
						<WrapIcon size={14} />
					</button>
				)}
			</div>
			{truncated && <div className={styles.truncated}>File truncated — showing the first 256&nbsp;KB</div>}
			{body}
		</div>
	);
}
