// Targeted operations (ADR 18): a command's own target selects the serving
// Worker. These run against hand-built links so the assertion is about routing,
// not about git or a filesystem — the execution behaviour is covered elsewhere.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { OperationTarget, SessionRef } from "../../src/core/index.ts";
import { Daemon } from "../../src/host/index.ts";
import type {
	ObservationLease,
	ObservationRequest,
	WorkerEvent,
	WorkerInfo,
	WorkerLink,
} from "../../src/host/worker-link.ts";
import { collectFrames, waitForFrame, waitForOpen } from "./conn-helpers.ts";

/** A link whose only interesting answers record which Worker ran them. */
function fakeLink(label: string, calls: string[]): WorkerLink {
	const ref: SessionRef = { projectId: label, sessionId: `s-${label}`, stem: "s" };
	const lease = (target: OperationTarget): ObservationLease => ({
		ready: Promise.resolve({ ...ref, projectId: target.projectId, stem: target.stem }),
		pull: async () => [],
		release: () => {},
	});
	const command = (target: OperationTarget, verb: string): void => {
		calls.push(`${label}:${verb}:${target.projectId}/${target.stem}`);
	};
	const info: WorkerInfo = {
		projects: [{ id: label, cwd: `/repos/${label}`, defaultModel: null, defaultThinkingLevel: null }],
		// One model per Worker: a Project's catalogue must come from its own
		// execution environment, not from whichever Worker registered first.
		models: [{ provider: label, id: `${label}-1`, name: `${label} 1`, reasoning: false }],
		pinnedModels: [],
		visibleModels: [],
		thinkingLevels: ["off"],
	};
	return {
		observeSession: (request: ObservationRequest) => lease(request.target),
		createSession: async () => ref,
		closeSession: async () => {},
		archiveSession: async () => {},
		prompt: async (target) => command(target, "prompt"),
		abort: async (target) => command(target, "abort"),
		discardSteer: async (target) => command(target, "discardSteer"),
		setModel: async (target) => command(target, "setModel"),
		setThinkingLevel: async (target) => command(target, "setThinkingLevel"),
		renameSession: async (target) => command(target, "renameSession"),
		setLabel: async (target) => command(target, "setLabel"),
		navigate: async (target) => command(target, "navigate"),
		recoverTurn: async (target) => {
			command(target, "recoverTurn");
			return "retry" as const;
		},
		listSessions: async () => ({ sessions: [], hasMore: false }),
		listActiveSessions: async () => [],
		info: async () => info,
		setModelPinned: async () => {},
		listFiles: async () => [],
		readFile: async () => ({ kind: "absent", state: "worktree", path: "/" }) as never,
		listDirectory: async () => ({}) as never,
		gitShow: async (target, commit) => {
			calls.push(`${label}:${commit}:${target.projectId}/${target.stem}`);
			return { output: label, truncated: false };
		},
		gitBase: async () => ({ baseline: "" }),
		gitDiff: async () => ({ files: [], untrackedOmitted: 0 }),
		onEvent: (_listener: (event: WorkerEvent) => void) => () => {},
		dispose: async () => {},
	};
}

/** Serve one link and register the Project name it advertises. */
function serve(daemon: Daemon, workerId: string, name: string, link: WorkerLink): void {
	daemon.serveWorkerLink(workerId, link);
	daemon.directory.register(workerId, [{ name, explicit: true }]);
}

describe("targeted operations", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length) await cleanups.pop()?.();
	});

	it("runs gitShow in the Worker that serves the command's target", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-bridge-target-agent-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));

		const daemon = new Daemon();
		cleanups.push(() => daemon.dispose());
		await daemon.start({ agentDir, allow: [], port: 0 });
		const port = daemon.address?.port;
		if (!port) throw new Error("daemon not listening");

		const calls: string[] = [];
		// Two Workers, in registration order: the first one is the "primary"
		// link, so a query routed there instead of the target's Worker is visible.
		for (const label of ["alpha", "beta"]) {
			daemon.serveWorkerLink(`w-${label}`, fakeLink(label, calls));
			daemon.directory.register(`w-${label}`, [{ name: label, explicit: true }]);
		}

		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(ws);
		await waitForOpen(ws);
		cleanups.push(() => ws.close());
		const commit = "a".repeat(40);
		ws.send(
			JSON.stringify({
				id: "g1",
				verb: "gitShow",
				target: {
					projectId: "beta",
					stem: "s",
					authorization: daemon.directory.ownerOf("beta")?.authorization ?? "",
				},
				commit,
			}),
		);
		const reply = (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === "g1")) as Record<
			string,
			unknown
		>;
		expect(reply.ok).toBe(true);
		expect(reply.output).toBe("beta");
		// The target's Session cwd travels with the command, so the Worker reads
		// the repository the commit actually belongs to.
		expect(calls).toEqual([`beta:${commit}:beta/s`]);
	});

	it("scopes the model catalogue to the target Project's Worker", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-bridge-target-agent-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));

		const daemon = new Daemon();
		cleanups.push(() => daemon.dispose());
		await daemon.start({ agentDir, allow: [], port: 0 });
		const port = daemon.address?.port;
		if (!port) throw new Error("daemon not listening");

		const calls: string[] = [];
		for (const label of ["alpha", "beta"]) {
			daemon.serveWorkerLink(`w-${label}`, fakeLink(label, calls));
			daemon.directory.register(`w-${label}`, [{ name: label, explicit: true }]);
		}

		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(ws);
		await waitForOpen(ws);
		cleanups.push(() => ws.close());

		const scoped = async (id: string, projectId?: string): Promise<Record<string, unknown>> => {
			ws.send(
				JSON.stringify(
					projectId === undefined ? { id, verb: "getDaemonInfo" } : { id, verb: "getDaemonInfo", projectId },
				),
			);
			return (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === id)) as Record<
				string,
				unknown
			>;
		};

		// The launcher renders no picker: its read carries the directory only.
		const launcher = await scoped("i1");
		expect(launcher.models).toEqual([]);
		expect(((launcher.projects as Array<{ id: string }>) ?? []).map((p) => p.id).sort()).toEqual(["alpha", "beta"]);

		// Composing for one Project offers only what its Worker can run.
		const only = await scoped("i2", "beta");
		expect((only.models as Array<{ id: string }>).map((m) => m.id)).toEqual(["beta-1"]);
		// The directory listing is not scoped: the sidebar shows every Project.
		expect(((only.projects as Array<{ id: string }>) ?? []).map((p) => p.id).sort()).toEqual(["alpha", "beta"]);
	});

	it("refuses a command bound to a registration that no longer owns the Project", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-bridge-target-agent-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));

		const daemon = new Daemon();
		cleanups.push(() => daemon.dispose());
		await daemon.start({ agentDir, allow: [], port: 0 });
		const port = daemon.address?.port;
		if (!port) throw new Error("daemon not listening");

		const calls: string[] = [];
		daemon.serveWorkerLink("w-alpha", fakeLink("alpha", calls));
		const first = daemon.directory.register("w-alpha", [{ name: "alpha", explicit: true }]);

		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(ws);
		await waitForOpen(ws);
		cleanups.push(() => ws.close());

		const prompt = async (id: string, authorization: string): Promise<Record<string, unknown>> => {
			ws.send(
				JSON.stringify({
					id,
					verb: "prompt",
					target: { projectId: "alpha", stem: "s", authorization },
					text: "go",
				}),
			);
			return (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === id)) as Record<
				string,
				unknown
			>;
		};
		expect((await prompt("p1", first.authorization)).ok).toBe(true);

		// The registration is replaced under the same Project name — the shape a
		// Worker restart takes. A tab holding the old binding must not reach the
		// new owner's unrelated Session.
		daemon.directory.unregister("w-alpha");
		const second = daemon.directory.register("w-alpha", [{ name: "alpha", explicit: true }]);
		expect(second.authorization).not.toBe(first.authorization);

		const stale = await prompt("p2", first.authorization);
		expect(stale.ok).toBe(false);
		expect(String(stale.error)).toMatch(/different registration/);

		// The binding the client received with the new directory still works.
		expect((await prompt("p3", second.authorization)).ok).toBe(true);
	});

	it("refuses an open or a creation bound to a replaced registration", async () => {
		// A transition captures its registration before its first await, so the open
		// request names it. The server must refuse a mismatch rather than letting the
		// Project's new owner serve a navigation composed against the previous one
		// (ADR 18).
		const agentDir = mkdtempSync(join(tmpdir(), "pi-bridge-target-agent-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));

		const daemon = new Daemon();
		cleanups.push(() => daemon.dispose());
		await daemon.start({ agentDir, allow: [], port: 0 });
		const port = daemon.address?.port;
		if (!port) throw new Error("daemon not listening");

		const calls: string[] = [];
		daemon.serveWorkerLink("w-alpha", fakeLink("alpha", calls));
		const first = daemon.directory.register("w-alpha", [{ name: "alpha", explicit: true }]);

		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(ws);
		await waitForOpen(ws);
		cleanups.push(() => ws.close());

		const call = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
			const id = String(body.id);
			ws.send(JSON.stringify(body));
			return (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === id)) as Record<
				string,
				unknown
			>;
		};
		const open = (id: string, authorization?: string) =>
			call({ id, verb: "openSession", projectId: "alpha", stem: "s", observation: `obs-${id}`, authorization });
		const create = (id: string, authorization?: string) =>
			call({ id, verb: "newSession", projectId: "alpha", text: "go", authorization });

		expect((await open("o1", first.authorization)).ok).toBe(true);
		expect((await create("n1", first.authorization)).ok).toBe(true);

		// The Worker restarts under the same Project name.
		daemon.directory.unregister("w-alpha");
		const second = daemon.directory.register("w-alpha", [{ name: "alpha", explicit: true }]);
		expect(second.authorization).not.toBe(first.authorization);

		for (const reply of [await open("o2", first.authorization), await create("n2", first.authorization)]) {
			expect(reply.ok).toBe(false);
			expect(String(reply.error)).toMatch(/different registration/);
		}

		// The registration the client receives with the new directory still works.
		expect((await open("o3", second.authorization)).ok).toBe(true);
	});

	it("does not let one unresponsive Worker block another Project's information", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-bridge-target-agent-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));

		const daemon = new Daemon();
		cleanups.push(() => daemon.dispose());
		// A short report deadline keeps the test fast; production uses the default.
		await daemon.start({ agentDir, allow: [], port: 0, workerInfoTimeoutMs: 20 });
		const port = daemon.address?.port;
		if (!port) throw new Error("daemon not listening");

		const calls: string[] = [];
		const healthy = fakeLink("alpha", calls);
		let healthyReports = 0;
		serve(daemon, "w-alpha", "alpha", {
			...healthy,
			info: async () => {
				healthyReports += 1;
				return healthy.info();
			},
		});

		// `slow` answered once, then its connection wedged: the report never comes.
		const slow = fakeLink("slow", calls);
		let slowReports = 0;
		let wedged = false;
		serve(daemon, "w-slow", "slow", {
			...slow,
			info: () => {
				slowReports += 1;
				return wedged ? new Promise<never>(() => {}) : slow.info();
			},
		});

		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(ws);
		await waitForOpen(ws);
		cleanups.push(() => ws.close());

		const info = async (id: string, projectId?: string): Promise<Record<string, unknown>> => {
			ws.send(
				JSON.stringify(
					projectId === undefined ? { id, verb: "getDaemonInfo" } : { id, verb: "getDaemonInfo", projectId },
				),
			);
			return (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === id)) as Record<
				string,
				unknown
			>;
		};

		// Prime the slow Worker's report while it is healthy, then wedge it.
		expect((await info("i1", "slow")).ok).toBe(true);
		wedged = true;

		// A healthy Project's catalogue never depends on another environment
		// answering: the scoped request asks only that Project's Worker.
		const scoped = await info("i2", "alpha");
		expect(scoped.ok).toBe(true);
		expect((scoped.models as Array<{ id: string }>).map((m) => m.id)).toEqual(["alpha-1"]);
		expect(slowReports).toBe(1);

		// The launcher tolerates the wedge instead of failing or hanging: its read
		// asks no Worker, so both Projects stay navigable from the directory alone.
		const launcher = await info("i3");
		expect(launcher.ok).toBe(true);
		expect(((launcher.projects as Array<{ id: string }>) ?? []).map((p) => p.id).sort()).toEqual(["alpha", "slow"]);
		expect(launcher.models).toEqual([]);
		// Only the two scoped reads reported; the launcher read queried nobody.
		expect(healthyReports).toBe(1);
	});
});
