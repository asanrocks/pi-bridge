// The verb dispatcher's own contract: what a frame that reaches no handler,
// or reaches one without the payload it names, is answered with.
//
// The handlers are typed by their verb (`VerbHandlerFor`), so the payload
// field names here are the protocol's, not a bag's. The shape checks they
// still run are the wire boundary — a frame arrives as JSON — and this file
// pins their answers so moving that validation into the socket decoder cannot
// quietly change what a client is told.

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
			expect(reply).toMatchObject({ id: "u1", ok: false, error: "Unknown verb: notAVerb" });
		});
	});

	it("refuses a daemon verb without the address it names", async () => {
		await withConnection(async (clientWs, frames) => {
			const reply = await call(clientWs, frames, "d1", { verb: "listSessions" });
			expect(reply).toMatchObject({ id: "d1", ok: false, error: "Missing `projectId`" });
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
			expect(reply).toMatchObject({ id: "a1", ok: false, error: "no session attached" });
		});
	});
});
