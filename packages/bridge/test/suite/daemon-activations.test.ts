// Daemon activation integration tests (architecture.md §2) — drives the Project/activation
// registry through the injectable runtime factory seam over a real WS client.
// The faux Managers are stubs (not running pi): this covers daemon routing,
// activation sharing, detach-before-attach, idle GC, session queries, and the
// address/identity rules, not pi itself.

import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { AuthStorage, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { Document, Patch, RpcReply, SessionRef } from "../../src/core/index.ts";
import { MAX_PINNED_MODELS } from "../../src/core/index.ts";
import { Daemon, type DaemonOptions, type Settlement } from "../../src/host/index.ts";
import type { SessionObserver, SessionRuntimeOptions } from "../../src/host/session-runtime/index.ts";
import { refusalOf } from "./conn-helpers.ts";
import type { Manager } from "./runtime-stub.ts";
import { runtimeFactoryOf } from "./runtime-stub.ts";

// ---------------------------------------------------------------------------
// Stub Manager
// ---------------------------------------------------------------------------

interface StubHandles {
	emitPatch: (patch: Patch) => void;
	/** Ordered lifecycle events ("model" / "admit" / "attach") — ordering
	 * assertions. */
	events: () => string[];
	/** Texts passed to promptAdmitted. */
	admittedTexts: () => string[];
	/** `(text, images)` pairs passed to promptAdmitted. */
	admittedCalls: () => Array<{ text: string; images?: unknown[] }>;
	/** Models passed to setModel, in order. */
	setModelCalls: () => Array<{ provider: string; modelId: string }>;
	/** Thinking levels passed to setThinkingLevel, in order. */
	setThinkingLevelCalls: () => string[];
	/** Flip the stub document's streaming flag and emit the matching patch —
	 * exercises both the daemon's onPatch listener and the GC eligibility
	 * check, which reads `document.status.isStreaming`. */
	setStreaming: (streaming: boolean) => void;
	/** The current execution fully settled. */
	settle: () => void;
	patchListenerCount: () => number;
	disposed: () => boolean;
}

interface StubManager {
	manager: Manager;
	handles: StubHandles;
	sessionId: string;
	sessionFile: string;
}

function emptyStubDocument(): Document {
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
		},
		entries: {},
	};
}

/** Encode a cwd the way getDefaultSessionDir does (agentDir/sessions/--cwd--). */
function sessionDirFor(cwd: string, agentDir: string): string {
	const safePath = `--${resolve(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
	return join(resolve(agentDir), "sessions", safePath);
}

let stubCounter = 0;

function makeStubManager(opts: {
	cwd?: string;
	agentDir?: string;
	sessionPath?: string;
	sessionId?: string;
	/** Pre-populated document entries — an entry-bearing unflushed session. */
	entries?: Document["entries"];
	/** Makes promptAdmitted reject — a refused first-prompt admission. */
	admitError?: Error;
	/** Makes setModel reject — an unknown newSession model. */
	setModelError?: Error;
}): StubManager {
	const cwd = opts.cwd ?? "";
	const agentDir = opts.agentDir ?? "";
	const sessionId =
		opts.sessionId ??
		(opts.sessionPath ? (readHeaderId(opts.sessionPath) ?? `sess-${++stubCounter}`) : `sess-${++stubCounter}`);
	const sessionFile =
		opts.sessionPath ?? join(sessionDirFor(cwd, agentDir), `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
	const document = emptyStubDocument();
	document.entries = opts.entries ?? {};
	const patchListeners = new Set<(patch: Patch) => void>();
	const events: string[] = [];
	const admittedTexts: string[] = [];
	const admittedCalls: Array<{ text: string; images?: unknown[] }> = [];
	const setModelCalls: Array<{ provider: string; modelId: string }> = [];
	const setThinkingLevelCalls: string[] = [];
	const settledListeners = new Set<(settlement: Settlement) => void>();
	const connectionHandles = new Set<SessionObserver>();
	let wasDisposed = false;

	const manager: Manager = {
		get document() {
			return document;
		},
		liveSessionId: sessionId,
		cwd,
		sessionFile,
		createdAt: "2026-01-01T00:00:00Z",
		onPatch(listener) {
			patchListeners.add(listener);
			return () => patchListeners.delete(listener);
		},
		onInput: () => () => {},
		onCompacted: () => () => {},
		inputSequence: () => 0,
		sendContextMessage: async () => {},
		startWithContextMessage: async () => "started",
		onSettled(listener) {
			settledListeners.add(listener);
			return () => settledListeners.delete(listener);
		},
		activity: () => ({ phase: "idle" as const, tool: null, recoverable: false }),
		onActivityChange: () => () => {},
		addConnection(handle, session: SessionRef) {
			events.push("attach");
			connectionHandles.add(handle);
			handle.onInitialSync({ kind: "replace", session, document });
		},
		removeConnection(handle) {
			connectionHandles.delete(handle);
		},
		async prompt(_text: string, _images?: unknown[], _model?: unknown, _level?: unknown) {},
		async promptAdmitted(text: string, images?: unknown[], _model?: unknown, _level?: unknown) {
			events.push("admit");
			if (opts.admitError) throw opts.admitError;
			admittedTexts.push(text);
			admittedCalls.push({ text, images });
		},
		async executeBash() {},
		async abort() {},
		async discardSteer() {},
		async compact() {
			return { tokensBefore: 0, estimatedTokensAfter: 0 };
		},
		async setModel(provider: string, modelId: string) {
			events.push("model");
			if (opts.setModelError) throw opts.setModelError;
			setModelCalls.push({ provider, modelId });
		},
		async setThinkingLevel(level: string) {
			events.push("level");
			setThinkingLevelCalls.push(level);
		},
		async renameSession() {},
		async setLabel() {},
		async navigate() {},
		async recoverTurn(): Promise<"retry" | "continue"> {
			return "retry";
		},
		async dispose() {
			wasDisposed = true;
		},
	};

	const emit = (patch: Patch) => {
		for (const l of patchListeners) l(patch);
		for (const h of connectionHandles) h.onPatch(patch);
	};

	const handles: StubHandles = {
		emitPatch: emit,
		events: () => [...events],
		admittedTexts: () => [...admittedTexts],
		admittedCalls: () => [...admittedCalls],
		setModelCalls: () => [...setModelCalls],
		setThinkingLevelCalls: () => [...setThinkingLevelCalls],
		setStreaming: (streaming: boolean) => {
			document.status.isStreaming = streaming;
			emit({ ops: [{ op: "replace", path: "/status/isStreaming", value: streaming }] });
		},
		/** The execution settled (pi's `agent_settled`), the Manager's completion
		 * signal: fires the rescan listeners with the execution boundary and its
		 * outcome. Placements are untouched — a settlement is not a move. */
		settle: () => {
			for (const listener of settledListeners) listener({ boundary: "execution", outcome: "completed" });
		},
		patchListenerCount: () => patchListenerCount(patchListeners, connectionHandles),
		disposed: () => wasDisposed,
	};

	return { manager, handles, sessionId, sessionFile };
}

function patchListenerCount(
	patchListeners: Set<(patch: Patch) => void>,
	connectionHandles: Set<SessionObserver>,
): number {
	// The daemon registers one onPatch listener per activation for the
	// streaming-state broadcast; attached Connections add a handle each.
	return patchListeners.size + connectionHandles.size;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const daemons: Daemon[] = [];
const cleanups: Array<() => void> = [];
const stubs = new Map<string, StubManager>();

afterEach(async () => {
	while (daemons.length) {
		const d = daemons.pop();
		if (d) await d.dispose();
	}
	while (cleanups.length) cleanups.pop()?.();
	stubs.clear();
});

/** Create a temp project root with two allowlisted cwds. */
function makeProjectRoots(): { root: string; agentDir: string; a: string; b: string } {
	const root = join(tmpdir(), `pi-bridge-act-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const agentDir = join(root, "agent");
	const a = join(root, "proj-a");
	const b = join(root, "proj-b");
	mkdirSync(a, { recursive: true });
	mkdirSync(b, { recursive: true });
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return { root, agentDir, a, b };
}

/** A faux provider with two models and stored auth on a fresh ModelRuntime —
 * enough to exercise getDaemonInfo's catalogue and scope resolution. */
async function makeFauxRuntime(): Promise<ModelRuntime> {
	const faux = registerFauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
	const authStorage = AuthStorage.inMemory();
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage });
	await modelRuntime.setRuntimeApiKey("faux", "faux-key");
	modelRuntime.registerProvider("faux", {
		baseUrl: faux.getModel("faux-1")!.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models.map((m) => ({
			id: m.id,
			name: m.name,
			api: m.api,
			reasoning: m.reasoning,
			input: m.input,
			cost: m.cost,
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
			baseUrl: m.baseUrl,
		})),
	});
	cleanups.push(() => faux.unregister());
	return modelRuntime;
}

/** A Manager-returning factory that records stubs by session id; the runtime
 * factory adapter installs each one through the real binding path. */
function stubMediator(): (opts: SessionRuntimeOptions) => Promise<Manager> {
	return async (opts) => {
		const stub = makeStubManager(opts ?? {});
		stubs.set(stub.sessionId, stub);
		return stub.manager;
	};
}

async function startDaemon(opts: DaemonOptions): Promise<{ port: number; daemon: Daemon }> {
	const daemon = new Daemon();
	daemons.push(daemon);
	// The queue's publication interval is a test seam: the default five seconds
	// would make every queue assertion a wait.
	await daemon.start({ queuePublishIntervalMs: 10, ...opts });
	const addr = daemon.address;
	if (!addr) throw new Error("daemon not listening");
	return { port: addr.port, daemon };
}

/** Frames each socket received, collected from construction: the Daemon sends
 * the queue snapshot immediately on connection, so a listener attached after
 * `open` would miss the Connection's baseline. */
const framesBySocket = new WeakMap<WebSocket, unknown[]>();

function openClient(port: number): Promise<WebSocket> {
	return new Promise((resolvePromise, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames: unknown[] = [];
		framesBySocket.set(ws, frames);
		ws.on("message", (data) => {
			try {
				frames.push(JSON.parse(data.toString()));
			} catch {
				// ignore malformed
			}
		});
		ws.on("open", () => resolvePromise(ws));
		ws.on("error", reject);
	});
}

function collectFrames(ws: WebSocket): unknown[] {
	return framesBySocket.get(ws) ?? [];
}

let rpcId = 0;
function send(ws: WebSocket, frame: Record<string, unknown>): string {
	const id = String(++rpcId);
	ws.send(JSON.stringify({ id, ...frame }));
	return id;
}

function waitFor(frames: unknown[], pred: (f: Record<string, unknown>) => boolean, timeout = 5000): Promise<unknown> {
	return new Promise((resolvePromise, reject) => {
		const existing = frames.find((f) => pred(f as Record<string, unknown>));
		if (existing) return resolvePromise(existing);
		const timer = setTimeout(() => reject(new Error("timeout waiting for frame")), timeout);
		const interval = setInterval(() => {
			const match = frames.find((f) => pred(f as Record<string, unknown>));
			if (match) {
				clearTimeout(timer);
				clearInterval(interval);
				resolvePromise(match);
			}
		}, 20);
	});
}

function waitForReply(frames: unknown[], id: string): Promise<RpcReply> {
	return waitFor(frames, (f) => f.id === id) as Promise<RpcReply>;
}

function waitForPush(frames: unknown[], kind: string): Promise<Record<string, unknown>> {
	return waitFor(frames, (f) => f.kind === kind) as Promise<Record<string, unknown>>;
}

async function settle(ms = 60): Promise<void> {
	await new Promise((r) => setTimeout(r, ms));
}

/** Header + one user message, so a fixture file is a parseable session. */
function sessionFileText(sessionId: string, cwd: string): string {
	return `${[
		JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00Z", cwd }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-01-01T00:00:01Z",
			message: { role: "user", content: "hello", timestamp: 0 },
		}),
	].join("\n")}\n`;
}

/** Write a minimal durable session file at an explicit path. */
function writeSessionAt(file: string, sessionId: string, cwd: string): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, sessionFileText(sessionId, cwd));
}

/** The durable id a resumed file's header carries — what the real Manager's
 * `liveSessionId` reports and the session-state store is keyed by. */
function readHeaderId(file: string): string | null {
	try {
		const first = readFileSync(file, "utf8").split("\n", 1)[0];
		const parsed = JSON.parse(first) as { type?: string; id?: string };
		if (parsed.type === "session" && typeof parsed.id === "string") return parsed.id;
	} catch {
		// fall through to the fallback
	}
	return null;
}

/** Write a minimal durable session file; returns its stem. */
function writeSessionFile(cwd: string, agentDir: string, sessionId: string, stem?: string): string {
	const dir = sessionDirFor(cwd, agentDir);
	const name = stem ?? `2026-01-01T00-00-00-000Z_${sessionId}`;
	writeSessionAt(join(dir, `${name}.jsonl`), sessionId, cwd);
	return name;
}

/** Raw HTTP/1.1 GET over a plain socket — bypasses client-side path
 * normalization so a literal `..` request reaches the server verbatim. */
function rawHttpRequest(port: number, path: string): Promise<{ status: number; body: string }> {
	return new Promise((resolvePromise, reject) => {
		const socket = createConnection({ port, host: "127.0.0.1" }, () => {
			socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
		});
		const chunks: Buffer[] = [];
		socket.on("data", (d) => chunks.push(d));
		socket.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const sep = raw.indexOf("\r\n\r\n");
			resolvePromise({
				status: Number(raw.split(" ", 3)[1]),
				body: sep >= 0 ? raw.slice(sep + 4) : "",
			});
		});
		socket.on("error", reject);
	});
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("daemon: projects", () => {
	it("getDaemonInfo reports the configured projects", async () => {
		const { agentDir, a, b } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a, b] });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const id = send(ws, { verb: "getDaemonInfo" });
		const reply = (await waitForReply(frames, id)) as unknown as {
			ok: boolean;
			projects: Array<{ id: string; cwd: string; defaultModel: unknown; defaultThinkingLevel: unknown }>;
			devMode: boolean;
		};
		expect(reply.ok).toBe(true);
		expect(reply.projects.map((p) => p.id).sort()).toEqual([basename(a).toLowerCase(), basename(b).toLowerCase()]);
		expect(reply.projects.find((p) => p.id === basename(a).toLowerCase())?.cwd).toBe(resolve(a));
		// No configured auth → no available models → no default pair.
		for (const p of reply.projects) {
			expect(p.defaultModel).toBeNull();
			expect(p.defaultThinkingLevel).toBeNull();
		}

		ws.close();
	});

	it("listFiles resolves against a Project's cwd with no session attached", async () => {
		const { agentDir, a } = makeProjectRoots();
		mkdirSync(join(a, "src"), { recursive: true });
		writeFileSync(join(a, "src", "alpha.ts"), "// a");
		writeFileSync(join(a, "src", "beta.ts"), "// b");

		const { port } = await startDaemon({ agentDir, allow: [a] });
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		// Deliberately no openSession: pre-send completion on the Project home
		// has no attachment (ADR 12).
		const id = send(ws, { verb: "listFiles", projectId, prefix: "src/a" });
		const reply = (await waitForReply(frames, id)) as unknown as {
			ok: boolean;
			entries: Array<{ path: string; isDirectory: boolean }>;
		};
		expect(reply.ok).toBe(true);
		expect(reply.entries.map((e) => e.path)).toEqual(["src/alpha.ts"]);

		// An unknown Project is an error, not a fallback to some other cwd.
		const bad = send(ws, { verb: "listFiles", projectId: "nope", prefix: "" });
		const badReply = await waitForReply(frames, bad);
		expect(badReply.ok).toBe(false);
		expect(String(refusalOf(badReply))).toContain("Unknown project");

		ws.close();
	});

	it("listFiles tilde prefixes with a trailing slash list the directory itself", async () => {
		const { agentDir, a } = makeProjectRoots();
		mkdirSync(join(a, "sub"), { recursive: true });
		writeFileSync(join(a, "sub", "alpha.ts"), "// a");

		// The tilde branch resolves against HOME at call time; point it at the
		// project root so ~ maps to a known directory. Regression: `~/sub/`
		// used to hit dirname("<home>/sub/") and list `~` filtered by "sub",
		// so accepting a directory completion duplicated its own name.
		const realHome = process.env.HOME;
		process.env.HOME = a;
		try {
			const { port } = await startDaemon({ agentDir, allow: [a] });
			const ws = await openClient(port);
			const frames = collectFrames(ws);
			const projectId = basename(a).toLowerCase();

			const ask = async (prefix: string) => {
				const id = send(ws, { verb: "listFiles", projectId, prefix });
				const reply = (await waitForReply(frames, id)) as unknown as {
					ok: boolean;
					entries: Array<{ path: string; isDirectory: boolean }>;
				};
				return reply.entries.map((e) => e.path);
			};

			// Accepted directory completion: refetch of `~/sub/` lists inside it.
			expect(await ask("~/sub/")).toEqual(["~/sub/alpha.ts"]);
			// Partial filter still completes the directory entry itself.
			expect(await ask("~/su")).toEqual(["~/sub"]);
			// Bare `~` completes entries under home with the `~/` prefix intact.
			expect(await ask("~")).toEqual(["~/sub"]);

			ws.close();
		} finally {
			process.env.HOME = realHome;
		}
	});

	it("getDaemonInfo reports each project's resolved default model", async () => {
		const { agentDir, root, a } = makeProjectRoots();
		// Project settings pin a default model and thinking level for project a.
		mkdirSync(join(a, ".pi"), { recursive: true });
		writeFileSync(
			join(a, ".pi", "settings.json"),
			JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-2", defaultThinkingLevel: "high" }),
		);

		const modelRuntime = await makeFauxRuntime();

		const { port } = await startDaemon({ agentDir, allow: [a], modelRuntime });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const id = send(ws, { verb: "getDaemonInfo" });
		const reply = (await waitForReply(frames, id)) as unknown as {
			projects: Array<{
				id: string;
				defaultModel: { provider: string; modelId: string } | null;
				defaultThinkingLevel: string | null;
			}>;
		};
		const pid = basename(a).toLowerCase();
		const project = reply.projects.find((p) => p.id === pid);
		expect(project?.defaultModel).toEqual({ provider: "faux", modelId: "faux-2" });
		// The settings' level rides along with the same resolution.
		expect(project?.defaultThinkingLevel).toBe("high");

		// Without project settings the same runtime resolves to a per-provider
		// default or the first available model — never null while models exist.
		const bare = join(root, "bare");
		mkdirSync(bare);
		const { port: port2 } = await startDaemon({ agentDir, allow: [bare], modelRuntime });
		const ws2 = await openClient(port2);
		const frames2 = collectFrames(ws2);
		const id2 = send(ws2, { verb: "getDaemonInfo" });
		const reply2 = (await waitForReply(frames2, id2)) as unknown as {
			projects: Array<{
				id: string;
				defaultModel: { provider: string; modelId: string } | null;
				defaultThinkingLevel: string | null;
			}>;
		};
		expect(reply2.projects[0]?.defaultModel?.provider).toBe("faux");
		expect(["faux-1", "faux-2"]).toContain(reply2.projects[0]?.defaultModel?.modelId);
		// No settings default: pi's DEFAULT_THINKING_LEVEL.
		expect(reply2.projects[0]?.defaultThinkingLevel).toBe("medium");

		ws2.close();
		ws.close();
	});

	it("getDaemonInfo reports the global enabledModels scope, ignoring project overrides", async () => {
		const { agentDir, a } = makeProjectRoots();
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["faux-1"] }));
		// A project-level override exists but is deliberately not reported:
		// pinned models is one daemon-global concept (ADR 15), never per-Project.
		mkdirSync(join(a, ".pi"), { recursive: true });
		writeFileSync(join(a, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["faux-2"] }));

		const modelRuntime = await makeFauxRuntime();
		const { port } = await startDaemon({ agentDir, allow: [a], modelRuntime });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const id = send(ws, { verb: "getDaemonInfo" });
		const reply = (await waitForReply(frames, id)) as unknown as {
			pinnedModels: Array<{ provider: string; id: string; name: string }>;
		};
		expect(reply.pinnedModels).toEqual([{ provider: "faux", id: "faux-1", name: expect.any(String) }]);

		ws.close();
	});

	it("getDaemonInfo resolves the bridge settings' visibleModels against the catalogue", async () => {
		const { agentDir, a } = makeProjectRoots();
		mkdirSync(join(agentDir, "bridge"), { recursive: true });
		writeFileSync(join(agentDir, "bridge", "settings.json"), JSON.stringify({ visibleModels: ["faux/*"] }));

		const modelRuntime = await makeFauxRuntime();
		const { port } = await startDaemon({ agentDir, allow: [a], modelRuntime });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const id = send(ws, { verb: "getDaemonInfo" });
		const reply = (await waitForReply(frames, id)) as unknown as { visibleModels: string[] };
		expect(reply.visibleModels).toEqual(["faux/faux-1", "faux/faux-2"]);

		ws.close();
	});

	it("getDaemonInfo reports no visibleModels when the bridge settings file is absent", async () => {
		const { agentDir, a } = makeProjectRoots();
		const modelRuntime = await makeFauxRuntime();
		const { port } = await startDaemon({ agentDir, allow: [a], modelRuntime });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const id = send(ws, { verb: "getDaemonInfo" });
		const reply = (await waitForReply(frames, id)) as unknown as { visibleModels: string[] };
		expect(reply.visibleModels).toEqual([]);

		ws.close();
	});

	it("setPinnedModels writes the ordered global scope and broadcasts the result", async () => {
		const { agentDir, a } = makeProjectRoots();
		mkdirSync(agentDir, { recursive: true });
		const modelRuntime = await makeFauxRuntime();
		const { port } = await startDaemon({ agentDir, allow: [a], modelRuntime });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		await waitForReply(
			frames,
			send(ws, {
				verb: "setPinnedModels",
				models: [
					{ provider: "faux", id: "faux-2", thinkingLevel: "high" },
					{ provider: "faux", id: "faux-1" },
				],
			}),
		);
		const push = await waitForPush(frames, "daemon_info_changed");
		// Position is meaning (the head is a fresh Session's default) and the
		// level round-trips verbatim, so a reorder cannot change what a pin
		// means.
		expect(push.pinnedModels).toEqual([
			{ provider: "faux", id: "faux-2", name: expect.any(String), thinkingLevel: "high" },
			{ provider: "faux", id: "faux-1", name: expect.any(String) },
		]);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).enabledModels).toEqual([
			"faux/faux-2:high",
			"faux/faux-1",
		]);

		ws.close();
	});

	it("setPinnedModels is a proposal: unresolvable entries are filtered, duplicates deduped", async () => {
		const { agentDir, a } = makeProjectRoots();
		mkdirSync(agentDir, { recursive: true });
		const modelRuntime = await makeFauxRuntime();
		const { port } = await startDaemon({ agentDir, allow: [a], modelRuntime });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		await waitForReply(
			frames,
			send(ws, {
				verb: "setPinnedModels",
				models: [
					{ provider: "faux", id: "ghost" },
					{ provider: "faux", id: "faux-1", thinkingLevel: "high" },
					{ provider: "faux", id: "faux-1", thinkingLevel: "low" },
				],
			}),
		);
		// The push is the verdict: the ghost is dropped, and the first
		// occurrence of an identity wins (position is meaning, so a later
		// duplicate cannot move it or restate its level).
		const push = await waitForPush(frames, "daemon_info_changed");
		expect(push.pinnedModels).toEqual([
			{ provider: "faux", id: "faux-1", name: expect.any(String), thinkingLevel: "high" },
		]);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).enabledModels).toEqual([
			"faux/faux-1:high",
		]);

		ws.close();
	});

	it("two sequential replacements converge on the last one", async () => {
		// A replacement is state, not a delta: the last write wins, and a retried
		// one is idempotent. (Two clients replacing concurrently is the accepted
		// stale-replace window — see docs/host/runtime.md.)
		const { agentDir, a } = makeProjectRoots();
		mkdirSync(agentDir, { recursive: true });
		const modelRuntime = await makeFauxRuntime();
		const { port } = await startDaemon({ agentDir, allow: [a], modelRuntime });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const first = send(ws, {
			verb: "setPinnedModels",
			models: [
				{ provider: "faux", id: "faux-1" },
				{ provider: "faux", id: "faux-2" },
			],
		});
		expect((await waitForReply(frames, first)).ok).toBe(true);
		const second = send(ws, {
			verb: "setPinnedModels",
			models: [{ provider: "faux", id: "faux-2" }],
		});
		expect((await waitForReply(frames, second)).ok).toBe(true);
		await waitForReply(frames, send(ws, { verb: "setPinnedModels", models: [{ provider: "faux", id: "faux-2" }] }));

		await waitFor(
			frames,
			(f) =>
				f.kind === "daemon_info_changed" &&
				(f.pinnedModels as Array<{ id: string }>).map((m) => m.id).join(",") === "faux-2",
		);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).enabledModels).toEqual(["faux/faux-2"]);

		ws.close();
	});

	it("rejects a malformed pinned replacement", async () => {
		const { agentDir, a } = makeProjectRoots();
		mkdirSync(agentDir, { recursive: true });
		const modelRuntime = await makeFauxRuntime();
		const { port } = await startDaemon({ agentDir, allow: [a], modelRuntime });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const oversize = Array.from({ length: MAX_PINNED_MODELS + 1 }, (_, index) => ({
			provider: "faux",
			id: `m${index}`,
		}));
		const badFrames: Array<[Record<string, unknown>, RegExp]> = [
			[{ verb: "setPinnedModels" }, /Invalid `models`/],
			[{ verb: "setPinnedModels", models: "faux/faux-1" }, /Invalid `models`/],
			[{ verb: "setPinnedModels", models: [{ provider: "faux" }] }, /Invalid `models`/],
			[{ verb: "setPinnedModels", models: [{ provider: "", id: "faux-1" }] }, /Invalid `models`/],
			[
				{ verb: "setPinnedModels", models: [{ provider: "faux", id: "faux-1", thinkingLevel: "ultra" }] },
				/Invalid `models`/,
			],
			[{ verb: "setPinnedModels", models: oversize }, /Too many pinned models/],
		];
		for (const [frame, errorRe] of badFrames) {
			const reply = (await waitForReply(frames, send(ws, frame))) as unknown as {
				ok: boolean;
				failure?: { kind: string; message: string };
			};
			expect(reply.ok).toBe(false);
			expect(refusalOf(reply)).toMatch(errorRe);
		}
		// Nothing was written: shape is validated before the scope is touched.
		const savedPath = join(agentDir, "settings.json");
		expect(
			existsSync(savedPath) ? JSON.parse(readFileSync(savedPath, "utf-8")).enabledModels : undefined,
		).toBeUndefined();

		ws.close();
	});

	it("an empty replacement clears the pinned scope", async () => {
		const { agentDir, a } = makeProjectRoots();
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["faux-1"] }));
		const modelRuntime = await makeFauxRuntime();
		const { port } = await startDaemon({ agentDir, allow: [a], modelRuntime });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		await waitForReply(frames, send(ws, { verb: "setPinnedModels", models: [] }));
		const push = await waitForPush(frames, "daemon_info_changed");
		expect(push.pinnedModels).toEqual([]);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).enabledModels).toBeUndefined();

		ws.close();
	});

	it("rejects duplicate ids and shared session storage at startup", async () => {
		const { agentDir, a } = makeProjectRoots();
		await expect(new Daemon().start({ agentDir, allow: [a, a] })).rejects.toThrow(/Duplicate project id/);
		// A Project id is the first URL path segment; a root asset of the same
		// name would win over the route and make the page unreachable.
		await expect(new Daemon().start({ agentDir, allow: [`assets=${a}`] })).rejects.toThrow(/reserved/);
		await expect(new Daemon().start({ agentDir, allow: [`x=${a}`, `y=${a}`] })).rejects.toThrow(
			/share a session storage directory/,
		);
	});

	it("rejects invalid and missing allow entries at startup", async () => {
		const { agentDir, a } = makeProjectRoots();
		await expect(new Daemon().start({ agentDir, allow: [join(a, "nope")] })).rejects.toThrow(/does not exist/);
		await expect(new Daemon().start({ agentDir, allow: [`@latest=${a}`] })).rejects.toThrow(/Invalid project id/);
		await expect(new Daemon().start({ agentDir, allow: [`..=${a}`] })).rejects.toThrow(/Invalid project id/);
	});

	it("derives a Project id from the directory basename verbatim", async () => {
		const { root, agentDir } = makeProjectRoots();
		const ascii = join(root, "43_Multimodal.Detection");
		const unicode = join(root, "项目");
		mkdirSync(ascii, { recursive: true });
		mkdirSync(unicode, { recursive: true });
		const { port } = await startDaemon({ agentDir, allow: [ascii, unicode] });
		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const id = send(ws, { verb: "getDaemonInfo" });
		const reply = (await waitForReply(frames, id)) as unknown as {
			ok: boolean;
			projects: Array<{ id: string }>;
		};
		expect(reply.ok).toBe(true);
		expect(reply.projects.map((p) => p.id).sort()).toEqual(["43_Multimodal.Detection", "项目"].sort());

		ws.close();
	});
});

describe("daemon: session scan containment", () => {
	it("omits a session symlink that escapes the Project namespace", async () => {
		const { root, agentDir, a } = makeProjectRoots();
		// A real session file outside the Project's session namespace.
		writeSessionAt(join(root, "outside", "secret.jsonl"), "outside-id", a);
		const dir = sessionDirFor(a, agentDir);
		mkdirSync(dir, { recursive: true });
		symlinkSync(join(root, "outside", "secret.jsonl"), join(dir, "leak.jsonl"));

		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const reply = (await waitForReply(frames, send(ws, { verb: "listSessions", projectId }))) as unknown as {
			sessions: Array<{ stem: string }>;
		};
		expect(reply.sessions.some((s) => s.stem === "leak")).toBe(false);

		ws.close();
	});

	it("omits an escaping symlink from the startup session-id conflict scan", async () => {
		const { root, agentDir, a } = makeProjectRoots();
		// Both files claim the same session id; the escaping one must not be
		// counted as a second address (which would refuse startup).
		writeSessionFile(a, agentDir, "same-id", "2026-01-01T00-00-00-000Z_real");
		writeSessionAt(join(root, "outside", "secret.jsonl"), "same-id", a);
		const dir = sessionDirFor(a, agentDir);
		symlinkSync(join(root, "outside", "secret.jsonl"), join(dir, "leak.jsonl"));

		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const reply = (await waitForReply(frames, send(ws, { verb: "listSessions", projectId }))) as unknown as {
			sessions: Array<{ stem: string }>;
		};
		expect(reply.sessions.map((s) => s.stem)).toContain("2026-01-01T00-00-00-000Z_real");
		expect(reply.sessions.some((s) => s.stem === "leak")).toBe(false);

		ws.close();
	});
});

describe("daemon: session activation", () => {
	it("newSession attaches, lists as active/unflushed, and is addressable", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		const id = send(ws, { verb: "newSession", projectId, text: "hello", operationId: "op-1" });
		const reply = (await waitForReply(frames, id)) as unknown as {
			ok: boolean;
			session: SessionRef;
			generation: number;
		};
		expect(reply.ok).toBe(true);
		expect(reply.session.projectId).toBe(projectId);
		expect(reply.session.stem).toContain(reply.session.sessionId);
		const sync = (await waitForPush(frames, "replace")) as Record<string, unknown>;
		// One attachment: the reply names the generation the initial-sync frame
		// carries, and the frame carries the creation's operation id — the
		// attribution the Daemon hands to the attach, not a Connection field.
		expect(reply.generation).toBe(sync.generation);
		expect(sync.operationId).toBe("op-1");

		const listId = send(ws, { verb: "listQueue" });
		const list = (await waitForReply(frames, listId)) as unknown as {
			sessions: Array<{ sessionId: string; stem: string; location: string }>;
		};
		expect(list.sessions).toHaveLength(1);
		expect(list.sessions[0].sessionId).toBe(reply.session.sessionId);
		// The first prompt placed the Session in Inbox.
		expect(list.sessions[0].location).toBe("inbox");

		ws.close();
	});

	it("listQueue previews the live document's latest message and activity", async () => {
		const { agentDir, a } = makeProjectRoots();
		const entries: Document["entries"] = {
			m1: {
				id: "m1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01Z",
				kind: "message",
				role: "user",
				isSealed: true,
				ord: 0,
				content: [{ type: "text", text: "first prompt" }],
			},
			m2: {
				id: "m2",
				parentId: "m1",
				timestamp: "2026-01-01T00:00:02Z",
				kind: "message",
				role: "assistant",
				isSealed: true,
				ord: 1,
				content: [
					{ type: "thinking", thinking: "weighing the options", thinkingSignature: undefined, redacted: false },
					{ type: "text", text: "latest reply" },
				],
			},
		};
		const factory: (opts: SessionRuntimeOptions) => Promise<Manager> = async (opts) => {
			const stub = makeStubManager({ ...opts, entries, sessionId: "sess-live-preview" });
			stubs.set(stub.sessionId, stub);
			return stub.manager;
		};
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(factory) });
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		const id = send(ws, { verb: "newSession", projectId, text: "first prompt", operationId: "op-1" });
		await waitForReply(frames, id);

		const listId = send(ws, { verb: "listQueue" });
		const reply = (await waitForReply(frames, listId)) as unknown as {
			sessions: Array<{
				firstMessageText?: string;
				lastMessageText?: string;
				lastActivityAt?: string;
				lastUserActivity?: string;
				lastAgentActivity?: string;
				lastAgentText?: string;
			}>;
		};
		expect(reply.sessions[0]?.firstMessageText).toBe("first prompt");
		expect(reply.sessions[0]?.lastMessageText).toBe("latest reply");
		expect(reply.sessions[0]?.lastActivityAt).toBe("2026-01-01T00:00:02Z");
		// The role clocks are what the row's time slot reads: the run clock from
		// the human, the recency clock from the agent.
		expect(reply.sessions[0]?.lastUserActivity).toBe("2026-01-01T00:00:01Z");
		expect(reply.sessions[0]?.lastAgentActivity).toBe("2026-01-01T00:00:02Z");
		// The status line reads the agent's words; the answer wins over the
		// thinking that preceded it in the same message.
		expect(reply.sessions[0]?.lastAgentText).toBe("latest reply");

		ws.close();
	});

	it("shows the agent's thinking when it has not written an answer yet", async () => {
		const { agentDir, a } = makeProjectRoots();
		const entries: Document["entries"] = {
			m1: {
				id: "m1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01Z",
				kind: "message",
				role: "user",
				isSealed: true,
				ord: 0,
				content: [{ type: "text", text: "first prompt" }],
			},
			m2: {
				id: "m2",
				parentId: "m1",
				timestamp: "2026-01-01T00:00:02Z",
				kind: "message",
				role: "assistant",
				isSealed: true,
				ord: 1,
				content: [
					{
						type: "thinking",
						// One preview line: newlines collapse and the tail is clamped.
						thinking: "reading the sidebar\nand the launcher",
						thinkingSignature: undefined,
						redacted: false,
					},
				],
			},
		};
		const factory: (opts: SessionRuntimeOptions) => Promise<Manager> = async (opts) => {
			const stub = makeStubManager({ ...opts, entries, sessionId: "sess-live-thinking" });
			stubs.set(stub.sessionId, stub);
			return stub.manager;
		};
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(factory) });
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		const id = send(ws, { verb: "newSession", projectId, text: "first prompt", operationId: "op-1" });
		await waitForReply(frames, id);

		const listId = send(ws, { verb: "listQueue" });
		const reply = (await waitForReply(frames, listId)) as unknown as {
			sessions: Array<{ lastAgentText?: string }>;
		};
		expect(reply.sessions[0]?.lastAgentText).toBe("reading the sidebar and the launcher");

		ws.close();
	});

	it("two newSession calls yield two independent sessions", async () => {
		const { agentDir, a } = makeProjectRoots();
		let factoryCalls = 0;
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				factoryCalls++;
				return makeStubManager(opts ?? {}).manager;
			}),
		});
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		const first = (await waitForReply(
			frames,
			send(ws, { verb: "newSession", projectId, text: "one", operationId: "op-1" }),
		)) as unknown as {
			session: SessionRef;
		};
		const second = (await waitForReply(
			frames,
			send(ws, { verb: "newSession", projectId, text: "two", operationId: "op-1" }),
		)) as unknown as {
			session: SessionRef;
		};

		expect(first.session.stem).not.toBe(second.session.stem);
		expect(first.session.sessionId).not.toBe(second.session.sessionId);
		expect(factoryCalls).toBe(2);

		ws.close();
	});

	it("newSession admits the first prompt before the attach", async () => {
		const { agentDir, a } = makeProjectRoots();
		const stubRef: { current: StubManager | null } = { current: null };
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				const stub = makeStubManager(opts ?? {});
				stubRef.current = stub;
				return stub.manager;
			}),
		});
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		const id = send(ws, { verb: "newSession", projectId, text: "hello world", operationId: "op-1" });
		const reply = (await waitForReply(frames, id)) as unknown as { ok: boolean; session: SessionRef };
		expect(reply.ok).toBe(true);
		// The initial sync the client navigates into follows the attach.
		await waitForPush(frames, "replace");

		const stub = stubRef.current;
		expect(stub).not.toBeNull();
		expect(stub!.handles.admittedTexts()).toEqual(["hello world"]);
		// Admission precedes the attach (ADR 12 slice): the daemon admits the
		// prompt, then attaches the connection.
		expect(stub!.handles.events()).toEqual(["admit", "attach"]);

		ws.close();
	});

	it("newSession applies the picked model and attachments before the admission", async () => {
		const { agentDir, a } = makeProjectRoots();
		const stubRef: { current: StubManager | null } = { current: null };
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				const stub = makeStubManager(opts ?? {});
				stubRef.current = stub;
				return stub.manager;
			}),
		});
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();
		const image = { type: "image", mimeType: "image/png", data: "aGk=" };

		const id = send(ws, {
			verb: "newSession",
			projectId,
			text: "look at this",
			operationId: "op-1",
			images: [image],
			model: { provider: "p", modelId: "m" },
			thinkingLevel: "high",
		});
		const reply = (await waitForReply(frames, id)) as unknown as { ok: boolean; session: SessionRef };
		expect(reply.ok).toBe(true);

		const stub = stubRef.current!;
		// The model is applied first (the first turn runs on it), then the
		// thinking level, then the prompt with its attachments is admitted,
		// then the connection attaches into the already-streaming turn.
		expect(stub.handles.setModelCalls()).toEqual([{ provider: "p", modelId: "m" }]);
		expect(stub.handles.setThinkingLevelCalls()).toEqual(["high"]);
		expect(stub.handles.admittedCalls()).toEqual([{ text: "look at this", images: [image] }]);
		expect(stub.handles.events()).toEqual(["model", "level", "admit", "attach"]);

		ws.close();
	});

	it("an unknown newSession model disposes the fresh activation", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port, daemon } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(
				async (opts) =>
					makeStubManager({
						...(opts ?? {}),
						setModelError: new Error("Model not found: p/m"),
					}).manager,
			),
		});
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		const id = send(ws, {
			verb: "newSession",
			projectId,
			text: "hi",
			operationId: "op-1",
			model: { provider: "p", modelId: "m" },
		});
		const reply = (await waitForReply(frames, id)) as unknown as {
			ok: boolean;
			failure?: { kind: string; message: string };
		};
		expect(reply.ok).toBe(false);
		expect(refusalOf(reply)).toContain("Model not found");
		// Nothing survives: the activation was disposed, not left for idle GC.
		expect(await daemon.listQueue()).toHaveLength(0);

		ws.close();
	});

	it("a refused admission disposes the fresh activation", async () => {
		const { agentDir, a } = makeProjectRoots();
		let refuseAdmission = true;
		const { port, daemon } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(
				async (opts) =>
					makeStubManager({
						...(opts ?? {}),
						admitError: refuseAdmission ? new Error("no model selected") : undefined,
					}).manager,
			),
		});
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		const id = send(ws, { verb: "newSession", projectId, text: "hello", operationId: "op-1" });
		const reply = (await waitForReply(frames, id)) as unknown as {
			ok: boolean;
			failure?: { kind: string; message: string };
		};
		expect(reply.ok).toBe(false);
		expect(refusalOf(reply)).toContain("no model selected");
		// No empty session survives: the activation was disposed, not left for
		// idle GC.
		expect(await daemon.listQueue()).toHaveLength(0);

		// A later retry works (the address was released cleanly).
		refuseAdmission = false;
		const ws2 = await openClient(port);
		const frames2 = collectFrames(ws2);
		const retry = (await waitForReply(
			frames2,
			send(ws2, { verb: "newSession", projectId, text: "hello", operationId: "op-1" }),
		)) as unknown as { ok: boolean };
		expect(retry.ok).toBe(true);
		ws2.close();

		ws.close();
	});

	it("rejects newSession without text", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port, daemon } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(stubMediator()),
		});
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		const badFrames: Array<[Record<string, unknown>, RegExp]> = [
			[{ verb: "newSession", projectId }, /Missing `text`/],
			[{ verb: "newSession", projectId, text: "  " }, /Missing `text`/],
			// An unattributed creation is refused: the operation id is what the
			// client's selection owner attributes the initial sync with.
			[{ verb: "newSession", projectId, text: "hi" }, /Missing `operationId`/],
			// Malformed optional fields are rejected before anything is created.
			[{ verb: "newSession", projectId, text: "hi", operationId: "op-1", images: "nope" }, /Invalid `images`/],
			[
				{ verb: "newSession", projectId, text: "hi", operationId: "op-1", model: { provider: 1, modelId: "m" } },
				/Invalid `model`/,
			],
			[{ verb: "newSession", projectId, text: "hi", operationId: "op-1", model: "p/m" }, /Invalid `model`/],
			[
				{ verb: "newSession", projectId, text: "hi", operationId: "op-1", thinkingLevel: 42 },
				/Invalid `thinkingLevel`/,
			],
		];
		for (const [frame, errorRe] of badFrames) {
			const reply = (await waitForReply(frames, send(ws, frame))) as unknown as {
				ok: boolean;
				failure?: { kind: string; message: string };
			};
			expect(reply.ok).toBe(false);
			expect(refusalOf(reply)).toMatch(errorRe);
		}
		// Nothing was created — text is a precondition, not an option.
		expect(await daemon.listQueue()).toHaveLength(0);

		ws.close();
	});

	it("openSession shares one activation across connections and reattaches after detach", async () => {
		const { agentDir, a } = makeProjectRoots();
		let factoryCalls = 0;
		const stubRef: { current: StubManager | null } = { current: null };
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				factoryCalls++;
				const stub = makeStubManager(opts ?? {});
				stubRef.current = stub;
				return stub.manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "durable-1");

		const ws1 = await openClient(port);
		const frames1 = collectFrames(ws1);
		const open1 = send(ws1, { verb: "openSession", projectId, stem });
		expect((await waitForReply(frames1, open1)).ok).toBe(true);
		await waitForPush(frames1, "replace");

		// A second connection to the same address converges on the same runtime.
		const ws2 = await openClient(port);
		const frames2 = collectFrames(ws2);
		const open2 = send(ws2, { verb: "openSession", projectId, stem });
		expect((await waitForReply(frames2, open2)).ok).toBe(true);
		await waitForPush(frames2, "replace");
		expect(factoryCalls).toBe(1);

		// A patch from the shared activation reaches both attached tabs.
		const stub = stubRef.current;
		if (!stub) throw new Error("stub not created");
		const before1 = frames1.length;
		const before2 = frames2.length;
		stub.handles.emitPatch({ ops: [{ op: "replace", path: "/status/isStreaming", value: true }] });
		await settle();
		expect(frames1.length).toBeGreaterThan(before1);
		expect(frames2.length).toBeGreaterThan(before2);

		// Detach ws1: its own lazy patch stream stops, ws2 keeps receiving.
		expect((await waitForReply(frames1, send(ws1, { verb: "detach" }))).ok).toBe(true);
		const afterDetach = frames1.length;
		stub.handles.emitPatch({ ops: [{ op: "replace", path: "/status/isStreaming", value: false }] });
		await settle();
		expect(frames1.length).toBe(afterDetach);

		// Re-opening the address reuses the live activation (no new Manager).
		const reopen = send(ws1, { verb: "openSession", projectId, stem });
		expect((await waitForReply(frames1, reopen)).ok).toBe(true);
		await waitForPush(frames1, "replace");
		expect(factoryCalls).toBe(1);

		ws1.close();
		ws2.close();
	});

	it("rejects unknown projects, unknown stems, and escaping stems", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId: "nope", stem: "x" }))).ok).toBe(
			false,
		);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem: "missing" }))).ok).toBe(
			false,
		);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem: "../escape" }))).ok).toBe(
			false,
		);

		ws.close();
	});

	it("a failed open leaves the previous attachment intact", async () => {
		const { agentDir, a } = makeProjectRoots();
		const stubRef: { current: StubManager | null } = { current: null };
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				const stub = makeStubManager(opts ?? {});
				stubRef.current = stub;
				return stub.manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "keep-1");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		await waitForPush(frames, "replace");

		// The client restores its previous address on a failed open, which is
		// only correct if the server kept the old attachment alive.
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem: "missing" }))).ok).toBe(
			false,
		);
		const stub = stubRef.current;
		if (!stub) throw new Error("stub not created");
		const before = frames.length;
		stub.handles.emitPatch({ ops: [{ op: "replace", path: "/status/isStreaming", value: true }] });
		await settle();
		expect(frames.length).toBeGreaterThan(before);

		ws.close();
	});

	it("rejects duplicate session ids across the session namespaces at startup", async () => {
		const { agentDir, a } = makeProjectRoots();
		// Two durable files whose headers share one session id.
		writeSessionFile(a, agentDir, "dup-id", "2026-01-01T00-00-00-000Z_first");
		writeSessionFile(a, agentDir, "dup-id", "2026-01-01T00-00-01-000Z_second");

		await expect(new Daemon().start({ agentDir, allow: [a] })).rejects.toThrow(/Duplicate session id/);
	});

	it("refuses a second open claiming an already-registered session id", async () => {
		const { agentDir, a } = makeProjectRoots();
		// Distinct file headers (so the startup scan passes); the stub reports one
		// session id for both addresses, exercising the open-time owner check.
		const first = writeSessionFile(a, agentDir, "hdr-first", "2026-01-01T00-00-00-000Z_first");
		writeSessionFile(a, agentDir, "hdr-second", "2026-01-01T00-00-01-000Z_second");

		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			// Both files' headers claim `dup-id`; the stub mirrors that so the
			// daemon's single-owner check is exercised (the stub does not read
			// the file header itself).
			runtimeFactory: runtimeFactoryOf(
				async (opts) => makeStubManager({ ...(opts ?? {}), sessionId: "dup-id" }).manager,
			),
		});
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem: first }))).ok).toBe(true);
		const conflict = await waitForReply(
			frames,
			send(ws, { verb: "openSession", projectId, stem: "2026-01-01T00-00-01-000Z_second" }),
		);
		expect(conflict.ok).toBe(false);

		ws.close();
	});

	// ── shutdown drain ──────────────────────────────────────────────────

	it("a manager factory that completes after shutdown can neither register an activation nor leak its manager", async () => {
		const { agentDir, a } = makeProjectRoots();
		let releaseFactory: () => void = () => {};
		const factoryGate = new Promise<void>((resolve) => {
			releaseFactory = resolve;
		});
		const stubRef: { current: StubManager | null } = { current: null };
		let factoryCalls = 0;
		const { port, daemon } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				factoryCalls++;
				await factoryGate;
				const stub = makeStubManager(opts ?? {});
				stubRef.current = stub;
				return stub.manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "durable-shutdown");

		const ws = await openClient(port);
		send(ws, { verb: "openSession", projectId, stem });
		// The creation is in flight (the factory is gated).
		await settle();
		expect(factoryCalls).toBe(1);
		expect(await daemon.listQueue()).toHaveLength(0);

		ws.close();
		// Shutdown while the factory is still pending: the drain parks on the
		// in-flight creation instead of clearing the registry and returning.
		const disposePromise = daemon.dispose();
		await settle(100);
		expect(await daemon.listQueue()).toHaveLength(0);

		// The factory completes after shutdown. The registration must be
		// refused — nothing appears in the active snapshot — and the Manager
		// it produced must be disposed, not leaked.
		releaseFactory();
		await disposePromise;
		await settle();
		expect(await daemon.listQueue()).toHaveLength(0);
		expect(stubRef.current?.handles.disposed()).toBe(true);

		// Idempotent: the afterEach drain runs dispose again.
		await expect(daemon.dispose()).resolves.toBeUndefined();
	}, 10000);

	it("a fresh-session factory that completes after shutdown is disposed inside the drain", async () => {
		const { agentDir, a } = makeProjectRoots();
		let releaseFactory: () => void = () => {};
		const factoryGate = new Promise<void>((resolve) => {
			releaseFactory = resolve;
		});
		const stubRef: { current: StubManager | null } = { current: null };
		const { port, daemon } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				await factoryGate;
				const stub = makeStubManager(opts ?? {});
				stubRef.current = stub;
				const original = stub.manager;
				// A disposal that takes real time: before the fix, register refused
				// with a fire-and-forget disposal, so the drain returned while the
				// late Manager was still shutting down.
				return {
					...original,
					dispose: async () => {
						await new Promise((r) => setTimeout(r, 30));
						await original.dispose();
					},
				} as Manager;
			}),
		});
		const projectId = basename(a).toLowerCase();

		const ws = await openClient(port);
		send(ws, { verb: "newSession", projectId, text: "hello", operationId: "op-1" });
		await settle();
		// The fresh-session creation is in flight (the factory is gated) and
		// has no address yet — there is nothing in the active snapshot for the
		// drain to see.
		expect(await daemon.listQueue()).toHaveLength(0);

		ws.close();
		const disposePromise = daemon.dispose();
		await settle(100);

		// The factory completes after shutdown: the tracked creation disposes
		// the Manager it produced, and the drain cannot return before that
		// disposal finishes.
		releaseFactory();
		await disposePromise;
		expect(stubRef.current?.handles.disposed()).toBe(true);
		expect(await daemon.listQueue()).toHaveLength(0);
	}, 10000);

	it("dispose disposes every live manager exactly once and admits nothing afterwards", async () => {
		const { agentDir, a } = makeProjectRoots();
		const disposals: string[] = [];
		const { port, daemon } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				const stub = makeStubManager(opts ?? {});
				const original = stub.manager;
				const counting = {
					...original,
					dispose: async () => {
						disposals.push(stub.sessionId);
						await original.dispose();
					},
				} as Manager;
				stubs.set(stub.sessionId, stub);
				return counting;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem1 = writeSessionFile(a, agentDir, "drain-1");
		const stem2 = writeSessionFile(a, agentDir, "drain-2");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem: stem1 }))).ok).toBe(true);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem: stem2 }))).ok).toBe(true);
		// Browsing is inert: an opened session is not a queue row, so
		// admit work on both to make them observable in the queue.
		expect((await waitForReply(frames, send(ws, { verb: "prompt", text: "hi" }))).ok).toBe(true);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem: stem1 }))).ok).toBe(true);
		expect((await waitForReply(frames, send(ws, { verb: "prompt", text: "hi" }))).ok).toBe(true);
		expect(await daemon.listQueue()).toHaveLength(2);

		ws.close();
		await daemon.dispose();
		await daemon.dispose();

		expect(disposals).toHaveLength(2);
		expect(new Set(disposals).size).toBe(2);
		expect(await daemon.listQueue()).toHaveLength(0);
	}, 10000);
});

describe("daemon: idle GC", () => {
	it("collects a detached durable activation after the idle delay", async () => {
		const { agentDir, a } = makeProjectRoots();
		let factoryCalls = 0;
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			idleGcMs: 40,
			unflushedIdleGcMs: 40,
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				factoryCalls++;
				return makeStubManager(opts ?? {}).manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "gc-1");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		await waitForPush(frames, "replace");
		expect((await waitForReply(frames, send(ws, { verb: "detach" }))).ok).toBe(true);

		// Let the GC fire, then observe the empty active snapshot.
		await settle(150);
		const listId = send(ws, { verb: "listQueue" });
		const list = (await waitForReply(frames, listId)) as unknown as { sessions: unknown[] };
		expect(list.sessions).toEqual([]);
		// GC disposes the runtime; it never deletes the session file.
		expect(existsSync(join(sessionDirFor(a, agentDir), `${stem}.jsonl`))).toBe(true);

		// Reopening rebuilds the activation from the file.
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		await waitForPush(frames, "replace");
		expect(factoryCalls).toBe(2);

		ws.close();
	});

	it("does not collect an attached activation", async () => {
		const { agentDir, a } = makeProjectRoots();
		let factoryCalls = 0;
		const stubRef: { current: StubManager | null } = { current: null };
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			idleGcMs: 40,
			unflushedIdleGcMs: 40,
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				factoryCalls++;
				const stub = makeStubManager(opts ?? {});
				stubRef.current = stub;
				return stub.manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "gc-2");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		await waitForPush(frames, "replace");

		await settle(150);
		expect(stubRef.current?.handles.disposed()).toBe(false);
		// Browsing is inert: an opened session holds no queue row —
		// the activation's existence is the factory/dispose observable, not a
		// queue membership.
		const listId = send(ws, { verb: "listQueue" });
		const list = (await waitForReply(frames, listId)) as unknown as { sessions: unknown[] };
		expect(list.sessions).toHaveLength(0);
		expect(factoryCalls).toBe(1);

		ws.close();
	});

	it("reserves the address during disposal so a concurrent open cannot duplicate the runtime", async () => {
		const { agentDir, a } = makeProjectRoots();
		let factoryCalls = 0;
		let signalDisposeStarted!: () => void;
		const disposeStarted = new Promise<void>((r) => {
			signalDisposeStarted = r;
		});
		let releaseDispose!: () => void;
		const disposeGate = new Promise<void>((r) => {
			releaseDispose = r;
		});
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			idleGcMs: 20,
			unflushedIdleGcMs: 20,
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				factoryCalls++;
				const stub = makeStubManager(opts ?? {});
				const originalDispose = stub.manager.dispose.bind(stub.manager);
				stub.manager.dispose = async () => {
					signalDisposeStarted();
					await disposeGate;
					await originalDispose();
				};
				return stub.manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "gc-race");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		await waitForPush(frames, "replace");
		expect((await waitForReply(frames, send(ws, { verb: "detach" }))).ok).toBe(true);

		// GC fires and blocks inside disposal.
		await disposeStarted;

		// An open during disposal must wait for the reservation rather than
		// create a second Manager for the same address (architecture.md §7 exclusivity).
		const openId = send(ws, { verb: "openSession", projectId, stem });
		await settle(80);
		expect(frames.some((f) => (f as { id?: string }).id === openId)).toBe(false);
		expect(factoryCalls).toBe(1);

		releaseDispose();
		expect((await waitForReply(frames, openId)).ok).toBe(true);
		expect(factoryCalls).toBe(2);

		ws.close();
	});

	it("collects an entry-bearing unflushed activation only after the longer cap", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			idleGcMs: 40,
			unflushedIdleGcMs: 300,
			// Entry-bearing document: the stub session file is never written, so
			// the activation holds non-durable entries only the long cap protects.
			runtimeFactory: runtimeFactoryOf(
				async (opts) =>
					makeStubManager({
						...(opts ?? {}),
						entries: {
							m1: {
								id: "m1",
								parentId: null,
								timestamp: "2026-01-01T00:00:00Z",
								kind: "message",
								role: "user",
								isSealed: true,
								ord: 0,
								content: [],
							},
						},
					}).manager,
			),
		});
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		expect(
			(await waitForReply(frames, send(ws, { verb: "newSession", projectId, text: "hello", operationId: "op-1" })))
				.ok,
		).toBe(true);
		expect((await waitForReply(frames, send(ws, { verb: "detach" }))).ok).toBe(true);

		// Past the short idle delay: the longer unflushed cap still holds.
		await settle(150);
		let list = (await waitForReply(frames, send(ws, { verb: "listQueue" }))) as unknown as {
			sessions: unknown[];
		};
		expect(list.sessions).toHaveLength(1);

		// Past the longer cap: collected (entries were never durable).
		await settle(400);
		list = (await waitForReply(frames, send(ws, { verb: "listQueue" }))) as unknown as {
			sessions: unknown[];
		};
		expect(list.sessions).toEqual([]);

		ws.close();
	});

	it("does not collect a streaming activation; collects it once it settles", async () => {
		const { agentDir, a } = makeProjectRoots();
		const stubRef: { current: StubManager | null } = { current: null };
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			idleGcMs: 40,
			unflushedIdleGcMs: 40,
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				const stub = makeStubManager(opts ?? {});
				stubRef.current = stub;
				return stub.manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "gc-stream");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		await waitForPush(frames, "replace");

		const stub = stubRef.current;
		if (!stub) throw new Error("stub not created");
		// Admit work so the queue holds the row: Inbox, and running while the
		// runtime streams.
		expect((await waitForReply(frames, send(ws, { verb: "prompt", text: "hi" }))).ok).toBe(true);
		stub.handles.setStreaming(true);
		expect((await waitForReply(frames, send(ws, { verb: "detach" }))).ok).toBe(true);

		// The idle timer fires but re-arms while the session is streaming.
		await settle(150);
		const list = (await waitForReply(frames, send(ws, { verb: "listQueue" }))) as unknown as {
			sessions: Array<{ stem: string; location: string; activity?: unknown }>;
		};
		expect(list.sessions).toHaveLength(1);
		expect(list.sessions[0].location).toBe("inbox");
		expect(list.sessions[0].activity).toEqual({ kind: "responding" });
		expect(stub.handles.disposed()).toBe(false);

		// Settling releases the re-armed timer — and the queue row survives the
		// collection: idle collection removes the runtime, never the placement.
		stub.handles.setStreaming(false);
		stub.handles.settle();
		await settle(150);
		const settled = (await waitForReply(frames, send(ws, { verb: "listQueue" }))) as unknown as {
			sessions: Array<{ stem: string; location: string; activity?: unknown }>;
		};
		expect(stub.handles.disposed()).toBe(true);
		expect(settled.sessions).toHaveLength(1);
		expect(settled.sessions[0].location).toBe("inbox");
		expect(settled.sessions[0].activity).toBeUndefined();

		ws.close();
	});

	it("does not pin an activation when the socket closes mid-open", async () => {
		const { agentDir, a } = makeProjectRoots();
		let signalFactory!: () => void;
		const factoryCalled = new Promise<void>((r) => {
			signalFactory = r;
		});
		let releaseFactory!: () => void;
		const factoryGate = new Promise<void>((r) => {
			releaseFactory = r;
		});
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			idleGcMs: 40,
			unflushedIdleGcMs: 40,
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				signalFactory();
				await factoryGate;
				return makeStubManager(opts ?? {}).manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "gc-dead");

		const ws = await openClient(port);
		send(ws, { verb: "openSession", projectId, stem });
		await factoryCalled;

		// Close while the activation is still being created. The close handler
		// runs before the open resumes, so the attach must be skipped rather
		// than pin the activation with a dead Connection forever.
		const closed = new Promise<void>((r) => ws.on("close", r));
		ws.close();
		await closed;
		await settle(50);
		releaseFactory();
		await settle(250);

		const ws2 = await openClient(port);
		const frames2 = collectFrames(ws2);
		const list = (await waitForReply(frames2, send(ws2, { verb: "listQueue" }))) as unknown as {
			sessions: unknown[];
		};
		expect(list.sessions).toEqual([]);

		ws2.close();
	});
});

describe("daemon: setSessionLocation(archive)", () => {
	it("terminates the activation (even mid-stream), drops it from the active snapshot, and allows a fresh open", async () => {
		const { agentDir, a } = makeProjectRoots();
		let factoryCalls = 0;
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				factoryCalls++;
				const stub = makeStubManager(opts ?? {});
				stubs.set(stub.sessionId, stub);
				return stub.manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "kill-1");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		const stub = [...stubs.values()][stubs.size - 1];
		expect(stub).toBeDefined();

		// A close is a kill, not a GC: mid-stream must not defer it.
		stub!.handles.setStreaming(true);
		const closeId = send(ws, { verb: "setSessionLocation", projectId, stem, location: "archive" });
		expect((await waitForReply(frames, closeId)).ok).toBe(true);
		expect(stub!.handles.disposed()).toBe(true);

		// The move invalidates the Project's cached history (the row changed
		// group); the history file survives, because archived history stays
		// browsable.
		await waitFor(
			frames,
			(f) =>
				f.kind === "queue_changed" && f.mode === "delta" && (f.invalidateHistory as string[]).includes(projectId),
		);
		expect(existsSync(join(sessionDirFor(a, agentDir), `${stem}.jsonl`))).toBe(true);

		// Archiving again is legal (a dormant move is a storage write) and
		// re-opening resumes fresh.
		expect(
			(await waitForReply(frames, send(ws, { verb: "setSessionLocation", projectId, stem, location: "archive" })))
				.ok,
		).toBe(true);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		await waitForPush(frames, "replace");
		expect(factoryCalls).toBe(2);

		ws.close();
	});

	it("rejects unknown projects and stems with no session at all; a dormant file closes", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const dormantStem = writeSessionFile(a, agentDir, "kill-2");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const unknownProject = (await waitForReply(
			frames,
			send(ws, { verb: "setSessionLocation", projectId: "nope", stem: "anything", location: "archive" }),
		)) as unknown as RpcReply & { failure?: { message: string } };
		expect(unknownProject.ok).toBe(false);
		expect(refusalOf(unknownProject)).toContain("Unknown project");

		// A dormant session (a file, never activated) archives legally: the
		// storage write is the whole operation.
		const dormant = await waitForReply(
			frames,
			send(ws, { verb: "setSessionLocation", projectId, stem: dormantStem, location: "archive" }),
		);
		expect(dormant.ok).toBe(true);

		// A stem with no session at all is still an error.
		const ghost = (await waitForReply(
			frames,
			send(ws, { verb: "setSessionLocation", projectId, stem: "ghost", location: "archive" }),
		)) as unknown as RpcReply & { failure?: { message: string } };
		expect(ghost.ok).toBe(false);
		expect(refusalOf(ghost)).toContain("No such session");

		ws.close();
	});

	it("severs attached connections without stalling the registry", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const stem1 = writeSessionFile(a, agentDir, "kill-3");
		const stem2 = writeSessionFile(a, agentDir, "kill-4");

		// Two connections share one activation; one kills it.
		const killer = await openClient(port);
		const killerFrames = collectFrames(killer);
		expect((await waitForReply(killerFrames, send(killer, { verb: "openSession", projectId, stem: stem1 }))).ok).toBe(
			true,
		);
		const victim = await openClient(port);
		const victimFrames = collectFrames(victim);
		expect((await waitForReply(victimFrames, send(victim, { verb: "openSession", projectId, stem: stem1 }))).ok).toBe(
			true,
		);

		expect(
			(
				await waitForReply(
					killerFrames,
					send(killer, { verb: "setSessionLocation", projectId, stem: stem1, location: "archive" }),
				)
			).ok,
		).toBe(true);

		// The still-"attached" victim can navigate away and detach afterwards:
		// the severed mapping must not arm GC on the disposed activation or
		// reject the switch.
		expect((await waitForReply(victimFrames, send(victim, { verb: "openSession", projectId, stem: stem2 }))).ok).toBe(
			true,
		);
		await waitForPush(victimFrames, "replace");
		expect((await waitForReply(victimFrames, send(victim, { verb: "detach" }))).ok).toBe(true);

		killer.close();
		victim.close();
	});

	it("detaches attached connections and pushes session_closed before the archive reply", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "kill-notify");

		const killer = await openClient(port);
		const killerFrames = collectFrames(killer);
		expect((await waitForReply(killerFrames, send(killer, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		const victim = await openClient(port);
		const victimFrames = collectFrames(victim);
		expect((await waitForReply(victimFrames, send(victim, { verb: "openSession", projectId, stem }))).ok).toBe(true);

		const closeId = send(killer, { verb: "setSessionLocation", projectId, stem, location: "archive" });
		const closed = (await waitForPush(victimFrames, "session_closed")) as {
			projectId?: string;
			stem?: string;
		};
		expect(closed.projectId).toBe(projectId);
		expect(closed.stem).toBe(stem);

		// The killer is detached and notified too, and the terminal frame
		// precedes the close reply the killer is waiting on.
		await waitForPush(killerFrames, "session_closed");
		const idxClosed = killerFrames.findIndex((f) => (f as Record<string, unknown>).kind === "session_closed");
		const idxReply = killerFrames.findIndex((f) => (f as Record<string, unknown>).id === closeId);
		expect(idxClosed).toBeGreaterThanOrEqual(0);
		expect(idxClosed).toBeLessThan(idxReply);

		// The attachment is severed server-side: a session command from the
		// victim fails deterministically instead of reaching the disposed
		// Manager, and the victim can still navigate elsewhere afterwards.
		const promptReply = (await waitForReply(
			victimFrames,
			send(victim, { verb: "prompt", text: "late" }),
		)) as unknown as RpcReply & { failure?: { message: string } };
		expect(promptReply.ok).toBe(false);
		expect(refusalOf(promptReply)).toContain("no session attached");
		const other = writeSessionFile(a, agentDir, "kill-notify-2");
		expect((await waitForReply(victimFrames, send(victim, { verb: "openSession", projectId, stem: other }))).ok).toBe(
			true,
		);

		killer.close();
		victim.close();
	});

	it("waits for a pending activation creation instead of reporting not-active", async () => {
		const { agentDir, a } = makeProjectRoots();
		let releaseFactory: () => void = () => {};
		const factoryGate = new Promise<void>((resolve) => {
			releaseFactory = resolve;
		});
		const created: StubManager[] = [];
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				await factoryGate;
				const stub = makeStubManager(opts ?? {});
				created.push(stub);
				return stub.manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "kill-pending");

		const opener = await openClient(port);
		const openerFrames = collectFrames(opener);
		const openId = send(opener, { verb: "openSession", projectId, stem });
		await settle();
		// The creation is in flight (the factory is gated); the archive arrives
		// now. Before the fix it saw no registered activation and answered
		// "not active" immediately, leaving the address live right after a
		// successful close.
		const closer = await openClient(port);
		const closerFrames = collectFrames(closer);
		const closeId = send(closer, { verb: "setSessionLocation", projectId, stem, location: "archive" });
		await settle(100);
		expect(closerFrames.find((f) => (f as Record<string, unknown>).id === closeId)).toBeUndefined();

		releaseFactory();
		// Whichever order the two continuations resume in, the kill reaches the
		// activation the creation built: the close succeeds, the Manager is
		// disposed, and a racing open either attaches before the kill or
		// re-reserves a fresh activation afterwards.
		expect((await waitForReply(openerFrames, openId)).ok).toBe(true);
		const closeReply = await waitForReply(closerFrames, closeId);
		expect(closeReply.ok).toBe(true);
		expect(created[0].handles.disposed()).toBe(true);

		opener.close();
		closer.close();
	}, 10000);

	it("re-reserves an open that loses the race with a completing close", async () => {
		const { agentDir, a } = makeProjectRoots();
		let releaseDispose: () => void = () => {};
		const disposeGate = new Promise<void>((resolve) => {
			releaseDispose = resolve;
		});
		let factoryCalls = 0;
		let disposeCalls = 0;
		const created: StubManager[] = [];
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				factoryCalls++;
				const stub = makeStubManager(opts ?? {});
				created.push(stub);
				const original = stub.manager;
				// Gate the first disposal only: the close parks mid-collection, so
				// the racing open must wait the collection out and re-reserve.
				const gated = {
					...original,
					dispose: async () => {
						disposeCalls++;
						if (disposeCalls === 1) await disposeGate;
						await original.dispose();
					},
				} as Manager;
				return gated;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "kill-race");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const openId = send(ws, { verb: "openSession", projectId, stem });
		expect((await waitForReply(frames, openId)).ok).toBe(true);

		// The move collects the live activation; its disposal is gated, so the
		// move parks mid-collection with the address still reserved.
		const closeId = send(ws, { verb: "setSessionLocation", projectId, stem, location: "archive" });
		await settle();
		// The open arrives while the collection holds the address: it must not
		// attach the collecting record — it waits the collection out.
		const reopenId = send(ws, { verb: "openSession", projectId, stem });
		await settle(100);
		expect(frames.find((f) => (f as Record<string, unknown>).id === closeId)).toBeUndefined();
		expect(frames.find((f) => (f as Record<string, unknown>).id === reopenId)).toBeUndefined();

		releaseDispose();
		expect((await waitForReply(frames, closeId)).ok).toBe(true);
		// The collection released the address, so the waiting open re-reserved:
		// a fresh Manager is built and attached, not the disposed one.
		expect((await waitForReply(frames, reopenId)).ok).toBe(true);
		expect(factoryCalls).toBe(2);
		expect(created[0].handles.disposed()).toBe(true);
		expect(created[1].handles.events()).toContain("attach");

		ws.close();
	}, 10000);
});

describe("daemon: trashSession", () => {
	it("trashes a dormant session: the file moves under the reserved prefix and leaves discovery", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "arch-1");
		const dir = sessionDirFor(a, agentDir);

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const before = (await waitForReply(frames, send(ws, { verb: "listSessions", projectId }))) as unknown as {
			sessions: Array<{ stem: string }>;
		};
		expect(before.sessions.map((s) => s.stem)).toContain(stem);

		// No activation: the stop is a no-op and only the move happens.
		expect((await waitForReply(frames, send(ws, { verb: "trashSession", projectId, stem }))).ok).toBe(true);
		expect(existsSync(join(dir, `${stem}.jsonl`))).toBe(false);
		expect(existsSync(join(dir, ".trash", `${stem}.jsonl`))).toBe(true);

		// The Project notice tells the browser the page the row just left is
		// stale; the rows themselves come from a query.
		await waitFor(
			frames,
			(f) =>
				f.kind === "queue_changed" && f.mode === "delta" && (f.invalidateHistory as string[]).includes(projectId),
		);
		const after = (await waitForReply(frames, send(ws, { verb: "listSessions", projectId }))) as unknown as {
			sessions: Array<{ stem: string }>;
		};
		expect(after.sessions.map((s) => s.stem)).not.toContain(stem);

		// Nothing is left to trash for that address.
		const again = (await waitForReply(
			frames,
			send(ws, { verb: "trashSession", projectId, stem }),
		)) as unknown as RpcReply & { failure?: { message: string } };
		expect(again.ok).toBe(false);
		expect(refusalOf(again)).toContain("no file to trash");

		ws.close();
	});

	it("closes a live session before moving its file, even mid-stream", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "arch-2");
		const dir = sessionDirFor(a, agentDir);

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		const stub = [...stubs.values()][stubs.size - 1];
		expect(stub).toBeDefined();
		stub!.handles.setStreaming(true);

		expect((await waitForReply(frames, send(ws, { verb: "trashSession", projectId, stem }))).ok).toBe(true);
		expect(stub!.handles.disposed()).toBe(true);
		expect(existsSync(join(dir, ".trash", `${stem}.jsonl`))).toBe(true);
		await waitFor(
			frames,
			(f) =>
				f.kind === "queue_changed" && f.mode === "delta" && (f.invalidateHistory as string[]).includes(projectId),
		);

		ws.close();
	});

	it("pushes session_closed to a connection attached to the trashed session", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "arch-notify");

		const viewer = await openClient(port);
		const viewerFrames = collectFrames(viewer);
		expect((await waitForReply(viewerFrames, send(viewer, { verb: "openSession", projectId, stem }))).ok).toBe(true);

		// The trash comes from another socket; the attached viewer must learn
		// the runtime ended, not discover it on its next command.
		const archiver = await openClient(port);
		const archiverFrames = collectFrames(archiver);
		expect((await waitForReply(archiverFrames, send(archiver, { verb: "trashSession", projectId, stem }))).ok).toBe(
			true,
		);

		const closed = (await waitForPush(viewerFrames, "session_closed")) as {
			projectId?: string;
			stem?: string;
		};
		expect(closed.projectId).toBe(projectId);
		expect(closed.stem).toBe(stem);
		const late = (await waitForReply(
			viewerFrames,
			send(viewer, { verb: "renameSession", name: "x" }),
		)) as unknown as RpcReply & { failure?: { message: string } };
		expect(late.ok).toBe(false);
		expect(refusalOf(late)).toContain("no session attached");

		viewer.close();
		archiver.close();
	});

	it("stops an unflushed session and reports that there was no file to trash", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const created = (await waitForReply(
			frames,
			send(ws, { verb: "newSession", projectId, text: "hello", operationId: "op-1" }),
		)) as unknown as {
			session: SessionRef;
		};
		const reply = (await waitForReply(
			frames,
			send(ws, { verb: "trashSession", projectId, stem: created.session.stem }),
		)) as unknown as RpcReply & { failure?: { message: string } };
		expect(reply.ok).toBe(false);
		expect(refusalOf(reply)).toContain("no file to trash");

		// The stop is unconditional: the failed move does not skip it.
		const stub = [...stubs.values()][stubs.size - 1];
		expect(stub!.handles.disposed()).toBe(true);
		await waitFor(
			frames,
			(f) =>
				f.kind === "queue_changed" && f.mode === "delta" && (f.invalidateHistory as string[]).includes(projectId),
		);

		ws.close();
	});

	it("waits for a pending activation creation, then disposes and moves the file", async () => {
		const { agentDir, a } = makeProjectRoots();
		let releaseFactory: () => void = () => {};
		const factoryGate = new Promise<void>((resolve) => {
			releaseFactory = resolve;
		});
		const created: StubManager[] = [];
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(async (opts) => {
				await factoryGate;
				const stub = makeStubManager(opts ?? {});
				created.push(stub);
				return stub.manager;
			}),
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "arch-pending");
		const dir = sessionDirFor(a, agentDir);

		const opener = await openClient(port);
		const openerFrames = collectFrames(opener);
		const openId = send(opener, { verb: "openSession", projectId, stem });
		await settle();
		// The creation is in flight; the trash arrives now. Before the fix it
		// saw no registered activation, moved the file immediately, and the
		// completing creation registered a Manager for a trashed address.
		const archiver = await openClient(port);
		const archiverFrames = collectFrames(archiver);
		const archiveId = send(archiver, { verb: "trashSession", projectId, stem });
		await settle(100);
		expect(archiverFrames.find((f) => (f as Record<string, unknown>).id === archiveId)).toBeUndefined();
		// The move waits with the verb: the file is still at its address.
		expect(existsSync(join(dir, `${stem}.jsonl`))).toBe(true);

		releaseFactory();
		expect((await waitForReply(openerFrames, openId)).ok).toBe(true);
		expect((await waitForReply(archiverFrames, archiveId)).ok).toBe(true);
		// The creation's activation was disposed and the file moved after it.
		expect(created[0].handles.disposed()).toBe(true);
		expect(existsSync(join(dir, `${stem}.jsonl`))).toBe(false);
		expect(existsSync(join(dir, ".trash", `${stem}.jsonl`))).toBe(true);

		opener.close();
		archiver.close();
	}, 10000);

	it("never discovers a trashed file and excludes it from the startup id-conflict scan", async () => {
		const { agentDir, a } = makeProjectRoots();
		const live = writeSessionFile(a, agentDir, "arch-dup");
		// A manual copy into the reserved prefix: same session id as the live
		// file, so a scan that enumerated the trash would hard-fail startup.
		const dir = sessionDirFor(a, agentDir);
		mkdirSync(join(dir, ".trash"), { recursive: true });
		writeSessionAt(join(dir, ".trash", "2026-01-01T00-00-00-000Z_arch-copy.jsonl"), "arch-dup", a);

		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const page = (await waitForReply(frames, send(ws, { verb: "listSessions", projectId }))) as unknown as {
			sessions: Array<{ stem: string }>;
		};
		expect(page.sessions.map((s) => s.stem)).toEqual([live]);

		ws.close();
	});

	it("rejects the reserved trash stem and unknown projects", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "arch-3");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const unknown = (await waitForReply(
			frames,
			send(ws, { verb: "trashSession", projectId: "nope", stem }),
		)) as unknown as RpcReply & { failure?: { message: string } };
		expect(unknown.ok).toBe(false);
		expect(refusalOf(unknown)).toContain("Unknown project");

		const reserved = (await waitForReply(
			frames,
			send(ws, { verb: "trashSession", projectId, stem: `.trash/${stem}` }),
		)) as unknown as RpcReply & { failure?: { message: string } };
		expect(reserved.ok).toBe(false);
		expect(refusalOf(reserved)).toContain("reserved");

		ws.close();
	});
});

describe("daemon: session listing", () => {
	it("paginates by the compound cursor and reports the unflushed active session", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();

		// Two durable files with distinct mtimes.
		const older = writeSessionFile(a, agentDir, "older", "2026-01-01T00-00-00-000Z_older");
		await settle(20);
		const newer = writeSessionFile(a, agentDir, "newer", "2026-01-01T00-00-01-000Z_newer");

		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const page1Id = send(ws, { verb: "listSessions", projectId, max: 1 });
		const page1 = (await waitForReply(frames, page1Id)) as unknown as {
			sessions: Array<{ stem: string }>;
			hasMore: boolean;
			nextCursor?: { sortTimeMs: number; stem: string };
		};
		expect(page1.sessions).toHaveLength(1);
		expect(page1.sessions[0].stem).toBe(newer);
		expect(page1.hasMore).toBe(true);
		expect(page1.nextCursor).toBeDefined();

		const page2Id = send(ws, { verb: "listSessions", projectId, max: 1, cursor: page1.nextCursor });
		const page2 = (await waitForReply(frames, page2Id)) as unknown as {
			sessions: Array<{ stem: string }>;
			hasMore: boolean;
		};
		expect(page2.sessions.map((s) => s.stem)).toEqual([older]);
		expect(page2.hasMore).toBe(false);

		// An unflushed session with admitted work is included as a normal row —
		// and queued as busy.
		const newId = send(ws, { verb: "newSession", projectId, text: "hello", operationId: "op-1" });
		const created = (await waitForReply(frames, newId)) as unknown as { session: SessionRef };
		const allId = send(ws, { verb: "listSessions", projectId });
		const all = (await waitForReply(frames, allId)) as unknown as {
			sessions: Array<{ stem: string; location: string; running?: unknown; sessionId: string }>;
		};
		const createdRow = all.sessions.find((s) => s.stem === created.session.stem);
		expect(createdRow).toBeDefined();
		expect(createdRow?.location).toBe("inbox");
		expect(createdRow?.sessionId).toBe(created.session.sessionId);

		ws.close();
	});

	it("lists the Project's own directory, and one spawner's children on the hint", async () => {
		// History is the Project's own directory, so a spawned Session is never in
		// a page — otherwise a page would spend its rows on children the sidebar
		// hides. The hint names a spawner and reads exactly that one directory.
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();

		const spawner = writeSessionFile(a, agentDir, "spawner", "2026-01-01T00-00-00-000Z_spawner");
		const child = writeSessionFile(a, agentDir, "child", `${spawner}/task_1`);
		const grandchild = writeSessionFile(a, agentDir, "grandchild", `${child}/task_2`);

		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const page = (await waitForReply(frames, send(ws, { verb: "listSessions", projectId }))) as unknown as {
			sessions: Array<{ stem: string }>;
			hasMore: boolean;
		};
		expect(page.sessions.map((session) => session.stem)).toEqual([spawner]);
		expect(page.hasMore).toBe(false);

		const children = (await waitForReply(
			frames,
			send(ws, { verb: "listSessions", projectId, parentStem: spawner }),
		)) as unknown as { sessions: Array<{ stem: string }>; hasMore: boolean; nextCursor?: unknown };
		expect(children.sessions.map((session) => session.stem)).toEqual([child]);
		// A directory is not a page: the fan-out is the whole answer.
		expect(children.hasMore).toBe(false);
		expect(children.nextCursor).toBeUndefined();

		// One level only: the child's own children are the child's hint to read.
		const grandchildren = (await waitForReply(
			frames,
			send(ws, { verb: "listSessions", projectId, parentStem: child }),
		)) as unknown as { sessions: Array<{ stem: string }> };
		expect(grandchildren.sessions.map((session) => session.stem)).toEqual([grandchild]);

		// An address with no directory is an empty answer, not a failure: a child
		// that never spawned anything is the normal case.
		const empty = (await waitForReply(
			frames,
			send(ws, { verb: "listSessions", projectId, parentStem: "2026-01-01T00-00-00-000Z_silent" }),
		)) as unknown as { ok: boolean; sessions: unknown[] };
		expect(empty.ok).toBe(true);
		expect(empty.sessions).toEqual([]);

		ws.close();
	});

	it("reports the latest message and last activity from a durable file", async () => {
		const { agentDir, a } = makeProjectRoots();
		const stem = "2026-01-01T00-00-00-000Z_durable-latest";
		const file = join(sessionDirFor(a, agentDir), `${stem}.jsonl`);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "durable-latest",
					timestamp: "2026-01-01T00:00:00Z",
					cwd: a,
				}),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01Z",
					message: { role: "user", content: "first prompt", timestamp: 0 },
				}),
				JSON.stringify({
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: "2026-01-01T00:00:02Z",
					message: { role: "assistant", content: [{ type: "text", text: "latest reply" }], timestamp: 0 },
				}),
				// A trailing tool result must not become the preview.
				JSON.stringify({
					type: "message",
					id: "m3",
					parentId: "m2",
					timestamp: "2026-01-01T00:00:03Z",
					message: {
						role: "toolResult",
						toolCallId: "t1",
						toolName: "read",
						content: [{ type: "text", text: "tool output" }],
						timestamp: 0,
					},
				}),
			].join("\n")}\n`,
		);

		const { port } = await startDaemon({ agentDir, allow: [a] });
		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const projectId = basename(a).toLowerCase();

		const id = send(ws, { verb: "listSessions", projectId });
		const reply = (await waitForReply(frames, id)) as unknown as {
			sessions: Array<{
				stem: string;
				firstMessageText?: string;
				lastMessageText?: string;
				lastActivityAt?: string;
				lastUserActivity?: string;
				lastAgentActivity?: string;
				lastAgentText?: string;
			}>;
		};
		const row = reply.sessions.find((s) => s.stem === stem);
		expect(row?.firstMessageText).toBe("first prompt");
		// The trailing tool result is skipped; the assistant reply is the preview.
		expect(row?.lastMessageText).toBe("latest reply");
		// Activity tracks every entry, including the tool result.
		expect(row?.lastActivityAt).toBe("2026-01-01T00:00:03Z");
		// The role clocks skip it: the row's run clock counts from the human's
		// message, its recency clock from the agent's.
		expect(row?.lastUserActivity).toBe("2026-01-01T00:00:01Z");
		expect(row?.lastAgentActivity).toBe("2026-01-01T00:00:02Z");
		// The status line keeps the agent's words: the tool result has none.
		expect(row?.lastAgentText).toBe("latest reply");

		ws.close();
	});

	it("paginates equal-mtime files by the stem tiebreak without skipping or repeating", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const dir = sessionDirFor(a, agentDir);
		const stemA = writeSessionFile(a, agentDir, "eq-a-id", "eq-a");
		const stemB = writeSessionFile(a, agentDir, "eq-b-id", "eq-b");
		// Force identical ordering values so only the stem tiebreak separates
		// the two rows (architecture.md §2, the compound cursor).
		const t = new Date(1_700_000_000_000);
		utimesSync(join(dir, `${stemA}.jsonl`), t, t);
		utimesSync(join(dir, `${stemB}.jsonl`), t, t);

		const ws = await openClient(port);
		const frames = collectFrames(ws);

		const page1 = (await waitForReply(frames, send(ws, { verb: "listSessions", projectId, max: 1 }))) as unknown as {
			sessions: Array<{ stem: string }>;
			hasMore: boolean;
			nextCursor?: { sortTimeMs: number; stem: string };
		};
		expect(page1.sessions.map((s) => s.stem)).toEqual([stemB]); // stem descending
		expect(page1.hasMore).toBe(true);
		expect(page1.nextCursor?.stem).toBe(stemB);

		const page2 = (await waitForReply(
			frames,
			send(ws, { verb: "listSessions", projectId, max: 1, cursor: page1.nextCursor }),
		)) as unknown as { sessions: Array<{ stem: string }>; hasMore: boolean };
		expect(page2.sessions.map((s) => s.stem)).toEqual([stemA]);
		expect(page2.hasMore).toBe(false);

		ws.close();
	});

	it("broadcasts a history notice for the Project and a queue delta for admitted work", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({ agentDir, allow: [a], runtimeFactory: runtimeFactoryOf(stubMediator()) });
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "chg-1");

		// An unattached launcher tab must still receive the broadcasts.
		const launcher = await openClient(port);
		const launcherFrames = collectFrames(launcher);

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		await waitForPush(frames, "replace");

		// Rename invalidates the Project's cached history; no page is pushed.
		const renameId = send(ws, { verb: "renameSession", name: "renamed" });
		expect((await waitForReply(frames, renameId)).ok).toBe(true);
		const notice = (await waitFor(
			frames,
			(f) =>
				f.kind === "queue_changed" && f.mode === "delta" && (f.invalidateHistory as string[]).includes(projectId),
		)) as { invalidateHistory: string[] };
		expect(notice.invalidateHistory).toContain(projectId);

		// Admitted work reaches the launcher's queue: the delta carries the
		// placed row, not the whole queue.
		expect((await waitForReply(frames, send(ws, { verb: "prompt", text: "hi" }))).ok).toBe(true);
		const delta = (await waitFor(
			launcherFrames,
			(f) =>
				f.kind === "queue_changed" &&
				f.mode === "delta" &&
				(f.upsert as Array<{ stem: string }>).some((row) => row.stem === stem),
		)) as { upsert: unknown[] };
		expect(delta.upsert).toHaveLength(1);

		ws.close();
		launcher.close();
	});
});

describe("daemon: queue publication (host/runtime.md §Queue publication)", () => {
	it("sends a baseline snapshot first and then at most one delta per interval", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(stubMediator()),
			queuePublishIntervalMs: 400,
		});
		const projectId = basename(a).toLowerCase();
		const first = writeSessionFile(a, agentDir, "q-1");
		const second = writeSessionFile(a, agentDir, "q-2");
		const third = writeSessionFile(a, agentDir, "q-3");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const deltas = () => frames.filter((f) => (f as { mode?: string }).mode === "delta");

		// The Connection's first queue frame is its baseline, revision included.
		const snapshot = (await waitFor(frames, (f) => f.kind === "queue_changed" && f.mode === "snapshot")) as {
			revision: number;
			sessions: Array<{ stem: string }>;
		};
		expect(snapshot.revision).toBe(0);
		expect(snapshot.sessions).toEqual([]);

		// Warm-up: the first change outside the cooldown publishes immediately.
		expect(
			(
				await waitForReply(
					frames,
					send(ws, { verb: "setSessionLocation", projectId, stem: first, location: "inbox" }),
				)
			).ok,
		).toBe(true);
		await waitFor(frames, (f) => f.kind === "queue_changed" && f.mode === "delta");
		expect(deltas()).toHaveLength(1);

		// Two changes inside one cooldown: one delta carries both changed rows
		// and advances the revision by exactly one.
		expect(
			(
				await waitForReply(
					frames,
					send(ws, { verb: "setSessionLocation", projectId, stem: second, location: "later" }),
				)
			).ok,
		).toBe(true);
		expect(
			(
				await waitForReply(
					frames,
					send(ws, { verb: "setSessionLocation", projectId, stem: third, location: "inbox" }),
				)
			).ok,
		).toBe(true);
		await waitFor(frames, () => deltas().length === 2);
		const delta = deltas()[1] as {
			revision: number;
			upsert: Array<{ stem: string; location: string }>;
			remove: unknown[];
		};
		expect(delta.revision).toBe(2);
		expect(delta.upsert.map((row) => `${row.stem}:${row.location}`).sort()).toEqual([
			`${second}:later`,
			`${third}:inbox`,
		]);
		expect(delta.remove).toEqual([]);
		expect(deltas()).toHaveLength(2);

		ws.close();
	});

	it("publishes a user's placement without waiting out the interval", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(stubMediator()),
			// A minute of cooldown: only the user-gesture floor can publish here.
			queuePublishIntervalMs: 60_000,
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "q-user");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const deltas = () => frames.filter((f) => (f as { mode?: string }).mode === "delta");
		await waitFor(frames, (f) => f.kind === "queue_changed" && f.mode === "snapshot");

		// The first placement is eligible immediately and closes the interval.
		expect(
			(await waitForReply(frames, send(ws, { verb: "setSessionLocation", projectId, stem, location: "inbox" }))).ok,
		).toBe(true);
		await waitFor(frames, () => deltas().length === 1);

		// Parking is the user's own gesture: its row must move now, not at the
		// next five-second boundary.
		const parkedAt = Date.now();
		expect(
			(await waitForReply(frames, send(ws, { verb: "setSessionLocation", projectId, stem, location: "later" }))).ok,
		).toBe(true);
		await waitFor(
			frames,
			(f) =>
				f.kind === "queue_changed" &&
				f.mode === "delta" &&
				(f.upsert as Array<{ stem: string; location: string }>).some(
					(row) => row.stem === stem && row.location === "later",
				),
			2_000,
		);
		expect(Date.now() - parkedAt).toBeLessThan(2_000);

		ws.close();
	});

	it("forwards a settle immediately while queue publication is cooling down", async () => {
		const { agentDir, a } = makeProjectRoots();
		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			runtimeFactory: runtimeFactoryOf(stubMediator()),
			queuePublishIntervalMs: 60_000,
		});
		const projectId = basename(a).toLowerCase();
		const stem = writeSessionFile(a, agentDir, "q-c");

		const ws = await openClient(port);
		const frames = collectFrames(ws);
		const deltas = () => frames.filter((f) => (f as { mode?: string }).mode === "delta");
		expect((await waitForReply(frames, send(ws, { verb: "openSession", projectId, stem }))).ok).toBe(true);
		const stub = [...stubs.values()][stubs.size - 1];
		expect(stub).toBeDefined();

		// Admission places the row in Inbox and publishes the immediate first
		// delta; the interval then closes for a minute.
		expect((await waitForReply(frames, send(ws, { verb: "prompt", text: "hi" }))).ok).toBe(true);
		await waitFor(frames, (f) => f.kind === "queue_changed" && f.mode === "delta");
		const published = deltas().length;

		// A settle is an occurrence: it crosses immediately with its outcome, so a
		// short run is reported even though no running row was ever published.
		stub!.handles.setStreaming(true);
		stub!.handles.settle();
		const settled = (await waitFor(frames, (f) => f.kind === "session_settled")) as {
			session: { stem: string };
			outcome: string;
		};
		expect(settled.session.stem).toBe(stem);
		expect(settled.outcome).toBe("completed");
		expect(deltas()).toHaveLength(published);

		ws.close();
	});
});

describe("daemon: http static serving", () => {
	it("rejects a literal ../ request that resolves outside webRoot", async () => {
		const { root, agentDir, a } = makeProjectRoots();
		const webRoot = join(root, "web");
		mkdirSync(webRoot, { recursive: true });
		writeFileSync(join(webRoot, "index.html"), "<html></html>");
		// A sibling directory sharing webRoot's string prefix — exactly what a
		// non-boundary `startsWith` containment check would let through once
		// join() resolves the `..` component.
		mkdirSync(join(root, "webx"), { recursive: true });
		writeFileSync(join(root, "webx", "secret.txt"), "secret");

		const { port } = await startDaemon({
			agentDir,
			allow: [a],
			webRoot,
			runtimeFactory: runtimeFactoryOf(stubMediator()),
		});

		const rejected = await rawHttpRequest(port, "/assets/../../webx/secret.txt");
		expect(rejected.status).toBe(403);
		expect(rejected.body).not.toContain("secret");

		// Sanity: a real asset still serves.
		const ok = await rawHttpRequest(port, "/index.html");
		expect(ok.status).toBe(200);
	});
});
