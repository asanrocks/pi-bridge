// ============================================================================
// Protocol limits — the wire caps both sides enforce.
//
// A limit is a value, so it cannot live in the type-only contract; it is
// stated once here and checked host-side by the request decoder. The client
// reads the same numbers to bound what it builds (an attachment's resize
// ceiling, the composer's attachment count), so the two halves cannot drift.
// ============================================================================

/** Max image attachments per prompt (wire limit, enforced host-side). */
export const MAX_IMAGES_PER_MESSAGE = 5;

/** Max base64 string length per image attachment (wire limit, enforced host-side). */
export const MAX_IMAGE_BASE64_LENGTH = 4.5 * 1024 * 1024;

/** Max pinned models per replacement (wire limit, enforced host-side). A
 * pinned list is a curated shortlist; the cap only bounds a malformed one. */
export const MAX_PINNED_MODELS = 64;

/** Max characters of custom compaction instructions (wire limit, enforced
 * host-side). Instructions focus the summary; the cap only bounds a malformed
 * request. */
export const MAX_COMPACT_INSTRUCTIONS = 8_000;

/** Max commits one history page may ask for (wire limit, enforced host-side).
 * The pane pages with a smaller number; the cap bounds a malformed request and
 * the spawn's work. */
export const MAX_GIT_HISTORY_PAGE = 500;

/** Max `skip` a history request may name. Paging walks git's log by offset, so
 * the bound keeps a request from asking for an arbitrarily deep walk; a user
 * who reaches it has read more history than a reading surface can show. */
export const MAX_GIT_HISTORY_OFFSET = 1_000_000;

/** The thinking levels the protocol accepts, in ascending effort order — the
 * set `getDaemonInfo` reports and the set a send's `thinkingLevel` carry must
 * name. pi clamps a level to the model's supported subset; a name outside
 * this set is a client error and is refused at the wire. */
export const THINKING_LEVEL_NAMES: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
