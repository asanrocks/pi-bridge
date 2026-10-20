import { describe, expect, it } from "vitest";
import { BridgeClient, type BridgeTransport } from "../../src/core/index.ts";

// ---------------------------------------------------------------------------
// Mock transport
// ---------------------------------------------------------------------------

class MockTransport implements BridgeTransport {
	sent: string[] = [];
	onMessage: ((data: string) => void) | null = null;

	send(data: string): void {
		this.sent.push(data);
	}

	inject(msg: unknown): void {
		if (this.onMessage) this.onMessage(JSON.stringify(msg));
	}
}

function makeClient(): { client: BridgeClient; transport: MockTransport } {
	const transport = new MockTransport();
	const client = new BridgeClient(transport);
	return { client, transport };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("BridgeClient", () => {
	// ── RPC demux ────────────────────────────────────────────────────────

	it("resolves RPC reply with matching id", async () => {
		const { client, transport } = makeClient();

		const promise = client.prompt("hello");
		expect(transport.sent.length).toBe(1);

		const sent = JSON.parse(transport.sent[0]);
		expect(sent.verb).toBe("prompt");
		expect(sent.text).toBe("hello");
		expect(sent.id).toBe("1");

		transport.inject({ id: sent.id, ok: true });
		const reply = await promise;
		expect(reply.ok).toBe(true);
	});

	it("ignores RPC reply with mismatched id", async () => {
		const { client, transport } = makeClient();

		const promise = client.prompt("hello");
		// Inject a reply with wrong id — should not resolve
		transport.inject({ id: "999", ok: true });

		// Now inject the correct one
		transport.inject({ id: "1", ok: true });
		const reply = await promise;
		expect(reply.ok).toBe(true);
	});

	it("rejects all pending RPCs on disconnect", async () => {
		const { client } = makeClient();

		const p1 = client.prompt("a");
		const p2 = client.prompt("b");

		client.disconnect();

		await expect(p1).rejects.toThrow("Disconnected");
		await expect(p2).rejects.toThrow("Disconnected");
	});

	it("sequences RPC ids correctly", () => {
		const { client, transport } = makeClient();

		client.prompt("a");
		client.prompt("b");
		client.abort();

		const ids = transport.sent.map((s) => JSON.parse(s).id);
		expect(ids).toEqual(["1", "2", "3"]);
	});

	// ── Push frames ──────────────────────────────────────────────────────

	it("fires onPush for a push frame", () => {
		const { client, transport } = makeClient();

		const pushes: string[] = [];
		client.onPush = (msg) => pushes.push(msg.kind);

		transport.inject({
			kind: "selection",
			session: { projectId: "p", sessionId: "s", stem: "stem" },
			selectionId: "select-1",
		});
		transport.inject({ kind: "sessions_changed", projectId: "p", sessions: [], hasMore: false });

		expect(pushes).toEqual(["selection", "sessions_changed"]);
	});

	it("does not fire onPush for RPC replies", () => {
		const { client, transport } = makeClient();

		const pushes: string[] = [];
		client.onPush = () => pushes.push("push");

		// Send an RPC and reply
		client.prompt("hello");
		transport.inject({ id: "1", ok: true });

		expect(pushes).toEqual([]);
	});

	// ── Typed verb wire frames ───────────────────────────────────────────

	it("prompt sends correct wire frame", () => {
		const { client, transport } = makeClient();
		client.prompt("fix the bug");
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("prompt");
		expect(frame.text).toBe("fix the bug");
		expect(frame.id).toBe("1");
	});

	it("setModel sends provider and model", () => {
		const { client, transport } = makeClient();
		client.setModel("openai", "gpt-5");
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("setModel");
		expect(frame.provider).toBe("openai");
		expect(frame.model).toBe("gpt-5");
	});

	it("setThinkingLevel sends level", () => {
		const { client, transport } = makeClient();
		client.setThinkingLevel("high");
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("setThinkingLevel");
		expect(frame.level).toBe("high");
	});

	it("renameSession sends name", () => {
		const { client, transport } = makeClient();
		client.renameSession("my-session");
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("renameSession");
		expect(frame.name).toBe("my-session");
	});

	it("navigate sends entryId", () => {
		const { client, transport } = makeClient();
		client.navigate("entry-42");
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("navigate");
		expect(frame.entryId).toBe("entry-42");
	});

	it("abort, newSession, listSessions, listActiveSessions, getDaemonInfo send correct verbs", () => {
		const { client, transport } = makeClient();

		client.abort();
		expect(JSON.parse(transport.sent[0]).verb).toBe("abort");

		client.newSession("proj", "hello", { operationId: "op-1" });
		const newSessionFrame = JSON.parse(transport.sent[1]);
		expect(newSessionFrame.verb).toBe("newSession");
		expect(newSessionFrame.projectId).toBe("proj");
		expect(newSessionFrame.text).toBe("hello");
		expect(newSessionFrame.operationId).toBe("op-1");
		expect("images" in newSessionFrame).toBe(false);
		expect("model" in newSessionFrame).toBe(false);

		client.newSession("proj", "hello", {
			operationId: "op-2",
			images: [{ type: "image", mimeType: "image/png", data: "aGk=" }],
			model: { provider: "p", modelId: "m" },
			thinkingLevel: "high",
		});
		const fullFrame = JSON.parse(transport.sent[2]);
		expect(fullFrame.images).toEqual([{ type: "image", mimeType: "image/png", data: "aGk=" }]);
		expect(fullFrame.model).toEqual({ provider: "p", modelId: "m" });
		expect(fullFrame.thinkingLevel).toBe("high");

		client.listSessions("proj", 10, { sortTimeMs: 42, stem: "a" });
		const listFrame = JSON.parse(transport.sent[3]);
		expect(listFrame.verb).toBe("listSessions");
		expect(listFrame.projectId).toBe("proj");
		expect(listFrame.cursor).toEqual({ sortTimeMs: 42, stem: "a" });

		client.listActiveSessions();
		expect(JSON.parse(transport.sent[4]).verb).toBe("listActiveSessions");

		client.getDaemonInfo();
		expect(JSON.parse(transport.sent[5]).verb).toBe("getDaemonInfo");
	});
});
