// Remote Worker integration (ADR 18 step 3): a real Daemon, a real Worker
// registered over a WebSocket, and a browser client that never touches the
// Worker's filesystem directly.
//
// The point of the exercise is ownership: the Daemon serves the Project, but
// every file, Session, and Document frame comes from the Worker that registered
// it. Disconnecting that Worker takes its Projects out of the directory and ends
// its observations, while the Daemon keeps serving other Workers.

import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getDefaultSessionDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createManager, Daemon } from "../../src/host/index.ts";
import { webSocketLink } from "../../src/host/transport.ts";
import type { Worker } from "../../src/host/worker.ts";
import { createWorkerFor, serveWorker, WORKER_ENDPOINT } from "../../src/host/worker-protocol.ts";
import { collectFrames, waitForFrame, waitForOpen } from "./conn-helpers.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

describe("remote Worker", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length) await cleanups.pop()?.();
	});

	function tempDir(label: string): string {
		const dir = join(tmpdir(), `pi-bridge-remote-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(dir, { recursive: true });
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		return dir;
	}

	async function startDaemon(allow: string[]): Promise<{ daemon: Daemon; port: number; agentDir: string }> {
		const agentDir = tempDir("daemon-agent");
		const daemon = new Daemon();
		cleanups.push(() => daemon.dispose());
		await daemon.start({ agentDir, allow });
		const addr = daemon.address;
		if (!addr) throw new Error("daemon not listening");
		return { daemon, port: addr.port, agentDir };
	}

	/** Register one Worker process over the real Worker endpoint. */
	async function serveRemote(
		port: number,
		allow: string[],
		modelRuntime: ModelRuntime,
		agentDirOverride?: string,
	): Promise<{ worker: Awaited<ReturnType<typeof serveWorker>>; ws: WebSocket; agentDir: string }> {
		const agentDir = agentDirOverride ?? tempDir("worker-agent");
		const ws = new WebSocket(`ws://127.0.0.1:${port}${WORKER_ENDPOINT}`);
		await waitForOpen(ws);
		cleanups.push(() => ws.close());
		const worker = await serveWorker(webSocketLink(ws), {
			openWorker: createWorkerFor({ agentDir, allow, modelRuntime }),
		});
		cleanups.push(() => worker.worker.dispose());
		return { worker, ws, agentDir };
	}

	function fauxRuntime(): Promise<ModelRuntime> {
		return ModelRuntime.create({ authPath: join(tempDir("auth"), "auth.json") });
	}

	/** A client socket that collects frames from the moment it connects. */
	async function openClient(port: number): Promise<{ ws: WebSocket; frames: unknown[] }> {
		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(ws);
		await waitForOpen(ws);
		cleanups.push(() => ws.close());
		return { ws, frames };
	}

	function call(
		ws: WebSocket,
		frames: unknown[],
		id: string,
		body: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		ws.send(JSON.stringify({ id, ...body }));
		return waitForFrame(frames, (f) => (f as Record<string, unknown>).id === id) as Promise<Record<string, unknown>>;
	}

	it("serves a Worker's Projects, files, and Sessions without touching its filesystem", async () => {
		const projectDir = tempDir("project");
		writeFileSync(join(projectDir, "notes.md"), "# remote\n");
		const modelRuntime = await fauxRuntime();
		const { port } = await startDaemon([]);
		const { worker, agentDir: workerAgentDir } = await serveRemote(port, [projectDir], modelRuntime);

		const projectId = basename(projectDir);
		expect(worker.acceptedNames).toEqual([projectId]);

		const { ws, frames } = await openClient(port);
		const directory = (await waitForFrame(
			frames,
			(f) => (f as Record<string, unknown>).kind === "workers_changed",
		)) as { workers: Array<{ projects: string[] }> };
		expect(directory.workers.flatMap((w) => w.projects)).toContain(projectId);

		// Files are read by the Worker, not by the Daemon's process cwd.
		const read = await call(ws, frames, "r1", {
			verb: "readFile",
			projectId,
			path: join(projectDir, "notes.md"),
		});
		expect(read.ok).toBe(true);
		expect(read.content).toBe("# remote\n");

		const files = await call(ws, frames, "f1", { verb: "listFiles", projectId, prefix: "no" });
		expect(files.ok).toBe(true);
		expect((files.entries as Array<{ path: string }>).map((e) => e.path)).toEqual(["notes.md"]);

		// A Session file that exists only on the Worker side is discoverable.
		const sessionDir = getDefaultSessionDir(projectDir, workerAgentDir);
		const stem = "remote-session";
		mkdirSync(sessionDir, { recursive: true });
		copyFileSync(FIXTURE_URL.pathname, join(sessionDir, `${stem}.jsonl`));

		const listed = await call(ws, frames, "l1", { verb: "listSessions", projectId });
		expect(listed.ok).toBe(true);
		expect((listed.sessions as Array<{ stem: string }>).map((s) => s.stem)).toContain(stem);

		// Opening it starts a real Document observation over the link. Initial sync
		// must precede the acquisition reply, so a client never treats its cached
		// candidate as authoritative before the server's frame arrives.
		const opened = await call(ws, frames, "o1", { verb: "openSession", projectId, stem, observation: "obs-remote" });
		expect(opened.ok).toBe(true);
		const initial = (await waitForFrame(frames, (f) => {
			const frame = f as Record<string, unknown>;
			return frame.observation === "obs-remote" && (frame.kind === "replace" || frame.kind === "patch");
		})) as Record<string, unknown>;
		expect(initial.kind === "replace" || initial.kind === "patch").toBe(true);
		const record = (frame: unknown): Record<string, unknown> => frame as Record<string, unknown>;
		const initialIndex = frames.findIndex((f) => record(f).observation === "obs-remote");
		const replyIndex = frames.findIndex((f) => record(f).id === "o1");
		expect(initialIndex).toBeGreaterThanOrEqual(0);
		expect(replyIndex).toBeGreaterThan(initialIndex);

		// Lazy demand is answered by the Worker that owns the Document.
		const pulled = await call(ws, frames, "p1", {
			verb: "pull",
			observation: "obs-remote",
			requests: [{ entryId: "definitely-missing", fieldPath: "/text" }],
		});
		expect(pulled.ok).toBe(true);
		expect(pulled.values).toEqual([]);

		const released = await call(ws, frames, "x1", { verb: "release", observation: "obs-remote" });
		expect(released.ok).toBe(true);
	});

	it("takes a disconnected Worker's Projects out of the directory", async () => {
		const projectDir = tempDir("gone");
		const modelRuntime = await fauxRuntime();
		const { port } = await startDaemon([]);
		const { ws: workerWs } = await serveRemote(port, [projectDir], modelRuntime);
		const projectId = basename(projectDir);

		const { ws, frames } = await openClient(port);
		await waitForFrame(frames, (f) => {
			const dir = f as { kind?: string; workers?: Array<{ projects: string[] }> };
			return dir.kind === "workers_changed" && (dir.workers ?? []).some((w) => w.projects.includes(projectId));
		});

		workerWs.close();

		await waitForFrame(frames, (f) => {
			const dir = f as { kind?: string; workers?: Array<{ projects: string[] }> };
			return (
				dir.kind === "workers_changed" && !(dir.workers ?? []).some((worker) => worker.projects.includes(projectId))
			);
		});

		// The Project is unusable, not silently routed somewhere else.
		const read = await call(ws, frames, "r2", {
			verb: "readFile",
			projectId,
			path: join(projectDir, "notes.md"),
		});
		expect(read.ok).toBe(false);
		expect(String(read.error)).toMatch(/Unknown project|unavailable/);
	});

	it("keeps its runtimes alive across a lost registration", async () => {
		// A link is transport, not execution lifetime: re-registering must reuse
		// the Worker instance, or every daemon restart would abort running turns.
		const projectDir = tempDir("survivor");
		const modelRuntime = await fauxRuntime();
		const { port } = await startDaemon([]);
		const projectId = basename(projectDir);
		const workerAgentDir = tempDir("worker-agent");
		const sessionDir = getDefaultSessionDir(projectDir, workerAgentDir);
		mkdirSync(sessionDir, { recursive: true });
		const stem = "surviving";
		copyFileSync(FIXTURE_URL.pathname, join(sessionDir, `${stem}.jsonl`));

		let factoryCalls = 0;
		let disposals = 0;
		const openWorker = createWorkerFor({
			agentDir: workerAgentDir,
			allow: [projectDir],
			modelRuntime,
			managerFactory: async (opts) => {
				factoryCalls += 1;
				const manager = await createManager(opts);
				const dispose = manager.dispose.bind(manager);
				manager.dispose = async () => {
					disposals += 1;
					await dispose();
				};
				return manager;
			},
		});

		const firstWs = new WebSocket(`ws://127.0.0.1:${port}${WORKER_ENDPOINT}`);
		await waitForOpen(firstWs);
		cleanups.push(() => firstWs.close());
		const first = await serveWorker(webSocketLink(firstWs), { openWorker });
		cleanups.push(() => first.worker.dispose());

		const { ws, frames } = await openClient(port);
		const opened = await call(ws, frames, "o1", { verb: "openSession", projectId, stem, observation: "obs-1" });
		expect(opened.ok).toBe(true);
		expect(factoryCalls).toBe(1);

		// The link drops. The Worker keeps its Activation: no disposal, and the
		// session file is untouched.
		firstWs.close();
		await vi.waitFor(() => expect(disposals).toBe(0));

		// Re-registration asks for the names it published and reuses the runtime.
		const secondWs = new WebSocket(`ws://127.0.0.1:${port}${WORKER_ENDPOINT}`);
		await waitForOpen(secondWs);
		cleanups.push(() => secondWs.close());
		const second = await serveWorker(webSocketLink(secondWs), {
			openWorker: (claim) => first.worker.reclaim(claim),
			preferredNames: first.acceptedNames,
		});
		expect(second.acceptedNames).toEqual([projectId]);

		const reopened = await call(ws, frames, "o2", {
			verb: "openSession",
			projectId,
			stem,
			observation: "obs-2",
		});
		expect(reopened.ok).toBe(true);
		// The same Manager answered: no second runtime, no disposal.
		expect(factoryCalls).toBe(1);
		expect(disposals).toBe(0);
	});

	it("publishes a Project only after its Worker can answer", async () => {
		// Name claiming happens while a Worker is still initializing. If the
		// directory named the Project then, a client refreshing on the change would
		// get a reply that omits it, and the Project would stay invisible until an
		// unrelated change.
		const projectDir = tempDir("readiness");
		const projectId = basename(projectDir);
		const { port } = await startDaemon([]);
		const { ws, frames } = await openClient(port);
		await waitForFrame(frames, (f) => (f as Record<string, unknown>).kind === "workers_changed");

		let releaseWorker!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseWorker = resolve;
		});
		const workerWs = new WebSocket(`ws://127.0.0.1:${port}${WORKER_ENDPOINT}`);
		await waitForOpen(workerWs);
		cleanups.push(() => workerWs.close());
		const serving = serveWorker(webSocketLink(workerWs), {
			openWorker: async (claim) => {
				await claim([{ cwd: projectDir, suggestedName: projectId, explicit: false }]);
				await gate;
				return {
					onEvent: () => () => {},
					listActiveSessions: () => [],
					info: async () => ({
						projects: [{ id: projectId, cwd: projectDir, defaultModel: null, defaultThinkingLevel: null }],
						models: [],
						pinnedModels: [],
						visibleModels: [],
						thinkingLevels: ["off"],
					}),
				} as unknown as Worker;
			},
		});

		// The name is claimed but the Worker cannot answer yet: the directory does
		// not name it, and neither does a metadata read.
		const before = await call(ws, frames, "i1", { verb: "getDaemonInfo" });
		expect((before.projects as Array<{ id: string }>).map((p) => p.id)).not.toContain(projectId);

		releaseWorker();
		await serving;

		// Readiness publishes it, and the refresh that change triggers sees it.
		await waitForFrame(frames, (f) => {
			const dir = f as { kind?: string; workers?: Array<{ projects: string[] }> };
			return dir.kind === "workers_changed" && (dir.workers ?? []).some((w) => w.projects.includes(projectId));
		});
		const after = await call(ws, frames, "i2", { verb: "getDaemonInfo" });
		expect((after.projects as Array<{ id: string }>).map((p) => p.id)).toContain(projectId);
	});

	it("does not name an unready Worker in a new client's directory snapshot", async () => {
		// A registration claims its names before the Worker can answer, so a
		// browser connecting in that window must not receive a directory naming
		// Projects whose every operation is refused. Later changes already filter
		// on readiness; the connect-time snapshot must use the same rule.
		const projectDir = tempDir("snapshot");
		const projectId = basename(projectDir);
		const { port, daemon } = await startDaemon([]);

		let releaseWorker!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseWorker = resolve;
		});
		const workerWs = new WebSocket(`ws://127.0.0.1:${port}${WORKER_ENDPOINT}`);
		await waitForOpen(workerWs);
		cleanups.push(() => workerWs.close());
		const serving = serveWorker(webSocketLink(workerWs), {
			openWorker: async (claim) => {
				await claim([{ cwd: projectDir, suggestedName: projectId, explicit: false }]);
				await gate;
				return {
					onEvent: () => () => {},
					listActiveSessions: () => [],
					info: async () => ({
						projects: [{ id: projectId, cwd: projectDir, defaultModel: null, defaultThinkingLevel: null }],
						models: [],
						pinnedModels: [],
						visibleModels: [],
						thinkingLevels: ["off"],
					}),
				} as unknown as Worker;
			},
		});

		// The names are claimed; initialization is still in flight.
		await vi.waitFor(() => expect(daemon.directory.ownerOf(projectId)).not.toBeNull());
		const { frames } = await openClient(port);
		const snapshot = (await waitForFrame(
			frames,
			(f) => (f as Record<string, unknown>).kind === "workers_changed",
		)) as { workers: Array<{ projects: string[] }> };
		expect(snapshot.workers.flatMap((worker) => worker.projects)).not.toContain(projectId);

		// Readiness publishes it, and the same socket sees the ordered change.
		releaseWorker();
		await serving;
		await waitForFrame(frames, (f) => {
			const change = f as { kind?: string; workers?: Array<{ projects: string[] }> };
			return change.kind === "workers_changed" && (change.workers ?? []).some((w) => w.projects.includes(projectId));
		});
	});

	it("drops the served-state subscription when its registration closes", async () => {
		// A Worker instance outlives its link, so an unsubscribed listener would
		// accumulate one closed peer per reconnection and keep delivering to it.
		const projectDir = tempDir("listener");
		const projectId = basename(projectDir);
		const { port } = await startDaemon([]);
		const listeners = new Set<unknown>();
		const workerWs = new WebSocket(`ws://127.0.0.1:${port}${WORKER_ENDPOINT}`);
		await waitForOpen(workerWs);
		const serving = await serveWorker(webSocketLink(workerWs), {
			openWorker: async (claim) => {
				await claim([{ cwd: projectDir, suggestedName: projectId, explicit: false }]);
				return {
					onEvent: (listener: unknown) => {
						listeners.add(listener);
						return () => listeners.delete(listener);
					},
					listActiveSessions: () => [],
				} as unknown as Worker;
			},
		});
		expect(listeners.size).toBe(1);

		serving.peer.dispose(new Error("link lost"));
		await serving.closed;
		expect(listeners.size).toBe(0);
	});

	it("lists every registered Project on a Project-scoped read", async () => {
		// The web client re-reads `getDaemonInfo` scoped to the Project on screen
		// whenever the directory changes, so a Worker that registers while another
		// Project is open is only ever seen through a scoped read. The directory
		// owns the Project list; a Worker's report only enriches it, or a Project
		// whose Worker was never queried would vanish from navigation.
		const { port } = await startDaemon([]);

		const register = async (name: string): Promise<void> => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}${WORKER_ENDPOINT}`);
			await waitForOpen(ws);
			cleanups.push(() => ws.close());
			await serveWorker(webSocketLink(ws), {
				openWorker: async (claim) => {
					await claim([{ cwd: `/${name}`, suggestedName: name, explicit: true }]);
					return {
						onEvent: () => () => {},
						listActiveSessions: () => [],
						info: async () => {
							// `foo` reports; `bar` never answers, the degraded case that must
							// still keep its Project addressable.
							if (name === "bar") throw new Error("no report");
							return {
								projects: [{ id: name, cwd: `/${name}`, defaultModel: null, defaultThinkingLevel: null }],
								models: [],
								pinnedModels: [],
								visibleModels: [],
								thinkingLevels: ["off"],
							};
						},
					} as unknown as Worker;
				},
			});
		};

		await register("foo");
		await register("bar");

		const { ws, frames } = await openClient(port);
		const scoped = await call(ws, frames, "s1", { verb: "getDaemonInfo", projectId: "foo" });
		expect((scoped.projects as Array<{ id: string; cwd: string }>).map((p) => p.id).sort()).toEqual(["bar", "foo"]);
		// The enriched row keeps the addressed Worker's real cwd.
		expect((scoped.projects as Array<{ id: string; cwd: string }>).find((p) => p.id === "foo")?.cwd).toBe("/foo");
	});

	it("derives a distinct name when another Worker already owns it", async () => {
		const localDir = tempDir("local");
		const remoteParent = tempDir("remote-parent");
		const remoteDir = join(remoteParent, basename(localDir));
		mkdirSync(remoteDir, { recursive: true });
		const modelRuntime = await fauxRuntime();
		const { port } = await startDaemon([localDir]);

		const { worker } = await serveRemote(port, [remoteDir], modelRuntime);
		expect(worker.acceptedNames).toEqual([`${basename(localDir)}-2`]);
	});

	it("refuses a second Worker over the same Session storage", async () => {
		// A suffixed Project name is still a distinct public address, but it must
		// not create a second canonical Manager for the same Session files. The
		// refusing boundary is the Worker's storage lock, not the Daemon's name
		// claim: a registration ends with its link while execution continues.
		const localDir = tempDir("shared-storage");
		const modelRuntime = await fauxRuntime();
		const { port, agentDir } = await startDaemon([localDir]);

		await expect(serveRemote(port, [localDir], modelRuntime, agentDir)).rejects.toThrow(/already served by a live/);
	});

	it("retains storage exclusion after its Worker link drops", async () => {
		// A registration ends with its link, but execution does not. The Worker
		// process keeps the storage lock, so a replacement process over the same
		// directory is still refused while the first one is alive.
		const projectDir = tempDir("retained-storage");
		const modelRuntime = await fauxRuntime();
		const { port } = await startDaemon([]);
		const first = await serveRemote(port, [projectDir], modelRuntime);

		first.ws.close();
		await first.worker.closed;

		await expect(serveRemote(port, [projectDir], modelRuntime, first.agentDir)).rejects.toThrow(
			/already served by a live/,
		);
	});

	it("refuses an explicit name that another Worker owns", async () => {
		const localDir = tempDir("taken");
		const remoteDir = tempDir("other");
		const modelRuntime = await fauxRuntime();
		const { port } = await startDaemon([`shared=${localDir}`]);

		await expect(serveRemote(port, [`shared=${remoteDir}`], modelRuntime)).rejects.toThrow(/already claimed/);

		// The refused Worker published nothing and left no routing slot behind:
		// daemon info still answers for the Workers that do own Projects.
		const { ws, frames } = await openClient(port);
		ws.send(JSON.stringify({ id: "info", verb: "getDaemonInfo" }));
		const info = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === "info")) as Record<
			string,
			unknown
		>;
		expect(info.ok).toBe(true);
		const projects = (info.projects ?? []) as Array<{ id: string }>;
		expect(projects.map((p) => p.id)).toEqual(["shared"]);
	});
});
