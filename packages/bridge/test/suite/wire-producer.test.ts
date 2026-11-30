// The wire schemas held to the frames this repository actually produces.
//
// `wire-schema.test.ts` feeds the schemas hand-built values. That proves the
// declarations say what they are meant to say, not that the daemon sends what
// they say: a field the host adds, renames, or omits is invisible to a
// hand-built frame. This file runs the real producers — the Manager's
// observation stream through a Connection, and the daemon verbs — and checks
// every frame they emit against the same schemas the browser reads.
//
// The browser does not re-check push payloads at run time: a Document frame
// costs 5 ms at 50 entries and 35 ms at 500, which is 10–50× its own JSON parse
// (see `client.ts`). This test is where that cost is paid instead — once, in
// the suite, against the producer that would otherwise drift.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { wireSchema } from "../../src/core/index.ts";
import { Connection } from "../../src/host/transport/index.ts";
import {
	attachTestManager,
	collectFrames,
	createWsPair,
	mockDaemonVerbs,
	mockSessionRef,
	waitForFrame,
	waitForOpen,
} from "./conn-helpers.ts";
import { type BridgeHarness, createBridgeHarness } from "./harness.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

/** Frames one socket received, as the browser's parser sees them: the producer's
 * object passed through JSON. */
function wireForm(frame: unknown): unknown {
	return JSON.parse(JSON.stringify(frame));
}

/** The first frame outside `schema`, or null when every one conforms. */
function firstNonconforming(frames: unknown[], schema: TSchema) {
	for (const frame of frames) {
		const value = wireForm(frame);
		if (!wireSchema.checkSchema(schema, value)) {
			const failure = wireSchema.firstFailure(schema, value);
			return { frame: value, failure };
		}
	}
	return null;
}

const harnesses: BridgeHarness[] = [];
const sockets: Array<{ close: () => void }> = [];

/** Released by the gated-tool test in its `finally`; a test that throws before
 * its own teardown would otherwise leave the Manager mid-turn. */
let releaseGate: () => void = () => {};

afterEach(() => {
	while (sockets.length) sockets.pop()?.close();
	while (harnesses.length) harnesses.pop()?.cleanup();
});

/** Best-effort poll: teardown proceeds on timeout rather than masking the
 * assertion that failed first. */
async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe("produced push frames", () => {
	it("an attach's initial sync and its live patches are declared pushes", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		sockets.push(serverWs, clientWs);
		await waitForOpen(clientWs);
		const frames = collectFrames(clientWs);
		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);

		const ref = { projectId: "proj", sessionId: bh.manager.liveSessionId, stem: mockSessionRef.stem };
		await attachTestManager(conn, bh.manager, ref, null);
		const replace = await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "replace");
		expect((replace as { kind: string }).kind).toBe("replace");

		// A live patch: the producer's own ops, not a built one.
		await bh.manager.prompt("hello");
		await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "patch");

		const offender = firstNonconforming(frames, wireSchema.ServerPushMessageSchema);
		expect(offender, `unexpected frame ${JSON.stringify(offender)?.slice(0, 400)}`).toBeNull();
	}, 30_000);

	it("an attach during a running tool ships the live forms, and the schema accepts them", async () => {
		// The window a reconnect lands in: a tool is running, so the replace carries
		// live forms (the running result, and the assistant turn that issued the
		// call). A live form states only what it knows: a field it cannot state is
		// absent, never null, or the browser refuses the whole snapshot.
		let markStarted: () => void = () => {};
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const gated: ToolDefinition = {
			name: "gated",
			label: "Gated",
			description: "Reports its start, then blocks until the test releases it.",
			parameters: Type.Object({}),
			async execute() {
				markStarted();
				await new Promise<void>((resolve) => {
					releaseGate = resolve;
				});
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const bh = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			customTools: [gated],
			responses: [
				fauxAssistantMessage(fauxToolCall("gated", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("finished"),
			],
		});
		harnesses.push(bh);
		try {
			void bh.manager.prompt("run the gated tool");
			await started;

			const { serverWs, clientWs } = await createWsPair();
			sockets.push(serverWs, clientWs);
			await waitForOpen(clientWs);
			const frames = collectFrames(clientWs);
			const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
			const ref = { projectId: "proj", sessionId: bh.manager.liveSessionId, stem: mockSessionRef.stem };
			await attachTestManager(conn, bh.manager, ref, null);
			const replace = (await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "replace")) as {
				document: { entries: Record<string, { isSealed?: boolean }> };
			};
			expect(Object.values(replace.document.entries).some((entry) => entry.isSealed === false)).toBe(true);

			const offender = firstNonconforming(frames, wireSchema.ServerPushMessageSchema);
			expect(offender, `unexpected frame ${JSON.stringify(offender)?.slice(0, 400)}`).toBeNull();
		} finally {
			// Let the released turn settle before the harness removes its temp dir.
			releaseGate();
			await waitUntil(() => !bh.manager.document.status.isStreaming);
		}
	}, 30_000);
});

describe("produced replies", () => {
	it("answers every daemon verb with its declared reply", async () => {
		const { serverWs, clientWs } = await createWsPair();
		sockets.push(serverWs, clientWs);
		await waitForOpen(clientWs);
		const frames = collectFrames(clientWs);
		new Connection(serverWs, mockDaemonVerbs, null, false);

		/** One serialized request; the reply the daemon wrote, as the browser
		 * reads it. */
		const call = async (id: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
			clientWs.send(JSON.stringify({ id, ...body }));
			const frame = await waitForFrame(frames, (f) => (f as Record<string, unknown>)?.id === id);
			return wireForm(frame) as Record<string, unknown>;
		};

		const cases: Array<[string, Record<string, unknown>]> = [
			["getDaemonInfo", { verb: "getDaemonInfo" }],
			["listSessions", { verb: "listSessions", projectId: "proj" }],
			["listQueue", { verb: "listQueue" }],
			["setPinnedModels", { verb: "setPinnedModels", models: [{ provider: "faux", id: "faux-1" }] }],
			["asrCredentials", { verb: "asrCredentials" }],
			["textPolish", { verb: "textPolish", text: "draft" }],
			["listFiles", { verb: "listFiles", projectId: "proj", prefix: "src/" }],
			// The mock daemon refuses the repository reads: the refusal is still
			// a frame the browser has to be able to read.
			["readFile", { verb: "readFile", path: "/repo/a.ts" }],
			["listDirectory", { verb: "listDirectory", path: "/repo" }],
			["gitShow", { verb: "gitShow", commit: "a".repeat(40) }],
			["gitBase", { verb: "gitBase", directory: "/repo", commit: "a".repeat(40) }],
			["gitDiff", { verb: "gitDiff", directory: "/repo", old: "head", new: "worktree" }],
		];

		for (const [index, [verb, body]] of cases.entries()) {
			const reply = await call(`p${index}`, body);
			const schema = wireSchema.replySchemas[verb as keyof typeof wireSchema.replySchemas];
			// A refusal is the protocol's own shape, not a violation of the verb's.
			const accepted =
				wireSchema.checkSchema(schema, reply) || wireSchema.checkSchema(wireSchema.RpcFailureReplySchema, reply);
			const failure = accepted ? null : wireSchema.firstFailure(schema, reply);
			expect(accepted, `${verb} reply: ${JSON.stringify(reply).slice(0, 300)} ${JSON.stringify(failure)}`).toBe(
				true,
			);
		}
	}, 30_000);

	it("answers an attached session's verb with its declared reply", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		sockets.push(serverWs, clientWs);
		await waitForOpen(clientWs);
		const frames = collectFrames(clientWs);
		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		const ref = { projectId: "proj", sessionId: bh.manager.liveSessionId, stem: mockSessionRef.stem };
		await attachTestManager(conn, bh.manager, ref, null);
		await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "replace");

		clientWs.send(JSON.stringify({ id: "attached", verb: "setLabel", entryId: "missing", label: "l" }));
		const reply = wireForm(
			await waitForFrame(frames, (f) => (f as Record<string, unknown>)?.id === "attached"),
		) as Record<string, unknown>;
		const accepted =
			wireSchema.checkSchema(wireSchema.VerbReplySchema, reply) ||
			wireSchema.checkSchema(wireSchema.RpcFailureReplySchema, reply);
		expect(accepted, JSON.stringify(reply)).toBe(true);
	}, 30_000);
});
