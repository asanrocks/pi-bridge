// Worker registration over the UNIX socket (ADR 18): the discovery path a
// local Worker actually uses.
//
// A standalone daemon (`localWorker: false`) serves no Project of its own. A
// Worker finds it on the socket, claims its names, and from then on the daemon
// serves that Worker's Projects, files, and Sessions. Stopping the Worker takes
// them out of the directory again.

import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getDefaultSessionDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
	connectWorkerSocket,
	openWorkerLink,
	probeWorkerSocket,
	workerSocketUrl,
} from "../../src/host/daemon-socket.ts";
import { Daemon } from "../../src/host/index.ts";
import { createManager } from "../../src/host/manager.ts";
import { webSocketLink } from "../../src/host/transport.ts";
import { createWorkerFor, serveWorker } from "../../src/host/worker-protocol.ts";
import { collectFrames, waitFor, waitForFrame, waitForOpen } from "./conn-helpers.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

describe("worker socket", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length) await cleanups.pop()?.();
	});

	function tempDir(label: string): string {
		const dir = mkdtempSync(join(tmpdir(), `pi-bridge-sock-${label}-`));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		return dir;
	}

	it("registers a Worker on the discovery socket and serves its Project", async () => {
		const root = tempDir("root");
		const projectDir = join(root, "project");
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(join(projectDir, "readme.md"), "# from the worker\n");
		const socketPath = join(root, "bridge.sock");

		const daemon = new Daemon();
		cleanups.push(() => daemon.dispose());
		await daemon.start({
			agentDir: join(root, "daemon-agent"),
			allow: [],
			localWorker: false,
			workerSocketPath: socketPath,
			port: 0,
		});
		const port = daemon.address?.port;
		if (!port) throw new Error("daemon not listening");

		// The socket is the address a local Worker knows without configuration.
		expect(workerSocketUrl(socketPath)).toContain("/__worker");
		expect(await probeWorkerSocket(socketPath)).toEqual({ kind: "live" });

		const workerAgent = join(root, "worker-agent");
		mkdirSync(workerAgent, { recursive: true });
		const modelRuntime = await ModelRuntime.create({ authPath: join(workerAgent, "auth.json") });
		// The Worker path keeps the handshake connection instead of probing and
		// reconnecting.
		const link = await openWorkerLink(socketPath);
		cleanups.push(() => link.close());
		const served = await serveWorker(link, {
			openWorker: createWorkerFor({ agentDir: workerAgent, allow: [projectDir], modelRuntime }),
		});
		cleanups.push(() => served.worker.dispose());

		const projectId = basename(projectDir);
		expect(served.acceptedNames).toEqual([projectId]);
		// A standalone daemon never runs the Worker's Project itself.
		expect(daemon.directory.snapshot().workers.map((worker) => worker.workerId)).not.toContain("local");

		// A browser reaches that Project through the daemon.
		const client = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(client);
		await waitForOpen(client);
		cleanups.push(() => client.close());
		const directory = (await waitForFrame(
			frames,
			(f) => (f as Record<string, unknown>).kind === "workers_changed",
		)) as { workers: Array<{ projects: string[] }> };
		expect(directory.workers.flatMap((worker) => worker.projects)).toContain(projectId);

		client.send(JSON.stringify({ id: "r1", verb: "readFile", projectId, path: join(projectDir, "readme.md") }));
		const read = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === "r1")) as Record<
			string,
			unknown
		>;
		expect(read.ok).toBe(true);
		expect(read.content).toBe("# from the worker\n");

		// Stopping the Worker removes its Projects from the directory; the daemon
		// keeps serving.
		link.close();
		await waitForFrame(frames, (f) => {
			const frame = f as { kind?: string; workers?: Array<{ projects: string[] }> };
			return (
				frame.kind === "workers_changed" &&
				!(frame.workers ?? []).some((worker) => worker.projects.includes(projectId))
			);
		});
	});

	it("releases a Worker's accesses when its link closes", async () => {
		const root = tempDir("release");
		const projectDir = join(root, "project");
		mkdirSync(projectDir, { recursive: true });
		const socketPath = join(root, "bridge.sock");
		const workerAgent = join(root, "worker-agent");
		mkdirSync(workerAgent, { recursive: true });
		// One durable Session for the browser to observe.
		const sessionDir = getDefaultSessionDir(projectDir, workerAgent);
		mkdirSync(sessionDir, { recursive: true });
		copyFileSync(FIXTURE_URL.pathname, join(sessionDir, "s.jsonl"));

		const daemon = new Daemon();
		cleanups.push(() => daemon.dispose());
		await daemon.start({
			agentDir: join(root, "daemon-agent"),
			allow: [],
			localWorker: false,
			workerSocketPath: socketPath,
			port: 0,
		});
		const port = daemon.address?.port;
		if (!port) throw new Error("daemon not listening");

		const modelRuntime = await ModelRuntime.create({ authPath: join(workerAgent, "auth.json") });
		let disposals = 0;
		const ws = await connectWorkerSocket(socketPath);
		cleanups.push(() => ws.close());
		const served = await serveWorker(webSocketLink(ws), {
			openWorker: createWorkerFor({
				agentDir: workerAgent,
				allow: [projectDir],
				modelRuntime,
				// Collect almost immediately once nothing holds the activation.
				idleGcMs: 10,
				unflushedIdleGcMs: 10,
				managerFactory: async (opts) => {
					const manager = await createManager(opts);
					const dispose = manager.dispose.bind(manager);
					manager.dispose = async () => {
						disposals += 1;
						await dispose();
					};
					return manager;
				},
			}),
		});
		cleanups.push(() => served.worker.dispose());
		const projectId = basename(projectDir);

		const client = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(client);
		await waitForOpen(client);
		cleanups.push(() => client.close());
		client.send(JSON.stringify({ id: "o1", verb: "openSession", projectId, stem: "s", observation: "obs-gc" }));
		await waitForFrame(frames, (f) => {
			const frame = f as Record<string, unknown>;
			return frame.observation === "obs-gc" && (frame.kind === "replace" || frame.kind === "patch");
		});

		// The link owns the access; once it is gone, nothing may retain the
		// activation, so the idle policy disposes it.
		ws.close();
		await served.closed;
		await waitFor(() => disposals === 1, 5000, "worker-side activation disposal");
	});

	it("refuses a Project name that collides with a reserved web-asset root", async () => {
		const root = tempDir("reserved");
		const projectDir = join(root, "real-project");
		mkdirSync(projectDir, { recursive: true });
		const socketPath = join(root, "bridge.sock");
		const workerAgent = join(root, "worker-agent");
		mkdirSync(workerAgent, { recursive: true });

		const daemon = new Daemon();
		cleanups.push(() => daemon.dispose());
		await daemon.start({
			agentDir: join(root, "daemon-agent"),
			allow: [],
			localWorker: false,
			workerSocketPath: socketPath,
			port: 0,
		});

		const modelRuntime = await ModelRuntime.create({ authPath: join(workerAgent, "auth.json") });

		// The Daemon owns the asset surface, so it must refuse a registration
		// whose name would hide a Project route behind it — the same collision
		// the local Worker rejects at startup through `reservedProjectIds`. A
		// reserved name is not a collision to suffix: `assets` says the same thing
		// in every Worker, so the whole registration is refused.
		const explicit = await connectWorkerSocket(socketPath);
		cleanups.push(() => explicit.close());
		await expect(
			serveWorker(webSocketLink(explicit), {
				openWorker: createWorkerFor({
					agentDir: workerAgent,
					allow: [`assets=${projectDir}`],
					modelRuntime,
				}),
			}),
		).rejects.toThrow(/assets/);
		expect(daemon.directory.ownerOf("assets")).toBeNull();

		// A derived name — the directory's own basename — is the same collision.
		const assetsDir = join(root, "assets");
		mkdirSync(assetsDir, { recursive: true });
		const derived = await connectWorkerSocket(socketPath);
		cleanups.push(() => derived.close());
		await expect(
			serveWorker(webSocketLink(derived), {
				openWorker: createWorkerFor({ agentDir: workerAgent, allow: [assetsDir], modelRuntime }),
			}),
		).rejects.toThrow(/assets/);
		expect(daemon.directory.ownerOf("assets")).toBeNull();

		// Registration is atomic: one reserved name takes the whole set down, so a
		// refused Worker never publishes its other Projects either.
		const siblingDir = join(root, "sibling");
		mkdirSync(siblingDir, { recursive: true });
		const atomic = await connectWorkerSocket(socketPath);
		cleanups.push(() => atomic.close());
		await expect(
			serveWorker(webSocketLink(atomic), {
				openWorker: createWorkerFor({
					agentDir: workerAgent,
					allow: [siblingDir, `assets=${projectDir}`],
					modelRuntime,
				}),
			}),
		).rejects.toThrow(/assets/);
		expect(daemon.directory.ownerOf("sibling")).toBeNull();
	});
});
