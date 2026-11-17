// ============================================================================
// Wire states — the string a client sends, parsed once into the three trees a
// read can address.
//
// `state` arrives as an arbitrary string (the protocol's SnapshotState and
// GitDiffState are strings). Parsing here decides the set once: a helper
// cannot accept a value its caller already rejected, and the diff matrix
// narrows by kind instead of by spelling.
// ============================================================================

/** A state that names a tree rather than the live worktree. */
export type CommittedState = IndexState | CommitState;

/** The staged tree. Not a revision: the argv builder expresses it with
 * `--cached`. */
export interface IndexState {
	readonly kind: "index";
	readonly label: "index";
}

/** A commit, pinned by object id or named as `head` and resolved by git at
 * query time. `label` is the caller's spelling, echoed in results. */
export interface CommitState {
	readonly kind: "commit";
	readonly label: string;
	readonly rev: string;
}

/** The live filesystem. A valid target for every read and for a diff's new
 * side, never for a diff's base. */
export interface WorktreeState {
	readonly kind: "worktree";
	readonly label: "worktree";
}

export type RepositoryState = WorktreeState | CommittedState;

/** A commit id in the form git itself prints: a full lowercase sha1 or
 * sha256. */
const OBJECT_ID_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

export function isObjectId(value: string): boolean {
	return OBJECT_ID_RE.test(value);
}

/** Null outside the three states. The caller decides the message, because a
 * read and a diff report the same rejected value differently. */
function parseState(raw: string): RepositoryState | null {
	if (raw === "worktree") return { kind: "worktree", label: "worktree" };
	if (raw === "index") return { kind: "index", label: "index" };
	if (raw === "head") return { kind: "commit", label: "head", rev: "HEAD" };
	if (isObjectId(raw)) return { kind: "commit", label: raw, rev: raw };
	return null;
}

/** One snapshot read's state. */
export function parseRepositoryState(raw: string): RepositoryState {
	const state = parseState(raw);
	if (state === null) throw new Error("Invalid snapshot state");
	return state;
}

/** A diff's base, which cannot be the worktree. */
function parseReviewBase(raw: string): CommittedState {
	const state = parseState(raw);
	if (state === null || state.kind === "worktree") throw new Error("Invalid diff states");
	return state;
}

/** Both sides of one diff directive, with the pair rules in the type: the
 * base is a tree, and an index base cannot be compared against the index. */
export type DiffPair =
	| {
			readonly base: IndexState;
			readonly target: CommitState | WorktreeState;
	  }
	| { readonly base: CommitState; readonly target: CommitState | IndexState | WorktreeState };

export function parseDiffStates(oldState: string, newState: string): DiffPair {
	const base = parseReviewBase(oldState);
	const target = parseState(newState);
	if (target === null) throw new Error("Invalid diff states");
	if (base.kind === "index") {
		if (target.kind === "index") throw new Error("Invalid diff states");
		return { base, target };
	}
	return { base, target };
}
