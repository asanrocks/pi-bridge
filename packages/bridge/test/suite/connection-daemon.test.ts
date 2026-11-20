import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { BridgeTransport, Document, SessionRef } from "../../src/core/index.ts";
import { BridgeClient, MAX_IMAGE_BASE64_LENGTH, MAX_IMAGES_PER_MESSAGE } from "../../src/core/index.ts";
import type { SessionObserver } from "../../src/host/session-runtime/index.ts";
import type { DaemonVerbs } from "../../src/host/transport/index.ts";
import { Connection } from "../../src/host/transport/index.ts";
import { buildStamp } from "../../src/version.ts";
import {
	attachTestManager,
	collectFrames,
	createWsPair,
	mockDaemonVerbs,
	mockSessionRef,
	refusalOf,
	waitFor,
	waitForFrame,
	waitForOpen,
} from "./conn-helpers.ts";
import type { BridgeHarness } from "./harness.ts";
import { createBridgeHarness } from "./harness.ts";
import type { Manager } from "./runtime-stub.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

/** A Manager stand-in: only the members the Connection path under test reads. */
function fakeManager(overrides: Partial<Manager> = {}): Manager {
	return {
		document: {
			status: {
				leafId: null,
				name: "",
				model: { provider: "", modelId: "" },
				thinkingLevel: "off",
				isStreaming: false,
				isCompacting: false,
				stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
				contextUsage: null,
				pendingSteer: [],
			},
			entries: {},
		} as Document,
		liveSessionId: "s",
		cwd: "/proj",
		sessionFile: "/proj/s.jsonl",
		createdAt: new Date(0).toISOString(),
		onPatch: () => () => {},
		addConnection: () => {},
		removeConnection: () => {},
		onSettled: () => () => {},
		activity: () => ({ phase: "idle" as const, tool: null, recoverable: false }),
		onActivityChange: () => () => {},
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
		recoverTurn: async () => "retry",
		dispose: async () => {},
		...overrides,
	} as unknown as Manager;
}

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

	// ── replace on attach ────────────────────────────────────────────────

	it("sends replace push on attach", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		const replace = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");
		expect(replace).toBeDefined();

		const doc = (replace as Record<string, unknown>).document as Record<string, unknown>;
		expect(doc).toBeDefined();
		expect((doc as { status: Record<string, unknown> }).status).toBeDefined();
		expect(doc.entries).toBeDefined();

		serverWs.close();
		clientWs.close();
	});

	// ── prompt via RPC ───────────────────────────────────────────────────

	it("handles prompt RPC and receives patches", async () => {
		const bh = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("Hello from faux!")],
		});
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		// Wait for initial replace
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

		// Send prompt RPC
		clientWs.send(JSON.stringify({ id: "1", verb: "prompt", text: "Say hello" }));

		// Should receive patch frames during streaming
		const patch = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "patch");
		expect(patch).toBeDefined();

		// Should receive RPC reply
		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "1" && r.ok !== undefined;
		});
		expect((reply as Record<string, unknown>).ok).toBe(true);

		serverWs.close();
		clientWs.close();
	});

	// ── manual compaction ──────────────────────────────────────────────

	it("runs a manual compaction and replies with the token estimates", async () => {
		const bh = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			// A tiny budget forces a cut on the fixture; the summary text is scripted.
			settings: { compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 } },
			responses: [fauxAssistantMessage("earlier work")],
		});
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const frames = collectFrames(clientWs);
		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);
		await waitForFrame(frames, (f) => (f as Record<string, unknown>).kind === "replace");

		clientWs.send(JSON.stringify({ id: "c1", verb: "compact", customInstructions: "focus" }));

		const reply = (await waitForFrame(frames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "c1" && r.ok !== undefined;
		})) as Record<string, unknown>;
		expect(reply.ok).toBe(true);
		expect(typeof reply.tokensBefore).toBe("number");

		// The boundary arrived as document state, not only in the reply.
		const compaction = Object.values(bh.manager.document.entries).find((entry) => entry.kind === "compaction");
		expect(compaction?.kind).toBe("compaction");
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
		await attachTestManager(conn, bh.manager, mockSessionRef, null);
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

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
		await attachTestManager(conn, bh.manager, mockSessionRef, null);
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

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

	it("rejects prompt RPC with a malformed model carry", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

		// A half-applied carry would misattribute the turn, so the shape is
		// refused before anything is applied.
		const cases: Array<[unknown, RegExp]> = [
			[{ provider: 1, modelId: "m" }, /Invalid `model`/],
			[{ provider: "p" }, /Invalid `model`/],
			[{ provider: "", modelId: "m" }, /Invalid `model`/],
			["p/m", /Invalid `model`/],
		];
		let id = 0;
		for (const [model, errorRe] of cases) {
			id += 1;
			clientWs.send(JSON.stringify({ id: String(id), verb: "prompt", text: "go", model }));
			const reply = await waitForFrame(clientFrames, (f) => {
				const r = f as Record<string, unknown>;
				return r.id === String(id) && r.ok !== undefined;
			});
			expect((reply as Record<string, unknown>).ok).toBe(false);
			expect(refusalOf(reply as Record<string, unknown>)).toMatch(errorRe);
		}

		serverWs.close();
		clientWs.close();
	});

	it("rejects prompt RPC with a thinking level outside the protocol's set", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

		// Shape-checking alone would let pi cast an unknown name into its state;
		// the wire accepts only the names `getDaemonInfo` reports.
		const cases: Array<[unknown, RegExp]> = [
			[42, /Invalid `thinkingLevel`/],
			["", /Invalid `thinkingLevel`/],
			["ultra", /Invalid `thinkingLevel`/],
		];
		let id = 0;
		for (const [thinkingLevel, errorRe] of cases) {
			id += 1;
			clientWs.send(JSON.stringify({ id: String(id), verb: "prompt", text: "go", thinkingLevel }));
			const reply = await waitForFrame(clientFrames, (f) => {
				const r = f as Record<string, unknown>;
				return r.id === String(id) && r.ok !== undefined;
			});
			expect((reply as Record<string, unknown>).ok).toBe(false);
			expect(refusalOf(reply as Record<string, unknown>)).toMatch(errorRe);
		}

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
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		// Wait for replace
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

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
			listFiles: async (prefix: string, projectId: string) => {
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
		expect(String(refusalOf(reply))).toContain("projectId");

		serverWs.close();
		clientWs.close();
	});

	it("getDaemonInfo returns models and thinking levels", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

		clientWs.send(JSON.stringify({ id: "3", verb: "getDaemonInfo" }));

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "3" && r.ok !== undefined;
		});
		const r = reply as Record<string, unknown>;
		expect(r.ok).toBe(true);
		expect(r.build).toEqual(buildStamp);
		expect(r.models).toBeDefined();
		expect(r.thinkingLevels).toBeDefined();
		// liveSessionId was removed from GetDaemonInfoReply
		expect((r as Record<string, unknown>).liveSessionId).toBeUndefined();

		serverWs.close();
		clientWs.close();
	});

	// ── pull via RPC ─────────────────────────────────────────────────────

	it("pull resolves lazy content from the canonical document", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

		// Pick a real entry that has lazy content
		const entryIds = Object.keys(bh.manager.document.entries).filter((id) => !id.startsWith("pending:"));
		const testId = entryIds[0];

		clientWs.send(
			JSON.stringify({
				id: "4",
				verb: "pull",
				requests: [{ entryId: testId, fieldPath: `/entries/${testId}/content/0/text` }],
			}),
		);

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "4" && r.ok !== undefined;
		});
		const r = reply as Record<string, unknown>;
		expect(r.ok).toBe(true);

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
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

		clientWs.send(JSON.stringify({ id: "99", verb: "nonexistentVerb" }));

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "99";
		});
		const r = reply as Record<string, unknown>;
		expect(r.ok).toBe(false);
		expect(r.failure).toBeDefined();

		serverWs.close();
		clientWs.close();
	});

	// ── subscription filtering ───────────────────────────────────────────

	it("patch pushes are filtered against pull-based subscriptions", async () => {
		const bh = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("Hello!")],
		});
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

		// Start a turn — should receive patches (non-lazy ops pass filter)
		clientWs.send(JSON.stringify({ id: "1", verb: "prompt", text: "go" }));

		const patch = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.kind === "patch";
		});
		expect(patch).toBeDefined();

		serverWs.close();
		clientWs.close();
	});

	// ── prompt model carries via Connection ──────────────────────────────

	it("prompt RPC with a model carry routes through Connection to Manager", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

		const patchCountBefore = bh.patches.length;

		// Prompt with the stateless client API's carry — uses the faux model
		// from the harness, so the worker-side adapter applies it before the
		// turn (a model_change entry and the status.model patch).
		clientWs.send(
			JSON.stringify({
				id: "5",
				verb: "prompt",
				text: "Say hello",
				model: { provider: "faux", modelId: "faux-1" },
				thinkingLevel: "high",
			}),
		);

		const reply = await waitForFrame(clientFrames, (f) => {
			const r = f as Record<string, unknown>;
			return r.id === "5" && r.ok !== undefined;
		});
		const r = reply as Record<string, unknown>;
		expect(r.ok).toBe(true);

		// Patches should be emitted for the model_change entry and the turn
		expect(bh.patches.length).toBeGreaterThan(patchCountBefore);

		serverWs.close();
		clientWs.close();
	});

	// ── dispose + detach ─────────────────────────────────────────────────

	it("dispose removes listeners from Manager", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		// Count initial listeners
		let patchFired = false;
		const unsub = bh.manager.onPatch(() => {
			patchFired = true;
		});

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		// Wait for replace push (proves Connection listener is attached)
		await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");

		// Detach the connection
		conn.detach();

		// Trigger a patch emission on the Manager (navigate is cheap + synchronous)
		patchFired = false;
		await bh.manager.navigate(null);

		// Our test listener should still fire (proves Manager still works)
		expect(patchFired).toBe(true);

		// The detached Connection's socket should receive no new frames
		const framesAfter = clientFrames.length;
		// Brief settle time for any async delivery
		await new Promise((r) => setTimeout(r, 50));
		expect(clientFrames.length).toBe(framesAfter);

		unsub();
		serverWs.close();
		clientWs.close();
	});

	// ── initial-sync address (architecture.md §2) ────────────────────────────────────

	it("the initial-sync replace carries the session reference", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);

		const replace = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");
		const session = (replace as { session: Record<string, unknown> }).session;
		expect(session.projectId).toBe("proj");
		expect(session.stem).toBe("2024-01-01_s1");
		expect(session.sessionId).toBe(mockSessionRef.sessionId);

		serverWs.close();
		clientWs.close();
	});

	// ── command target capture ──────────────────────────────────────────

	it("a command started for one session cannot be retargeted by a transition completing during it", async () => {
		// A rename is in flight when an openSession transition completes and
		// moves the attachment to another session. The rename must finish
		// against — and broadcast for — the session it was started for. The
		// broadcast previously read the live attachment after its await, so the
		// Project refresh went to the successor session's Project.
		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const refA: SessionRef = { projectId: "proj-a", sessionId: "sa", stem: "a" };
		const refB: SessionRef = { projectId: "proj-b", sessionId: "sb", stem: "b" };

		let releaseRename: () => void = () => {};
		const renameGate = new Promise<void>((resolve) => {
			releaseRename = resolve;
		});
		const managerA = fakeManager({
			renameSession: async () => {
				await renameGate;
			},
		});
		const managerB = fakeManager();

		let releaseOpen: () => void = () => {};
		const openGate = new Promise<void>((resolve) => {
			releaseOpen = resolve;
		});
		const sessionsChanged: string[] = [];
		const verbs: DaemonVerbs = {
			...mockDaemonVerbs,
			openSession: async (_projectId, _stem, conn) => {
				await openGate;
				await attachTestManager(conn, managerB, refB, null);
				return { ok: true, session: refB, generation: 1 };
			},
			sessionsChanged: (projectId) => sessionsChanged.push(projectId),
		};

		const conn = new Connection(serverWs, verbs, null, false);
		await attachTestManager(conn, managerA, refA, null);
		await waitForOpen(clientWs);

		clientWs.send(JSON.stringify({ id: "1", verb: "openSession", projectId: "proj-b", stem: "b" }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		clientWs.send(JSON.stringify({ id: "2", verb: "renameSession", name: "renamed" }));
		await new Promise((resolve) => setTimeout(resolve, 50));

		// The transition completes and moves the attachment.
		releaseOpen();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(conn.attachedSession?.projectId).toBe("proj-b");

		// The rename completes against its captured target.
		releaseRename();
		const reply = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).id === "2");
		expect((reply as Record<string, unknown>).ok).toBe(true);
		expect(sessionsChanged).toEqual(["proj-a"]);

		serverWs.close();
		clientWs.close();
	}, 30000);

	// ── transition serialization ────────────────────────────────────────

	it("serializes concurrent openSession RPCs in arrival order", async () => {
		// The first open is slow (a manager being created); the second arrives
		// while it is in flight. Without serialization both run concurrently and
		// the second replies first — the client then trusts a reply order the
		// server's attachment does not follow. Serialized, each transition runs
		// to completion before the next: reply order equals arrival order.
		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		let releaseFirst: () => void = () => {};
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const opened: string[] = [];
		const verbs: DaemonVerbs = {
			...mockDaemonVerbs,
			openSession: async (_projectId, stem) => {
				opened.push(stem);
				if (opened.length === 1) await firstGate;
				return { ok: true, session: { ...mockSessionRef, stem }, generation: 1 };
			},
		};
		new Connection(serverWs, verbs, null, false);
		await waitForOpen(clientWs);

		clientWs.send(JSON.stringify({ id: "1", verb: "openSession", projectId: "proj", stem: "first" }));
		clientWs.send(JSON.stringify({ id: "2", verb: "openSession", projectId: "proj", stem: "second" }));
		// Both messages are handled; the first transition is parked on its gate.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(opened).toEqual(["first"]);

		releaseFirst();

		const reply1 = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).id === "1");
		const reply2 = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).id === "2");
		expect((reply1 as Record<string, unknown>).ok).toBe(true);
		expect((reply2 as Record<string, unknown>).ok).toBe(true);
		// Arrival order: the first request replied before the second.
		expect(clientFrames.indexOf(reply1)).toBeLessThan(clientFrames.indexOf(reply2));
		expect(opened).toEqual(["first", "second"]);

		serverWs.close();
		clientWs.close();
	}, 30000);

	it("refuses transitions that reach their turn after the connection is disposed", async () => {
		// A socket can close while a transition is in flight and more can be
		// queued behind it. A disposed connection must never attach: nothing
		// would ever release it. The queued transition replies with an error
		// instead of running.
		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		let releaseFirst: () => void = () => {};
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const opened: string[] = [];
		const verbs: DaemonVerbs = {
			...mockDaemonVerbs,
			openSession: async (_projectId, stem) => {
				opened.push(stem);
				if (opened.length === 1) await firstGate;
				return { ok: true, session: { ...mockSessionRef, stem }, generation: 1 };
			},
		};
		const conn = new Connection(serverWs, verbs, null, false);
		await waitForOpen(clientWs);

		clientWs.send(JSON.stringify({ id: "1", verb: "openSession", projectId: "proj", stem: "in-flight" }));
		await new Promise((resolve) => setTimeout(resolve, 50));

		// The socket closes mid-transition (the daemon's close handler disposes).
		conn.dispose();
		clientWs.send(JSON.stringify({ id: "2", verb: "openSession", projectId: "proj", stem: "queued" }));
		releaseFirst();

		// The in-flight transition completes; the queued one is refused and the
		// verb is never called for it.
		const reply1 = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).id === "1");
		expect((reply1 as Record<string, unknown>).ok).toBe(true);
		const reply2 = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).id === "2");
		expect((reply2 as Record<string, unknown>).ok).toBe(false);
		expect(opened).toEqual(["in-flight"]);

		serverWs.close();
		clientWs.close();
	}, 30000);

	it("stamps observation frames with the attachment generation (architecture.md §7)", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		harnesses.push(bh);

		const { serverWs, clientWs } = await createWsPair();
		const clientFrames = collectFrames(clientWs);

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);
		const first = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");
		expect((first as Record<string, unknown>).generation).toBe(1);

		// A reattach mints the next generation: the new initial sync already
		// names the new attachment, even though the address is unchanged.
		clientFrames.length = 0;
		const stream = await attachTestManager(conn, bh.manager, mockSessionRef, null);
		const second = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "replace");
		expect((second as Record<string, unknown>).generation).toBe(2);

		// The terminal close names the attachment it severed.
		clientFrames.length = 0;
		stream.close();
		const closed = await waitForFrame(clientFrames, (f) => (f as Record<string, unknown>).kind === "session_closed");
		expect((closed as Record<string, unknown>).generation).toBe(2);

		serverWs.close();
		clientWs.close();
	}, 30000);

	// ── Transport compaction on the wire ──────────────────────────────────

	it("compacts a streamed run to bare strings on the wire and the client decodes them", async () => {
		const { serverWs, clientWs } = await createWsPair();
		await waitForOpen(clientWs);

		// The real client on the other end, plus the raw bytes it received.
		const transport: BridgeTransport = { send: (data) => clientWs.send(data), onMessage: null };
		const client = new BridgeClient(transport);
		const raw: string[] = [];
		clientWs.on("message", (data) => {
			const text = data.toString();
			raw.push(text);
			transport.onMessage?.(text);
		});

		// A hand-built Manager whose attachment streams a run of single-append
		// patches — the exact shape compaction exists for.
		const document = {
			status: {
				leafId: null,
				name: "",
				model: { provider: "", modelId: "" },
				thinkingLevel: "off",
				isStreaming: false,
				isCompacting: false,
				stats: { tokens: { input: 0, output: 0, total: 0 }, cost: { total: 0 }, messages: 0 },
				contextUsage: null,
				pendingSteer: [],
			},
			entries: {
				e1: {
					id: "e1",
					parentId: null,
					timestamp: "2024-01-01T00:00:00Z",
					kind: "message",
					role: "assistant",
					content: [{ type: "text", text: "" }],
					isSealed: true,
					ord: 0,
				},
			},
		} as unknown as Document;
		const handles: SessionObserver[] = [];
		const manager = fakeManager({
			document,
			addConnection: (handle) => {
				handles.push(handle);
				handle.onInitialSync({ kind: "replace", session: mockSessionRef, document } as never);
			},
			removeConnection: () => {},
		});

		const conn = new Connection(serverWs, mockDaemonVerbs, null, false);
		await attachTestManager(conn, manager, mockSessionRef, null);
		await waitFor(() => client.mirror.generation === 1);

		const emit = (value: string): void => {
			for (const handle of handles) {
				handle.onPatch({ ops: [{ op: "append", path: "/entries/e1/content/0/text", value }] });
			}
		};
		emit("Hello");
		emit(" world");
		emit("!");

		await waitFor(() => {
			const entry = client.mirror.document.entries.e1 as { content: Array<{ text: string }> } | undefined;
			return entry?.content[0]?.text === "Hello world!";
		});

		// The wire: the first frame of the run in full form (carrying the
		// attachment generation), the rest as bare JSON strings.
		const fullForm = raw.find((r) => r.includes("Hello") && !r.startsWith('"'));
		expect(fullForm).toContain("generation");
		expect(raw.filter((r) => r.startsWith('"'))).toEqual([JSON.stringify(" world"), JSON.stringify("!")]);

		serverWs.close();
		clientWs.close();
	}, 30000);
}, 30000);
