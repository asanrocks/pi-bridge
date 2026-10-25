// ADR 09/11 integration tests: initial sync through the wired stack (Manager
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
	Patch,
	PatchMessage,
	PrefixCursor,
	ReplaceMessage,
	SessionRef,
} from "../../src/core/index.ts";
import { Connection } from "../../src/host/connection.ts";
import type { ConnectionHandle } from "../../src/host/index.ts";
import * as host from "../../src/host/index.ts";
import {
	attachManager,
	collectFrames,
	createWsPair,
	managerVerbs,
	mockDaemonVerbs,
	mockSessionRef,
	waitFor,
	waitForFrame,
} from "./conn-helpers.ts";
import type { BridgeHarness } from "./harness.ts";
import { createBridgeHarness } from "./harness.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Collecting handle for raw (no-WebSocket) Manager attachment. */
class FrameCollector implements ConnectionHandle {
	frames: Array<PatchMessage | ReplaceMessage> = [];
	patches: Patch[] = [];
	onPatch(patch: Patch): void {
		this.patches.push(patch);
	}
	onInitialSync(frame: PatchMessage | ReplaceMessage): void {
		this.frames.push(frame);
	}
}

/** Committed entries of an initial-sync document, in ord order. */
function committedOf(doc: Document): Entry[] {
	return Object.values(doc.entries)
		.filter((e) => !e.id.startsWith("pending:") && e.ord !== undefined)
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

	it("does not retain a handle whose initial sync throws", async () => {
		const bh = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("Reply.")],
		});
		harnesses.push(bh);

		const ref = { projectId: "proj", sessionId: bh.manager.liveSessionId, stem: mockSessionRef.stem };
		let patches = 0;
		const abandoned: ConnectionHandle = {
			onPatch: () => {
				patches += 1;
			},
			onInitialSync: () => {
				throw new Error("sink refused the snapshot");
			},
		};
		// The attach never completed, so its owner has no handle it could release:
		// the Manager must drop it itself instead of broadcasting to a dead sink.
		expect(() => bh.manager.addConnection(abandoned, ref)).toThrow(/sink refused/);

		await bh.manager.prompt("go");
		expect(patches).toBe(0);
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
		await attachManager(connA, bh.manager, ref);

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
		await attachManager(connB, bh.manager, ref, cursor);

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

	it("an invalid cursor (bad anchor) receives a full replacement", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const pair = await createWsPair();
		const frames = collectFrames(pair.clientWs);
		const conn = new Connection(pair.serverWs, managerVerbs(bh.manager), null, false);
		await attachManager(conn, bh.manager, mockSessionRef, {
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
		const conn = new Connection(pair.serverWs, managerVerbs(bh.manager), null, false);
		await attachManager(conn, bh.manager, mockSessionRef);
		const firstReplace = (await waitForFrame(frames, (f) => (f as { kind?: string }).kind === "replace")) as {
			document: Document;
		};
		// Snapshot of the pre-turn committed set (ids are immutable).
		const bootstrapIds = new Set(committedNonSystemIds(firstReplace.document));

		// Start a turn, wait until the assistant provisional exists.
		pair.clientWs.send(
			JSON.stringify({
				id: "1",
				verb: "prompt",
				target: { projectId: mockSessionRef.projectId, stem: mockSessionRef.stem },
				text: "go",
			}),
		);
		await waitFor(() => bh.manager.document.entries["pending:message"] !== undefined, 5000, "pending:message");

		// A second connection attaching mid-term gets the provisional
		// skeletons — later streaming appends target paths inside them.
		const pair2 = await createWsPair();
		const frames2 = collectFrames(pair2.clientWs);
		const conn2 = new Connection(pair2.serverWs, mockDaemonVerbs, null, false);
		await attachManager(conn2, bh.manager, mockSessionRef);

		const frame = await waitForFrame(frames2, (f) => (f as { kind?: string }).kind === "replace");
		const doc = (frame as { document: Document }).document;
		expect(doc.entries["pending:message"]).toBeDefined();
		expect(doc.entries["pending:user:1"]).toBeDefined();

		// Mid-turn pairing: the frame's committed set is exactly the pre-turn
		// committed set — the in-flight messages (committed in the file, held as
		// provisionals) are represented by the pending skeletons, not duplicated.
		const frameIds = new Set(committedNonSystemIds(doc));
		expect(frameIds).toEqual(bootstrapIds);

		pair.serverWs.close();
		pair.clientWs.close();
		pair2.serverWs.close();
		pair2.clientWs.close();
	});
});

// ---------------------------------------------------------------------------
// Multiple attachments to one activation (ADR 11: no rebind, shared runtime)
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

		const daemon = new host.Daemon();
		cleanups.push(() => {
			void daemon.dispose();
		});
		await daemon.start({ agentDir, allow: [process.cwd()] });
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
			sessions: Array<{ projectId: string; sessionId: string; stem: string; active: boolean }>;
		};
		expect(reply.ok).toBe(true);
		expect(reply.sessions.length).toBe(1);
		expect(reply.sessions[0].projectId).toBe(projectId);
		expect(reply.sessions[0].sessionId).toBe("durable-id-1234");
		expect(reply.sessions[0].stem).toBe(stem);
		expect(reply.sessions[0].active).toBe(false);
	});
});
