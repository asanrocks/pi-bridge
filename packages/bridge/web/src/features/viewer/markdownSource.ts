// ============================================================================
// markdownSource — where a rendered Markdown block came from, so links and
// images inside it resolve against the containing file and its snapshot state.
// ============================================================================

import { createContext, useContext } from "react";
import type { SnapshotState } from "../../../../src/core/protocol/contract.ts";

export interface MarkdownSource {
	/** Absolute path of the Markdown file being rendered. */
	path: string;
	/** Browser root the file was opened under; `/...` links and images resolve
	 * relative to it from the root down to `path`'s directory. */
	root?: string;
	/** Repository state the file was read at (worktree, HEAD, commit, index). */
	state: SnapshotState;
	/** Scroll within the current document to one heading slug. */
	onHeading?: (heading: string) => void;
}

export const MarkdownSourceContext = createContext<MarkdownSource | null>(null);

export function useMarkdownSource(): MarkdownSource | null {
	return useContext(MarkdownSourceContext);
}
