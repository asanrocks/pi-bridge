// ============================================================================
// The document's path grammar — the one implementation of JSON-Pointer
// addressing over a Document, and of the lazy-field classification the wire
// delivery policy is built on.
//
// Every reader and writer of a document path goes through here. Entry ids are
// opaque (pi derives some from tool-call ids), so the builder escapes them and
// the parser unescapes: no call site pastes an id into a path by hand, and a
// reader cannot see a different segment split than the writer produced.
// Browser-safe: no Node, no fs, no DOM.
// ============================================================================

/** The lazy fields, as exact roots: fields the canonical document holds but
 * the wire withholds until a `pull` subscribes to them. Ids are escaped, so
 * no segment contains "/" and `[^/]+` names exactly one. */
export const LAZY_FIELD_PATTERNS: RegExp[] = [
	/^\/entries\/[^/]+\/content\/\d+\/thinking$/,
	/^\/entries\/[^/]+\/content\/\d+\/arguments$/,
	/^\/entries\/[^/]+\/content$/,
	/^\/entries\/[^/]+\/details$/,
	/^\/entries\/[^/]+\/sections$/,
];

/** Lazy fields that are objects, so their sub-paths are lazy too: individual
 * keys are patched granularly. Leaf-string fields (thinking, sections) carry
 * no descendants. */
const LAZY_OBJECT_PATTERNS: RegExp[] = [
	/^\/entries\/[^/]+\/content\/\d+\/arguments$/,
	/^\/entries\/[^/]+\/details$/,
	/^\/entries\/[^/]+\/sections$/,
];

const ENTRIES = "entries";

/** The Status object's root: the one non-entry address a producer writes, and
 * the prefix every `statusOp` field path is built from. */
export const STATUS_PATH = "/status";

/** True for a path inside the Status object, root included. A reader that
 * classifies ops (the browser's status flush) asks here rather than comparing
 * the prefix itself. */
export function isStatusPath(path: string): boolean {
	return path === STATUS_PATH || path.startsWith(`${STATUS_PATH}/`);
}

/** The document path of one entry, followed by any field segments:
 * `entryPath(id)`, `entryPath(id, "content", 0, "thinking")`. */
export function entryPath(id: string, ...segments: (string | number)[]): string {
	const head = `/${ENTRIES}/${encodeSegment(id)}`;
	if (segments.length === 0) return head;
	return `${head}/${segments.map((segment) => encodeSegment(String(segment))).join("/")}`;
}

/** The entry id a path names when the path is exactly one entry's root, else
 * null: `/entries/<id>` and nothing below it. */
export function entryIdOf(path: string): string | null {
	const segments = splitPath(path);
	if (segments.length !== 2 || segments[0] !== ENTRIES) return null;
	return segments[1];
}

/** True for a path naming one content block: `/entries/<id>/content/<i>`. */
export function isContentBlockPath(path: string): boolean {
	const segments = splitPath(path);
	return segments.length === 4 && segments[0] === ENTRIES && segments[2] === "content" && /^\d+$/.test(segments[3]);
}

/** Split a document path into its unescaped segments: `""` and `"/"` are the
 * root, and a leading "/" is optional. */
export function splitPath(path: string): string[] {
	if (path === "" || path === "/") return [];
	const body = path.startsWith("/") ? path.slice(1) : path;
	return body.split("/").map(decodeSegment);
}

/** True if a patch path is a lazy field or a descendant of one: an
 * unsubscribed client must not receive it. */
export function isLazyFieldPath(path: string): boolean {
	if (LAZY_FIELD_PATTERNS.some((pattern) => pattern.test(path))) return true;
	// Object-valued lazy fields carry lazy descendants at any depth.
	let parent = path;
	while (parent.includes("/")) {
		parent = parent.replace(/\/[^/]+$/, "");
		if (LAZY_OBJECT_PATTERNS.some((pattern) => pattern.test(parent))) return true;
	}
	return false;
}

/** Exact or ancestor subscription match. Truncating the last segment is safe
 * because an escaped id contains no "/", so a truncated path is a path some
 * builder produced. */
export function isSubscribedPath(path: string, subscriptions: ReadonlySet<string>): boolean {
	if (subscriptions.has(path)) return true;
	let parent = path;
	while (parent.includes("/")) {
		parent = parent.replace(/\/[^/]+$/, "");
		if (subscriptions.has(parent)) return true;
	}
	return false;
}

/** Read the field a pull path names from one entry object: a path
 * `/entries/<id>/<field>/...` resolves `<field>/...` inside the entry. */
export function resolveFieldPath(entry: Record<string, unknown>, fieldPath: string): unknown {
	const segments = splitPath(fieldPath);
	if (segments.length < 3 || segments[0] !== ENTRIES) return undefined;
	let current: unknown = entry;
	for (const key of segments.slice(2)) {
		if (current === null || current === undefined) return undefined;
		if (Array.isArray(current)) {
			const index = Number(key);
			if (Number.isNaN(index) || index < 0 || index >= current.length) return undefined;
			current = current[index];
		} else if (typeof current === "object") {
			current = (current as Record<string, unknown>)[key];
		} else {
			return undefined;
		}
	}
	return current;
}

function encodeSegment(segment: string): string {
	return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function decodeSegment(segment: string): string {
	return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}
