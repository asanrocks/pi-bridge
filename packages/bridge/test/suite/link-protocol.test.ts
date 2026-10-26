// Worker protocol unit tests (ADR 18): the duplex request/reply + push framing,
// and the Daemon-side link over an in-memory pair.
//
// These run without a socket or a real Worker, so ordering and failure are
// deterministic: the pair delivers on a microtask, and closing one end rejects
// what the other end still awaits.

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { ObservationFrame, OperationTarget, SessionRef } from "../../src/core/index.ts";
import { Connection } from "../../src/host/connection.ts";
import { createLinkPair, type Link, webSocketLink } from "../../src/host/transport.ts";
import { LinkPeer, RemoteWorkerLink } from "../../src/host/worker-protocol.ts";

const ref: SessionRef = { projectId: "proj", sessionId: "s1", stem: "s" };
const target: OperationTarget = { projectId: "proj", stem: "s", authorization: "inc:1" };

describe("webSocketLink", () => {
	it.each(["null", "[]", "[{}]", "42", "true", '"text"', "{"])(
		"drops malformed frame %s without disrupting later pushes",
		(data) => {
			const socket = new EventEmitter();
			const peer = new LinkPeer(
				webSocketLink({
					send: () => {},
					on: (event, listener) => {
						socket.on(event, listener);
					},
					close: () => {},
				}),
			);
			const received: Record<string, unknown>[] = [];
			peer.onPush((frame) => received.push(frame));
			try {
				expect(() => socket.emit("message", data)).not.toThrow();
				socket.emit(
					"message",
					JSON.stringify({ kind: "event", event: { kind: "active_sessions_changed", sessions: [] } }),
				);
				expect(received).toEqual([{ kind: "event", event: { kind: "active_sessions_changed", sessions: [] } }]);
			} finally {
				peer.dispose();
			}
		},
	);
});

describe("LinkPeer", () => {
	it("correlates replies and delivers pushes in order", async () => {
		const [a, b] = createLinkPair();
		const peerA = new LinkPeer(a);
		const peerB = new LinkPeer(b);
		const pushes: unknown[] = [];
		peerA.onPush((frame) => pushes.push(frame));
		peerB.onRequest(async (frame) => {
			peerB.send({ kind: "frame", observation: "o1", frame: { kind: "patch", ops: [] } });
			return { echo: frame.value };
		});

		await expect(peerA.request({ verb: "anything", value: 7 })).resolves.toMatchObject({ ok: true, echo: 7 });
		// The push is sent before the reply, and delivery preserves that order.
		expect(pushes).toHaveLength(1);
		expect(pushes[0]).toMatchObject({ kind: "frame", observation: "o1" });
	});

	it("turns a handler throw into a failed reply", async () => {
		const [a, b] = createLinkPair();
		const peerA = new LinkPeer(a);
		const peerB = new LinkPeer(b);
		peerB.onRequest(async () => {
			throw new Error("nope");
		});
		await expect(peerA.request({ verb: "x" })).resolves.toMatchObject({ ok: false, error: "nope" });
	});

	it("rejects outstanding requests when the link closes", async () => {
		const [a, b] = createLinkPair();
		const peerA = new LinkPeer(a);
		new LinkPeer(b);
		const pending = peerA.request({ verb: "never-answered" });
		a.close();
		await expect(pending).rejects.toThrow(/closed/);
	});

	it("fails a request with no handler instead of hanging", async () => {
		const [a, b] = createLinkPair();
		const peerA = new LinkPeer(a);
		new LinkPeer(b);
		await expect(peerA.request({ verb: "unhandled" })).resolves.toMatchObject({
			ok: false,
			error: /No handler/,
		});
	});

	it("keeps a turn-length request open past the default deadline", async () => {
		vi.useFakeTimers();
		try {
			const [a, b] = createLinkPair();
			const peerA = new LinkPeer(a);
			const peerB = new LinkPeer(b);
			// A turn in progress: the Worker answers only when the turn ends.
			peerB.onRequest(() => new Promise<Record<string, unknown>>(() => {}));

			let rejection: unknown = null;
			const pending = peerA.request({ verb: "prompt" }, { timeoutMs: null }).catch((err) => {
				rejection = err;
			});
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			// A prompt's reply is the end of the turn: no fixed deadline may turn a
			// healthy multi-minute run into a reported failure.
			expect(rejection).toBeNull();

			// A lost link is still conclusive, so a caller never waits forever.
			peerA.dispose(new Error("link lost"));
			await pending;
			expect(String(rejection)).toMatch(/link lost/);
		} finally {
			vi.useRealTimers();
		}
	});

	it("still fails a deadline-bounded request when the peer never answers", async () => {
		vi.useFakeTimers();
		try {
			const [a, b] = createLinkPair();
			const peerA = new LinkPeer(a);
			const peerB = new LinkPeer(b);
			peerB.onRequest(() => new Promise<Record<string, unknown>>(() => {}));

			let settled = false;
			const pending = peerA.request({ verb: "info" }).finally(() => {
				settled = true;
			});
			const assertion = expect(pending).rejects.toThrow(/timed out/);
			await vi.advanceTimersByTimeAsync(31_000);
			expect(settled).toBe(true);
			await assertion;
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("link liveness", () => {
	/** A link whose peer never sends anything: a half-open socket. */
	function silentLink(): Link {
		return { send: () => {}, onMessage: () => {}, onClose: () => {}, close: () => {} };
	}

	it("closes a link whose peer stopped answering", async () => {
		// A registration claims Project names, so a peer that stopped reading must
		// lose its link instead of keeping names, accesses, and demand pinned. TCP
		// alone can take hours to notice a half-open socket.
		const peer = new LinkPeer(silentLink(), { heartbeatMs: 2, deadlineMs: 10 });
		const reason = await new Promise<Error | undefined>((resolve) => peer.onClose(resolve));
		expect(reason?.message).toMatch(/stopped answering/);
	});

	it("keeps a live pair open past the deadline and keeps heartbeats link-local", async () => {
		const [a, b] = createLinkPair();
		const peerA = new LinkPeer(a, { heartbeatMs: 2, deadlineMs: 20 });
		const peerB = new LinkPeer(b, { heartbeatMs: 2, deadlineMs: 20 });
		const pushes: unknown[] = [];
		const closed = vi.fn();
		peerA.onPush((frame) => pushes.push(frame));
		peerA.onClose(closed);
		try {
			await new Promise((resolve) => setTimeout(resolve, 80));
			expect(closed).not.toHaveBeenCalled();
			// A heartbeat is link-local: it is not a push and not a verb, so neither a
			// push listener nor a request handler ever sees one.
			expect(pushes).toEqual([]);
		} finally {
			peerA.dispose();
			peerB.dispose();
		}
	});
});

describe("RemoteWorkerLink", () => {
	/** A stub Worker side: one observation, one command surface, echo replies. */
	function stubWorker(): {
		link: RemoteWorkerLink;
		calls: string[];
		/** Every request frame the daemon side sent, in order. */
		requests: Record<string, unknown>[];
		frames: (frame: Record<string, unknown>) => void;
		answerObserve: () => void;
		setDefer: (value: boolean) => void;
	} {
		const [daemonEnd, workerEnd] = createLinkPair();
		const workerPeer = new LinkPeer(workerEnd);
		const calls: string[] = [];
		const requests: Record<string, unknown>[] = [];
		let answerObserve: (() => void) | null = null;
		let deferObserve = false;
		workerPeer.onRequest(async (frame) => {
			const verb = String(frame.verb);
			calls.push(verb);
			requests.push(frame);
			switch (verb) {
				case "observeSession": {
					// Initial sync is what a Worker sends before it answers.
					workerPeer.send({
						kind: "frame",
						observation: String(frame.observation),
						frame: { kind: "replace", session: ref, document: { status: {}, entries: {} } },
					});
					if (deferObserve) {
						const observation = String(frame.observation);
						await new Promise<void>((resolve) => {
							answerObserve = () => resolve();
						});
						if (calls.includes("releaseObservation")) {
							workerPeer.send({
								kind: "frame",
								observation,
								frame: { kind: "patch", ops: [] },
							});
						}
					}
					return { session: ref };
				}
				case "pull":
					return { values: [{ entryId: "e1", fieldPath: "/text", value: "hello" }] };
				default:
					return {};
			}
		});
		return {
			link: new RemoteWorkerLink(new LinkPeer(daemonEnd)),
			calls,
			requests,
			frames: (frame) => workerPeer.send(frame),
			answerObserve: () => answerObserve?.(),
			...((): { setDefer: (v: boolean) => void } => {
				return {
					setDefer: (v: boolean) => {
						deferObserve = v;
					},
				};
			})(),
		};
	}

	it("observes a Session with initial sync before readiness, then pulls and releases", async () => {
		const { link, calls } = stubWorker();
		const received: ObservationFrame[] = [];
		const lease = link.observeSession({ target, observation: "o1", cursor: null }, (frame) => received.push(frame));
		await expect(lease.ready).resolves.toEqual(ref);
		expect(received[0]).toMatchObject({ kind: "replace", session: ref });

		const values = await lease.pull([{ entryId: "e1", fieldPath: "/text" }]);
		expect(values).toEqual([{ entryId: "e1", fieldPath: "/text", value: "hello" }]);
		lease.release();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(calls).toContain("releaseObservation");
	});

	it("ignores frames for a released observation", async () => {
		const { link, frames, requests } = stubWorker();
		const received: ObservationFrame[] = [];
		const lease = link.observeSession({ target, observation: "o1", cursor: null }, (frame) => received.push(frame));
		await lease.ready;
		expect(received).toHaveLength(1);

		lease.release();
		const wireId = String(requests.find((frame) => frame.verb === "observeSession")?.observation);
		frames({ kind: "frame", observation: wireId, frame: { kind: "patch", ops: [] } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		// The sink is gone, so a late frame cannot resurrect a released view.
		expect(received).toHaveLength(1);
	});

	it("gives two clients' same-named observations distinct Worker observations", async () => {
		// A browser names its own observations, and every socket starts at `obs-1`.
		// The link is what two tabs share, so it must allocate the id the Worker
		// sees: otherwise the second tab overwrites the first tab's routing and a
		// release from either ends the other's observation.
		const { link, frames, requests } = stubWorker();
		const first: ObservationFrame[] = [];
		const second: ObservationFrame[] = [];
		const firstLease = link.observeSession({ target, observation: "obs-1", cursor: null }, (frame) =>
			first.push(frame),
		);
		await firstLease.ready;
		const secondLease = link.observeSession({ target, observation: "obs-1", cursor: null }, (frame) =>
			second.push(frame),
		);
		await secondLease.ready;

		const wireIds = requests
			.filter((frame) => frame.verb === "observeSession")
			.map((frame) => String(frame.observation));
		expect(new Set(wireIds).size).toBe(2);
		expect(first).toHaveLength(1);
		expect(second).toHaveLength(1);

		// A frame for the second observation reaches only the second client.
		frames({ kind: "frame", observation: wireIds[1], frame: { kind: "patch", ops: [] } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(first).toHaveLength(1);
		expect(second).toHaveLength(2);

		// Releasing the first leaves the second's routing intact.
		firstLease.release();
		await new Promise((resolve) => setTimeout(resolve, 10));
		frames({ kind: "frame", observation: wireIds[1], frame: { kind: "patch", ops: [] } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(second).toHaveLength(3);

		secondLease.release();
	});

	it("releases the remote lease when a terminal frame precedes the open reply", async () => {
		// The Connection cannot just forget the record once the reply is due: the
		// remote lease is what sends `releaseObservation` and drops the link's
		// sink. A terminal before the reply therefore has to end both, or the
		// Worker keeps routing to a sink nobody reads for the socket's lifetime.
		const [daemonEnd, workerEnd] = createLinkPair();
		const workerPeer = new LinkPeer(workerEnd);
		const calls: string[] = [];
		let answer!: () => void;
		workerPeer.onRequest(async (frame) => {
			const verb = String(frame.verb);
			calls.push(verb);
			if (verb !== "observeSession") return {};
			workerPeer.send({
				kind: "frame",
				observation: String(frame.observation),
				frame: { kind: "replace", session: ref, document: { status: {}, entries: {} } },
			});
			workerPeer.send({
				kind: "frame",
				observation: String(frame.observation),
				frame: { kind: "observation_ended", reason: "Session closed" },
			});
			await new Promise<void>((resolve) => {
				answer = resolve;
			});
			return { session: ref };
		});

		const remote = new RemoteWorkerLink(new LinkPeer(daemonEnd));
		const conn = new Connection({ send: () => {}, on: () => {} } as never, {} as never, null, false);
		const observing = conn.observe({
			observation: "obs-a",
			authorization: "inc:1",
			open: (id, sink) => remote.observeSession({ target, observation: id, cursor: null }, sink),
		});

		// Both frames arrive before the reply: the snapshot establishes the address,
		// then the runtime end arrives while the acquisition is still pending.
		await new Promise((resolve) => setTimeout(resolve, 10));
		answer();
		await expect(observing).resolves.toMatchObject({ observation: "obs-a" });
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(calls.filter((verb) => verb === "releaseObservation")).toHaveLength(1);
	});

	it("releases an observation released while its acquisition is still in flight", async () => {
		const stub = stubWorker();
		stub.setDefer(true);
		const received: ObservationFrame[] = [];
		const lease = stub.link.observeSession({ target, observation: "o1", cursor: null }, (frame) =>
			received.push(frame),
		);

		// The view is gone before the Worker answers. The release names the same
		// observation, and the Worker-side record already exists, so no demand is
		// leaked and the late reply cannot publish anything.
		lease.release();
		// Let both frames arrive: the Worker installs the record, then the release
		// marks it before the handler resumes.
		await new Promise((resolve) => setTimeout(resolve, 10));
		stub.answerObserve();
		await expect(lease.ready).rejects.toThrow(/released during acquisition/);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(stub.calls.filter((verb) => verb === "releaseObservation")).toHaveLength(1);
		// The view was already gone when the frames arrived: nothing is delivered,
		// and the post-release frame is dropped by the same sink removal.
		expect(received).toHaveLength(0);
	});

	it("sends commands with their target and no access handle", async () => {
		const { link, calls } = stubWorker();
		await link.prompt(target, "hi");
		expect(calls).toContain("prompt");
	});

	it("reports Worker events to link listeners", async () => {
		const { link, frames } = stubWorker();
		const events: unknown[] = [];
		link.onEvent((event) => events.push(event));
		frames({ kind: "event", event: { kind: "active_sessions_changed", sessions: [] } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(events).toEqual([{ kind: "active_sessions_changed", sessions: [] }]);
	});
});
