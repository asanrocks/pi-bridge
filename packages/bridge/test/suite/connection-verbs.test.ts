// The socket boundary's own contract: what a frame that names no request, a
// verb the protocol does not define, or a payload that does not match its
// declared type is answered with.
//
// The payload rules live in the decoder (`src/host/transport/decode.ts`) and
// its unit test pins them verb by verb. This file pins the wiring: the
// Connection parses once, answers a refusal with the id it was given, drops a
// frame it cannot attribute, and never reaches a handler with a payload the
// protocol does not declare.

import { afterEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { Connection } from "../../src/host/transport/index.ts";
import { collectFrames, createWsPair, mockDaemonVerbs, waitForFrame, waitForOpen } from "./conn-helpers.ts";

describe("connection verb dispatch", () => {
	const sockets: Array<{ close: () => void }> = [];

	afterEach(() => {
		while (sockets.length) sockets.pop()?.close();
	});

	async function withConnection(fn: (clientWs: WebSocket, frames: unknown[]) => Promise<void>): Promise<void> {
		const { serverWs, clientWs } = await createWsPair();
		sockets.push(serverWs, clientWs);
		await waitForOpen(clientWs);
		const frames = collectFrames(clientWs);
		new Connection(serverWs, mockDaemonVerbs, null, false);
		await fn(clientWs, frames);
	}

	async function call(
		clientWs: WebSocket,
		frames: unknown[],
		id: string,
		body: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		clientWs.send(JSON.stringify({ id, ...body }));
		return (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === id)) as Record<string, unknown>;
	}

	it("refuses a verb the protocol does not define", async () => {
		await withConnection(async (clientWs, frames) => {
			const reply = await call(clientWs, frames, "u1", { verb: "notAVerb" });
			expect(reply).toMatchObject({
				id: "u1",
				ok: false,
				failure: { kind: "invalid", message: "Unknown verb: notAVerb" },
			});
		});
	});

	it("refuses a daemon verb without the address it names", async () => {
		await withConnection(async (clientWs, frames) => {
			const reply = await call(clientWs, frames, "d1", { verb: "listSessions" });
			expect(reply).toMatchObject({
				id: "d1",
				ok: false,
				failure: { kind: "invalid", message: "Missing `projectId`" },
			});
		});
	});

	it("answers a well-formed daemon verb with its declared reply", async () => {
		await withConnection(async (clientWs, frames) => {
			const reply = await call(clientWs, frames, "d2", { verb: "listSessions", projectId: "proj" });
			expect(reply).toMatchObject({ id: "d2", ok: true });
			expect(Array.isArray(reply.sessions)).toBe(true);
		});
	});

	it("requires an attachment for an attached-session verb", async () => {
		await withConnection(async (clientWs, frames) => {
			const reply = await call(clientWs, frames, "a1", { verb: "abort" });
			expect(reply).toMatchObject({
				id: "a1",
				ok: false,
				failure: { kind: "unknown_session", message: "no session attached" },
			});
		});
	});

	it("drops bytes that are not JSON instead of answering them", async () => {
		await withConnection(async (clientWs, frames) => {
			clientWs.send("not json at all");
			// The next frame is answered, and the malformed one produced no frame
			// of its own: there is no id to answer, and no verb to report.
			const reply = await call(clientWs, frames, "j1", { verb: "listQueue" });
			expect(reply).toMatchObject({ id: "j1", ok: true });
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(frames).toHaveLength(1);
		});
	});

	it("drops a frame with no id, because no reply could be correlated", async () => {
		await withConnection(async (clientWs, frames) => {
			clientWs.send(JSON.stringify({ verb: "listQueue" }));
			const reply = await call(clientWs, frames, "i1", { verb: "listQueue" });
			expect(reply).toMatchObject({ id: "i1", ok: true });
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(frames).toHaveLength(1);
			for (const frame of frames) expect(frame).not.toHaveProperty("id", undefined);
		});
	});

	it("validates the payload before the attachment state", async () => {
		// The frame is untrustworthy before it is addressable: a malformed prompt
		// is refused as malformed, not as unattached. The previous order (handler
		// body checks after `requireCommands`) reported whichever came first.
		await withConnection(async (clientWs, frames) => {
			const reply = await call(clientWs, frames, "v1", { verb: "prompt" });
			expect(reply).toMatchObject({ id: "v1", ok: false, failure: { kind: "invalid", message: "Missing `text`" } });
		});
	});

	it("answers a refusal with the id the frame carried", async () => {
		await withConnection(async (clientWs, frames) => {
			const reply = await call(clientWs, frames, "x9", { verb: "setPinnedModels", models: "p/m" });
			expect(reply).toEqual({ id: "x9", ok: false, failure: { kind: "invalid", message: "Invalid `models`" } });
		});
	});

	it("refuses a frame that carries a field the protocol does not name", async () => {
		await withConnection(async (clientWs, frames) => {
			// A frame is the declared shape or it is refused: a handler may rely
			// on its message, and a client hears about a field this daemon does
			// not know instead of having it ignored.
			const reply = await call(clientWs, frames, "f1", { verb: "listQueue", futureField: { a: [1] } });
			expect(reply).toEqual({
				id: "f1",
				ok: false,
				failure: { kind: "invalid", message: "Unexpected `futureField`" },
			});
		});
	});
});
