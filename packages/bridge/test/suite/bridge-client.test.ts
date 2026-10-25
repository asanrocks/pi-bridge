import { describe, expect, it } from "vitest";
import { BridgeClient, type BridgeTransport, initFromEntries } from "../../src/core/index.ts";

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

	last(): Record<string, unknown> {
		return JSON.parse(this.sent[this.sent.length - 1] as string) as Record<string, unknown>;
	}
}

function makeClient(): { client: BridgeClient; transport: MockTransport } {
	const transport = new MockTransport();
	const client = new BridgeClient(transport);
	return { client, transport };
}

const REF = { projectId: "proj", sessionId: "s1", stem: "s1" };
const TARGET = { projectId: "proj", stem: "s1" };

/** Begin an observation and answer its open request, as the server would. */
function open(client: BridgeClient, transport: MockTransport): string {
	const observation = client.beginObservation("proj", "s1");
	const request = transport.last();
	transport.inject({ id: request.id, ok: true, session: REF });
	return observation.id;
}

describe("BridgeClient", () => {
	// ── RPC demux ────────────────────────────────────────────────────────

	it("resolves an RPC reply with the matching id", async () => {
		const { client, transport } = makeClient();
		const promise = client.prompt(TARGET, "hello");
		const sent = transport.last();
		expect(sent.verb).toBe("prompt");
		expect(sent.text).toBe("hello");

		transport.inject({ id: sent.id, ok: true });
		expect((await promise).ok).toBe(true);
	});

	it("keeps the reply of a transport that answers inside send", async () => {
		const { client, transport } = makeClient();
		// The record must exist before the request leaves: a transport that replies
		// synchronously would otherwise find nothing and drop the reply.
		transport.answerInsideSend = true;

		const reply = await client.prompt(TARGET, "hello");
		expect(reply.ok).toBe(true);
		expect(transport.sent.length).toBe(1);
	});

	it("rejects with the transport's error instead of throwing synchronously", async () => {
		const { client, transport } = makeClient();
		transport.throwInsideSend = new Error("socket closed");

		await expect(client.prompt(TARGET, "hello")).rejects.toThrow("socket closed");

		// The failed call leaves the client usable: the next request correlates.
		transport.throwInsideSend = null;
		const next = client.prompt(TARGET, "hello");
		transport.inject({ id: "2", ok: true });
		expect((await next).ok).toBe(true);
	});

	it("ignores a reply with a mismatched id", async () => {
		const { client, transport } = makeClient();
		const promise = client.prompt(TARGET, "hello");
		transport.inject({ id: "999", ok: true });
		transport.inject({ id: "1", ok: true });
		expect((await promise).ok).toBe(true);
	});

	it("rejects all pending RPCs on disconnect", async () => {
		const { client } = makeClient();
		const p1 = client.prompt(TARGET, "a");
		const p2 = client.prompt(TARGET, "b");
		client.disconnect();
		await expect(p1).rejects.toThrow("Disconnected");
		await expect(p2).rejects.toThrow("Disconnected");
	});

	// ── Observations ─────────────────────────────────────────────────────

	it("creates the record before the request leaves and names it on the wire", () => {
		const { client, transport } = makeClient();
		const observation = client.beginObservation("proj", "s1", {
			sessionId: "s1",
			lastKnownId: "e2",
			entryCount: 3,
		});

		expect(observation.address).toEqual({ projectId: "proj", stem: "s1" });
		expect(client.observationOf(observation.id)).toBe(observation);
		const frame = transport.last();
		expect(frame.verb).toBe("openSession");
		expect(frame.projectId).toBe("proj");
		expect(frame.stem).toBe("s1");
		expect(frame.observation).toBe(observation.id);
		expect(frame.cursor).toEqual({ sessionId: "s1", lastKnownId: "e2", entryCount: 3 });
	});

	it("applies a Document frame only to the observation it names", () => {
		const { client, transport } = makeClient();
		const id = open(client, transport);

		transport.inject({
			kind: "replace",
			observation: id,
			session: REF,
			document: { ...initFromEntries([]), status: { ...initFromEntries([]).status, name: "mine" } },
		});
		expect(client.observationOf(id)?.mirror.document.status.name).toBe("mine");
		expect(client.observationOf(id)?.session).toEqual(REF);

		// A frame for an observation this socket does not follow must not advance any
		// Mirror. It still reaches the push listener, which is where the view decides
		// whether the observation it names is one it owns.
		transport.inject({
			kind: "replace",
			observation: "obs-999",
			session: REF,
			document: { ...initFromEntries([]), status: { ...initFromEntries([]).status, name: "stale" } },
		});
		expect(client.observationOf(id)?.mirror.document.status.name).toBe("mine");
		expect(client.observationOf("obs-999")).toBeNull();
	});

	it("ends an observation on its terminal frame without sending a release", () => {
		const { client, transport } = makeClient();
		const id = open(client, transport);
		const sentBefore = transport.sent.length;

		transport.inject({ kind: "observation_ended", observation: id, reason: "Session closed" });

		expect(client.observationOf(id)).toBeNull();
		expect(transport.sent.length).toBe(sentBefore);
	});

	it("releases one observation by name", () => {
		const { client, transport } = makeClient();
		const id = open(client, transport);

		client.releaseObservation(client.observationOf(id) as never);

		expect(client.observationOf(id)).toBeNull();
		const frame = transport.last();
		expect(frame.verb).toBe("release");
		expect(frame.observation).toBe(id);
	});

	it("keeps two observations apart on one socket", () => {
		const { client, transport } = makeClient();
		const first = open(client, transport);
		const second = open(client, transport);

		transport.inject({
			kind: "patch",
			observation: second,
			ops: [{ op: "replace", path: "/status/name", value: "second" }],
		});

		expect(client.observationOf(second)?.mirror.document.status.name).toBe("second");
		expect(client.observationOf(first)?.mirror.document.status.name).toBe("");
	});

	it("names the observation on a pull", () => {
		const { client, transport } = makeClient();
		const id = open(client, transport);
		const observation = client.observationOf(id) as never;

		client.pull(observation, [{ entryId: "e1", fieldPath: "/entries/e1/content/0/text" }]);

		const frame = transport.last();
		expect(frame.verb).toBe("pull");
		expect(frame.observation).toBe(id);
		expect(frame.requests).toEqual([{ entryId: "e1", fieldPath: "/entries/e1/content/0/text" }]);
	});

	it("forgets every observation on disconnect", () => {
		const { client, transport } = makeClient();
		const id = open(client, transport);
		client.disconnect();
		expect(client.observationOf(id)).toBeNull();
	});

	// ── Typed verbs ──────────────────────────────────────────────────────

	it("every Session command names its target", () => {
		const { client, transport } = makeClient();

		client.prompt(TARGET, "fix the bug");
		expect(transport.last()).toMatchObject({ verb: "prompt", target: TARGET, text: "fix the bug" });

		client.abort(TARGET);
		expect(transport.last()).toMatchObject({ verb: "abort", target: TARGET });

		client.discardSteer(TARGET);
		expect(transport.last()).toMatchObject({ verb: "discardSteer", target: TARGET });

		client.setModel(TARGET, "openai", "gpt-5");
		expect(transport.last()).toMatchObject({ verb: "setModel", target: TARGET, provider: "openai", model: "gpt-5" });

		client.setThinkingLevel(TARGET, "high");
		expect(transport.last()).toMatchObject({ verb: "setThinkingLevel", target: TARGET, level: "high" });

		client.renameSession(TARGET, "my-session");
		expect(transport.last()).toMatchObject({ verb: "renameSession", target: TARGET, name: "my-session" });

		client.navigate(TARGET, "entry-42");
		expect(transport.last()).toMatchObject({ verb: "navigate", target: TARGET, entryId: "entry-42" });

		client.recoverTurn(TARGET);
		expect(transport.last()).toMatchObject({ verb: "recoverTurn", target: TARGET });

		client.gitShow(TARGET, "abc123");
		expect(transport.last()).toMatchObject({ verb: "gitShow", target: TARGET, commit: "abc123" });
	});

	it("address-valued verbs send their address", () => {
		const { client, transport } = makeClient();

		client.newSession("proj", "hello");
		expect(transport.last()).toMatchObject({ verb: "newSession", projectId: "proj", text: "hello" });

		client.closeSession("proj", "s1");
		expect(transport.last()).toMatchObject({ verb: "closeSession", projectId: "proj", stem: "s1" });

		client.archiveSession("proj", "s1");
		expect(transport.last()).toMatchObject({ verb: "archiveSession", projectId: "proj", stem: "s1" });

		client.listFiles("proj", "src/");
		expect(transport.last()).toMatchObject({ verb: "listFiles", projectId: "proj", prefix: "src/" });

		client.listSessions("proj", 10, { sortTimeMs: 42, stem: "a" });
		expect(transport.last()).toMatchObject({
			verb: "listSessions",
			projectId: "proj",
			cursor: { sortTimeMs: 42, stem: "a" },
		});

		client.readFile("/p/a", "head");
		expect(transport.last()).toMatchObject({ verb: "readFile", path: "/p/a", state: "head" });

		client.listDirectory("/p", "worktree");
		expect(transport.last()).toMatchObject({ verb: "listDirectory", path: "/p", state: "worktree" });

		client.gitBase("/p", "abc123");
		expect(transport.last()).toMatchObject({ verb: "gitBase", directory: "/p", commit: "abc123" });

		client.gitDiff("/p", "head", "worktree");
		expect(transport.last()).toMatchObject({ verb: "gitDiff", directory: "/p", old: "head", new: "worktree" });

		client.setModelPinned("openai", "gpt-5", true);
		expect(transport.last()).toMatchObject({ verb: "setModelPinned", provider: "openai", modelId: "gpt-5" });

		client.getDaemonInfo();
		expect(transport.last()).toMatchObject({ verb: "getDaemonInfo" });

		client.listActiveSessions();
		expect(transport.last()).toMatchObject({ verb: "listActiveSessions" });
	});
});
