// The TopBar repository menu's rows: the Project's files, the review of its
// live dirt when there is any, and the repository view's entry point. Pure —
// the component owns the actions; this owns what the menu says and in which
// order.

/** The worktree read the review row describes. */
export interface RepositoryMenuDirt {
	/** Files differing from `HEAD`, untracked included. */
	count: number;
	/** Untracked files the review leaves out (it lists tracked diffs). */
	omitted: number;
}

export interface RepositoryMenuRow {
	key: "review" | "browse" | "history";
	label: string;
	detail?: string;
}

/** Review first — it is the immediate verb when there is something to review —
 * then browse, which exists in every state, then the repository view. Browse is
 * what keeps the menu reachable at all: a clean worktree, a Project that is not
 * a git repo, and an unreadable one would otherwise have no entry to the
 * browser. The history row is not gated on the dirt read either: the pane
 * states its own unavailable case, and a read is not a repository check. */
export function repositoryMenuRows(dirt: RepositoryMenuDirt | null): RepositoryMenuRow[] {
	const browse: RepositoryMenuRow = { key: "browse", label: "Browse files" };
	const history: RepositoryMenuRow = {
		key: "history",
		label: "Repository history",
		detail: "Commits, branches, and tags",
	};
	if (dirt === null || dirt.count === 0) return [browse, history];
	const omittedNote = dirt.omitted > 0 ? ` (+${dirt.omitted} omitted)` : "";
	return [
		{
			key: "review",
			label: `Review ${dirt.count} uncommitted file${dirt.count === 1 ? "" : "s"}`,
			detail: `HEAD → working tree${omittedNote}`,
		},
		browse,
		history,
	];
}
