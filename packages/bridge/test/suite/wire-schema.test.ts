// The wire's runtime schemas: what a socket boundary admits, and what it refuses.
//
// These are unit tests of the declarations, not of a transport: every case feeds
// a hand-built value to the same `Check` the boundaries will use, so a change to
// a schema shows up here before it shows up as a dropped frame.

import { describe, expect, it } from "vitest";
import { wireSchema } from "../../src/core/index.ts";
import {
	WorkerFrameSchema,
	WorkerObservationFrameSchema,
	WorkerProbeReplySchema,
	WorkerReplySchema,
	WorkerRequestSchema,
} from "../../src/host/worker/worker-schema.ts";

const check = wireSchema.checkSchema;

const sessionRef = { projectId: "p", sessionId: "s", stem: "stem" };

const liveMessage = {
	id: "e1",
	parentId: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	kind: "message",
	role: "user",
	content: [{ type: "text", text: "hello" }],
	isSealed: false,
};

const sealedMessage = { ...liveMessage, isSealed: true, ord: 0 };

describe("wire value schemas", () => {
	it("admits both entry lifecycle forms and nothing in between", () => {
		expect(check(wireSchema.EntrySchema, liveMessage)).toBe(true);
		expect(check(wireSchema.EntrySchema, sealedMessage)).toBe(true);
		// A live form has no position in the durable order.
		expect(check(wireSchema.EntrySchema, { ...liveMessage, ord: 0 })).toBe(false);
		// A persisted form always carries one.
		expect(check(wireSchema.EntrySchema, { ...liveMessage, isSealed: true })).toBe(false);
	});

	it("refuses an entry that names no known kind", () => {
		expect(check(wireSchema.EntrySchema, { ...liveMessage, kind: "invented" })).toBe(false);
	});

	it("admits a document and refuses an entry body that is not one", () => {
		const document = { status: status(), entries: { e1: sealedMessage } };
		expect(check(wireSchema.DocumentSchema, document)).toBe(true);
		expect(check(wireSchema.DocumentSchema, { ...document, entries: { e1: { kind: "message" } } })).toBe(false);
	});

	it("admits persisted assistant metadata with no usage", () => {
		const entry = {
			...sealedMessage,
			role: "assistant",
			usage: {
				input: 1,
				output: 2,
				cacheRead: 3,
				cacheWrite: 4,
				reasoning: 5,
				totalTokens: 6,
				cost: {
					input: 0.1,
					output: 0.2,
					cacheRead: 0.3,
					cacheWrite: 0.4,
					total: 1,
					totalFromProvider: false,
				},
			},
		};
		expect(check(wireSchema.EntrySchema, entry)).toBe(true);
		expect(check(wireSchema.EntrySchema, { ...entry, usage: null })).toBe(true);
	});

	it("treats a cleared label as absent, not as an undefined value", () => {
		const label = {
			id: "e1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			kind: "label",
			targetId: "e2",
			isSealed: true,
			ord: 3,
		};
		expect(check(wireSchema.EntrySchema, label)).toBe(true);
		expect(check(wireSchema.EntrySchema, { ...label, label: "review" })).toBe(true);
	});
});

describe("browser request schemas", () => {
	it("admits a prompt with every optional carry", () => {
		expect(
			check(wireSchema.PromptRequestSchema, {
				verb: "prompt",
				text: "hello",
				images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
				model: { provider: "anthropic", modelId: "claude" },
				thinkingLevel: "high",
			}),
		).toBe(true);
	});

	it("refuses a prompt that carries no text", () => {
		expect(check(wireSchema.PromptRequestSchema, { verb: "prompt" })).toBe(false);
	});

	it("refuses a thinking level outside the protocol's set", () => {
		expect(check(wireSchema.PromptRequestSchema, { verb: "prompt", text: "hi", thinkingLevel: "extreme" })).toBe(
			false,
		);
	});

	it("refuses a create request whose first prompt is whitespace", () => {
		const request = { verb: "newSession", projectId: "p", operationId: "op", text: "   " };
		expect(check(wireSchema.NewSessionRequestSchema, request)).toBe(false);
		expect(check(wireSchema.NewSessionRequestSchema, { ...request, text: "hi" })).toBe(true);
	});

	it("bounds the image list and the pinned list", () => {
		const image = { type: "image", data: "AAAA", mimeType: "image/png" };
		expect(
			check(wireSchema.PromptRequestSchema, {
				verb: "prompt",
				text: "hi",
				images: [image, image, image, image, image, image],
			}),
		).toBe(false);
		const pin = { provider: "p", id: "m" };
		expect(
			check(wireSchema.SetPinnedModelsRequestSchema, { verb: "setPinnedModels", models: Array(65).fill(pin) }),
		).toBe(false);
	});

	it("states one request and one reply for every declared verb", () => {
		expect(Object.keys(wireSchema.requestSchemas).sort()).toEqual(Object.keys(wireSchema.replySchemas).sort());
		expect(wireSchema.rpcVerbNames).toContain("openSession");
		expect(wireSchema.rpcVerbNames).not.toContain("invented");
	});

	it("admits every declared verb's minimal frame", () => {
		const minimal: Record<string, Record<string, unknown>> = {
			abort: {},
			asrCredentials: {},
			compact: {},
			console: { level: "log", args: [1, "two", null] },
			detach: {},
			discardSteer: {},
			getDaemonInfo: {},
			gitBase: { directory: "/repo", commit: "abc" },
			gitDiff: { directory: "/repo", old: "head", new: "worktree" },
			gitShow: { commit: "abc" },
			listDirectory: { path: "/repo" },
			listFiles: { prefix: "src/", projectId: "p" },
			listQueue: {},
			listSessions: { projectId: "p" },
			navigate: { entryId: null },
			newSession: { projectId: "p", operationId: "op", text: "hi" },
			openSession: { projectId: "p", stem: "s" },
			prompt: { text: "hi" },
			pull: { requests: [{ entryId: "e1", fieldPath: "/thinking" }] },
			readFile: { path: "/repo/file" },
			recoverTurn: {},
			renameSession: { name: "n" },
			setLabel: { entryId: "e1", label: "l" },
			setPinnedModels: { models: [] },
			setSessionLocation: { projectId: "p", stem: "s", location: "later" },
			textPolish: { text: "draft" },
			trashSession: { projectId: "p", stem: "s" },
		};
		for (const verb of wireSchema.rpcVerbNames) {
			const payload = { verb, ...minimal[verb] };
			expect(check(wireSchema.requestSchemas[verb], payload), verb).toBe(true);
		}
	});
});

describe("browser reply schemas", () => {
	it("admits a history page and refuses a row that is not a session", () => {
		const reply = { id: "1", ok: true, sessions: [sessionRow()], hasMore: false };
		expect(check(wireSchema.ListSessionsReplySchema, reply)).toBe(true);
		expect(check(wireSchema.ListSessionsReplySchema, { ...reply, sessions: [{ projectId: "p" }] })).toBe(false);
	});

	it("keeps a refusal outside the success shapes", () => {
		const refused = {
			id: "1",
			ok: false,
			failure: { kind: "unknown_session", message: "no session attached" },
		};
		expect(check(wireSchema.RpcFailureReplySchema, refused)).toBe(true);
		// The kind is closed: a peer cannot invent one this build would have to
		// switch on.
		expect(check(wireSchema.RpcFailureReplySchema, { ...refused, failure: { kind: "gone", message: "x" } })).toBe(
			false,
		);
		expect(check(wireSchema.RpcFailureReplySchema, { id: "1", ok: true })).toBe(false);
	});

	it("requires the attachment generation a pull reply describes", () => {
		const reply = { id: "1", ok: true, values: [], generation: 2 };
		expect(check(wireSchema.PullReplySchema, reply)).toBe(true);
		expect(check(wireSchema.PullReplySchema, { id: "1", ok: true, values: [] })).toBe(false);
	});
});

describe("push schemas", () => {
	it("admits an initial sync and refuses one whose document is malformed", () => {
		const push = {
			kind: "replace",
			session: sessionRef,
			document: { status: status(), entries: { e1: sealedMessage } },
			generation: 1,
		};
		expect(check(wireSchema.ReplaceMessageSchema, push)).toBe(true);
		expect(
			check(wireSchema.ReplaceMessageSchema, {
				...push,
				document: { status: status(), entries: { e1: { kind: "message" } } },
			}),
		).toBe(false);
	});

	it("admits the two queue frames and refuses a third mode", () => {
		const snapshot = { kind: "queue_changed", mode: "snapshot", revision: 1, sessions: [] };
		const delta = {
			kind: "queue_changed",
			mode: "delta",
			revision: 2,
			upsert: [],
			remove: [],
			invalidateHistory: [],
		};
		expect(check(wireSchema.ServerPushMessageSchema, snapshot)).toBe(true);
		expect(check(wireSchema.ServerPushMessageSchema, delta)).toBe(true);
		expect(check(wireSchema.ServerPushMessageSchema, { ...snapshot, mode: "merge" })).toBe(false);
	});

	it("refuses an operation the patch model does not declare", () => {
		expect(
			check(wireSchema.PatchMessageSchema, { kind: "patch", generation: 1, ops: [{ op: "remove", path: "/a" }] }),
		).toBe(true);
		expect(
			check(wireSchema.PatchMessageSchema, { kind: "patch", generation: 1, ops: [{ op: "invent", path: "/a" }] }),
		).toBe(false);
	});
});

describe("worker frame schemas", () => {
	const target = {
		projectId: "p",
		stem: "s",
		sessionId: "sid",
		cwd: "/repo",
		worker: { id: "w1", incarnation: "i1", generation: 1 },
		activation: 2,
	};

	it("admits a targeted command and refuses one that names no activation", () => {
		expect(check(WorkerRequestSchema, { id: "1", kind: "setLabel", target, entryId: "e1", label: "l" })).toBe(true);
		expect(check(WorkerRequestSchema, { id: "1", kind: "setLabel", entryId: "e1", label: "l" })).toBe(false);
		expect(check(WorkerRequestSchema, { id: "1", kind: "invented" })).toBe(false);
	});

	it("requires a result on a successful reply and a failure on a refusal", () => {
		expect(check(WorkerReplySchema, { id: "1", ok: true, result: null })).toBe(true);
		expect(check(WorkerReplySchema, { id: "1", ok: true })).toBe(false);
		// The same refusal vocabulary the browser socket carries, so the Daemon
		// forwards a Worker's kind instead of re-stating it in prose.
		expect(
			check(WorkerReplySchema, {
				id: "1",
				ok: false,
				failure: { kind: "unavailable", message: "refused" },
			}),
		).toBe(true);
	});

	it("admits an observation frame and refuses an unknown one", () => {
		expect(check(WorkerObservationFrameSchema, { kind: "patch", ops: [{ op: "remove", path: "/a" }] })).toBe(true);
		expect(check(WorkerObservationFrameSchema, { kind: "closed", address: { projectId: "p", stem: "s" } })).toBe(
			true,
		);
		expect(check(WorkerObservationFrameSchema, { kind: "invented" })).toBe(false);
	});

	it("admits an event push and refuses an undeclared event kind", () => {
		expect(check(WorkerFrameSchema, { kind: "event", event: { kind: "pinned_models_changed" } })).toBe(true);
		expect(check(WorkerFrameSchema, { kind: "event", event: { kind: "invented" } })).toBe(false);
	});

	it("admits the discovery probe and its reply", () => {
		expect(
			check(WorkerFrameSchema, {
				kind: "hello",
				build: { version: "1", commit: "abc", date: "d" },
				registration: { id: "w", incarnation: "i", generation: 1 },
				info: { projects: [], models: [], pinnedModels: [], visibleModels: [], thinkingLevels: [] },
			}),
		).toBe(true);
		expect(check(WorkerProbeReplySchema, { id: "probe", ok: true, web: null })).toBe(true);
		expect(check(WorkerProbeReplySchema, { id: "probe", ok: false, error: "another build" })).toBe(true);
	});
});

describe("compiled schema checks", () => {
	it("answers per value and per schema, not once per cache entry", () => {
		// The engine caches a compiled validator by the schema object. A cached
		// verdict would let one frame inherit the previous one's answer, and a cache
		// keyed by anything but the schema would let one declaration answer for
		// another.
		expect(check(wireSchema.EntrySchema, liveMessage)).toBe(true);
		expect(check(wireSchema.EntrySchema, { ...liveMessage, isSealed: true })).toBe(false);
		expect(check(wireSchema.PatchOpSchema, liveMessage)).toBe(false);
		expect(check(wireSchema.EntrySchema, sealedMessage)).toBe(true);
	});
});

function status() {
	return {
		leafId: null,
		name: "",
		model: { provider: "", modelId: "" },
		thinkingLevel: "off",
		isStreaming: false,
		isCompacting: false,
		stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
		contextUsage: null,
		pendingSteer: [],
	};
}

function sessionRow() {
	return {
		projectId: "p",
		sessionId: "s",
		stem: "stem",
		location: "inbox",
		timestamp: "2026-01-01T00:00:00.000Z",
	};
}
