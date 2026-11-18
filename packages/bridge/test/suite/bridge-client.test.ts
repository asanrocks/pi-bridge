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

const session = { projectId: "p", sessionId: "s1", stem: "stem" };

function emptyDoc(): Record<string, unknown> {
	return {
		status: {
			leafId: null,
			name: "",
			model: { provider: "", modelId: "" },
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
		},
		entries: {},
	};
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

	it("answers a verb with its decoded reply, not the wire bag", async () => {
		const { client, transport } = makeClient();
		const page = client.listSessions("proj", 10);
		const { id } = JSON.parse(transport.sent[0]);
		const row = { projectId: "p", sessionId: "s1", stem: "a", location: "inbox", timestamp: "t" };
		transport.inject({ id, ok: true, sessions: [row], hasMore: false });

		// The verb's own type, not an index-signature envelope: `sessions` is read
		// without a cast, and a refusal arrives as `ok: false` with the reason.
		const reply = await page;
		expect(reply.ok && reply.sessions).toEqual([row]);
	});

	it("rejects the caller when a success reply is outside its verb's contract", async () => {
		const { client, transport } = makeClient();
		const page = client.listSessions("proj", 10);
		transport.inject({ id: JSON.parse(transport.sent[0]).id, ok: true });

		// A shape outside the contract is a bug in this repository; the verb's
		// decoder throws, and the caller's failure path reports it.
		await expect(page).rejects.toThrow(/no sessions/);
	});

	it("reports a reply with no usable envelope as a protocol violation", async () => {
		const errors: string[] = [];
		const transport = new MockTransport();
		const client = new BridgeClient(transport, { onProtocolError: (message) => errors.push(message) });
		const pending = client.abort();
		transport.inject({ id: JSON.parse(transport.sent[0]).id, result: "no outcome" });

		// Not a frame the client can read: the embedder is told, and its recovery
		// (a reconnect whose initial sync is authoritative) repairs the stream.
		expect(errors).toEqual(["malformed reply"]);
		pending.catch(() => undefined);
	});

	it("keeps the reply of a transport that answers inside send", async () => {
		// Correlation must be installed before transmission: an in-process
		// transport can deliver the reply synchronously inside `send`, and a
		// record installed after would miss it — the caller then awaits a
		// promise no later event can settle.
		const transport = new MockTransport();
		transport.send = (data: string) => {
			const { id } = JSON.parse(data) as { id: string };
			transport.onMessage?.(JSON.stringify({ id, ok: true, answered: "inside-send" }));
		};
		const client = new BridgeClient(transport);

		// The reply arrived while `send` ran, before `prompt` returned. A record
		// installed after transmission would leave this promise unsettled, so
		// resolving at all is the property under test; the decoded ack carries
		// only the fields the protocol declares.
		await expect(client.prompt("hello")).resolves.toEqual({ id: "1", ok: true });
	});

	it("rejects with the transport's error instead of throwing synchronously", async () => {
		// A closed socket throws from `send`. The caller used the documented
		// Promise shape, so the failure must arrive as a rejection — and the
		// failed request must leave nothing pending for a later disconnect to
		// reject twice.
		const transport = new MockTransport();
		transport.send = () => {
			throw new Error("socket closed");
		};
		const client = new BridgeClient(transport);

		let promise: Promise<unknown>;
		try {
			promise = client.prompt("hello");
		} catch {
			throw new Error("call must not throw synchronously");
		}
		await expect(promise).rejects.toThrow("socket closed");

		// Nothing stays pending: a late reply for the failed id resolves no one,
		// and disconnect does not double-reject.
		transport.send = () => {};
		client.disconnect();
		await expect(promise).rejects.toThrow("socket closed");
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

	it("applyReplace on replace push", () => {
		const { client, transport } = makeClient();

		transport.inject({
			kind: "replace",
			document: {
				status: {
					leafId: "e1",
					name: "test",
					model: { provider: "openai", modelId: "gpt-5" },
					thinkingLevel: "off",
					isStreaming: false,
					isCompacting: false,
					stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
				},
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

	it("applyPatch on patch push", () => {
		const { client, transport } = makeClient();

		transport.inject({
			kind: "replace",
			document: {
				status: {
					leafId: null,
					name: "",
					model: { provider: "", modelId: "" },
					thinkingLevel: "off",
					isStreaming: false,
					isCompacting: false,
					stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
				},
				entries: {},
			},
		});

		transport.inject({
			kind: "patch",
			ops: [{ op: "replace", path: "/status/model", value: { provider: "anthropic", modelId: "claude" } }],
		});

		expect(client.mirror.document.status.model).toEqual({ provider: "anthropic", modelId: "claude" });
	});

	it("advances the revision on wholesale replaces and entry-root replacements", () => {
		// A `replace` push and an `add` on `/entries/<id>` for an id the mirror
		// already held are authoritative content changes: structural identity
		// (paths, lengths) cannot see them, so consumers gate re-projection on
		// the mirror's revision.
		const { client, transport } = makeClient();

		const emptyStatus = {
			leafId: null,
			name: "",
			model: { provider: "", modelId: "" },
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
		};
		const entry = (text: string): Record<string, unknown> => ({
			kind: "message",
			id: "e1",
			parentId: null,
			timestamp: "t",
			role: "assistant",
			content: [{ type: "text", text }],
		});

		// A wholesale replace is a revision of everything the mirror holds.
		transport.inject({ kind: "replace", document: { status: emptyStatus, entries: { e1: entry("streamed") } } });
		expect(client.mirror.revision).toBe(1);

		// A block-level update inside the entry is not a replacement.
		transport.inject({
			kind: "patch",
			ops: [{ op: "replace", path: "/entries/e1/content/0/text", value: "more" }],
		});
		expect(client.mirror.revision).toBe(1);

		// Sealing in place — an entry-root add on an existing id — is one.
		transport.inject({ kind: "patch", ops: [{ op: "add", path: "/entries/e1", value: entry("final") }] });
		expect(client.mirror.revision).toBe(2);

		// A genuinely new entry is not.
		transport.inject({ kind: "patch", ops: [{ op: "add", path: "/entries/e2", value: entry("new") }] });
		expect(client.mirror.revision).toBe(2);
	});

	it("fires onPush callback for push frames", () => {
		const { client, transport } = makeClient();

		const pushes: string[] = [];
		client.onPush = (msg) => pushes.push(msg.kind);

		transport.inject({
			kind: "replace",
			document: {
				status: {
					leafId: null,
					name: "",
					model: { provider: "", modelId: "" },
					thinkingLevel: "off",
					isStreaming: false,
					isCompacting: false,
					stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
				},
				entries: {},
			},
		});
		transport.inject({
			kind: "patch",
			ops: [{ op: "replace", path: "/status/model", value: { provider: "x", modelId: "m" } }],
		});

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

	it("prompt carries the send's model selection", () => {
		const { client, transport } = makeClient();
		client.prompt("fix the bug", undefined, { provider: "openai", modelId: "gpt-5" }, "high");
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("prompt");
		expect(frame.model).toEqual({ provider: "openai", modelId: "gpt-5" });
		expect(frame.thinkingLevel).toBe("high");
	});

	it("prompt omits absent carries", () => {
		const { client, transport } = makeClient();
		client.prompt("fix the bug");
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("prompt");
		expect("model" in frame).toBe(false);
		expect("thinkingLevel" in frame).toBe(false);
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

	it("openSession sends projectId, stem, and optional cursor", () => {
		const { client, transport } = makeClient();
		client.openSession("proj", "2024-01-01_abc");
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("openSession");
		expect(frame.projectId).toBe("proj");
		expect(frame.stem).toBe("2024-01-01_abc");
		expect(frame.cursor).toBeUndefined();

		client.openSession("proj", "other", { sessionId: "s", lastKnownId: "e2", entryCount: 3 });
		const withCursor = JSON.parse(transport.sent[1]);
		expect(withCursor.stem).toBe("other");
		expect(withCursor.cursor).toEqual({ sessionId: "s", lastKnownId: "e2", entryCount: 3 });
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

		client.listQueue();
		expect(JSON.parse(transport.sent[4]).verb).toBe("listQueue");

		client.getDaemonInfo();
		expect(JSON.parse(transport.sent[5]).verb).toBe("getDaemonInfo");
	});

	it("pull sends requests array", () => {
		const { client, transport } = makeClient();
		client.pull([{ entryId: "e1", fieldPath: "/entries/e1/content/0/text" }]);
		const frame = JSON.parse(transport.sent[0]);
		expect(frame.verb).toBe("pull");
		expect(frame.requests).toEqual([{ entryId: "e1", fieldPath: "/entries/e1/content/0/text" }]);
	});

	// ── Attachment generations (architecture.md §7) ─────────────────────────────────────────

	it("an address-bearing frame establishes the mirror's generation", () => {
		const { client, transport } = makeClient();
		expect(client.mirror.generation).toBeNull();
		transport.inject({ kind: "replace", session, document: emptyDoc(), generation: 3 });
		expect(client.mirror.generation).toBe(3);
		// A cursor-aware initial-sync patch establishes it like a replace.
		transport.inject({ kind: "patch", session, ops: [], generation: 4 });
		expect(client.mirror.generation).toBe(4);
	});

	it("drops a live patch from an older attachment — the mirror and onPush never see it", () => {
		const { client, transport } = makeClient();
		const seen: string[] = [];
		client.onPush = (push) => seen.push(push.kind);
		transport.inject({ kind: "replace", session, document: emptyDoc(), generation: 2 });
		transport.inject({
			kind: "patch",
			ops: [{ op: "replace", path: "/status/model", value: { provider: "a", modelId: "b" } }],
			generation: 1,
		});
		// Stale attachment, same address or not: the mirror never applied it,
		// and the pipeline never saw it (no publication, no cache write).
		expect(client.mirror.document.status.model).toEqual({ provider: "", modelId: "" });
		expect(seen).toEqual(["replace"]);
		transport.inject({
			kind: "patch",
			ops: [{ op: "replace", path: "/status/model", value: { provider: "a", modelId: "b" } }],
			generation: 2,
		});
		expect(client.mirror.document.status.model).toEqual({ provider: "a", modelId: "b" });
		expect(seen).toEqual(["replace", "patch"]);
	});

	it("a live patch with no established observation is dropped", () => {
		// The generation is required on every observation frame, and a mirror
		// with no address-bearing frame yet holds no observation: a live patch
		// that somehow arrives before the initial sync admits nothing (architecture.md §7).
		const { client, transport } = makeClient();
		const seen: string[] = [];
		client.onPush = (push) => seen.push(push.kind);
		transport.inject({
			kind: "patch",
			ops: [{ op: "replace", path: "/status/model", value: { provider: "a", modelId: "b" } }],
			generation: 1,
		});
		expect(client.mirror.document.status.model).toEqual({ provider: "", modelId: "" });
		expect(seen).toEqual([]);
	});

	// ── Compact frames and protocol violations ──────────────────────────────

	function makeWatched(): { client: BridgeClient; transport: MockTransport; errors: string[] } {
		const transport = new MockTransport();
		const errors: string[] = [];
		const client = new BridgeClient(transport, { onProtocolError: (m) => errors.push(m) });
		return { client, transport, errors };
	}

	function appendOp(value: string): Record<string, unknown> {
		return { op: "append", path: "/entries/e1/content/0/text", value };
	}

	it("decodes a compacted run onto the mirror", () => {
		const { client, transport, errors } = makeWatched();
		const doc = emptyDoc() as { entries: Record<string, unknown> };
		doc.entries.e1 = { id: "e1", kind: "message", isSealed: true, ord: 0, content: [{ type: "text", text: "" }] };
		transport.inject({ kind: "replace", session, document: doc, generation: 1 });
		// The first frame of the run arrives in full form and primes the decoder.
		transport.inject({ kind: "patch", ops: [appendOp("Hello")], generation: 1 });
		// The rest arrive as bare JSON strings.
		transport.inject(" world");
		transport.inject("!");
		const entry = client.mirror.document.entries.e1 as { content: Array<{ type: string; text: string }> };
		expect(entry.content[0]?.text).toBe("Hello world!");
		expect(errors).toEqual([]);
	});

	it("surfaces a compacted frame with no established run, exactly once", () => {
		const { transport, errors } = makeWatched();
		transport.inject("orphan");
		expect(errors).toEqual(["compacted frame with no established run"]);
		// Latched: a burst before the caller closes the transport cannot stack.
		transport.inject("orphan again");
		expect(errors).toHaveLength(1);
	});

	it("surfaces malformed JSON instead of ignoring it", () => {
		const { transport, errors } = makeWatched();
		transport.onMessage?.("not json{");
		expect(errors).toEqual(["malformed message"]);
	});

	it("surfaces a message that is not a frame", () => {
		const { transport, errors } = makeWatched();
		transport.inject([1, 2, 3]);
		expect(errors).toEqual(["message is not a frame"]);
	});

	it("recognizes every declared push kind", () => {
		const { client, transport, errors } = makeWatched();
		const seen: string[] = [];
		client.onPush = (push) => seen.push(push.kind);
		// The kinds the mirror does not apply need no payload to be identified:
		// `kind` is the union's discriminant (`pushes.ts`). A kind the protocol
		// declares but the table forgot would be reported as unknown here.
		transport.inject({ kind: "daemon_info_changed" });
		transport.inject({ kind: "worker_unavailable" });
		transport.inject({ kind: "session_closed" });
		expect(seen).toEqual(["daemon_info_changed", "worker_unavailable", "session_closed"]);
		expect(errors).toEqual([]);
	});

	it("surfaces an unknown push kind and keeps processing recognized frames", () => {
		const { client, transport, errors } = makeWatched();
		const seen: string[] = [];
		client.onPush = (push) => seen.push(push.kind);
		transport.inject({
			kind: "session_settled",
			session: { projectId: "p", stem: "s", sessionId: "sess" },
			outcome: "completed",
		});
		transport.inject({ kind: "from_the_future" });
		expect(errors).toEqual(["unknown frame kind: from_the_future"]);
		// Latched, not blocking: the violation never silently stops the
		// recognized traffic that shares the burst.
		transport.inject({
			kind: "queue_changed",
			mode: "snapshot",
			revision: 1,
			sessions: [],
		});
		expect(seen).toEqual(["session_settled", "queue_changed"]);
		expect(errors).toHaveLength(1);
	});
});
