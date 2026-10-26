// BridgeClient unit tests (ADR 18): RPC correlation, observation-scoped push
// routing, and the wire shape of the typed verbs. The client owns no
// navigation — which observation the UI follows is the navigation controller's
// state, tested in web/src/infra/net/navigation.test.ts — so every command here
// carries its target explicitly.

import { describe, expect, it } from "vitest";
import {
	BridgeClient,
	type BridgeTransport,
	type OperationTarget,
	type ServerPushMessage,
} from "../../src/core/index.ts";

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

	last(): Record<string, unknown> {
		return JSON.parse(this.sent[this.sent.length - 1] as string) as Record<string, unknown>;
	}
}

const AUTHORIZATION = "inc:1";
const TARGET: OperationTarget = { projectId: "proj", stem: "s1", authorization: AUTHORIZATION };

function makeClient(): { client: BridgeClient; transport: MockTransport } {
	const transport = new MockTransport();
	const client = new BridgeClient(transport);
	// The directory a socket receives before anything else: the client stamps
	// an observation with the registration that owns its Project.
	transport.inject({
		kind: "workers_changed",
		workers: [{ workerId: "w", generation: 1, authorization: "inc:1", projects: ["proj"] }],
	});
	return { client, transport };
}

/** Start an observation and answer it, leaving the transcript empty. */
async function started(
	client: BridgeClient,
	transport: MockTransport,
	projectId = "proj",
	stem = "s1",
): Promise<string> {
	const observation = client.beginObservation(projectId, stem, AUTHORIZATION);
	const request = transport.last();
	transport.inject({
		id: request.id,
		ok: true,
		session: { projectId, sessionId: "s", stem },
		observation: observation.id,
	});
	await observation.reply;
	transport.sent.length = 0;
	return observation.id;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("BridgeClient", () => {
	// ── RPC demux ────────────────────────────────────────────────────────

	it("resolves an RPC reply with the matching id", async () => {
		const { client, transport } = makeClient();
		const promise = client.prompt(TARGET, "hello");
		const sent = transport.last();
		expect(sent.verb).toBe("prompt");
		transport.inject({ id: sent.id, ok: true });
		await expect(promise).resolves.toMatchObject({ ok: true });
	});

	it("ignores a reply with a mismatched id", async () => {
		const { client, transport } = makeClient();
		const promise = client.prompt(TARGET, "hello");
		transport.inject({ id: "999", ok: true });
		transport.inject({ id: transport.last().id, ok: true });
		await expect(promise).resolves.toMatchObject({ ok: true });
	});

	it("keeps the reply of a transport that answers inside send", async () => {
		// A transport is allowed to deliver synchronously (an in-process link, or a
		// send that fails immediately). The correlation record must therefore exist
		// before the request leaves, or the reply is dropped and the caller waits on
		// a promise nothing can settle (ADR 18: no effect before its record).
		const answered: Record<string, unknown>[] = [];
		const transport: BridgeTransport = {
			onMessage: null,
			send(data: string) {
				const request = JSON.parse(data) as { id: string };
				transport.onMessage?.(JSON.stringify({ id: request.id, ok: true }));
				answered.push(request);
			},
		};
		const client = new BridgeClient(transport);
		await expect(client.prompt(TARGET, "hello")).resolves.toMatchObject({ ok: true });
		expect(answered).toHaveLength(1);
	});

	it("rejects all pending RPCs on disconnect and drops its leases", async () => {
		const { client } = makeClient();
		const observation = client.beginObservation("proj", "s1", AUTHORIZATION);
		const p1 = client.prompt(TARGET, "a");
		const p2 = client.prompt(TARGET, "b");

		client.disconnect();

		await expect(p1).rejects.toThrow("Disconnected");
		await expect(p2).rejects.toThrow("Disconnected");
		// The observation's own reply is rejected too, and it must not surface as
		// an unhandled rejection when nobody awaits it.
		await expect(observation.reply).rejects.toThrow("Disconnected");
		expect(client.observationOf(observation.id)).toBeNull();
	});

	it("sequences RPC ids correctly", async () => {
		const { client, transport } = makeClient();
		client.prompt(TARGET, "a");
		client.prompt(TARGET, "b");
		client.abort(TARGET);
		expect(transport.sent.map((s) => JSON.parse(s).id)).toEqual(["1", "2", "3"]);
	});

	// ── Observations ─────────────────────────────────────────────────────

	it("starts an observation before the reply and names the captured registration", () => {
		const { client, transport } = makeClient();
		const observation = client.beginObservation("proj", "s1", AUTHORIZATION);
		const request = transport.last();
		expect(request.verb).toBe("openSession");
		expect(request).toMatchObject({
			projectId: "proj",
			stem: "s1",
			observation: observation.id,
			authorization: AUTHORIZATION,
		});
		expect(observation.authorization).toBe(AUTHORIZATION);
		expect(observation.session).toBeNull();
		expect(client.observationOf(observation.id)).toBe(observation);
	});

	it("keeps the caller's registration when the directory changes afterwards", () => {
		// The binding is the caller's: a Worker replaced under the same Project name
		// must not silently retarget an observation the user opened under the
		// previous owner (ADR 18).
		const { client, transport } = makeClient();
		const observation = client.beginObservation("proj", "s1", AUTHORIZATION);
		transport.inject({
			kind: "workers_changed",
			workers: [{ workerId: "w", generation: 2, authorization: "inc:2", projects: ["proj"] }],
		});

		expect(observation.authorization).toBe(AUTHORIZATION);
		expect(client.authorizationOf("proj")).toBe("inc:2");
	});

	it("omits the binding when the caller has none", () => {
		const { client, transport } = makeClient();
		client.beginObservation("proj", "s1", null);
		expect("authorization" in transport.last()).toBe(false);
	});

	it("routes replace and patch pushes to the observation's Mirror", () => {
		const { client, transport } = makeClient();
		const observation = client.beginObservation("proj", "s1", AUTHORIZATION);
		const mirror = observation.mirror;

		transport.inject({
			kind: "replace",
			observation: observation.id,
			session: { projectId: "proj", sessionId: "s", stem: "s1" },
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

		expect(mirror.document.status.leafId).toBe("e1");
		expect(observation.session).toEqual({ projectId: "proj", sessionId: "s", stem: "s1" });

		transport.inject({
			kind: "patch",
			observation: observation.id,
			ops: [{ op: "replace", path: "/status/model", value: { provider: "anthropic", modelId: "claude" } }],
		});
		expect(mirror.document.status.model).toEqual({ provider: "anthropic", modelId: "claude" });
	});

	it("ignores a Document frame for an observation it does not hold", () => {
		const { client, transport } = makeClient();
		const observation = client.beginObservation("proj", "s1", AUTHORIZATION);
		const before = observation.mirror.document;
		transport.inject({
			kind: "patch",
			observation: "obs-other",
			ops: [{ op: "replace", path: "/status/isStreaming", value: true }],
		});
		expect(observation.mirror.document).toBe(before);
	});

	it("forgets an observation the Worker ended", () => {
		const { client, transport } = makeClient();
		const observation = client.beginObservation("proj", "s1", AUTHORIZATION);

		transport.inject({ kind: "observation_ended", observation: observation.id, reason: "Session closed" });

		expect(observation.released).toBe(true);
		expect(client.observationOf(observation.id)).toBeNull();
	});

	it("releases an observation once, by id", async () => {
		const { client, transport } = makeClient();
		const observation = client.beginObservation("proj", "s1", AUTHORIZATION);
		client.releaseObservation(observation);
		client.releaseObservation(observation);
		const releases = transport.sent
			.map((s) => JSON.parse(s) as { verb: string; observation?: string })
			.filter((frame) => frame.verb === "release");
		expect(releases.map((frame) => frame.observation)).toEqual([observation.id]);
		expect(client.observationOf(observation.id)).toBeNull();
	});

	it("pull names its observation", async () => {
		const { client, transport } = makeClient();
		const observation = client.beginObservation("proj", "s1", AUTHORIZATION);
		client.pull(observation, [{ entryId: "e1", fieldPath: "/entries/e1/content/0/text" }]);
		const frame = transport.last();
		expect(frame.verb).toBe("pull");
		expect(frame.observation).toBe(observation.id);
		expect(frame.requests).toEqual([{ entryId: "e1", fieldPath: "/entries/e1/content/0/text" }]);
	});

	// ── Push listener ────────────────────────────────────────────────────

	it("fires onPush for pushes and not for replies", () => {
		const { client, transport } = makeClient();
		const pushes: ServerPushMessage[] = [];
		client.onPush = (msg) => pushes.push(msg);

		transport.inject({ kind: "active_sessions_changed", sessions: [] });
		client.getDaemonInfo();
		transport.inject({ id: transport.last().id, ok: true });

		expect(pushes.map((p) => p.kind)).toEqual(["active_sessions_changed"]);
	});

	it("commands name their explicit target", async () => {
		const { client, transport } = makeClient();
		await started(client, transport);
		const frames: Array<[() => unknown, string]> = [
			[() => client.prompt(TARGET, "fix the bug"), "prompt"],
			[() => client.abort(TARGET), "abort"],
			[() => client.discardSteer(TARGET), "discardSteer"],
			[() => client.setModel(TARGET, "openai", "gpt-5"), "setModel"],
			[() => client.setThinkingLevel(TARGET, "high"), "setThinkingLevel"],
			[() => client.renameSession(TARGET, "my-session"), "renameSession"],
			[() => client.setLabel(TARGET, "e1", "label"), "setLabel"],
			[() => client.navigate(TARGET, "entry-42"), "navigate"],
			[() => client.recoverTurn(TARGET), "recoverTurn"],
			[() => client.gitShow(TARGET, "a".repeat(40)), "gitShow"],
		];
		for (const [run, verb] of frames) {
			run();
			const frame = transport.last();
			expect(frame.verb).toBe(verb);
			expect(frame.target).toEqual(TARGET);
		}
	});

	it("openSession carries the address, its observation, and an optional cursor", async () => {
		const { client, transport } = makeClient();
		const first = client.beginObservation("proj", "2024-01-01_abc", AUTHORIZATION);
		const frame = transport.last();
		expect(frame.verb).toBe("openSession");
		expect(frame.projectId).toBe("proj");
		expect(frame.stem).toBe("2024-01-01_abc");
		expect(frame.observation).toBe(first.id);
		expect(frame.cursor).toBeUndefined();

		client.beginObservation("proj", "other", AUTHORIZATION, { sessionId: "s", lastKnownId: "e2", entryCount: 3 });
		expect(transport.last().cursor).toEqual({ sessionId: "s", lastKnownId: "e2", entryCount: 3 });
	});

	it("newSession is a command: it names a Project and no observation", () => {
		const { client, transport } = makeClient();
		client.newSession("proj", "hello");
		const frame = transport.last();
		expect(frame.verb).toBe("newSession");
		expect(frame.projectId).toBe("proj");
		expect(frame.text).toBe("hello");
		expect("observation" in frame).toBe(false);
		expect("images" in frame).toBe(false);

		client.newSession("proj", "hello", {
			images: [{ type: "image", mimeType: "image/png", data: "aGk=" }],
			model: { provider: "p", modelId: "m" },
			thinkingLevel: "high",
		});
		const full = transport.last();
		expect(full.images).toEqual([{ type: "image", mimeType: "image/png", data: "aGk=" }]);
		expect(full.model).toEqual({ provider: "p", modelId: "m" });
		expect(full.thinkingLevel).toBe("high");
	});

	it("newSession carries the captured registration when it has one", () => {
		// Creation admits a prompt, so it is bound like a command: a replacement
		// registration must refuse it rather than admit onto an address the client
		// did not select (ADR 18).
		const { client, transport } = makeClient();
		client.newSession("proj", "hello", undefined, AUTHORIZATION);
		expect(transport.last()).toMatchObject({ verb: "newSession", authorization: AUTHORIZATION });

		client.newSession("proj", "hello", undefined, null);
		expect("authorization" in transport.last()).toBe(false);
	});

	it("closeSession and archiveSession carry their registration binding", () => {
		const { client, transport } = makeClient();
		client.closeSession("proj", "s1", "inc:1");
		expect(transport.last()).toMatchObject({
			verb: "closeSession",
			projectId: "proj",
			stem: "s1",
			authorization: "inc:1",
		});
		client.archiveSession("proj", "s1", null);
		expect(transport.last()).toMatchObject({ verb: "archiveSession", projectId: "proj", stem: "s1" });
		expect("authorization" in transport.last()).toBe(false);
	});
});
