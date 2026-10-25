import { describe, expect, it } from "vitest";
import { BridgeClient, type BridgeTransport } from "../../src/core/index.ts";

// ---------------------------------------------------------------------------
// Mock transport
// ---------------------------------------------------------------------------

class MockTransport implements BridgeTransport {
	sent: string[] = [];
	onMessage: ((data: string) => void) | null = null;
	/** Answers every request from inside `send`, like an in-process link. */
	answerInsideSend = false;
	/** Fails every request from inside `send`, like a closed socket. */
	throwInsideSend: Error | null = null;

	send(data: string): void {
		this.sent.push(data);
		if (this.throwInsideSend) throw this.throwInsideSend;
		if (!this.answerInsideSend) return;
		const frame = JSON.parse(data) as { id: string };
		this.inject({ id: frame.id, ok: true });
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

const STATUS_ONLY = {
	status: {
		leafId: null,
		name: "",
		model: { provider: "", modelId: "" },
		thinkingLevel: "off",
		isStreaming: false,
		isCompacting: false,
		contextUsage: null,
		pendingSteer: [],
		inFlightTools: {},
		stats: {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: { total: 0 },
			messages: 0,
		},
	},
	entries: {},
};

/** Answer the openSession a `beginObservation` sent, the way the server does. */
function answerOpen(transport: MockTransport, observation: string, ok = true): void {
	const last = JSON.parse(transport.sent[transport.sent.length - 1]) as { id: string };
	transport.inject({ id: last.id, ok, observation });
}

/** Begin an observation and commit it with an initial sync. */
function beginCommitted(client: BridgeClient, transport: MockTransport): string {
	const observation = client.beginObservation({ projectId: "proj", stem: "s" });
	answerOpen(transport, observation.id);
	transport.inject({ kind: "replace", observation: observation.id, session: ref, document: STATUS_ONLY });
	return observation.id;
}

const ref = { projectId: "proj", sessionId: "s1", stem: "s" };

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

	it("keeps the reply of a transport that answers inside send", async () => {
		const { client, transport } = makeClient();
		// The record must exist before the request leaves: a transport that replies
		// synchronously would otherwise find nothing and drop the reply.
		transport.answerInsideSend = true;

		const reply = await client.prompt("hello");
		expect(reply.ok).toBe(true);
		expect(transport.sent.length).toBe(1);
	});

	it("rejects with the transport's error instead of throwing synchronously", async () => {
		const { client, transport } = makeClient();
		transport.throwInsideSend = new Error("socket closed");

		// A caller uses the documented Promise shape, so a failing transport must
		// reject. Before the record was installed first, `call` threw out of the
		// function and this expression never produced a promise.
		await expect(client.prompt("hello")).rejects.toThrow("socket closed");

		// The failed call leaves the client usable: the next request correlates.
		transport.throwInsideSend = null;
		const next = client.prompt("hello");
		transport.inject({ id: "2", ok: true });
		expect((await next).ok).toBe(true);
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

	it("applies a replace push to the followed observation's Mirror", () => {
		const { client, transport } = makeClient();
		const observation = client.beginObservation({ projectId: "proj", stem: "s" });
		answerOpen(transport, observation.id);

		transport.inject({
			kind: "replace",
			observation: observation.id,
			session: ref,
			document: {
				...STATUS_ONLY,
				status: { ...STATUS_ONLY.status, leafId: "e1", name: "test" },
				entries: {
					e1: {
						kind: "message",
						role: "user",
						id: "e1",
						parentId: null,
						timestamp: "2024-01-01T00:00:00Z",
						content: [{ type: "text", text: "hello" }],
					},
				},
			},
		});

		expect(client.mirror.document.status.leafId).toBe("e1");
		expect(client.mirror.document.status.name).toBe("test");
		expect(client.mirror.document.entries.e1).toBeDefined();
	});

	it("applies a live patch to the committed observation", () => {
		const { client, transport } = makeClient();
		const id = beginCommitted(client, transport);

		transport.inject({
			kind: "patch",
			observation: id,
			ops: [{ op: "replace", path: "/status/model", value: { provider: "anthropic", modelId: "claude" } }],
		});

		expect(client.mirror.document.status.model).toEqual({ provider: "anthropic", modelId: "claude" });
	});

	it("commits an acquisition only when its initial sync arrives, then releases the view it replaced", () => {
		const { client, transport } = makeClient();
		const first = beginCommitted(client, transport);
		expect(client.currentObservation()?.id).toBe(first);

		const second = client.beginObservation({ projectId: "proj", stem: "other" });
		// The acquisition exists, but the visible observation and its Mirror are the
		// previous ones until the successor's authority is established.
		expect(client.acquiringObservation()?.id).toBe(second.id);
		expect(client.currentObservation()?.id).toBe(first);
		// A live patch for the successor cannot paint over the visible document.
		transport.inject({
			kind: "patch",
			observation: second.id,
			ops: [{ op: "replace", path: "/status/name", value: "early" }],
		});
		expect(client.mirror.document.status.name).toBe("");

		transport.inject({
			kind: "replace",
			observation: second.id,
			session: { ...ref, stem: "other" },
			document: { ...STATUS_ONLY, status: { ...STATUS_ONLY.status, name: "second" } },
		});
		expect(client.currentObservation()?.id).toBe(second.id);
		expect(client.mirror.document.status.name).toBe("second");
		// The replaced observation is released on the wire.
		const released = transport.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
		expect(released.some((frame) => frame.verb === "release" && frame.observation === first)).toBe(true);
	});

	it("keeps the visible observation when a superseded acquisition is abandoned", () => {
		const { client, transport } = makeClient();
		const first = beginCommitted(client, transport);
		const second = client.beginObservation({ projectId: "proj", stem: "other" });
		answerOpen(transport, second.id, false);

		client.abandonObservation(second);

		expect(client.currentObservation()?.id).toBe(first);
		expect(client.acquiringObservation()).toBeNull();
	});

	it("a terminal frame ends the observation without sending a release", () => {
		const { client, transport } = makeClient();
		const id = beginCommitted(client, transport);
		const sentBefore = transport.sent.length;

		transport.inject({ kind: "observation_ended", observation: id, reason: "Session closed" });

		expect(client.currentObservation()).toBeNull();
		expect(transport.sent.length).toBe(sentBefore);
	});

	it("drops a Document frame that names an observation this client does not follow", () => {
		const { client, transport } = makeClient();
		beginCommitted(client, transport);

		transport.inject({
			kind: "replace",
			observation: "obs-999",
			session: ref,
			document: { ...STATUS_ONLY, status: { ...STATUS_ONLY.status, name: "stale" } },
		});

		expect(client.mirror.document.status.name).toBe("");
	});

	it("fires onPush callback for push frames", () => {
		const { client, transport } = makeClient();

		const pushes: string[] = [];
		client.onPush = (msg) => pushes.push(msg.kind);

		const id = beginCommitted(client, transport);
		transport.inject({ kind: "patch", observation: id, ops: [{ op: "replace", path: "/status/name", value: "x" }] });

		expect(pushes).toEqual(["replace", "patch"]);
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

	it("beginObservation sends the address, its observation id, and an optional cursor", () => {
		const { client, transport } = makeClient();
		const first = client.beginObservation({ projectId: "proj", stem: "2024-01-01_abc" });
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("openSession");
		expect(frame.projectId).toBe("proj");
		expect(frame.stem).toBe("2024-01-01_abc");
		expect(frame.observation).toBe(first.id);
		expect(frame.cursor).toBeUndefined();

		const second = client.beginObservation(
			{ projectId: "proj", stem: "other" },
			{ cursor: { sessionId: "s", lastKnownId: "e2", entryCount: 3 } },
		);
		// The first acquisition is abandoned (a release), so the open follows it.
		const withCursor = JSON.parse(transport.sent[transport.sent.length - 1]);
		expect(withCursor.stem).toBe("other");
		expect(withCursor.observation).toBe(second.id);
		expect(withCursor.cursor).toEqual({ sessionId: "s", lastKnownId: "e2", entryCount: 3 });
	});

	it("a seed lands in the acquisition's Mirror, not in the visible document", () => {
		const { client } = makeClient();
		const observation = client.beginObservation(
			{ projectId: "proj", stem: "s" },
			{ seed: { ...STATUS_ONLY, status: { ...STATUS_ONLY.status, name: "cached" } } },
		);
		expect(observation.mirror.document.status.name).toBe("cached");
		expect(client.mirror.document.status.name).toBe("");
	});

	it("abort, newSession, listSessions, listActiveSessions, getDaemonInfo send correct verbs", () => {
		const { client, transport } = makeClient();

		client.abort();
		expect(JSON.parse(transport.sent[0]).verb).toBe("abort");

		client.newSession("proj", "hello");
		const newSessionFrame = JSON.parse(transport.sent[1]);
		expect(newSessionFrame.verb).toBe("newSession");
		expect(newSessionFrame.projectId).toBe("proj");
		expect(newSessionFrame.text).toBe("hello");
		expect("images" in newSessionFrame).toBe(false);
		expect("model" in newSessionFrame).toBe(false);

		client.newSession("proj", "hello", {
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

	it("pull names the followed observation and sends the requests array", () => {
		const { client, transport } = makeClient();
		const id = beginCommitted(client, transport);

		client.pull([{ entryId: "e1", fieldPath: "/entries/e1/content/0/text" }]);
		const frame = JSON.parse(transport.sent[transport.sent.length - 1]);
		expect(frame.verb).toBe("pull");
		expect(frame.observation).toBe(id);
		expect(frame.requests).toEqual([{ entryId: "e1", fieldPath: "/entries/e1/content/0/text" }]);
	});

	it("releaseObservation sends a release for the followed observation", () => {
		const { client, transport } = makeClient();
		const id = beginCommitted(client, transport);

		client.releaseObservation();
		const frame = JSON.parse(transport.sent[transport.sent.length - 1]);
		expect(frame.verb).toBe("release");
		expect(frame.observation).toBe(id);
		expect(client.currentObservation()).toBeNull();
	});
});
