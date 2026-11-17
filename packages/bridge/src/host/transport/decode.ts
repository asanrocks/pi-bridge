// ============================================================================
// decode — the browser socket's trust boundary: one parsed JSON frame in, one
// admitted request or a refusal out.
//
// A frame arrives from a page, so nothing about it is known until it is read
// here. Before this file, every verb handler was its own trust boundary: each
// re-checked its payload with `typeof`, and the checks sat after whatever
// state-dependent requirement that verb happened to consult first, so the
// answer to "what is wrong with this frame" depended on attachment order. The
// decoder states the rule instead: the payload is validated against the
// protocol type before anything runs, and a verb body may assume its message.
//
// Two consequences are deliberate.
//
//   - The decoded value is rebuilt, never forwarded. A frame reaches a handler
//     as the type the protocol declares (an `ImageContent`, a `ModelRef`), not
//     as whatever extra keys the page sent, so a handler cannot accidentally
//     depend on something the protocol does not name.
//   - Validation precedes state. A malformed `prompt` on an unattached
//     Connection is refused as malformed ("Missing `text`") rather than as
//     unattached ("no session attached"): the frame is untrustworthy before it
//     is addressable, and a client that fixes its payload should not have to
//     guess which of two problems it will be told about next.
//
// Refusals keep the protocol's error vocabulary (`Missing `x``, `Invalid `x``)
// because clients match on it. A frame with no usable `id` is discarded rather
// than refused: there is nothing to correlate an answer with.
// ============================================================================

import type {
	ClientMessage,
	ConsoleRequest,
	ImageContent,
	ModelRef,
	PinnedModelSelection,
	PrefixCursor,
	PromptRequest,
	PullRequestItem,
	SessionListCursor,
	SessionLocation,
	SnapshotState,
} from "../../core/index.ts";
import {
	MAX_COMPACT_INSTRUCTIONS,
	MAX_IMAGE_BASE64_LENGTH,
	MAX_IMAGES_PER_MESSAGE,
	MAX_PINNED_MODELS,
	THINKING_LEVEL_NAMES,
} from "../../core/index.ts";

/** What one frame turned out to be.
 *
 * `discarded` is not a refusal: the frame named no request (`id` missing or
 * not a string), so no reply could be correlated with it. The Connection logs
 * it and drops it, which is what it did with unparseable bytes before. */
export type DecodedFrame =
	| { kind: "request"; msg: ClientMessage }
	| { kind: "refused"; id: string; error: string }
	| { kind: "discarded"; error: string };

/** A refusal the wire answers with `{ id, ok: false, error }`. Thrown so that
 * every verb reads as its checks in protocol order, without threading a result
 * type through each field. */
class FrameRefusal extends Error {}

function refuse(error: string): never {
	throw new FrameRefusal(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read one frame. `raw` is `JSON.parse` output: values typed `JsonValue` in
 * the protocol need no further check, because JSON is the only thing parsing
 * can produce. */
export function decodeClientFrame(raw: unknown): DecodedFrame {
	if (!isRecord(raw)) return { kind: "discarded", error: "frame is not a JSON object" };
	if (typeof raw.id !== "string" || raw.id === "") return { kind: "discarded", error: "frame has no `id`" };
	try {
		return { kind: "request", msg: decodeRequest(raw.id, raw) };
	} catch (error) {
		if (error instanceof FrameRefusal) return { kind: "refused", id: raw.id, error: error.message };
		throw error;
	}
}

/** One verb's payload, exactly as the protocol declares it. The `satisfies`
 * in each arm is what keeps the decoder honest: a field the type does not
 * name, or one it does and the arm forgot, fails to compile. */
function decodeRequest(id: string, frame: Record<string, unknown>): ClientMessage {
	const verb = frame.verb;
	if (typeof verb !== "string") refuse(`Unknown verb: ${String(verb)}`);

	switch (verb) {
		// ── Attachment transitions (the Connection's serialized line) ──────
		case "openSession": {
			const projectId = nonEmpty(frame, "projectId", "Missing `projectId`");
			const stem = nonEmpty(frame, "stem", "Missing `stem`");
			const cursor = prefixCursor(frame);
			return { id, verb, projectId, stem, ...(cursor === undefined ? {} : { cursor }) };
		}
		case "newSession": {
			const projectId = nonEmpty(frame, "projectId", "Missing `projectId`");
			const text = prose(frame, "text", "Missing `text`");
			const operationId = nonEmpty(frame, "operationId", "Missing `operationId`");
			// The optional carries are read last, so a broken one is reported
			// after the fields that identify the creation.
			return { id, verb, projectId, text, operationId, ...carries(frame) };
		}
		case "detach":
			return { id, verb };

		// ── Attached session verbs ──────────────────────────────────────────
		case "prompt":
			return { id, verb, text: anyString(frame, "text", "Missing `text`"), ...carries(frame) };
		case "abort":
			return { id, verb };
		case "discardSteer":
			return { id, verb };
		case "compact": {
			const customInstructions = frame.customInstructions;
			if (customInstructions !== undefined) {
				if (typeof customInstructions !== "string") refuse("Invalid `customInstructions`");
				if (customInstructions.length > MAX_COMPACT_INSTRUCTIONS) refuse("`customInstructions` is too long");
			}
			return { id, verb, ...(customInstructions === undefined ? {} : { customInstructions }) };
		}
		case "renameSession":
			return { id, verb, name: anyString(frame, "name", "Missing `name`") };
		case "setLabel":
			return {
				id,
				verb,
				entryId: anyString(frame, "entryId", "Missing `entryId`"),
				label: anyString(frame, "label", "Missing `label`"),
			};
		case "navigate": {
			const entryId = frame.entryId;
			if (entryId !== null && typeof entryId !== "string") refuse("Missing `entryId`");
			return { id, verb, entryId };
		}
		case "recoverTurn":
			return { id, verb };
		case "gitShow":
			return { id, verb, commit: nonEmpty(frame, "commit", "Missing `commit`") };
		case "pull":
			return { id, verb, requests: pullItems(frame) };

		// ── Daemon-routed verbs ─────────────────────────────────────────────
		case "trashSession":
			return {
				id,
				verb,
				projectId: nonEmpty(frame, "projectId", "Missing `projectId`"),
				stem: nonEmpty(frame, "stem", "Missing `stem`"),
			};
		case "listSessions": {
			const projectId = nonEmpty(frame, "projectId", "Missing `projectId`");
			const max = listMax(frame);
			const cursor = listCursor(frame);
			return {
				id,
				verb,
				projectId,
				...(max === undefined ? {} : { max }),
				...(cursor === undefined ? {} : { cursor }),
			};
		}
		case "listQueue":
			return { id, verb };
		case "setSessionLocation":
			return {
				id,
				verb,
				projectId: nonEmpty(frame, "projectId", "Missing `projectId`"),
				stem: nonEmpty(frame, "stem", "Missing `stem`"),
				location: sessionLocation(frame),
			};
		case "getDaemonInfo":
			return { id, verb };
		case "setPinnedModels":
			return { id, verb, models: pinnedModels(frame) };
		case "asrCredentials":
			return { id, verb };
		case "textPolish":
			return { id, verb, text: prose(frame, "text", "Missing `text`") };
		case "listFiles":
			return {
				id,
				verb,
				prefix: anyString(frame, "prefix", "Missing `prefix`"),
				projectId: nonEmpty(frame, "projectId", "Missing `projectId`"),
			};
		case "readFile":
			return { id, verb, path: nonEmpty(frame, "path", "Missing `path`"), ...stateOf(frame) };
		case "listDirectory":
			return { id, verb, path: nonEmpty(frame, "path", "Missing `path`"), ...stateOf(frame) };
		case "gitBase":
			return {
				id,
				verb,
				directory: nonEmpty(frame, "directory", "Missing `directory`"),
				commit: nonEmpty(frame, "commit", "Missing `commit`"),
			};
		case "gitDiff":
			return {
				id,
				verb,
				directory: nonEmpty(frame, "directory", "Missing `directory`"),
				old: anyString(frame, "old", "Missing diff states"),
				new: anyString(frame, "new", "Missing diff states"),
			};
		case "console": {
			const level = frame.level;
			if (level !== "log" && level !== "warn" && level !== "error") refuse("Invalid `level`");
			const args = frame.args;
			if (!Array.isArray(args)) refuse("Invalid `args`");
			return { id, verb, level, args } satisfies ConsoleRequest & { id: string };
		}
		default:
			return refuse(`Unknown verb: ${verb}`);
	}
}

// ============================================================================
// Field readers
//
// One per protocol field shape. Each either returns the declared type or
// refuses with the protocol's error words, so the arms above read as the
// protocol's own field list.
// ============================================================================

/** A required string, non-empty: an address, an id, a path. */
function nonEmpty(frame: Record<string, unknown>, key: string, error: string): string {
	const value = frame[key];
	if (typeof value !== "string" || value === "") refuse(error);
	return value;
}

/** A required string that may be empty (a prompt, a label, a name): the host
 * trims or ignores emptiness at its own seam. */
function anyString(frame: Record<string, unknown>, key: string, error: string): string {
	const value = frame[key];
	if (typeof value !== "string") refuse(error);
	return value;
}

/** A required string with content: whitespace alone is not text. */
function prose(frame: Record<string, unknown>, key: string, error: string): string {
	const value = frame[key];
	if (typeof value !== "string" || value.trim() === "") refuse(error);
	return value;
}

/** The optional carries a prompt and a creation share: image attachments, a
 * model, and a thinking level. Declared once because both verbs admit exactly
 * these three, and a divergence between them would be a wire difference no
 * client could see coming. A field the frame omitted stays absent rather than
 * becoming `undefined`, so the message carries only what was sent. */
function carries(frame: Record<string, unknown>): Partial<Pick<PromptRequest, "images" | "model" | "thinkingLevel">> {
	const present: Partial<Pick<PromptRequest, "images" | "model" | "thinkingLevel">> = {};
	const images = imageList(frame);
	if (images !== undefined) present.images = images;
	const model = modelRef(frame);
	if (model !== undefined) present.model = model;
	const thinkingLevel = thinkingLevelName(frame);
	if (thinkingLevel !== undefined) present.thinkingLevel = thinkingLevel;
	return present;
}

/** Optional image attachments, rebuilt as the wire's `ImageContent`: the
 * opaque base64 blob is bounded here, and the forwarded value carries the
 * declared `type` rather than whatever the page wrote. */
function imageList(frame: Record<string, unknown>): ImageContent[] | undefined {
	const value = frame.images;
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > MAX_IMAGES_PER_MESSAGE) refuse("Invalid `images`");
	const images: ImageContent[] = [];
	for (const item of value) {
		if (!isRecord(item)) refuse("Invalid `images`");
		const { data, mimeType } = item;
		if (typeof data !== "string" || data.length > MAX_IMAGE_BASE64_LENGTH) refuse("Invalid `images`");
		if (typeof mimeType !== "string") refuse("Invalid `images`");
		images.push({ type: "image", data, mimeType });
	}
	return images;
}

/** Optional model selection. Both halves are required: a half-applied carry
 * would misattribute the turn. */
function modelRef(frame: Record<string, unknown>): ModelRef | undefined {
	const value = frame.model;
	if (value === undefined) return undefined;
	if (!isRecord(value)) refuse("Invalid `model`");
	const provider = value.provider;
	const modelId = value.modelId;
	if (typeof provider !== "string" || provider === "") refuse("Invalid `model`");
	if (typeof modelId !== "string" || modelId === "") refuse("Invalid `model`");
	return { provider, modelId };
}

/** Optional thinking level, restricted to the names `getDaemonInfo` reports:
 * pi would cast an unknown name straight into its state, so a value outside
 * the set is a client bug rather than something to clamp. */
function thinkingLevelName(frame: Record<string, unknown>): string | undefined {
	const value = frame.thinkingLevel;
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !THINKING_LEVEL_NAMES.includes(value)) refuse("Invalid `thinkingLevel`");
	return value;
}

/** The pinned-model replacement: shape and wire limits only. An entry the
 * catalogue cannot resolve is the host's to filter, so a replace is a
 * proposal and the pushed list is the verdict. */
function pinnedModels(frame: Record<string, unknown>): PinnedModelSelection[] {
	const value = frame.models;
	if (!Array.isArray(value)) refuse("Invalid `models`");
	if (value.length > MAX_PINNED_MODELS) refuse("Too many pinned models");
	const models: PinnedModelSelection[] = [];
	for (const item of value) {
		if (!isRecord(item)) refuse("Invalid `models`");
		const provider = item.provider;
		const id = item.id;
		if (typeof provider !== "string" || provider === "") refuse("Invalid `models`");
		if (typeof id !== "string" || id === "") refuse("Invalid `models`");
		const thinkingLevel = item.thinkingLevel;
		if (thinkingLevel !== undefined) {
			if (typeof thinkingLevel !== "string" || !THINKING_LEVEL_NAMES.includes(thinkingLevel)) {
				refuse("Invalid `models`");
			}
			models.push({ provider, id, thinkingLevel });
		} else models.push({ provider, id });
	}
	return models;
}

/** The lazy-field pull: one entry id and one document path per item, nothing
 * else. Demand belongs to the reading observation, so an item is only ever
 * this pair. */
function pullItems(frame: Record<string, unknown>): PullRequestItem[] {
	const value = frame.requests;
	if (!Array.isArray(value)) refuse("Missing `requests` array");
	const requests: PullRequestItem[] = [];
	for (const item of value) {
		if (!isRecord(item)) refuse("Invalid `requests`");
		const entryId = item.entryId;
		const fieldPath = item.fieldPath;
		if (typeof entryId !== "string" || typeof fieldPath !== "string") refuse("Invalid `requests`");
		requests.push({ entryId, fieldPath });
	}
	return requests;
}

/** The client's cache prefix cursor (core/sync.md): the committed prefix it already
 * holds. Absent and `null` both mean "no cursor". */
function prefixCursor(frame: Record<string, unknown>): PrefixCursor | undefined {
	const value = frame.cursor;
	if (value === undefined || value === null) return undefined;
	if (!isRecord(value)) refuse("Invalid `cursor`");
	const sessionId = value.sessionId;
	const lastKnownId = value.lastKnownId;
	const entryCount = value.entryCount;
	if (typeof sessionId !== "string" || typeof lastKnownId !== "string") refuse("Invalid `cursor`");
	if (typeof entryCount !== "number" || !Number.isInteger(entryCount) || entryCount < 0) refuse("Invalid `cursor`");
	return { sessionId, lastKnownId, entryCount };
}

/** The history page cursor: a total-order position, not a Document prefix. */
function listCursor(frame: Record<string, unknown>): SessionListCursor | null | undefined {
	const value = frame.cursor;
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (!isRecord(value)) refuse("Invalid `cursor`");
	const sortTimeMs = value.sortTimeMs;
	const stem = value.stem;
	if (typeof sortTimeMs !== "number" || !Number.isFinite(sortTimeMs)) refuse("Invalid `cursor`");
	if (typeof stem !== "string") refuse("Invalid `cursor`");
	return { sortTimeMs, stem };
}

/** The page size: a count, not a token or a string. */
function listMax(frame: Record<string, unknown>): number | null | undefined {
	const value = frame.max;
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isFinite(value)) refuse("Invalid `max`");
	return value;
}

function sessionLocation(frame: Record<string, unknown>): SessionLocation {
	const value = frame.location;
	if (value !== "inbox" && value !== "later" && value !== "archive") refuse("Invalid `location`");
	return value;
}

/** The optional repository state a read query names: omitted reads the live
 * working tree. */
function stateOf(frame: Record<string, unknown>): { state?: SnapshotState } {
	const value = frame.state;
	if (value === undefined) return {};
	if (typeof value !== "string" || value === "") refuse("Invalid `state`");
	return { state: value };
}
