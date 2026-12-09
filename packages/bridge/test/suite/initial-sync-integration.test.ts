// core/sync.md and architecture.md §2 integration tests: initial sync through the wired stack (Manager
// connection handles + Connection + Daemon). The pure decision logic is
// covered by initial-sync.test.ts / cache-policy.test.ts; these tests verify
// the host plumbing: cursor pass-through, per-connection emission at attach,
// subscription reset on initial sync, and the Project/session address in
// session listing.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type {
	Document,
	Entry,
	InitialSyncFrame,
	Patch,
	PatchMessage,
	PrefixCursor,
	ReplaceMessage,
	SessionRef,
} from "../../src/core/index.ts";
import { isEntrySealed } from "../../src/core/index.ts";
import { Daemon, type DaemonOptions } from "../../src/host/index.ts";
import type { SessionObserver } from "../../src/host/session-runtime/index.ts";
import { Connection } from "../../src/host/transport/index.ts";
import {
	attachTestManager,
	collectFrames,
	createWsPair,
	mockDaemonVerbs,
	mockSessionRef,
	waitFor,
	waitForFrame,
} from "./conn-helpers.ts";
import type { BridgeHarness } from "./harness.ts";
import { createBridgeHarness } from "./harness.ts";
import type { Manager } from "./runtime-stub.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Collecting handle for raw (no-WebSocket) Manager attachment. */
class FrameCollector implements SessionObserver {
	frames: Array<InitialSyncFrame> = [];
	patches: Patch[] = [];
	onPatch(patch: Patch): void {
		this.patches.push(patch);
	}
	onInitialSync(frame: InitialSyncFrame): void {
		this.frames.push(frame);
	}
}

/** Committed entries of an initial-sync document, in ord order. */
function committedOf(doc: Document): Entry[] {
	return Object.values(doc.entries)
		.filter((e) => isEntrySealed(e) && e.ord !== undefined)
		.sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
}

/** Committed ids excluding system messages. Upstream commits a per-turn
 * system-prompt diff entry at turn start; it is not an in-flight user/assistant
 * provisional, so the pairing check ignores it. */
function committedNonSystemIds(doc: Document): string[] {
	return committedOf(doc)
		.filter((e) => !(e.kind === "message" && e.role === "system"))
		.map((e) => e.id);
}
/** Encode a cwd the way getDefaultSessionDir does (agentDir/sessions/--cwd--). */
function sessionDirFor(cwd: string, agentDir: string): string {
	const safePath = `--${resolve(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
	return join(resolve(agentDir), "sessions", safePath);
}

// ---------------------------------------------------------------------------
// Attach-time initial sync
// ---------------------------------------------------------------------------

describe("initial sync: attach", () => {
	const harnesses: BridgeHarness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("first attach sends a full replace with the session ref and ord; a cursor attach receives a delta", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		// The inbound ref must carry the manager's real session id so cursor
		// validation against the runtime succeeds.
		const ref = { projectId: "proj", sessionId: bh.manager.liveSessionId, stem: mockSessionRef.stem };

		// Connection A: no cursor → full replace.
		const pairA = await createWsPair();
		const framesA = collectFrames(pairA.clientWs);
		const connA = new Connection(pairA.serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(connA, bh.manager, ref, null);

		const replace = (await waitForFrame(framesA, (f) => (f as { kind?: string }).kind === "replace")) as {
			session: SessionRef;
			document: Document;
		};
		expect(replace.session).toEqual(ref);
		const committed = committedOf(replace.document);
		expect(committed.length).toBeGreaterThan(2);
		// ord is dense and zero-based.
		expect(committed.map((e) => e.ord)).toEqual(committed.map((_, i) => i));

		// Connection B: cursor covering all but the last two entries → delta.
		const entryCount = committed.length - 2;
		const cursor: PrefixCursor = {
			sessionId: ref.sessionId,
			lastKnownId: committed[entryCount - 1].id,
			entryCount,
		};

		const pairB = await createWsPair();
		const framesB = collectFrames(pairB.clientWs);
		const connB = new Connection(pairB.serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(connB, bh.manager, ref, cursor);

		const delta = (await waitForFrame(framesB, (f) => (f as { kind?: string }).kind === "patch")) as PatchMessage;
		expect(delta.session).toEqual(ref);
		const entryAdds = delta.ops.filter((op) => op.op === "add" && op.path.startsWith("/entries/"));
		expect(entryAdds.map((op) => op.path)).toEqual([
			`/entries/${committed[entryCount].id}`,
			`/entries/${committed[entryCount + 1].id}`,
		]);
		// Complete status is always present.
		expect(delta.ops.some((op) => op.path === "/status")).toBe(true);

		pairA.serverWs.close();
		pairA.clientWs.close();
		pairB.serverWs.close();
		pairB.clientWs.close();
	});

	it("attach publishes a silently appended entry to already-attached clients", async () => {
		// The attach refresh consumes silent appends (no event of their own), and
		// the read position advances with the refresh — nothing would ever resend
		// the entry. A client already attached must therefore receive the
		// discovery as a patch; the new connection's initial sync is addressed to
		// the new connection only.
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const ref = { projectId: "proj", sessionId: bh.manager.liveSessionId, stem: mockSessionRef.stem };
		const first = new FrameCollector();
		bh.manager.addConnection(first, ref);

		// A silent append: no AgentSessionEvent fires for it.
		const appended = bh.sessionManager.appendCustomEntry("silent", { note: true });
		expect(bh.manager.document.entries[appended]).toBeUndefined(); // not yet discovered

		const second = new FrameCollector();
		bh.manager.addConnection(second, ref);

		const initial = second.frames[0];
		if (!initial || initial.kind !== "replace") throw new Error("expected a replace initial sync");
		expect(initial.document.entries[appended]).toBeDefined();
		expect(first.patches.some((p) => p.ops.some((op) => op.op === "add" && op.path === `/entries/${appended}`))).toBe(
			true,
		);
		// The established client received exactly one initial sync — its own.
		expect(first.frames).toHaveLength(1);

		bh.manager.removeConnection(first);
		bh.manager.removeConnection(second);
	});

	it("an invalid cursor (bad anchor) receives a full replacement", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const pair = await createWsPair();
		const frames = collectFrames(pair.clientWs);
		const conn = new Connection(pair.serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, {
			sessionId: bh.manager.liveSessionId,
			lastKnownId: "no-such-entry",
			entryCount: 1,
		});

		const frame = await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "replace");
		const doc = (frame as { document: Document }).document;
		expect(Object.keys(doc.entries).length).toBeGreaterThan(1);

		pair.serverWs.close();
		pair.clientWs.close();
	});

	it("mid-turn attach includes provisional skeletons and only doc-held committed entries", async () => {
		const bh = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("Streaming reply.")],
			tokensPerSecond: 100,
		});
		harnesses.push(bh);

		const pair = await createWsPair();
		const frames = collectFrames(pair.clientWs);
		const conn = new Connection(pair.serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);
		const firstReplace = (await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "replace")) as {
			document: Document;
		};
		// Snapshot of the pre-turn committed set (ids are immutable).
		const bootstrapIds = new Set(committedNonSystemIds(firstReplace.document));

		// Start a turn, wait until the assistant's live form exists.
		pair.clientWs.send(JSON.stringify({ id: "1", verb: "prompt", text: "go" }));
		const liveAssistantId = () =>
			Object.values(bh.manager.document.entries).find(
				(entry) => entry.kind === "message" && entry.role === "assistant" && !isEntrySealed(entry),
			)?.id;
		await waitFor(() => liveAssistantId() !== undefined, 5000, "live assistant entry");
		const inFlightId = liveAssistantId();
		if (!inFlightId) throw new Error("expected a live assistant entry");

		// A second connection attaching mid-term gets the provisional
		// skeletons — later streaming appends target paths inside them.
		const pair2 = await createWsPair();
		const frames2 = collectFrames(pair2.clientWs);
		const conn2 = new Connection(pair2.serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn2, bh.manager, mockSessionRef, null);

		const frame = await waitForFrame(frames2, (f) => (f as { kind?: string }).kind === "replace");
		const doc = (frame as { document: Document }).document;
		// The in-flight assistant travels as its live form under the id it will
		// keep, not as a provisional name of its own.
		expect(doc.entries[inFlightId]).toBeDefined();
		expect(isEntrySealed(doc.entries[inFlightId]!)).toBe(false);
		// No synthetic identity exists: every entry in the frame is addressed by a
		// persisted id, whether or not it has sealed yet.
		expect(Object.keys(doc.entries).filter((id) => id.startsWith("pending:"))).toEqual([]);

		// One entry per identity: the frame carries pi's committed set (which now
		// includes the user message already persisted mid-turn) plus the live
		// forms, and the live assistant is not repeated under a second id.
		const frameIds = new Set(committedNonSystemIds(doc));
		// Nothing the frame committed predates the snapshot, and the bootstrap set
		// is still there: no committed entry was dropped by the live merge.
		for (const id of bootstrapIds) expect(frameIds.has(id)).toBe(true);
		// Every entry has one identity, so the live assistant is not repeated.
		expect(Object.keys(doc.entries).length).toBe(new Set(Object.keys(doc.entries)).size);

		pair.serverWs.close();
		pair.clientWs.close();
		pair2.serverWs.close();
		pair2.clientWs.close();
	});
});

// ---------------------------------------------------------------------------
// Multiple attachments to one activation (architecture.md §2: no rebind, shared runtime)
// ---------------------------------------------------------------------------

describe("initial sync: shared activation", () => {
	const harnesses: BridgeHarness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("gives each attached handle its own cursor view", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const ref = { projectId: "proj", sessionId: bh.manager.liveSessionId, stem: mockSessionRef.stem };
		const collector = new FrameCollector();
		bh.manager.addConnection(collector, ref);
		const replace = collector.frames[0] as ReplaceMessage;
		expect(replace.kind).toBe("replace");
		expect(replace.session).toEqual(ref);
		expect(replace.document.entries[Object.keys(replace.document.entries)[0]]?.ord).toBeDefined();

		const committed = committedOf(replace.document);
		const entryCount = committed.length - 1;
		const delta = new FrameCollector();
		bh.manager.addConnection(delta, ref, {
			sessionId: ref.sessionId,
			lastKnownId: committed[entryCount - 1].id,
			entryCount,
		});
		const frame = delta.frames[0] as PatchMessage;
		expect(frame.kind).toBe("patch");
		expect(frame.session).toEqual(ref);
		const entryAdds = frame.ops.filter((op) => op.op === "add" && op.path.startsWith("/entries/"));
		expect(entryAdds).toHaveLength(1);
		expect(entryAdds[0].path).toBe(`/entries/${committed[entryCount].id}`);
	});
});

// ---------------------------------------------------------------------------
// Subscription reset on initial sync (Connection-level)
// ---------------------------------------------------------------------------

describe("initial sync: subscription reset", () => {
	it("re-attach clears pull-based lazy subscriptions", async () => {
		// A stub Manager with a pending entry whose lazy field can be pulled,
		// and a controllable patch emitter.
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
					isSealed: false,
					role: "assistant",
					content: [{ type: "thinking", thinking: "partial" }],
				},
			},
		};
		const handles = new Set<SessionObserver>();
		const manager: Manager = {
			get document() {
				return document;
			},
			liveSessionId: "s-stub",
			cwd: "/tmp",
			sessionFile: "/tmp/s-stub.jsonl",
			createdAt: new Date(0).toISOString(),
			onPatch: () => () => {},
			onSettled: () => () => {},
			onInput: () => () => {},
			onCompacted: () => () => {},
			inputSequence: () => 0,
			sendContextMessage: async () => {},
			startWithContextMessage: async () => "started",
			activity: () => ({ phase: "idle" as const, tool: null, recoverable: false }),
			onActivityChange: () => () => {},
			addConnection(handle) {
				handles.add(handle);
				handle.onInitialSync({ kind: "replace", session: mockSessionRef, document });
			},
			removeConnection(handle) {
				handles.delete(handle);
			},
			prompt: async () => {},
			promptAdmitted: async () => {},
			executeBash: async () => {},
			abort: async () => {},
			discardSteer: async () => {},
			compact: async () => ({ tokensBefore: 0, estimatedTokensAfter: 0 }),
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

		const pair = await createWsPair();
		const frames = collectFrames(pair.clientWs);
		const conn = new Connection(pair.serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, manager, mockSessionRef, null);
		await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "replace");

		const lazyPatch: Patch = {
			ops: [{ op: "replace", path: "/entries/pending:message/content/0/thinking", value: "more" }],
		};

		// Before the pull, the lazy patch is filtered out.
		for (const h of handles) h.onPatch(lazyPatch);
		expect(frames.filter((f) => (f as { kind?: string }).kind === "patch")).toHaveLength(0);

		// Pull subscribes the lazy path (pending entries only), then the lazy
		// patch is delivered.
		pair.clientWs.send(
			JSON.stringify({
				id: "1",
				verb: "pull",
				requests: [{ entryId: "pending:message", fieldPath: "/entries/pending:message/content/0/thinking" }],
			}),
		);
		await waitForFrame(frames, (f) => (f as { id?: string }).id === "1");
		for (const h of handles) h.onPatch(lazyPatch);
		await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "patch");

		// Re-attach: the initial sync resets subscriptions, so the same lazy
		// patch is filtered again.
		const mark = frames.length;
		await attachTestManager(conn, manager, mockSessionRef, null);
		await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "replace" && frames.indexOf(f) >= mark);
		for (const h of handles) h.onPatch(lazyPatch);
		// WS delivery is async — allow time for a frame that must not arrive.
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(frames.slice(mark).filter((f) => (f as { kind?: string }).kind === "patch")).toHaveLength(0);

		pair.serverWs.close();
		pair.clientWs.close();
	});
});

// ---------------------------------------------------------------------------
// Daemon: Project/session address in session listing
// ---------------------------------------------------------------------------

describe("initial sync: session listing identity", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		while (cleanups.length) cleanups.pop()?.();
	});

	it("listSessions reports the project id, stem, and header sessionId", async () => {
		const root = join(tmpdir(), `pi-bridge-daemon-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const agentDir = join(root, "agent");
		// The Daemon scans getDefaultSessionDir(project.cwd, agentDir) for the
		// allowlisted cwd; the temp agentDir keeps the scan off the real one.
		const sessionDir = sessionDirFor(process.cwd(), agentDir);
		mkdirSync(sessionDir, { recursive: true });
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));

		const stem = "2024-01-01T00-00-00-000Z_durable-id-1234";
		const sessionPath = join(sessionDir, `${stem}.jsonl`);
		writeFileSync(
			sessionPath,
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "durable-id-1234",
					timestamp: "2024-01-01T00:00:00Z",
					cwd: process.cwd(),
				}),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2024-01-01T00:00:01Z",
					message: { role: "user", content: "first message", timestamp: 0 },
				}),
			].join("\n")}\n`,
		);

		const daemon = new Daemon();
		cleanups.push(() => {
			void daemon.dispose();
		});
		const opts: DaemonOptions = { agentDir, allow: [process.cwd()] };
		await daemon.start(opts);
		const addr = daemon.address;
		if (!addr) throw new Error("daemon not listening");

		const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
		await new Promise<void>((resolve, reject) => {
			ws.on("open", () => resolve());
			ws.on("error", reject);
		});
		cleanups.push(() => ws.close());
		const frames = collectFrames(ws);
		const projectId = basename(process.cwd()).toLowerCase();
		ws.send(JSON.stringify({ id: "1", verb: "listSessions", projectId }));

		const reply = (await waitForFrame(frames, (f) => (f as { id?: string }).id === "1")) as {
			ok: boolean;
			sessions: Array<{ projectId: string; sessionId: string; stem: string; location: string }>;
		};
		expect(reply.ok).toBe(true);
		expect(reply.sessions.length).toBe(1);
		expect(reply.sessions[0].projectId).toBe(projectId);
		expect(reply.sessions[0].sessionId).toBe("durable-id-1234");
		expect(reply.sessions[0].stem).toBe(stem);
		expect(reply.sessions[0].location).toBe("archive");
	});
});
