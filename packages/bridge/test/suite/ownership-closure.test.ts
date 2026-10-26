// Ownership closure across the production adapters (ADR 18).
//
// The interesting failures are ordering failures at a seam: a link that closes
// while synchronous initial sync is being delivered, and Worker shutdown that
// starts while a Manager factory is still in flight. These drive the real
// Worker, the real registration server, and the real link pair; a mock that
// awaits nothing cannot produce the interleaving.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultSessionDir } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { Document, SessionRef } from "../../src/core/index.ts";
import type { ConnectionHandle, Manager } from "../../src/host/index.ts";
import { Worker } from "../../src/host/index.ts";
import { acquireStorageLock } from "../../src/host/storage-lock.ts";
import type { Link } from "../../src/host/transport.ts";
import { createLinkPair } from "../../src/host/transport.ts";
import { LinkPeer, RemoteWorkerLink, serveWorker } from "../../src/host/worker-protocol.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function emptyDocument(): Document {
	return {
		status: {
			leafId: null,
			name: "",
			model: { provider: "", modelId: "" },
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: { total: 0 },
				messages: 0,
			},
			contextUsage: null,
			pendingSteer: [],
			inFlightTools: {},
		},
		entries: {},
	};
}

interface StubOptions {
	sessionPath: string;
	sessionId: string;
	addConnection?: (handle: ConnectionHandle, ref: SessionRef) => void;
	onRemoveConnection?: () => void;
	onDispose?: () => void;
}

function stubManager(options: StubOptions): Manager {
	return {
		document: emptyDocument(),
		liveSessionId: options.sessionId,
		cwd: "",
		sessionFile: options.sessionPath,
		createdAt: "2026-01-01T00:00:00Z",
		onPatch: () => () => {},
		onSettled: () => () => {},
		addConnection: (handle, ref) => {
			options.addConnection?.(handle, ref);
		},
		removeConnection: () => {
			options.onRemoveConnection?.();
		},
		prompt: async () => {},
		promptAdmitted: async () => {},
		executeBash: async () => {},
		abort: async () => {},
		discardSteer: async () => {},
		setModel: async () => {},
		setThinkingLevel: async () => {},
		renameSession: async () => {},
		setLabel: async () => {},
		navigate: async () => {},
		recoverTurn: async () => "retry",
		dispose: async () => {
			options.onDispose?.();
		},
	};
}

function tempProject(label: string): { root: string; projectDir: string; agentDir: string; sessionDir: string } {
	const root = mkdtempSync(join(tmpdir(), `pi-bridge-closure-${label}-`));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const projectDir = join(root, "proj");
	const agentDir = join(root, "agent");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const sessionDir = getDefaultSessionDir(projectDir, agentDir);
	mkdirSync(sessionDir, { recursive: true });
	return { root, projectDir, agentDir, sessionDir };
}

/** A Worker end whose `send` loses the link synchronously when it delivers the
 * initial-sync frame. This is the same reentrancy the WebSocket adapter has when
 * delivery exceeds its budget: `notifyClose` runs inside the Worker's delivery
 * callback. */
function linkThatClosesDuringInitialSync(raw: Link): Link {
	let closing = false;
	const link: Link = {
		send(frame) {
			raw.send(frame);
			const inner = frame.frame as { kind?: string } | undefined;
			if (!closing && frame.kind === "frame" && inner?.kind === "replace") {
				closing = true;
				link.close();
			}
		},
		onMessage: (listener) => raw.onMessage(listener),
		onClose: (listener) => raw.onClose(listener),
		close: () => raw.close(),
	};
	return link;
}

/** A Worker served over a link pair, with a Daemon peer that answers
 * registration and readiness. */
async function serveStubWorker(
	managerOptions: Omit<StubOptions, "sessionPath" | "sessionId">,
	label: string,
): Promise<{
	peer: LinkPeer;
	worker: Worker;
	served: Awaited<ReturnType<typeof serveWorker>>;
	sessionDir: string;
	projectId: string;
}> {
	const { projectDir, agentDir, sessionDir } = tempProject(label);
	writeFileSync(join(sessionDir, "target.jsonl"), `${JSON.stringify({ type: "session", id: "sess-target" })}\n`);
	const [daemonEnd, workerEnd] = createLinkPair();
	const peer = new LinkPeer(daemonEnd);
	peer.onRequest(async (frame) => {
		if (frame.verb === "register")
			return { projects: (frame.projects as Array<{ name: string }>).map((p) => p.name) };
		return {};
	});
	let worker: Worker | null = null;
	const served = await serveWorker(linkThatClosesDuringInitialSync(workerEnd), {
		openWorker: (claimProjectNames) =>
			Worker.create({
				agentDir,
				allow: [projectDir],
				idleGcMs: 1,
				unflushedIdleGcMs: 1,
				claimProjectNames,
				managerFactory: async () =>
					stubManager({
						sessionPath: join(sessionDir, "target.jsonl"),
						sessionId: "sess-target",
						...managerOptions,
					}),
			}).then((created) => {
				worker = created;
				return created;
			}),
	});
	if (worker === null) throw new Error("Worker was not created");
	const current: Worker = worker;
	cleanups.push(() => current.dispose().catch(() => {}));
	return { peer, worker: current, served, sessionDir, projectId: "proj" };
}

describe("ownership closure at the registration seam", () => {
	it("releases the observation when a link closes during synchronous initial sync", async () => {
		let removals = 0;
		let syncs = 0;
		const { peer, worker, served, projectId } = await serveStubWorker(
			{
				addConnection: (handle, ref) => {
					syncs += 1;
					handle.onInitialSync({ kind: "replace", session: ref, document: emptyDocument() });
				},
				onRemoveConnection: () => {
					removals += 1;
				},
			},
			"sync-close",
		);

		// The reply cannot arrive: the link dies inside the delivery that precedes
		// it. What matters is that the lease produced after that close is cleaned up.
		void peer
			.request({
				verb: "observeSession",
				target: { projectId, stem: "target", authorization: "inc:1" },
				observation: "obs-1",
				cursor: null,
			})
			.catch(() => {});
		await served.closed;

		expect(syncs).toBe(1);
		// The link-local slot accepted the lease only for cleanup and released it:
		// the Manager subscription is gone, so no access is retained.
		expect(removals).toBe(1);
		// No access retains the Activation, so the idle policy collects it.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(worker.listActiveSessions()).toEqual([]);
		expect(served.worker.listActiveSessions()).toEqual([]);
		peer.dispose();
	});

	it("releases the observation when initial sync fails during acquisition", async () => {
		let removals = 0;
		const { peer, served, projectId } = await serveStubWorker(
			{
				addConnection: () => {
					throw new Error("initial sync failed");
				},
				onRemoveConnection: () => {
					removals += 1;
				},
			},
			"sync-failure",
		);

		const reply = await peer.request({
			verb: "observeSession",
			target: { projectId, stem: "target", authorization: "inc:1" },
			observation: "obs-1",
			cursor: null,
		});
		expect(reply.ok).toBe(false);
		expect(String(reply.error)).toMatch(/initial sync failed/);
		// The failed acquisition released its own access instead of leaving the
		// record for a later release or link close.
		expect(removals).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(served.worker.listActiveSessions()).toEqual([]);
	});

	it("installs no event subscription when the link closes while the Worker is still being created", async () => {
		// A close during startup drains a registration that owns nothing yet. The
		// subscription is installed after `openWorker` resolves, so installing it
		// then would outlive the drain and buffer events for a registration that is
		// already gone (ADR 18).
		const [daemonEnd, workerEnd] = createLinkPair();
		const peer = new LinkPeer(daemonEnd);
		peer.onRequest(async (frame) => {
			if (frame.verb === "register") return { projects: [] };
			return {};
		});
		const gate = deferred<void>();
		let subscriptions = 0;
		const stub = {
			onEvent: () => {
				subscriptions += 1;
				return () => {
					subscriptions -= 1;
				};
			},
		} as unknown as Worker;

		const serving = serveWorker(workerEnd, {
			openWorker: async () => {
				await gate.promise;
				return stub;
			},
		});
		// The link drops before the Worker exists, so `releaseAll` sees an empty
		// registration.
		await settle();
		workerEnd.close();
		await settle();
		gate.resolve();

		await expect(serving).rejects.toThrow(/closed/);
		expect(subscriptions).toBe(0);
		peer.dispose();
	});
});

describe("ownership closure at Worker shutdown", () => {
	it("drains sibling runtimes on poison without retrying the failed Manager or releasing storage", async () => {
		const { projectDir, agentDir, sessionDir } = tempProject("poison-siblings");
		for (const id of ["first", "second"]) {
			writeFileSync(join(sessionDir, `${id}.jsonl`), `${JSON.stringify({ type: "session", id })}\n`);
		}
		const siblingStopped = deferred<void>();
		let failures = 0;
		const worker = await Worker.create({
			agentDir,
			allow: [projectDir],
			managerFactory: async (options) => {
				const file = options!.sessionPath!;
				const first = file.endsWith("first.jsonl");
				return stubManager({
					sessionPath: file,
					sessionId: first ? "first" : "second",
					onDispose: () => {
						if (first) {
							failures++;
							throw new Error("dispose failed");
						}
						siblingStopped.resolve();
					},
				});
			},
		});
		cleanups.push(() => worker.dispose().catch(() => {}));
		const first = await worker.openSession("proj", "first");
		const second = worker.observeSession("proj", "second", null, () => {});
		await second.ready;
		await expect(worker.closeSession("proj", "first")).rejects.toThrow("dispose failed");
		await siblingStopped.promise;
		await expect(worker.dispose()).rejects.toThrow("dispose failed");
		expect(worker.listActiveSessions()).toEqual([]);
		expect(failures).toBe(1);
		await expect(worker.openSession("proj", "second")).rejects.toThrow(/disposed/);
		await expect(Worker.create({ agentDir, allow: [projectDir] })).rejects.toThrow(/already served by a live/);
		first.release();
		second.release();
	});

	it("keeps an archived address unaddressable against a concurrent open", async () => {
		// Archive ends an address. Worker-scope storage exclusion covers the process
		// boundary but not the address itself, so a dormant Session could be opened
		// into a live Manager while the file it owns was renamed away — and that
		// Manager's next flush would recreate the stem the archive just removed.
		const { projectDir, agentDir, sessionDir } = tempProject("archive-open");
		writeFileSync(join(sessionDir, "target.jsonl"), `${JSON.stringify({ type: "session", id: "sess-target" })}\n`);
		let constructions = 0;
		const worker = await Worker.create({
			agentDir,
			allow: [projectDir],
			managerFactory: async () => {
				constructions += 1;
				return stubManager({ sessionPath: join(sessionDir, "target.jsonl"), sessionId: "sess-target" });
			},
		});
		cleanups.push(() => worker.dispose().catch(() => {}));

		const archiving = worker.archiveSession("proj", "target");
		// The reservation exists before the move, so the open waits and then finds no
		// Session instead of constructing a Manager over the archived file.
		await expect(worker.openSession("proj", "target")).rejects.toThrow(/No such session/);
		await archiving;

		expect(existsSync(join(sessionDir, ".archive", "target.jsonl"))).toBe(true);
		expect(existsSync(join(sessionDir, "target.jsonl"))).toBe(false);
		expect(constructions).toBe(0);
		expect(worker.listActiveSessions()).toEqual([]);
	});

	it("drains a link's observation wrappers when the peer closes", async () => {
		// A link that closes on its own must not wait for a caller to dispose it:
		// the link-local scope is what owns those wrappers, so it drains on close.
		const [daemonEnd, workerEnd] = createLinkPair();
		const peer = new LinkPeer(daemonEnd);
		peer.onRequest(async (frame) =>
			frame.verb === "observeSession"
				? { ok: true, session: { projectId: "proj", stem: "target", sessionId: "sess-target" } }
				: {},
		);
		const link = new RemoteWorkerLink(peer);
		const lease = link.observeSession(
			{ target: { projectId: "proj", stem: "target", authorization: "inc:1" }, observation: "obs-1", cursor: null },
			() => {},
		);
		// Let the request leave and stay pending: no peer answers it here.
		await settle();

		// The socket drops. The observation record goes with it, so the link refuses
		// a new wrapper before any `dispose()` call arrives.
		daemonEnd.close();
		expect(() =>
			link.observeSession(
				{
					target: { projectId: "proj", stem: "target", authorization: "inc:1" },
					observation: "obs-2",
					cursor: null,
				},
				() => {},
			),
		).toThrow(/draining|disposed/);
		// Disposal joins the drain that the close already started, and the abandoned
		// acquisition settles instead of staying pending.
		await expect(lease.ready).rejects.toThrow(/Worker link closed/);
		await link.dispose();
		workerEnd.close();
	});

	it("drains an admitted command before releasing storage exclusion", async () => {
		// A command holds its Activation through asynchronous preflight, which the
		// Manager's disposal does not necessarily await. Without admission it can
		// resume after shutdown and write beside a successor Worker.
		const { projectDir, agentDir, sessionDir } = tempProject("shutdown-command");
		writeFileSync(join(sessionDir, "target.jsonl"), `${JSON.stringify({ type: "session", id: "sess-target" })}\n`);
		const gate = deferred<void>();
		const worker = await Worker.create({
			agentDir,
			allow: [projectDir],
			managerFactory: async () =>
				stubManager({ sessionPath: join(sessionDir, "target.jsonl"), sessionId: "sess-target" }),
		});
		cleanups.push(() => worker.dispose().catch(() => {}));

		const command = worker.withSession("proj", "target", async () => {
			await gate.promise;
			return "command effect";
		});
		await settle();

		const disposing = worker.dispose();
		await settle();

		// The command is still admitted, so exclusion must stay held.
		await expect(Worker.create({ agentDir, allow: [projectDir] })).rejects.toThrow(/already served by a live/);

		gate.resolve();
		// A drained invocation reports cancellation rather than claiming success.
		await expect(command).rejects.toThrow(/released during acquisition/);
		await disposing;

		const successor = await Worker.create({ agentDir, allow: [projectDir] });
		cleanups.push(() => successor.dispose());
	});

	it("sends the release for a remote acquisition that timed out", async () => {
		const verbs: string[] = [];
		const peer = {
			onPush: () => {},
			onClose: () => {},
			request: async (body: { verb?: string }) => {
				verbs.push(String(body.verb));
				if (body.verb === "observeSession") throw new Error("Worker link request timed out");
				return { ok: true };
			},
			dispose: () => {},
		} as unknown as LinkPeer;
		const link = new RemoteWorkerLink(peer);

		// The reply never arrived, so the Worker may still be acquiring. The failed
		// slot must request its own cancellation instead of leaving that work to a
		// later release or link close.
		const lease = link.observeSession(
			{ target: { projectId: "proj", stem: "target", authorization: "inc:1" }, observation: "obs-1", cursor: null },
			() => {},
		);
		await expect(lease.ready).rejects.toThrow(/timed out/);
		lease.release();
		await link.dispose();

		expect(verbs).toEqual(["observeSession", "releaseObservation"]);
	});
	it("retains storage exclusion until a pending Manager factory has cleaned up", async () => {
		const { projectDir, agentDir, sessionDir } = tempProject("shutdown-factory");
		const createGate = deferred<void>();
		let disposals = 0;
		const worker = await Worker.create({
			agentDir,
			allow: [projectDir],
			managerFactory: async (opts) => {
				await createGate.promise;
				return stubManager({
					sessionPath: opts?.sessionPath ?? join(sessionDir, "fresh.jsonl"),
					sessionId: "sess-fresh",
					onDispose: () => {
						disposals += 1;
					},
				});
			},
		});
		cleanups.push(() => worker.dispose().catch(() => {}));

		// A creation waits inside its factory; it is already reserved, so shutdown
		// sees it.
		const creating = worker.createSession("proj", "hello");
		await settle();
		const disposing = worker.dispose();
		await settle();

		// Execution may still be alive: a successor must not acquire the directory.
		await expect(Worker.create({ agentDir, allow: [projectDir] })).rejects.toThrow(/already served by a live/);

		createGate.resolve();
		await expect(creating).rejects.toThrow(/disposed/);
		await disposing;
		expect(disposals).toBe(1);

		// Cleanup finished, so exclusion is released for a successor.
		const successor = await Worker.create({ agentDir, allow: [projectDir] });
		cleanups.push(() => successor.dispose());
	});

	it("keeps the lock when cleanup during shutdown fails", async () => {
		const { projectDir, agentDir, sessionDir } = tempProject("shutdown-failure");
		const worker = await Worker.create({
			agentDir,
			allow: [projectDir],
			managerFactory: async (opts) =>
				stubManager({
					sessionPath: opts?.sessionPath ?? join(sessionDir, "fresh.jsonl"),
					sessionId: "sess-fresh",
					onDispose: () => {
						throw new Error("dispose failed");
					},
				}),
		});
		cleanups.push(() => worker.dispose().catch(() => {}));

		await worker.createSession("proj", "hello");
		await expect(worker.dispose()).rejects.toThrow(/dispose failed/);
		await expect(Worker.create({ agentDir, allow: [projectDir] })).rejects.toThrow(/already served by a live/);
	});

	it("releases a pre-existing lock reference held by another process", async () => {
		// Sanity check for the tests above: a released lock is acquirable, so the
		// successor assertions are not passing because the lock path is broken.
		const { projectDir, agentDir, sessionDir } = tempProject("lock-release");
		const held = await acquireStorageLock(sessionDir);
		await held.release();
		const worker = await Worker.create({ agentDir, allow: [projectDir] });
		cleanups.push(() => worker.dispose());
	});
});
