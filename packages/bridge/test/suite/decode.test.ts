// The socket decoder is the transport's only trust boundary, so this file
// pins two things it owns: which payload each verb admits, and the exact words
// a refusal uses. The integration half (connection-verbs.test.ts) pins that the
// Connection answers with those words; this half pins that the rule itself is
// the protocol's, verb by verb, including the fields a handler used to check.
//
// The valid-payload table is exhaustive on purpose: a verb added to the
// protocol without an entry here fails `decodeRequest`'s switch first, and
// this table second, so neither can silently drift.

import { describe, expect, it } from "vitest";
import type { ClientMessage, FailureKind } from "../../src/core/index.ts";
import {
	MAX_COMPACT_INSTRUCTIONS,
	MAX_IMAGE_BASE64_LENGTH,
	MAX_IMAGES_PER_MESSAGE,
	MAX_PINNED_MODELS,
	type RpcVerb,
} from "../../src/core/index.ts";
import { decodeClientFrame } from "../../src/host/transport/decode.ts";

/** Decode and require a request, so a test reads the admitted payload. */
function admitted(raw: unknown): ClientMessage {
	const decoded = decodeClientFrame(raw);
	if (decoded.kind !== "request") throw new Error(`expected a request, got ${JSON.stringify(decoded)}`);
	return decoded.msg;
}

/** Decode and require the refusal's words. */
function refusal(raw: unknown): string {
	const decoded = decodeClientFrame(raw);
	if (decoded.kind !== "refused") throw new Error(`expected a refusal, got ${JSON.stringify(decoded)}`);
	return decoded.failure.message;
}

/** Decode and require the refusal's kind: what a client branches on. */
function refusalKind(raw: unknown): FailureKind {
	const decoded = decodeClientFrame(raw);
	if (decoded.kind !== "refused") throw new Error(`expected a refusal, got ${JSON.stringify(decoded)}`);
	return decoded.failure.kind;
}

const image = { type: "image", data: "aGk=", mimeType: "image/png" };
const cursor = { sessionId: "s1", lastKnownId: "e9", entryCount: 10 };

/** One minimal valid frame per verb. `RpcVerb` is exhaustive: a verb without a
 * row here fails to compile, so the decoder's switch and this table cannot
 * drift apart. */
const VALID = {
	openSession: { verb: "openSession", projectId: "p", stem: "s" },
	newSession: { verb: "newSession", projectId: "p", text: "hi", operationId: "op" },
	detach: { verb: "detach" },
	prompt: { verb: "prompt", text: "hi" },
	abort: { verb: "abort" },
	discardSteer: { verb: "discardSteer" },
	compact: { verb: "compact" },
	renameSession: { verb: "renameSession", name: "n" },
	setLabel: { verb: "setLabel", entryId: "e1", label: "l" },
	navigate: { verb: "navigate", entryId: null },
	recoverTurn: { verb: "recoverTurn" },
	gitShow: { verb: "gitShow", commit: "a".repeat(40) },
	pull: { verb: "pull", requests: [{ entryId: "e1", fieldPath: "blocks.0.text" }] },
	trashSession: { verb: "trashSession", projectId: "p", stem: "s" },
	listSessions: { verb: "listSessions", projectId: "p" },
	listQueue: { verb: "listQueue" },
	setSessionLocation: { verb: "setSessionLocation", projectId: "p", stem: "s", location: "inbox" },
	getDaemonInfo: { verb: "getDaemonInfo" },
	setPinnedModels: { verb: "setPinnedModels", models: [{ provider: "p", id: "m" }] },
	asrCredentials: { verb: "asrCredentials" },
	textPolish: { verb: "textPolish", text: "draft" },
	listFiles: { verb: "listFiles", prefix: "", projectId: "p" },
	readFile: { verb: "readFile", path: "/a" },
	listDirectory: { verb: "listDirectory", path: "/a" },
	gitBase: { verb: "gitBase", directory: "/a", commit: "a".repeat(40) },
	gitDiff: { verb: "gitDiff", directory: "/a", old: "head", new: "worktree" },
	gitHistory: { verb: "gitHistory", directory: "/a" },
	gitRefs: { verb: "gitRefs", directory: "/a" },
	gitResetPreview: { verb: "gitResetPreview", directory: "/a", target: "a".repeat(40) },
	gitReset: { verb: "gitReset", directory: "/a", target: "a".repeat(40), clean: true, expectedHead: "a".repeat(40) },
	console: { verb: "console", level: "log", args: ["hi"] },
} satisfies Record<RpcVerb, Record<string, unknown>>;

describe("decodeClientFrame: admitted requests", () => {
	it("admits every protocol verb with the payload its type declares", () => {
		for (const [verb, body] of Object.entries(VALID)) {
			const msg = admitted({ id: "r1", ...body });
			expect(msg.id, verb).toBe("r1");
			expect(msg.verb, verb).toBe(verb);
		}
	});

	it("refuses a field the protocol does not declare", () => {
		// The frame is the declared shape or it is refused: a handler can rely on
		// its message, and a client that sends a field this daemon does not know
		// hears about it instead of being silently ignored.
		expect(refusal({ id: "r1", verb: "abort", futureField: { deeply: ["nested"] } })).toBe(
			"Unexpected `futureField`",
		);
	});

	it("admits an image attachment in the declared wire type", () => {
		const msg = admitted({ id: "r1", verb: "prompt", text: "hi", images: [image] });
		expect(msg).toMatchObject({ images: [image] });
	});

	it("keeps null and absent optional fields distinct where the protocol does", () => {
		expect(admitted({ id: "r1", ...VALID.listSessions })).not.toHaveProperty("cursor");
		expect(admitted({ id: "r1", ...VALID.listSessions, cursor: null })).toHaveProperty("cursor", null);
		expect(admitted({ id: "r1", ...VALID.listSessions, cursor: { sortTimeMs: 1, stem: "s" } })).toHaveProperty(
			"cursor",
			{ sortTimeMs: 1, stem: "s" },
		);
		expect(admitted({ id: "r1", ...VALID.openSession, cursor })).toHaveProperty("cursor", cursor);
		// A null cursor means "no cursor" for the attachment transition too.
		expect(admitted({ id: "r1", ...VALID.openSession, cursor: null })).not.toHaveProperty("cursor");
	});

	it("admits an empty required string only where the protocol allows one", () => {
		// A prompt and a name are prose the host trims; addresses and ids are not.
		expect(admitted({ id: "r1", ...VALID.prompt, text: "" })).toMatchObject({ text: "" });
		expect(admitted({ id: "r1", ...VALID.renameSession, name: "" })).toMatchObject({ name: "" });
		expect(admitted({ id: "r1", ...VALID.setLabel, label: "" })).toMatchObject({ label: "" });
		expect(refusal({ id: "r1", ...VALID.listSessions, projectId: "" })).toBe("Missing `projectId`");
	});
});

describe("decodeClientFrame: refusals", () => {
	it("refuses an unknown verb by name", () => {
		expect(refusal({ id: "r1", verb: "notAVerb" })).toBe("Unknown verb: notAVerb");
		expect(refusal({ id: "r1", verb: 42 })).toBe("Unknown verb: 42");
		expect(refusal({ id: "r1" })).toBe("Unknown verb: undefined");
	});

	it("states `invalid` for every frame outside the protocol: the sender is wrong", () => {
		// The kind is the one thing a client branches on, and a refusal here can
		// never mean the host failed: the same bytes would be refused again.
		expect(refusalKind({ id: "r1", verb: "notAVerb" })).toBe("invalid");
		expect(refusalKind({ id: "r1", verb: "openSession" })).toBe("invalid");
		expect(refusalKind({ id: "r1", verb: "prompt", text: 42 })).toBe("invalid");
	});

	it("discards a frame it cannot attribute to an id", () => {
		// No id means no reply to correlate: the Connection logs and drops it.
		const invalid = (message: string) => ({ kind: "discarded", failure: { kind: "invalid", message } });
		expect(decodeClientFrame(null)).toEqual(invalid("frame is not a JSON object"));
		expect(decodeClientFrame([])).toEqual(invalid("frame is not a JSON object"));
		expect(decodeClientFrame("frame")).toEqual(invalid("frame is not a JSON object"));
		expect(decodeClientFrame({ verb: "abort" })).toEqual(invalid("frame has no `id`"));
		expect(decodeClientFrame({ id: 7, verb: "abort" })).toEqual(invalid("frame has no `id`"));
		expect(decodeClientFrame({ id: "", verb: "abort" })).toEqual(invalid("frame has no `id`"));
	});

	it("refuses a missing or malformed address", () => {
		expect(refusal({ id: "r1", verb: "openSession" })).toBe("Missing `projectId`");
		expect(refusal({ id: "r1", verb: "openSession", projectId: "p" })).toBe("Missing `stem`");
		expect(refusal({ id: "r1", verb: "openSession", projectId: "p", stem: "s", cursor: "nope" })).toBe(
			"Invalid `cursor`",
		);
		expect(refusal({ id: "r1", verb: "openSession", projectId: "p", stem: "s", cursor: { sessionId: "s" } })).toBe(
			"Invalid `cursor`",
		);
		expect(
			refusal({
				id: "r1",
				verb: "openSession",
				projectId: "p",
				stem: "s",
				cursor: { sessionId: "s", lastKnownId: "e", entryCount: -1 },
			}),
		).toBe("Invalid `cursor`");
	});

	it("checks newSession in protocol order", () => {
		const base = { id: "r1", verb: "newSession", projectId: "p" };
		expect(refusal(base)).toBe("Missing `text`");
		expect(refusal({ ...base, text: "   " })).toBe("Missing `text`");
		expect(refusal({ ...base, text: "hi" })).toBe("Missing `operationId`");
		expect(refusal({ ...base, text: "hi", operationId: "op", images: "nope" })).toBe("Invalid `images`");
		expect(refusal({ ...base, text: "hi", operationId: "op", model: { provider: "p" } })).toBe("Invalid `model`");
		expect(refusal({ ...base, text: "hi", operationId: "op", thinkingLevel: 42 })).toBe("Invalid `thinkingLevel`");
		expect(refusal({ ...base, text: "hi", operationId: "op", thinkingLevel: "ultra" })).toBe(
			"Invalid `thinkingLevel`",
		);
	});

	it("refuses attachments the wire could not deliver", () => {
		const prompt = { id: "r1", verb: "prompt", text: "hi" };
		expect(refusal({ ...prompt, images: {} })).toBe("Invalid `images`");
		expect(refusal({ ...prompt, images: [null] })).toBe("Invalid `images`");
		expect(refusal({ ...prompt, images: [{ data: 1, mimeType: "image/png" }] })).toBe("Invalid `images`");
		expect(refusal({ ...prompt, images: [{ data: "aGk=" }] })).toBe("Invalid `images`");
		// `type` is part of the declared wire type, so an attachment without one
		// is a frame outside the protocol rather than one to repair.
		expect(refusal({ ...prompt, images: [{ data: "aGk=", mimeType: "image/png" }] })).toBe("Invalid `images`");
		expect(refusal({ ...prompt, images: [{ ...image, extra: 1 }] })).toBe("Unexpected `images[0].extra`");
		expect(refusal({ ...prompt, images: Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => image) })).toBe(
			"Invalid `images`",
		);
		expect(
			refusal({
				...prompt,
				images: [{ ...image, data: "a".repeat(MAX_IMAGE_BASE64_LENGTH + 1) }],
			}),
		).toBe("Invalid `images`");
	});

	it("refuses a half-applied model carry", () => {
		const prompt = { id: "r1", verb: "prompt", text: "hi" };
		expect(refusal({ ...prompt, model: "p/m" })).toBe("Invalid `model`");
		expect(refusal({ ...prompt, model: { provider: 1, modelId: "m" } })).toBe("Invalid `model`");
		expect(refusal({ ...prompt, model: { provider: "p" } })).toBe("Invalid `model`");
		expect(refusal({ ...prompt, model: { provider: "", modelId: "m" } })).toBe("Invalid `model`");
		expect(refusal({ ...prompt, model: { provider: "p", modelId: "" } })).toBe("Invalid `model`");
	});

	it("refuses compaction instructions the worker would truncate", () => {
		expect(refusal({ id: "r1", verb: "compact", customInstructions: 1 })).toBe("Invalid `customInstructions`");
		expect(refusal({ id: "r1", verb: "compact", customInstructions: "x".repeat(MAX_COMPACT_INSTRUCTIONS + 1) })).toBe(
			"`customInstructions` is too long",
		);
	});

	it("refuses a pinned replacement the host would have to guess at", () => {
		const base = { id: "r1", verb: "setPinnedModels" };
		expect(refusal(base)).toBe("Invalid `models`");
		expect(refusal({ ...base, models: "p/m" })).toBe("Invalid `models`");
		expect(refusal({ ...base, models: [{ provider: "p" }] })).toBe("Invalid `models`");
		expect(refusal({ ...base, models: [{ provider: "", id: "m" }] })).toBe("Invalid `models`");
		expect(refusal({ ...base, models: [{ provider: "p", id: "m", thinkingLevel: "ultra" }] })).toBe(
			"Invalid `models`",
		);
		expect(
			refusal({
				...base,
				models: Array.from({ length: MAX_PINNED_MODELS + 1 }, (_, index) => ({ provider: "p", id: `m${index}` })),
			}),
		).toBe("Too many pinned models");
	});

	it("refuses a pull whose items are not field paths", () => {
		const base = { id: "r1", verb: "pull" };
		expect(refusal(base)).toBe("Missing `requests` array");
		expect(refusal({ ...base, requests: "nope" })).toBe("Missing `requests` array");
		expect(refusal({ ...base, requests: [null] })).toBe("Invalid `requests`");
		expect(refusal({ ...base, requests: [{ entryId: "e1" }] })).toBe("Invalid `requests`");
	});

	it("refuses a page query the history reader could not run", () => {
		const base = { id: "r1", verb: "listSessions", projectId: "p" };
		expect(refusal({ ...base, max: "10" })).toBe("Invalid `max`");
		expect(refusal({ ...base, cursor: "nope" })).toBe("Invalid `cursor`");
		expect(refusal({ ...base, cursor: { sortTimeMs: "1", stem: "s" } })).toBe("Invalid `cursor`");
		expect(refusal({ ...base, cursor: { sortTimeMs: 1 } })).toBe("Invalid `cursor`");
	});

	it("refuses a placement the store has no value for", () => {
		const base = { id: "r1", verb: "setSessionLocation", projectId: "p", stem: "s" };
		expect(refusal(base)).toBe("Invalid `location`");
		expect(refusal({ ...base, location: "trash" })).toBe("Invalid `location`");
	});

	it("refuses a console frame pi could not print", () => {
		const base = { id: "r1", verb: "console" };
		expect(refusal(base)).toBe("Invalid `level`");
		expect(refusal({ ...base, level: "info" })).toBe("Invalid `level`");
		expect(refusal({ ...base, level: "log" })).toBe("Invalid `args`");
		expect(refusal({ ...base, level: "log", args: "hi" })).toBe("Invalid `args`");
	});

	it("refuses the remaining malformed payloads with the protocol's words", () => {
		expect(refusal({ id: "r1", verb: "prompt" })).toBe("Missing `text`");
		expect(refusal({ id: "r1", verb: "renameSession" })).toBe("Missing `name`");
		expect(refusal({ id: "r1", verb: "setLabel", entryId: "e1" })).toBe("Missing `label`");
		expect(refusal({ id: "r1", verb: "setLabel", label: "l" })).toBe("Missing `entryId`");
		expect(refusal({ id: "r1", verb: "navigate", entryId: 7 })).toBe("Missing `entryId`");
		expect(refusal({ id: "r1", verb: "gitShow", commit: "" })).toBe("Missing `commit`");
		expect(refusal({ id: "r1", verb: "trashSession", projectId: "p" })).toBe("Missing `stem`");
		expect(refusal({ id: "r1", verb: "textPolish", text: "  " })).toBe("Missing `text`");
		expect(refusal({ id: "r1", verb: "listFiles", prefix: "" })).toBe("Missing `projectId`");
		expect(refusal({ id: "r1", verb: "readFile" })).toBe("Missing `path`");
		expect(refusal({ id: "r1", verb: "readFile", path: "/a", state: "" })).toBe("Invalid `state`");
		expect(refusal({ id: "r1", verb: "listDirectory", path: "/a", state: 1 })).toBe("Invalid `state`");
		expect(refusal({ id: "r1", verb: "gitBase", directory: "/a" })).toBe("Missing `commit`");
		expect(refusal({ id: "r1", verb: "gitBase", commit: "c" })).toBe("Missing `directory`");
		expect(refusal({ id: "r1", verb: "gitDiff", directory: "/a", old: "head" })).toBe("Missing diff states");
	});
});
