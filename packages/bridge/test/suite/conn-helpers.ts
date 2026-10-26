// Shared WS-pair + frame helpers for Connection-level tests
// (connection-daemon.test.ts, initial-sync-integration.test.ts).

import WebSocket, { WebSocketServer } from "ws";
import type { OperationTarget, PrefixCursor, SessionInfo, SessionRef } from "../../src/core/index.ts";
import type { Connection, DaemonVerbs } from "../../src/host/connection.ts";
import type { Manager, SessionAccess } from "../../src/host/index.ts";
import { observeManager } from "../../src/host/worker.ts";
import type { ObservationLease } from "../../src/host/worker-link.ts";

/** Create an in-process WebSocket pair (server + client). */
export function createWsPair(): Promise<{ serverWs: WebSocket; clientWs: WebSocket }> {
	return new Promise((resolve) => {
		const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => {
			const addr = wss.address();
			if (!addr || typeof addr === "string") throw new Error("no address");
			const port = addr.port;

			const clientWs = new WebSocket(`ws://127.0.0.1:${port}`);

			wss.once("connection", (serverWs) => {
				// Close the server once we have the pair
				wss.close();
				resolve({ serverWs, clientWs });
			});
		});
	});
}

/** Collect frames received on a WebSocket. */
export function collectFrames(ws: WebSocket): unknown[] {
	const frames: unknown[] = [];
	ws.on("message", (data) => {
		try {
			frames.push(JSON.parse(data.toString()));
		} catch {
			// ignore
		}
	});
	return frames;
}

export function waitForFrame(frames: unknown[], pred: (f: unknown) => boolean, timeout = 5000): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const existing = frames.find(pred);
		if (existing) return resolve(existing);

		const timer = setTimeout(() => reject(new Error("timeout waiting for frame")), timeout);
		const interval = setInterval(() => {
			const match = frames.find(pred);
			if (match) {
				clearTimeout(timer);
				clearInterval(interval);
				resolve(match);
			}
		}, 50);
	});
}

/** Resolve once the socket is open. Needed by tests that send without first
 * awaiting a server-initiated frame (which otherwise gives the socket time). */
export function waitForOpen(ws: WebSocket): Promise<void> {
	if (ws.readyState === ws.OPEN) return Promise.resolve();
	return new Promise((resolve) => ws.once("open", () => resolve()));
}

/** Poll a condition (manager-side state, not frames). */
export function waitFor(cond: () => boolean, timeout = 5000, what = "condition"): Promise<void> {
	return new Promise((resolve, reject) => {
		if (cond()) return resolve();
		const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), timeout);
		const interval = setInterval(() => {
			if (cond()) {
				clearTimeout(timer);
				clearInterval(interval);
				resolve();
			}
		}, 20);
	});
}

export const mockSessionRef: SessionRef = { projectId: "proj", sessionId: "s1", stem: "2024-01-01_s1" };

/** The target every mocked session verb uses; the same Session the mocked
 * `mockSessionRef` names. Commands carry a registration binding (ADR 18); the
 * mock Daemon verbs ignore its value, but the Connection validates its shape. */
export const MOCK_OBSERVATION_TARGET = { projectId: "proj", stem: "2024-01-01_s1", authorization: "mock:1" };

/** Build the lease a Worker grants for one observation over a test access: the
 * Worker owns acquisition, so the lease ends both the Manager subscription and
 * the hold. */
export function leaseOf(
	access: SessionAccess,
	sink: (frame: never) => void,
	cursor: PrefixCursor | null = null,
): ObservationLease {
	const handle = access.observe(cursor, sink as never);
	return {
		ready: Promise.resolve(access.ref),
		pull: (requests) => handle.pull(requests),
		release: () => {
			handle.release();
			access.release();
		},
	};
}

let lastAccess: SessionAccess | null = null;

/** Start one observation through the Worker-shaped `open` factory, the way the
 * Daemon does after resolving the address and registration binding. */
export function attachObservation(
	conn: Connection,
	access: SessionAccess,
	options: { cursor?: PrefixCursor | null; observation?: string; authorization?: string | null } = {},
): Promise<{ observation: string; session: SessionRef }> {
	return conn.observe({
		authorization: options.authorization ?? MOCK_OBSERVATION_TARGET.authorization,
		...(options.observation === undefined ? {} : { observation: options.observation }),
		open: (_id, sink) => leaseOf(access, sink, options.cursor ?? null),
	});
}

/** Release every observation the Connection holds (test cleanup). */
export function releaseAll(conn: Connection): void {
	conn.detach();
}

/** A Session access over a test Manager. These tests drive the Connection and
 * its Manager directly, so the hold is not tied to a Worker activation. The
 * access is remembered because a command's explicit target must resolve to the
 * same Manager the Connection observes — the Worker's resolve-or-reuse rule. */
export function mockAccess(manager: Manager, ref: SessionRef = mockSessionRef): SessionAccess {
	const access: SessionAccess = {
		ref,
		cwd: manager.cwd,
		observe: (cursor, sink) => observeManager(manager, ref, cursor, sink),
		prompt: (text, images) => manager.prompt(text, images),
		abort: () => manager.abort(),
		discardSteer: () => manager.discardSteer(),
		setModel: (provider, modelId) => manager.setModel(provider, modelId),
		setThinkingLevel: (level) => manager.setThinkingLevel(level),
		renameSession: (name) => manager.renameSession(name),
		setLabel: (entryId, label) => manager.setLabel(entryId, label),
		navigate: (entryId) => manager.navigate(entryId),
		recoverTurn: () => manager.recoverTurn(),
		release: () => {},
	};
	lastAccess = access;
	return access;
}

const stubSession: SessionInfo = {
	projectId: "proj",
	sessionId: "s1",
	stem: "2024-01-01_s1",
	active: false,
	isStreaming: false,
	name: "Session 1",
	timestamp: "2024-01-01T00:00:00Z",
	messageCount: 5,
};

export const mockDaemonVerbs: DaemonVerbs = {
	listSessions: async () => ({ sessions: [stubSession], hasMore: false }),
	listActiveSessions: () => [],
	getDaemonInfo: async () => ({
		projects: [{ id: "proj", cwd: "/proj", defaultModel: null, defaultThinkingLevel: null }],
		models: [{ provider: "faux", id: "faux-1", name: "Faux 1", reasoning: true }],
		pinnedModels: [],
		visibleModels: [],
		thinkingLevels: ["off", "low", "medium", "high"],
		devMode: false,
	}),
	setModelPinned: async () => {},
	openSession: async (_projectId, _stem, conn, _cursor, observation) => {
		if (!lastAccess) throw new Error("openSession: nothing observed in mock");
		const observed = await conn.observe({
			authorization: MOCK_OBSERVATION_TARGET.authorization,
			...(observation === undefined ? {} : { observation }),
			open: (_id, sink) => leaseOf(lastAccess as SessionAccess, sink),
		});
		return { session: observed.session, observation: observed.observation };
	},
	newSession: async () => mockSessionRef,
	prompt: (target, text, images) => requireAccess(target).prompt(text, images),
	abort: (target) => requireAccess(target).abort(),
	discardSteer: (target) => requireAccess(target).discardSteer(),
	setModel: (target, provider, modelId) => requireAccess(target).setModel(provider, modelId),
	setThinkingLevel: (target, level) => requireAccess(target).setThinkingLevel(level),
	renameSession: (target, name) => requireAccess(target).renameSession(name),
	setLabel: (target, entryId, label) => requireAccess(target).setLabel(entryId, label),
	navigate: (target, entryId) => requireAccess(target).navigate(entryId),
	recoverTurn: (target) => requireAccess(target).recoverTurn(),
	closeSession: async () => {},
	archiveSession: async () => {},
	listFiles: async () => [],
	readFile: () => {
		throw new Error("readFile not wired in mock");
	},
	listDirectory: () => {
		throw new Error("listDirectory not wired in mock");
	},
	gitShow: () => {
		throw new Error("gitShow not wired in mock");
	},
	gitBase: () => {
		throw new Error("gitBase not wired in mock");
	},
	gitDiff: () => {
		throw new Error("gitDiff not wired in mock");
	},
};

/** The cwd of the Session the test observed — what `gitShow` runs in. */
export function lastAccessCwd(): string {
	if (!lastAccess) throw new Error("no access observed in mock");
	return lastAccess.cwd;
}

/** Resolve a command target to the access the test observed (the Worker's
 * resolve-or-reuse rule, stubbed). */
function requireAccess(target: OperationTarget): SessionAccess {
	if (!lastAccess) throw new Error(`no access for ${target.projectId}/${target.stem}`);
	return lastAccess;
}
