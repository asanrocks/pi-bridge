// ============================================================================
// Read bounds — the caps every repository read and git spawn is held to.
//
// A cap is a product decision, not tuning: it is what keeps a browser read
// surface bounded on a pathological repository (a huge file, a mass rename, a
// directory with a million children). Each cap that discards data is reported
// back to the caller as a count or a truncation flag, never applied silently.
// Caps local to one mechanism live beside it; these are shared across the
// component's files, and the three a caller or test names are re-exported from
// the component entry.
// ============================================================================

/** Byte cap for snapshot reads. Larger content returns a prefix with
 * `truncated=true` — this is a human reading surface, not a data channel, and
 * an unbounded reply would stall the socket on huge files. A truncated
 * snapshot cannot be diffed; the review surface refuses it rather than
 * rendering a phantom tail. */
export const MAX_READ_FILE_BYTES = 256 * 1024;

/** Byte cap for an image read requested with `encoding: "base64"`. Images are
 * loaded by the Markdown renderer as data URLs, where a bounded reply keeps
 * one illustration from stalling the connection; a larger file renders as the
 * unavailable fallback rather than crossing the wire truncated. */
export const MAX_READ_IMAGE_BYTES = 2 * 1024 * 1024;

/** Byte cap for `git show` output. Same rationale as MAX_READ_FILE_BYTES:
 * a human reading surface, not a data channel. */
export const MAX_GIT_SHOW_BYTES = 128 * 1024;

/** Cap on changed files one diff directive returns; the remainder is reported
 * through `filesOmitted`. Keeps a pathological diff (a mass rename, a bad
 * commit) from crossing the wire and rendering as an unbounded review. */
export const MAX_DIFF_FILES = 2000;

/** Cap on untracked files one review directive lists. git's own diff omits
 * untracked paths, so the host enumerates them separately; the count is
 * bounded and the remainder reported as `untrackedOmitted` rather than
 * silently dropped. Their `+N` is counted by reading the file (git will not
 * count a path it does not track), which is why the read is budgeted: a
 * directive never reads more than this many bytes of untracked content, and a
 * file past the budget reports no count instead of a prefix presented as a
 * total. */
export const MAX_UNTRACKED_FILES = 200;

/** Total bytes one directive spends counting untracked lines. Reads are
 * synchronous and bounded per file by `MAX_READ_FILE_BYTES` (a file larger
 * than that cannot render as a diff either), so this is a wall-clock guard for
 * a pathological untracked set, not a memory one. */
export const MAX_UNTRACKED_COUNT_BYTES = 8 * 1024 * 1024;

/** Cap on entries one directory listing returns; the remainder is reported
 * through `omitted`. */
export const MAX_DIRECTORY_ENTRIES = 2000;

/** Byte cap on one history page's `git log` stream. `MAX_GIT_HISTORY_PAGE`
 * bounds the records; this bounds a pathological subject or author field. A
 * truncated stream cannot yield a complete page, so it is refused rather than
 * returned short. */
export const MAX_GIT_HISTORY_BYTES = 4 * 1024 * 1024;

/** Byte cap on the ref read. A repository with enough refs to exceed it is
 * refused rather than presented as a partial ref list. */
export const MAX_GIT_REFS_BYTES = 4 * 1024 * 1024;

/** Byte cap on `git worktree list` output. Worktrees are few; the cap only
 * bounds a malformed list. */
export const MAX_GIT_WORKTREE_BYTES = 1024 * 1024;
