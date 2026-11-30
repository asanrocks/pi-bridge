// BashHeader — the shell card's header line (the whole command),
// syntax-highlighted through the shared Shiki singleton (bash/powershell
// grammar, github-light token colors). CardSkeleton's CardHeader stays
// presentational and shiki-free for the node SSR tests; this component
// owns the async token fetch. Until the highlighter + grammar are loaded
// (first shell card only — both are singletons) it renders the raw string,
// exactly CardHeader's display, so the swap is invisible.

import { memo, useEffect, useState } from "react";
import { type HighlightResult, highlightTokens } from "../../../render/shiki.ts";
import styles from "../actions.module.css";

export const BashHeader = memo(function BashHeader({ command, lang }: { command: string; lang: string }) {
	const [result, setResult] = useState<HighlightResult | null>(null);

	useEffect(() => {
		let cancelled = false;
		highlightTokens(command, lang).then((r) => {
			if (!cancelled) setResult(r);
		});
		return () => {
			cancelled = true;
		};
	}, [command, lang]);

	if (!result) return <div className={`${styles.cardHeader} codeTokens`}>{command}</div>;

	// Same treatment decisions as CodeSnippet: no theme bg (the card surface
	// shows through — web/design.md §Styling Invariants #1), and both themes' token
	// colors as custom properties (--code-c / --shiki-dark, plus the root pair)
	// for the .codeTokens rules in app/index.css to resolve through the OS
	// preference.
	return (
		<div
			className={`${styles.cardHeader} codeTokens`}
			style={{ "--code-fg": result.fg, "--shiki-dark-fg": result.darkFg } as React.CSSProperties}
		>
			{result.lines.map((line, lineIdx) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static token list, no stable key
				<span key={lineIdx} style={{ display: "block" }}>
					{line.tokens.length === 0 ? (
						<wbr />
					) : (
						line.tokens.map((token, tokIdx) => {
							const style: Record<string, string> = {};
							if (token.color) style["--code-c"] = token.color;
							if (token.darkColor) style["--shiki-dark"] = token.darkColor;
							return (
								// biome-ignore lint/suspicious/noArrayIndexKey: static token list
								<span key={tokIdx} style={style}>
									{token.content}
								</span>
							);
						})
					)}
				</span>
			))}
		</div>
	);
});
