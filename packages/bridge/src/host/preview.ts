// ============================================================================
// Preview text — the one-line display text a listing row shows.
//
// A label, not a renderer: links and images keep their label, code keeps its
// content, emphasis loses its delimiters, and line-start structure vanishes.
// Deliberately small and syntactic — a preview that mangles an identifier or
// an arithmetic asterisk is worse than one that leaves a marker behind.
//
// Lives outside the Session runtime component: the durable-file catalog clamps
// the same way, so the rule is shared rather than owned by one reader.
// ============================================================================

const PREVIEW_MAX = 120;
/** The stripper runs on a bounded prefix: the preview keeps 120 characters, so
 * nothing past this can be visible, and a lazy span with a backreference over a
 * pathological single-line message would scan the whole thing. */
const PREVIEW_SOURCE_MAX = PREVIEW_MAX * 4;

/** A fence line and a horizontal rule carry no words: the code they guard and
 * the text around them do. */
const MARKUP_LINE = /^[ \t]*(?:(?:```|~~~)[^\n]*|([-*_])[ \t]*(?:[ \t]*\1){2,}[ \t]*)$/gm;
/** A blockquote's marker is a prefix of its own: the line may hold nothing else. */
const QUOTE_PREFIX = /^[ \t]*(?:>[ \t]*)+/gm;
/** Line-start structure: headings, bullets, task boxes, ordered items. */
const LINE_PREFIX = /^[ \t]*(?:#{1,6}[ \t]+|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,9}[.)][ \t]+)/gm;
/** Paired delimiters around a non-space run: bold, italic, strike, code. The
 * opening one must start a word and the closing one must end it, so
 * `snake_case` and `a*b` keep their markers — they are not markup there. */
const PAIRED = /(^|[\s(])(\*\*\*|\*\*|\*|___|__|_|~~|`+)(?=\S)([^\n]*?\S)\2(?=[\s).,;:!?]|$)/gm;
/** A tag, never a stray angle bracket: "a < b > c" is prose. */
const HTML_TAG = /<\/?[a-zA-Z][^>\n]*>/g;

/** Display text for a one-line preview: a label, not a renderer. Links and
 * images keep their label, code keeps its content, emphasis loses its
 * delimiters, and line-start structure vanishes. Deliberately small and
 * syntactic — a preview that mangles an identifier or an arithmetic asterisk
 * is worse than one that leaves a marker behind. */
function stripMarkdown(text: string): string {
	return (
		text
			.replace(MARKUP_LINE, " ")
			.replace(QUOTE_PREFIX, "")
			.replace(LINE_PREFIX, "")
			.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(PAIRED, "$1$3")
			.replace(HTML_TAG, " ")
			// Table cells are separated by pipes; a space keeps them apart as words.
			.replace(/\|/g, " ")
	);
}

/** Clamp text to one preview line of plain display text. Exported for the
 * daemon's durable-file parser, which clamps the same way. */
export function clampPreview(text: string): string {
	const single = stripMarkdown(text.slice(0, PREVIEW_SOURCE_MAX)).replace(/\s+/g, " ").trim();
	if (single.length <= PREVIEW_MAX) return single;
	return `${single.slice(0, PREVIEW_MAX - 1)}…`;
}
