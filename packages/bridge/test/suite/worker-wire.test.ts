// Worker wire admission — the Daemon↔Worker socket is also untrusted input.
//
// `worker-schema.ts` declares the frames; these tests pin what each side does
// with a frame that is not one. A server answers a request it cannot admit
// (leaving the caller pending is worse), a client settles the call a malformed
// reply answers and drops what nothing is waiting on, and the handshake is
// refused rather than accepted on a hello the protocol does not describe.
//
// The last describe runs the real producer in each direction (the server's
// handshake and replies, the client's requests) and decodes every frame with
// the same decoder the peer uses, so a serializer that drifts from its schema
// fails here instead of at a user's daemon.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { wireSchema } from "../../src/core/index.ts";
import type {
	SessionAddress,
	SessionTarget,
	WorkerEvent,
	WorkerInfo,
	WorkerRequest,
	WorkerService,
} from "../../src/host/worker/index.ts";
import { connectWorker, createWorkerSocketServer, probeDaemonSocket } from "../../src/host/worker/index.ts";
import {
	decodeWorkerFrame,
	parseWorkerProbeReply,
	WorkerFrameSchema,
	workerResultFailure,
} from "../../src/host/worker/worker-schema.ts";
import { buildStamp } from "../../src/version.ts";
import { refusalOf } from "./conn-helpers.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const registration = { id: "reg-1", incarnation: "inc-1", generation: 1 };

function info(projectIds: string[] = ["alpha"]): WorkerInfo {
	return {
		projects: projectIds.map((id) => ({ id, cwd: `/tmp/${id}`, defaultModel: null, defaultThinkingLevel: null })),
		models: [],
		pinnedModels: [],
		visibleModels: [],
		thinkingLevels: ["off"],
	};
}

const address: SessionAddress = { projectId: "alpha", stem: "s" };

const target: SessionTarget = {
	...address,
	sessionId: "session-s",
	cwd: "/tmp/alpha",
	worker: registration,
	activation: 1,
};

/** The smallest Worker that can serve the requests these tests send. */
function stubService(): WorkerService & { labelled: string[]; images: unknown[] } {
	const listeners = new Set<(event: WorkerEvent) => void>();
	const labelled: string[] = [];
	/** The image payload the service actually received, so a test can tell an
	 * admitted value from a refused one. */
	const images: unknown[] = [];
	const notImplemented = (): never => {
		throw new Error("not implemented");
	};
	return {
		registration,
		labelled,
		images,
		info: async () => info(),
		observeSession: notImplemented,
		createSession: notImplemented,
		closeSession: notImplemented,
		trashSession: notImplemented,
		prompt: async (_target, _text, received) => {
			images.push(received);
		},
		abort: notImplemented,
		discardSteer: notImplemented,
		compact: notImplemented,
		renameSession: notImplemented,
		setLabel: async (_target, _entryId, label) => {
			labelled.push(label);
		},
		navigate: notImplemented,
		recoverTurn: notImplemented,
		listSessions: notImplemented,
		listQueue: async () => ({ sessions: [], version: 1 }),
		setSessionLocation: notImplemented,
		setPinnedModels: notImplemented,
		listFiles: notImplemented,
		readFile: notImplemented,
		listDirectory: notImplemented,
		gitShow: notImplemented,
		gitBase: notImplemented,
		gitDiff: notImplemented,
		gitHistory: notImplemented,
		gitRefs: notImplemented,
		gitResetPreview: notImplemented,
		gitReset: notImplemented,
		onEvent: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose: async () => {},
	};
}

interface RawClient {
	ws: WebSocket;
	frames: Array<Record<string, unknown>>;
	send(frame: unknown): void;
	/** Wait for the reply carrying `id`. */
	reply(id: string): Promise<{ ok?: boolean; failure?: { kind: string; message: string }; result?: unknown }>;
}

async function servedWorker(): Promise<{ endpoint: string; service: ReturnType<typeof stubService> }> {
	const service = stubService();
	const server = await createWorkerSocketServer({ service });
	cleanups.push(() => server.close());
	return { endpoint: server.endpoint, service };
}

async function rawClient(endpoint: string): Promise<RawClient> {
	const ws = new WebSocket(endpoint);
	cleanups.push(() => ws.terminate());
	const frames: Array<Record<string, unknown>> = [];
	ws.on("message", (data) => frames.push(JSON.parse(data.toString()) as Record<string, unknown>));
	await new Promise<void>((resolve, reject) => {
		ws.once("open", () => resolve());
		ws.once("error", reject);
	});
	return {
		ws,
		frames,
		send: (frame) => ws.send(JSON.stringify(frame)),
		reply: async (id) => {
			const deadline = Date.now() + 2_000;
			for (;;) {
				const found = frames.find((frame) => frame.id === id);
				if (found !== undefined) return found;
				if (Date.now() > deadline) throw new Error(`no reply for ${id}`);
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
		},
	};
}

describe("worker wire admission: server", () => {
	it("refuses a request whose payload is outside its schema, and keeps the link", async () => {
		const { endpoint } = await servedWorker();
		const client = await rawClient(endpoint);

		// `activation` is what makes a target commandable: a request without it is
		// malformed input, not a target that happens to be untargetable.
		client.send({
			id: "bad-1",
			kind: "setLabel",
			target: { ...target, activation: undefined },
			entryId: "e",
			label: "x",
		});
		expect((await client.reply("bad-1")).ok).toBe(false);
		expect(String(refusalOf(await client.reply("bad-1")))).toMatch(/malformed worker request/);

		// The refusal is scoped to the frame: the next request is answered.
		client.send({ id: "ok-1", kind: "listQueue" });
		const reply = await client.reply("ok-1");
		expect(reply.ok).toBe(true);
		expect(reply.result).toEqual({ sessions: [], version: 1 });
	});

	it("refuses an undeclared property rather than dropping it", async () => {
		const { endpoint, service } = await servedWorker();
		const client = await rawClient(endpoint);

		client.send({ id: "extra-1", kind: "setLabel", target, entryId: "e", label: "x", futureField: 1 });
		const reply = await client.reply("extra-1");
		expect(reply.ok).toBe(false);
		expect(String(refusalOf(reply))).toMatch(/malformed worker request: unexpected `futureField`/);
		// Nothing reached the service: admission precedes execution.
		expect(service.labelled).toEqual([]);

		client.send({ id: "ok-1", kind: "setLabel", target, entryId: "e", label: "y" });
		expect((await client.reply("ok-1")).ok).toBe(true);
		expect(service.labelled).toEqual(["y"]);
	});

	it("checks an image payload rather than admitting any JSON", async () => {
		// The carries are the connection's own declarations, reused on this
		// socket: the Worker relays what the browser admitted, so an image the
		// first wire would refuse cannot arrive here as opaque JSON.
		const { endpoint, service } = await servedWorker();
		const client = await rawClient(endpoint);

		client.send({
			id: "img-1",
			kind: "prompt",
			target,
			text: "hi",
			images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
		});
		expect((await client.reply("img-1")).ok).toBe(true);
		expect(service.images).toEqual([[{ type: "image", data: "AAAA", mimeType: "image/png" }]]);

		// A base64 blob with no mime type is not an image the client could have
		// sent, and it does not reach the runtime.
		client.send({ id: "img-2", kind: "prompt", target, text: "hi", images: [{ data: "AAAA" }] });
		const refused = await client.reply("img-2");
		expect(refused.ok).toBe(false);
		expect(String(refusalOf(refused))).toMatch(/malformed worker request/);
		expect(service.images).toHaveLength(1);
	});

	it("names an unknown kind as a peer mismatch, not a malformed payload", async () => {
		const { endpoint } = await servedWorker();
		const client = await rawClient(endpoint);

		client.send({ id: "unknown-1", kind: "not-a-verb" });
		const reply = await client.reply("unknown-1");
		expect(reply.ok).toBe(false);
		expect(String(refusalOf(reply))).toMatch(/unknown worker request: not-a-verb/);
	});

	it("drops a frame from the wrong direction and keeps serving", async () => {
		const { endpoint, service } = await servedWorker();
		const client = await rawClient(endpoint);

		// A reply is the Daemon's direction. A server has no caller waiting on it,
		// so there is nothing to answer and nothing to dispatch.
		client.send({ id: "nope-1", ok: false, failure: { kind: "internal", message: "not a request" } });
		client.send({ id: "after-1", kind: "listQueue" });
		expect(await client.reply("after-1")).toMatchObject({ ok: true });
		expect(client.frames.some((frame) => frame.id === "nope-1")).toBe(false);
		expect(service.labelled).toEqual([]);
	});
});

/** A peer that answers the probe but is not a Daemon: the launcher must refuse
 * the path rather than join something that cannot route Sessions. */
describe("worker wire admission: probe", () => {
	it("does not accept a probe answer outside the schema", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bridge-probe-"));
		const socketPath = join(dir, "d.sock");
		const server = unixWebSocketServer(socketPath, (ws) => {
			// `web` is a string or null; a number is not an address.
			ws.send(JSON.stringify({ id: "probe", ok: true, web: 42 }));
		});
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		cleanups.push(() => server.close());

		const result = await probeDaemonSocket(socketPath);
		expect(result.kind).toBe("refused");
	});

	it("checks the reply shape on its own", () => {
		expect(parseWorkerProbeReply(JSON.stringify({ id: "probe", ok: true, web: null }))).not.toBeNull();
		expect(parseWorkerProbeReply(JSON.stringify({ id: "probe", ok: true, web: 42 }))).toBeNull();
		expect(parseWorkerProbeReply("not json")).toBeNull();
	});
});

describe("worker wire admission: client", () => {
	it("settles the call a malformed reply answers, and keeps the link", async () => {
		const peer = await fakePeer((request, ws) => {
			if (request.kind === "info") {
				// `models` is required: a peer that omits it is not one this end can
				// route by.
				ws.send(JSON.stringify({ id: request.id, ok: true, result: { projects: [] } }));
				return;
			}
			if (request.kind === "listQueue") {
				ws.send(JSON.stringify({ id: request.id, ok: true, result: { sessions: [], version: 1 } }));
			}
		});
		const remote = await connectWorker({ endpoint: peer.endpoint });
		cleanups.push(() => remote.dispose());

		await expect(remote.info()).rejects.toThrow(/malformed worker reply/);
		// The refusal settles that call only; the registration still works.
		expect(await remote.listQueue()).toEqual({ sessions: [], version: 1 });
	});

	it("drops a malformed push and still delivers the next good one", async () => {
		const peer = await fakePeer();
		const remote = await connectWorker({ endpoint: peer.endpoint });
		cleanups.push(() => remote.dispose());

		const events: WorkerEvent[] = [];
		remote.onEvent((event) => events.push(event));

		peer.broadcast({ kind: "event", event: { kind: "invented" } });
		peer.broadcast({ kind: "event", event: { kind: "history_changed", projectId: "alpha" } });
		await new Promise((resolve) => setTimeout(resolve, 100));

		expect(events).toEqual([{ kind: "history_changed", projectId: "alpha" }]);
	});

	it("refuses a handshake the protocol does not describe", async () => {
		const peer = await fakePeer(undefined, { hello: { kind: "hello", build: buildStamp, registration, info: {} } });
		await expect(connectWorker({ endpoint: peer.endpoint, handshakeTimeoutMs: 200 })).rejects.toThrow(
			/handshake timed out/,
		);
	});
});

describe("worker wire admission: whole payloads", () => {
	// This socket carries whole session snapshots, so a frame's size is what an
	// error tree costs (about 5us per byte of a valid payload). Admission is the
	// compiled checker's; the list is built only to word a refusal.
	function pageSized(): WorkerInfo {
		return {
			...info(["alpha"]),
			visibleModels: Array.from({ length: 6000 }, (_, index) => `provider/model-${index}`),
		};
	}

	it("admits a reply whose result fills a page", () => {
		const data = JSON.stringify({ id: "info-1", ok: true, result: pageSized() });
		expect(data.length).toBeGreaterThan(100_000);

		expect(decodeWorkerFrame(data).kind).toBe("reply");
	});

	it("words the reply's refusal and its result's at the same size", () => {
		const refused = decodeWorkerFrame(
			JSON.stringify({ id: "info-1", ok: true, result: pageSized(), futureField: 1 }),
		);
		expect(refused.kind).toBe("invalid");
		expect(refused.kind === "invalid" ? refused.error : "").toMatch(
			/malformed worker reply: unexpected `futureField`/,
		);

		// The envelope admits any JSON in `result`; the per-kind check is where a
		// result's shape is decided, so it takes the same path.
		expect(workerResultFailure("info", pageSized())).toBeNull();
		expect(workerResultFailure("info", { ...pageSized(), visibleModels: [42] })).toMatch(/invalid `visibleModels/);
	});
});

describe("worker wire producers", () => {
	it("emits frames the peer's decoder admits", async () => {
		const { endpoint } = await servedWorker();
		const client = await rawClient(endpoint);

		client.send({ id: "info-1", kind: "info" });
		client.send({ id: "queue-1", kind: "listQueue" });
		await client.reply("queue-1");

		// The real server's hello and replies, read by the real decoder.
		expect(client.frames.length).toBeGreaterThanOrEqual(3);
		for (const frame of client.frames) {
			expect(decodeWorkerFrame(JSON.stringify(frame)).kind).not.toBe("invalid");
			expect(wireSchema.checkSchema(WorkerFrameSchema, frame)).toBe(true);
		}
	});

	it("sends requests the peer's decoder admits", async () => {
		const seen: WorkerRequest[] = [];
		const peer = await fakePeer((request, ws) => {
			seen.push(request);
			switch (request.kind) {
				case "info":
					ws.send(JSON.stringify({ id: request.id, ok: true, result: info() }));
					return;
				case "listQueue":
					ws.send(JSON.stringify({ id: request.id, ok: true, result: { sessions: [], version: 1 } }));
					return;
				case "listSessions":
					ws.send(JSON.stringify({ id: request.id, ok: true, result: { sessions: [], hasMore: false } }));
					return;
				case "readFile":
					ws.send(
						JSON.stringify({
							id: request.id,
							ok: true,
							result: { kind: "file", state: "worktree", path: "/a", content: "", truncated: false, bytes: 0 },
						}),
					);
					return;
				case "gitShow":
					ws.send(JSON.stringify({ id: request.id, ok: true, result: { output: "", truncated: false } }));
					return;
				case "compact":
					ws.send(JSON.stringify({ id: request.id, ok: true, result: { tokensBefore: 1 } }));
					return;
				case "recoverTurn":
					ws.send(JSON.stringify({ id: request.id, ok: true, result: "retry" }));
					return;
				case "observeSession":
					ws.send(JSON.stringify({ id: request.id, ok: true, result: target }));
					return;
				default:
					ws.send(JSON.stringify({ id: request.id, ok: true, result: null }));
			}
		});
		const remote = await connectWorker({ endpoint: peer.endpoint });
		cleanups.push(() => remote.dispose());

		// One call per request shape the client can send, including the commands
		// that carry an optional field.
		await remote.info();
		await remote.listQueue();
		await remote.listSessions("alpha");
		await remote.readFile("/a");
		await remote.gitShow("abc1234", "/tmp/alpha");
		await remote.compact(target);
		expect(await remote.recoverTurn(target)).toBe("retry");
		await remote.setLabel(target, "e", "l");
		await remote.setSessionLocation(address, "inbox");
		await remote.prompt(target, "hi", [{ type: "image", data: "AA==", mimeType: "image/png" }]);
		await remote.abort(target);
		await remote.observeSession(address, { cursor: null, sink: () => {} });

		expect(seen.map((request) => request.kind)).toEqual([
			"info",
			"listQueue",
			"listSessions",
			"readFile",
			"gitShow",
			"compact",
			"recoverTurn",
			"setLabel",
			"setSessionLocation",
			"prompt",
			"abort",
			"observeSession",
		]);
		// Every request the real client wrote is a frame its peer admits.
		for (const request of seen) expect(wireSchema.checkSchema(WorkerFrameSchema, request)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface FakePeer {
	readonly endpoint: string;
	/** Send a frame to every connected client, as a Worker's pushes do. */
	broadcast(frame: unknown): void;
}

/** A peer on the other end of a real socket: it greets with `hello` and hands
 * each admitted request to `onRequest`. Requests it does not answer stay
 * pending, which is what a test of a malformed reply needs. */
async function fakePeer(
	onRequest?: (request: WorkerRequest, ws: WebSocket) => void,
	options: { readonly hello?: unknown } = {},
): Promise<FakePeer> {
	const wss = new WebSocketServer({ noServer: true });
	const server: HttpServer = createServer();
	const sockets = new Set<WebSocket>();
	server.on("upgrade", (request, socket, head) => {
		wss.handleUpgrade(request, socket, head, (ws) => {
			sockets.add(ws);
			ws.on("close", () => sockets.delete(ws));
			ws.on("message", (data) => {
				const frame = decodeWorkerFrame(data.toString());
				// A client only writes requests; anything else is the test's own bug.
				if (frame.kind !== "request") return;
				const request = frame.request;
				if (request.kind === "shutdown") {
					// A peer being disposed is answered, so the caller's `dispose()`
					// does not wait out its own teardown.
					ws.send(JSON.stringify({ id: request.id, ok: true, result: null }));
					ws.close();
					return;
				}
				onRequest?.(request, ws);
			});
			ws.send(JSON.stringify(options.hello ?? { kind: "hello", build: buildStamp, registration, info: info() }));
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const endpoint = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
	cleanups.push(async () => {
		for (const ws of sockets) ws.terminate();
		wss.close();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return {
		endpoint,
		broadcast: (frame) => {
			for (const ws of sockets) ws.send(JSON.stringify(frame));
		},
	};
}

/** One WebSocket listener on a UNIX socket path, for the discovery probe. */
function unixWebSocketServer(socketPath: string, onConnection: (ws: WebSocket) => void): { close(): Promise<void> } {
	const wss = new WebSocketServer({ noServer: true });
	const server: HttpServer = createServer();
	server.on("upgrade", (request, socket, head) => {
		wss.handleUpgrade(request, socket, head, (ws) => {
			ws.on("message", () => onConnection(ws));
		});
	});
	server.listen(socketPath);
	return {
		close: async () => {
			for (const ws of wss.clients) ws.terminate();
			wss.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
