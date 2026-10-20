import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_IMAGE_BASE64_LENGTH, MAX_IMAGES_PER_MESSAGE } from "../../src/core/index.ts";
import { Connection } from "../../src/host/connection.ts";
import {
	collectFrames,
	createWsPair,
	mockDaemonVerbs,
	mockSessionRef,
	waitForFrame,
	waitForOpen,
} from "./conn-helpers.ts";
import type { BridgeHarness } from "./harness.ts";
import { createBridgeHarness } from "./harness.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Connection + Daemon", () => {
	const harnesses: BridgeHarness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	// ── barrier on attach ────────────────────────────────────────────────

	it("sends the selection barrier on attach, carrying the session and operation id", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn.attach(bh.manager, mockSessionRef, "select-7");

		const barrier = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "selection");
		expect(barrier).toBeDefined();
		const frame = barrier as Record<string, unknown>;
		expect(frame.selectionId).toBe("select-7");
		const session = frame.session as Record<string, unknown>;
		expect(session.projectId).toBe("proj");
		expect(session.stem).toBe("2024-01-01_s1");
		expect(session.sessionId).toBe(mockSessionRef.sessionId);

		// An attach without a selection reports null, not undefined absence.
		const conn2 = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn2.attach(bh.manager, mockSessionRef);
		const bare = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.kind === "selection" && r.selectionId === null;
		});
		expect(bare).toBeDefined();
		conn2.detach();

		serverWs.close();
		clientWs.close();
	});

	// ── prompt via RPC ───────────────────────────────────────────────────

	it("handles prompt RPC and runs the turn", async () => {
		const bh = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("Hello from faux!")],
		});
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn.attach(bh.manager, mockSessionRef);
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "selection");

		// Send prompt RPC
		clientWs.send(JSON.stringify({ id: "1", verb: "prompt", text: "Say hello" }));

		// Should receive RPC reply after the turn ran
		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "1" && r.ok !== undefined;
		});
		expect((reply as Record<string, unknown>).ok).toBe(true);
		expect(bh.manager.document.status.isStreaming).toBe(false);

		serverWs.close();
		clientWs.close();
	});

	// ── prompt image limits ─────────────────────────────────────────────

	it("rejects prompt RPC with too many images", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn.attach(bh.manager, mockSessionRef);
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "selection");

		const images = Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => ({
			type: "image",
			data: "aGk=",
			mimeType: "image/png",
		}));
		clientWs.send(JSON.stringify({ id: "1", verb: "prompt", text: "go", images }));

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "1" && r.ok !== undefined;
		});
		expect((reply as Record<string, unknown>).ok).toBe(false);

		serverWs.close();
		clientWs.close();
	});

	it("rejects prompt RPC with an oversized image", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn.attach(bh.manager, mockSessionRef);
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "selection");

		const images = [{ type: "image", data: "a".repeat(MAX_IMAGE_BASE64_LENGTH + 1), mimeType: "image/png" }];
		clientWs.send(JSON.stringify({ id: "1", verb: "prompt", text: "go", images }));

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "1" && r.ok !== undefined;
		});
		expect((reply as Record<string, unknown>).ok).toBe(false);

		serverWs.close();
		clientWs.close();
	});

	// ── daemon verbs via RPC ─────────────────────────────────────────────

	it("listSessions returns session list", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn.attach(bh.manager, mockSessionRef);

		// Wait for replace
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "selection");

		clientWs.send(JSON.stringify({ id: "2", verb: "listSessions", projectId: "proj" }));

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "2" && r.ok !== undefined;
		});
		const r = reply as Record<string, unknown>;
		expect(r.ok).toBe(true);
		expect(r.sessions).toBeDefined();
		expect(Array.isArray(r.sessions)).toBe(true);

		serverWs.close();
		clientWs.close();
	});

	// ADR 12: listFiles is Project-addressed, not attachment-scoped — the
	// Project home completes pre-send with nothing attached.
	it("listFiles forwards projectId and needs no attachment", async () => {
		const calls: Array<[string, string]> = [];
		const verbs = {
			...mockDaemonVerbs,
			listFiles: (prefix: string, projectId: string) => {
				calls.push([prefix, projectId]);
				return [{ path: "src/index.ts", isDirectory: false }];
			},
		};

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);
		// Deliberately never attach.
		new Connection(serverWs, verbs, null, false);
		await waitForOpen(clientWs);

		clientWs.send(JSON.stringify({ id: "lf1", verb: "listFiles", prefix: "src/", projectId: "proj" }));
		const reply = (await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).id === "lf1")) as Record<
			string,
			unknown
		>;
		expect(reply.ok).toBe(true);
		expect(reply.entries).toEqual([{ path: "src/index.ts", isDirectory: false }]);
		expect(calls).toEqual([["src/", "proj"]]);

		serverWs.close();
		clientWs.close();
	});

	it("listFiles rejects a missing projectId", async () => {
		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);
		new Connection(serverWs, mockDaemonVerbs, null, false);
		await waitForOpen(clientWs);

		clientWs.send(JSON.stringify({ id: "lf2", verb: "listFiles", prefix: "src/" }));
		const reply = (await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).id === "lf2")) as Record<
			string,
			unknown
		>;
		expect(reply.ok).toBe(false);
		expect(String(reply.error)).toContain("projectId");

		serverWs.close();
		clientWs.close();
	});

	it("getDaemonInfo returns models and thinking levels", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn.attach(bh.manager, mockSessionRef);

		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "selection");

		clientWs.send(JSON.stringify({ id: "3", verb: "getDaemonInfo" }));

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "3" && r.ok !== undefined;
		});
		const r = reply as Record<string, unknown>;
		expect(r.ok).toBe(true);
		expect(r.models).toBeDefined();
		expect(r.thinkingLevels).toBeDefined();
		// liveSessionId was removed from GetDaemonInfoReply
		expect((r as Record<string, unknown>).liveSessionId).toBeUndefined();

		serverWs.close();
		clientWs.close();
	});

	// ── error handling ───────────────────────────────────────────────────

	it("returns error for unknown verb", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn.attach(bh.manager, mockSessionRef);

		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "selection");

		clientWs.send(JSON.stringify({ id: "99", verb: "nonexistentVerb" }));

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "99";
		});
		const r = reply as Record<string, unknown>;
		expect(r.ok).toBe(false);
		expect(r.error).toBeDefined();

		serverWs.close();
		clientWs.close();
	});

	// ── setModel via Connection ──────────────────────────────────────────

	it("setModel RPC routes through Connection to Manager", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn.attach(bh.manager, mockSessionRef);

		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "selection");

		const patchCountBefore = bh.patches.length;

		// setModel RPC — uses the faux model from harness
		clientWs.send(JSON.stringify({ id: "5", verb: "setModel", provider: "faux", model: "faux-1" }));

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "5" && r.ok !== undefined;
		});
		const r = reply as Record<string, unknown>;
		expect(r.ok).toBe(true);

		// Patches should be emitted for model_change entry
		expect(bh.patches.length).toBeGreaterThan(patchCountBefore);

		serverWs.close();
		clientWs.close();
	});

	// ── dispose + detach ─────────────────────────────────────────────────

	it("detach stops the connection's frames without touching the manager", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		let patchFired = false;
		const unsub = bh.manager.onPatch(() => {
			patchFired = true;
		});

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		conn.attach(bh.manager, mockSessionRef);

		// Wait for the barrier push (proves the connection is attached)
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "selection");

		// Detach the connection
		conn.detach();

		// Trigger a patch emission on the Manager (navigate is cheap + synchronous)
		patchFired = false;
		await bh.manager.navigate(null);

		// Our test listener should still fire (proves Manager still works)
		expect(patchFired).toBe(true);

		// The detached Connection's socket should receive no new frames
		const framesAfter = clientFrames.length;
		await new Promise((r) => setTimeout(r, 50));
		expect(clientFrames.length).toBe(framesAfter);

		unsub();
		serverWs.close();
		clientWs.close();
	});
}, 30000);
