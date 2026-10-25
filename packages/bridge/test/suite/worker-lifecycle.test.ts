// Worker lifecycle regressions (ADR 18 review): shutdown racing a refused
// first prompt, close/archive racing an in-flight disposal, an open joining
// the creation a close collects, and the honest session row for an unreadable
// file. These drive the Worker directly over stub Managers because the races
// live in the Worker's Session-record state machine, not in routing or the
// wire.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultSessionDir } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { Document, SessionRef } from "../../src/core/index.ts";
import { type Manager, observeManager, Worker } from "../../src/host/index.ts";
import type { ConnectionHandle } from "../../src/host/manager.ts";
import { acquireStorageLock } from "../../src/host/storage-lock.ts";
import type { ObservationFrame } from "../../src/host/worker-link.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

/** Let every pending microtask chain run before the next step. The races under
 * test are decided by which continuation runs first; a macrotask boundary
 * makes the interleaving deterministic. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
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

/** A stub Manager whose admission, disposal, and observation attachment the
 * test controls. */
function makeStubManager(opts: {
	sessionPath: string;
	sessionId: string;
	promptAdmitted?: () => Promise<void>;
	dispose?: (sessionId: string) => void | Promise<void>;
	addConnection?: (handle: ConnectionHandle, ref: SessionRef) => void;
}): Manager {
	const document = emptyDocument();
	return {
		document,
		liveSessionId: opts.sessionId,
		cwd: "",
		sessionFile: opts.sessionPath,
		createdAt: "2026-01-01T00:00:00Z",
		onPatch: () => () => {},
		onSettled: () => () => {},
		addConnection: (handle, ref) => {
			opts.addConnection?.(handle, ref);
		},
		removeConnection: () => {},
		prompt: async () => {},
		promptAdmitted: async () => {
			await opts.promptAdmitted?.();
		},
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
			await opts.dispose?.(opts.sessionId);
		},
	};
}

/** One Worker over a temp Project, with a controllable Manager factory. An
 * open resolves a real file in the Project's session dir; a createSession
 * allocates a fresh stub path. */
async function makeWorker(
	spec: {
		promptAdmitted?: () => Promise<void>;
		dispose?: (sessionId: string) => void | Promise<void>;
		addConnection?: (handle: ConnectionHandle, ref: SessionRef) => void;
		/** Awaited before each Manager is constructed: a creation gate. */
		create?: () => Promise<void>;
	} = {},
): Promise<{ worker: Worker; sessionDir: string; projectId: string; agentDir: string; projectDir: string }> {
	const root = mkdtempSync(join(tmpdir(), "pi-bridge-worker-life-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "proj");
	mkdirSync(projectDir, { recursive: true });
	const sessionDir = getDefaultSessionDir(projectDir, agentDir);
	mkdirSync(sessionDir, { recursive: true });
	let counter = 0;
	const worker = await Worker.create({
		agentDir,
		allow: [projectDir],
		managerFactory: async (opts) => {
			await spec.create?.();
			counter += 1;
			return makeStubManager({
				sessionPath: opts?.sessionPath ?? join(sessionDir, `2026-01-01T00-00-00-000Z-stub-${counter}.jsonl`),
				sessionId: `sess-${counter}`,
				promptAdmitted: spec.promptAdmitted,
				dispose: spec.dispose,
				addConnection: spec.addConnection,
			});
		},
	});
	cleanups.push(() => worker.dispose().catch(() => {}));
	return { worker, sessionDir, projectId: "proj", agentDir, projectDir };
}

describe("Worker lifecycle", () => {
	it("disposes a fresh Manager exactly once when shutdown races a refused admission", async () => {
		let disposals = 0;
		const admission = deferred<void>();
		const { worker, projectId } = await makeWorker({
			promptAdmitted: () => admission.promise,
			dispose: () => {
				disposals += 1;
			},
		});

		// The creation parks on admission with its record registered.
		const created = worker.createSession(projectId, "first prompt");
		await settle();

		// Shutdown collects the fresh Activation and disposes it once…
		const disposing = worker.dispose();
		await settle();
		expect(disposals).toBe(1);

		// …then admission fails. The creation's cleanup must join that disposal,
		// not run a second one over the same Manager: `Worker.dispose` cleared
		// the record map without setting its `closing` reservation, so the
		// failure path's `collectRecord` sees an unreserved record and disposes
		// again.
		admission.reject(new Error("admission refused"));
		await expect(created).rejects.toThrow("admission refused");
		await disposing;
		expect(disposals).toBe(1);
	});

	it("joins an in-flight disposal when closeSession races it", async () => {
		const gate = deferred<void>();
		const { worker, projectId, sessionDir } = await makeWorker({ dispose: () => gate.promise });
		writeFileSync(join(sessionDir, "target.jsonl"), '{"type":"session","id":"sess-target"}\n');
		const access = await worker.openSession(projectId, "target");

		// The first close parks inside Manager disposal; the record keeps its
		// `closing` reservation until the disposal completes.
		const closing = worker.closeSession(projectId, "target");
		await settle();

		// A second close issued in that window must join it — the Session does
		// end up closed — instead of failing with "Session is not active". The
		// expectation is attached before the gate opens so a failure surfaces
		// without wedging the parked disposal.
		const second = expect(worker.closeSession(projectId, "target")).resolves.toBeUndefined();
		gate.resolve();
		await closing;
		await second;
		access.release();
	});

	it("archives a session whose disposal is still in flight", async () => {
		const gate = deferred<void>();
		const { worker, projectId, sessionDir } = await makeWorker({ dispose: () => gate.promise });
		writeFileSync(join(sessionDir, "target.jsonl"), '{"type":"session","id":"sess-target"}\n');
		await worker.openSession(projectId, "target");

		const closing = worker.closeSession(projectId, "target");
		await settle();

		// The archive must wait out the disposal and still move the file. An
		// error here skips the move entirely, silently leaving the Session
		// discoverable under its old address.
		const archived = expect(worker.archiveSession(projectId, "target")).resolves.toBeUndefined();
		gate.resolve();
		await closing;
		await archived;
		expect(existsSync(join(sessionDir, "target.jsonl"))).toBe(false);
		expect(existsSync(join(sessionDir, ".archive", "target.jsonl"))).toBe(true);
	});

	it("refuses storage writes after disposal has released the lock", async () => {
		const { worker, projectId, sessionDir } = await makeWorker();
		writeFileSync(join(sessionDir, "target.jsonl"), '{"type":"session","id":"sess-target"}\n');

		await worker.dispose();

		// A late archive must not move a file after the successor can own the
		// directory; the disposal guard runs before the tracked storage operation.
		await expect(worker.archiveSession(projectId, "target")).rejects.toThrow(/disposed/);
		expect(existsSync(join(sessionDir, "target.jsonl"))).toBe(true);
	});

	it("resolves a joined open onto a fresh runtime when a close collects the creation", async () => {
		// One creation, three racers: the creating open, a close that joins the
		// creation to dispose what it produced, and a second open that joins the
		// same creation. The join path returns the activation without re-reading
		// the record, so the second open can attach to the runtime the close is
		// collecting — `addConnection` runs against a Manager mid-disposal, and
		// the observation it installs is a zombie with no termination signal. The
		// open must instead re-resolve, the same resolve-or-activate rule an open
		// after a completed close already follows.
		const createGate = deferred<void>();
		const disposeGate = deferred<void>();
		const events: string[] = [];
		let factoryCalls = 0;
		const { worker, projectId, sessionDir } = await makeWorker({
			create: () => {
				factoryCalls += 1;
				return createGate.promise;
			},
			dispose: (sessionId) => {
				events.push(`dispose-start:${sessionId}`);
				return disposeGate.promise;
			},
			addConnection: (handle, ref) => {
				events.push(`attach:${ref.sessionId}`);
				handle.onInitialSync({ kind: "replace", session: ref, document: emptyDocument() });
			},
		});
		writeFileSync(join(sessionDir, "target.jsonl"), '{"type":"session","id":"sess-target"}\n');

		const sinkA: ObservationFrame[] = [];
		const openA = worker.observeSession(projectId, "target", null, (frame) => sinkA.push(frame));
		await settle(); // the creation parks on its gate with the record registered

		const closing = worker.closeSession(projectId, "target");
		await settle(); // the close joins the creation

		const sinkC: ObservationFrame[] = [];
		const openC = worker.observeSession(projectId, "target", null, (frame) => sinkC.push(frame));
		await settle(); // the second open joins the same creation

		createGate.resolve();
		await settle();

		disposeGate.resolve();
		// The creating open takes its access first; the joined open lands on a
		// fresh runtime.
		await openA.ready;
		const observed = await openC.ready;
		await closing;

		// The open that lost the race serves from a fresh runtime: the close
		// collected the creation, so resolve-or-activate builds another one
		// instead of handing out the dying Manager.
		expect(factoryCalls).toBe(2);
		expect(observed.sessionId).toBe("sess-2");
		expect(sinkC[0]).toMatchObject({ kind: "replace", session: { sessionId: "sess-2" } });

		// And no Manager ever serves an observation after its disposal began:
		// the creating open attaches first, the close reserves, and every later
		// attach must name a runtime that is still live.
		const started = new Set<string>();
		for (const event of events) {
			const separator = event.indexOf(":");
			const kind = event.slice(0, separator);
			const id = event.slice(separator + 1);
			if (kind === "dispose-start") started.add(id);
			else expect(started.has(id)).toBe(false);
		}

		openA.release();
		openC.release();
	});

	it("owns release during acquisition, so every adapter inherits the same cleanup", async () => {
		// The lease exists before the Session resolves, and the Worker — not the
		// local or remote adapter — owns what a release in that window means: no
		// observation is attached, no initial sync reaches the sink, and the access
		// the completion took is given back.
		const createGate = deferred<void>();
		let attachments = 0;
		const { worker, projectId, sessionDir } = await makeWorker({
			create: () => createGate.promise,
			addConnection: (handle, ref) => {
				attachments += 1;
				handle.onInitialSync({ kind: "replace", session: ref, document: emptyDocument() });
			},
		});
		writeFileSync(join(sessionDir, "target.jsonl"), '{"type":"session","id":"sess-target"}' + "\n");

		const frames: ObservationFrame[] = [];
		const lease = worker.observeSession(projectId, "target", null, (frame) => frames.push(frame));
		// Released while the Manager is still being constructed.
		lease.release();
		lease.release();

		createGate.resolve();
		await expect(lease.ready).rejects.toThrow(/released during acquisition/);
		await settle();

		expect(frames).toHaveLength(0);
		expect(attachments).toBe(0);
		await expect(lease.pull([])).rejects.toThrow(/released/);
	});

	it("filters lazy patches per observation and acquires demand on pull", async () => {
		// The observation owns filtering and demand: a provisional lazy field is
		// withheld until this observation asks for it, and a sibling observation's
		// demand is not this one's.
		const ref: SessionRef = { projectId: "proj", sessionId: "s-obs", stem: "obs" };
		const document: Document = {
			status: {
				leafId: "pending:message",
				name: "",
				model: { provider: "", modelId: "" },
				thinkingLevel: "off",
				isStreaming: true,
				isCompacting: false,
				stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
				contextUsage: null,
				pendingSteer: [],
			},
			entries: {
				"pending:message": {
					kind: "message",
					id: "pending:message",
					parentId: null,
					timestamp: "",
					role: "assistant",
					content: [{ type: "thinking", thinking: "partial" }],
				},
			},
		};
		const handles = new Set<ConnectionHandle>();
		const manager: Manager = {
			get document() {
				return document;
			},
			liveSessionId: "s-obs",
			cwd: "/tmp",
			sessionFile: "/tmp/s-obs.jsonl",
			createdAt: new Date(0).toISOString(),
			onPatch: () => () => {},
			onSettled: () => () => {},
			addConnection(handle) {
				handles.add(handle);
				handle.onInitialSync({ kind: "replace", session: ref, document });
			},
			removeConnection(handle) {
				handles.delete(handle);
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
			async recoverTurn(): Promise<"retry" | "continue"> {
				return "retry";
			},
			dispose: async () => {},
		};

		const frames: ObservationFrame[] = [];
		const handle = observeManager(manager, ref, null, (frame) => frames.push(frame));
		const lazy = {
			ops: [{ op: "replace" as const, path: "/entries/pending:message/content/0/thinking", value: "more" }],
		};
		for (const h of handles) h.onPatch(lazy);
		expect(frames.filter((f) => f.kind === "patch")).toHaveLength(0);

		await handle.pull([{ entryId: "pending:message", fieldPath: "/entries/pending:message/content/0/thinking" }]);
		for (const h of handles) h.onPatch(lazy);
		expect(frames.filter((f) => f.kind === "patch")).toHaveLength(1);

		handle.release();
		expect(handles.size).toBe(0);
	});

	it("ends observations when the runtime they follow is closed", async () => {
		// A command may create a replacement Manager after close, but the old
		// observation must not keep painting (or accept mutations through) a
		// Document nothing updates.
		const { worker, projectId, sessionDir } = await makeWorker();
		writeFileSync(join(sessionDir, "target.jsonl"), '{"type":"session","id":"sess-target"}\n');

		const frames: ObservationFrame[] = [];
		const secondFrames: ObservationFrame[] = [];
		const lease = worker.observeSession(projectId, "target", null, (frame) => frames.push(frame));
		const second = worker.observeSession(projectId, "target", null, (frame) => secondFrames.push(frame));
		await Promise.all([lease.ready, second.ready]);
		const beforeClose = frames.length;
		const beforeSecondClose = secondFrames.length;

		await worker.closeSession(projectId, "target");

		const ended = { kind: "observation_ended", reason: "Session closed" } as const;
		expect(frames.slice(beforeClose)).toEqual([ended]);
		expect(secondFrames.slice(beforeSecondClose)).toEqual([ended]);
		await expect(lease.pull([])).rejects.toThrow(/released/);
		await expect(second.pull([])).rejects.toThrow(/released/);

		// A later targeted command resolves a fresh runtime; neither ended
		// observation receives a frame from it.
		await worker.withSession(projectId, "target", async (access) => {
			await access.renameSession("replacement runtime");
		});
		expect(frames).toHaveLength(beforeClose + 1);
		expect(secondFrames).toHaveLength(beforeSecondClose + 1);
	});

	it("keeps disposing the runtime when a terminal sink throws", async () => {
		// A sink is the transport boundary: it can fail. Its own `end` already
		// released that observation, and the remaining observations must still be
		// told the runtime ended, or the address release and their cleanup are
		// skipped and the Worker is left half-disposed.
		const { worker, projectId, sessionDir } = await makeWorker();
		writeFileSync(join(sessionDir, "target.jsonl"), '{"type":"session","id":"sess-target"}\n');

		const frames: ObservationFrame[] = [];
		const throwing = worker.observeSession(projectId, "target", null, (frame) => {
			if (frame.kind === "observation_ended") throw new Error("sink failed");
		});
		const healthy = worker.observeSession(projectId, "target", null, (frame) => frames.push(frame));
		await Promise.all([throwing.ready, healthy.ready]);
		const before = frames.length;

		await expect(worker.closeSession(projectId, "target")).resolves.toBeUndefined();

		expect(frames.slice(before)).toEqual([{ kind: "observation_ended", reason: "Session closed" }]);
		// The failed delivery did not strand the address: a later command resolves
		// a fresh runtime instead of joining a half-collected record.
		await worker.withSession(projectId, "target", async (access) => {
			await access.renameSession("after the failed terminal");
		});
	});

	it("refuses a second Worker over the same Session storage", async () => {
		// Name uniqueness inside a Daemon does not establish execution ownership:
		// two processes can serve one directory under different names. The storage
		// lock ends that, and it belongs to the executing process rather than to a
		// registration.
		const root = mkdtempSync(join(tmpdir(), "pi-bridge-shared-storage-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const agentDir = join(root, "agent");
		const projectDir = join(root, "proj");
		mkdirSync(projectDir, { recursive: true });

		const first = await Worker.create({ agentDir, allow: [projectDir] });
		cleanups.push(() => first.dispose());
		await expect(Worker.create({ agentDir, allow: [projectDir] })).rejects.toThrow(/already served by a live/);

		// Disposal ends execution ownership, so a replacement process can serve the
		// same directory without a stale-lock obstacle.
		await first.dispose();
		const successor = await Worker.create({ agentDir, allow: [projectDir] });
		cleanups.push(() => successor.dispose());
	});

	it("releases earlier locks when a later storage lock is taken", async () => {
		// A multi-Project startup acquires locks in sorted order. If a later one is
		// held, the earlier acquisitions must be released, or a retry over only the
		// first Project would fail against ourselves.
		const root = mkdtempSync(join(tmpdir(), "pi-bridge-lock-rollback-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const agentDir = join(root, "agent");
		const firstProject = join(root, "a-project");
		const secondProject = join(root, "b-project");
		mkdirSync(firstProject, { recursive: true });
		mkdirSync(secondProject, { recursive: true });
		const secondStorage = getDefaultSessionDir(secondProject, agentDir);
		const held = await acquireStorageLock(secondStorage);
		cleanups.push(() => held.release());

		await expect(Worker.create({ agentDir, allow: [firstProject, secondProject] })).rejects.toThrow(
			/already served by a live/,
		);

		// The first Project's lock was released during rollback, so a retry that
		// serves only it can start.
		const successor = await Worker.create({ agentDir, allow: [firstProject] });
		cleanups.push(() => successor.dispose());
	});

	it("disposes a created Manager whose Session id another address already owns", async () => {
		// A runtime whose durable id is already claimed cannot be adopted: the
		// refusal must dispose the Manager it produced instead of leaving a live
		// runtime with no owner, no claim, and a Session file still being written.
		const root = mkdtempSync(join(tmpdir(), "pi-bridge-duplicate-id-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const projectDir = join(root, "proj");
		const agentDir = join(root, "agent");
		mkdirSync(projectDir, { recursive: true });
		const sessionDir = getDefaultSessionDir(projectDir, agentDir);
		const managers: Array<{ disposals: number }> = [];
		const worker = await Worker.create({
			agentDir,
			allow: [projectDir],
			managerFactory: async () => {
				const index = managers.length;
				const entry = { disposals: 0 };
				managers.push(entry);
				return makeStubManager({
					sessionPath: join(sessionDir, `2026-01-01T00-00-00-00${index}Z-dup.jsonl`),
					sessionId: "shared-id",
					dispose: () => {
						entry.disposals += 1;
					},
				});
			},
		});
		cleanups.push(() => worker.dispose().catch(() => {}));

		await expect(worker.createSession("proj", "first")).resolves.toMatchObject({ sessionId: "shared-id" });
		await expect(worker.createSession("proj", "second")).rejects.toThrow(/already held/);
		await settle();
		expect(managers).toHaveLength(2);
		// The refused Manager is disposed exactly once and the accepted one keeps
		// running; the refused address leaves no record behind.
		expect(managers[1]?.disposals).toBe(1);
		expect(managers[0]?.disposals).toBe(0);
		expect(worker.listActiveSessions().map((row) => row.stem)).toEqual(["2026-01-01T00-00-00-000Z-dup"]);
	});

	it("does not report a stem as the durable session id for an unreadable session file", async () => {
		const { worker, projectId, sessionDir } = await makeWorker();

		// A file whose first line is not a session header: no durable id is
		// knowable. The row must omit one instead of inventing the stem — the
		// client's address index binds the address to whatever `sessionId` the
		// row carries, and a false identity there silently disables the cache
		// prefix for that address.
		writeFileSync(join(sessionDir, "corrupt.jsonl"), "not a session file\n");

		const page = worker.listSessions(projectId);
		expect(page.sessions).toHaveLength(1);
		expect(page.sessions[0].stem).toBe("corrupt");
		expect(page.sessions[0].sessionId).toBeUndefined();
	});

	it("does not fabricate a session id for a header that carries none", async () => {
		const { worker, projectId, sessionDir } = await makeWorker();

		// The sibling shape of the case above: the line *is* a session header, so
		// the file is not unreadable, but it names no durable id. The row is still
		// listed and addressable; the id stays absent. Substituting the stem — or
		// the file name — would bind cached history to an address that never had
		// that identity.
		writeFileSync(join(sessionDir, "noid.jsonl"), '{"type":"session","timestamp":"2026-01-01T00:00:00Z"}\n');

		const page = worker.listSessions(projectId);
		expect(page.sessions).toHaveLength(1);
		expect(page.sessions[0].stem).toBe("noid");
		expect(page.sessions[0].sessionId).toBeUndefined();
	});
});
