// Ownership closure at the Worker boundary (ADR 18).
//
// The interesting failures here are ordering failures: shutdown that starts
// while a Manager factory is still in flight, an archive that renames a file an
// open is about to construct a Manager over, a command admitted before teardown
// and resumed after it. These drive the real `Worker` and the real storage lock;
// a mock that awaits nothing cannot produce the interleaving.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultSessionDir } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { Document, SessionRef } from "../../src/core/index.ts";
import type { ConnectionHandle, Manager } from "../../src/host/index.ts";
import { Worker } from "../../src/host/index.ts";
import { acquireStorageLock } from "../../src/host/storage-lock.ts";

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
				const file = options?.sessionPath ?? "";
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
