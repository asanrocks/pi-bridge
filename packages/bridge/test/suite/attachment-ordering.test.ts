// Attachment ordering — one identity, one order, on the wire.
//
// An attachment is `(SessionRef, generation)`: the Connection mints the
// generation once per attach, stamps it on every observation frame of that
// attach, and names it in the transition's reply. These cases pin the two
// halves of that rule from the server side: the frame and the reply describe one
// attachment, the frame crosses the wire first, and the operation id of a
// creation belongs to its own attach only.

import { afterEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import type { SessionRef } from "../../src/core/index.ts";
import type { DaemonVerbs } from "../../src/host/transport/index.ts";
import { Connection } from "../../src/host/transport/index.ts";
import {
	attachTestManager,
	collectFrames,
	createWsPair,
	mockDaemonVerbs,
	waitForFrame,
	waitForOpen,
} from "./conn-helpers.ts";
import type { BridgeHarness } from "./harness.ts";
import { createBridgeHarness } from "./harness.ts";
import type { Manager } from "./runtime-stub.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

const harnesses: BridgeHarness[] = [];
const sockets: Array<{ close: () => void }> = [];

afterEach(() => {
	for (const socket of sockets.splice(0)) socket.close();
	while (harnesses.length) harnesses.pop()?.cleanup();
});

/** The attachment verbs as the Daemon implements them: each one attaches through
 * the Connection, so the generation the reply names is the one the attach
 * minted. */
function attachmentVerbs(manager: Manager): DaemonVerbs {
	const ref = (projectId: string, stem: string): SessionRef => ({ projectId, sessionId: `id-${stem}`, stem });
	return {
		...mockDaemonVerbs,
		openSession: async (projectId, stem, conn, cursor) => {
			const attached = await attachTestManager(conn, manager, ref(projectId, stem), cursor ?? null);
			return { ok: true, session: ref(projectId, stem), generation: attached.generation };
		},
		newSession: async (projectId, conn, _text, _options, attribution) => {
			const stem = "created";
			const attached = await attachTestManager(conn, manager, ref(projectId, stem), null, attribution.operationId);
			return { ok: true, session: ref(projectId, stem), generation: attached.generation };
		},
	};
}

async function connect(): Promise<{
	frames: unknown[];
	clientWs: WebSocket;
	conn: Connection;
	manager: Manager;
}> {
	const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
	harnesses.push(bh);
	const { serverWs, clientWs } = await createWsPair();
	await waitForOpen(clientWs);
	sockets.push({ close: () => serverWs.close() }, { close: () => clientWs.close() });
	const frames = collectFrames(clientWs);
	const conn = new Connection(serverWs, attachmentVerbs(bh.manager), null, false);
	return { frames, clientWs, conn, manager: bh.manager };
}

/** Every frame the socket received, in arrival order. */
function frameIndex(frames: unknown[], pred: (f: Record<string, unknown>) => boolean): number {
	return frames.findIndex((f) => pred(f as Record<string, unknown>));
}

describe("attachment ordering", () => {
	it("a reply names the generation its initial-sync frame carries, and the frame arrives first", async () => {
		const { frames, clientWs } = await connect();

		clientWs.send(JSON.stringify({ id: "o1", verb: "openSession", projectId: "proj", stem: "a" }));
		const reply = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === "o1")) as Record<
			string,
			unknown
		>;
		const frame = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).kind === "replace")) as Record<
			string,
			unknown
		>;

		expect(reply.ok).toBe(true);
		expect(typeof reply.generation).toBe("number");
		// One attachment: the reply and the frame name the same generation.
		expect(frame.generation).toBe(reply.generation);
		// The frame is emitted inside the transition, before the reply that
		// reports it, so a client never learns of an attachment before its
		// content.
		expect(frameIndex(frames, (f) => f.kind === "replace")).toBeLessThan(frameIndex(frames, (f) => f.id === "o1"));
	}, 30000);

	it("a reattach mints the next generation, and the frame and reply advance together", async () => {
		const { frames, clientWs } = await connect();

		clientWs.send(JSON.stringify({ id: "o1", verb: "openSession", projectId: "proj", stem: "a" }));
		const first = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === "o1")) as Record<
			string,
			unknown
		>;

		frames.length = 0;
		clientWs.send(JSON.stringify({ id: "o2", verb: "openSession", projectId: "proj", stem: "a" }));
		const second = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === "o2")) as Record<
			string,
			unknown
		>;
		const frame = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).kind === "replace")) as Record<
			string,
			unknown
		>;

		// The address is unchanged; the attachment is not, so its identity moved.
		expect(second.generation).toBe((first.generation as number) + 1);
		expect(frame.generation).toBe(second.generation);
	}, 30000);

	it("a creation's operation id belongs to its own attach, and the reply names that attachment", async () => {
		const { frames, clientWs } = await connect();

		clientWs.send(
			JSON.stringify({ id: "n1", verb: "newSession", projectId: "proj", text: "hello", operationId: "op-1" }),
		);
		const frame = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).kind === "replace")) as Record<
			string,
			unknown
		>;
		const reply = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === "n1")) as Record<
			string,
			unknown
		>;

		expect(frame.operationId).toBe("op-1");
		expect(reply.operationId).toBe("op-1");
		expect(reply.generation).toBe(frame.generation);

		// A later open is a different acquisition: the creation's id must not be
		// stamped on its frames.
		frames.length = 0;
		clientWs.send(JSON.stringify({ id: "o1", verb: "openSession", projectId: "proj", stem: "other" }));
		const opened = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).kind === "replace")) as Record<
			string,
			unknown
		>;
		expect(opened.operationId).toBeUndefined();
		expect(opened.generation).toBe((reply.generation as number) + 1);
	}, 30000);
});
