// Shared WS-pair + frame helpers for Connection-level tests
// (connection-daemon.test.ts, initial-sync-integration.test.ts).

import WebSocket, { WebSocketServer } from "ws";
import type { SessionInfo, SessionRef } from "../../src/core/index.ts";
import type { DaemonVerbs } from "../../src/host/connection.ts";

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
	resolveSession: () => {
		throw new Error("resolveSession not wired in mock");
	},
	selectSession: async (_projectId, _stem, _conn, operationId) => ({
		ok: true,
		outcome: { state: "selected", session: mockSessionRef, selectionId: operationId },
	}),
	cancelSelection: async () => ({ state: "stale" }),
	resolveCreation: async () => null,
	openSession: async () => ({ ok: true, session: mockSessionRef }),
	newSession: async () => ({ ok: true, session: mockSessionRef }),
	detach: () => {},
	closeSession: async () => ({ ok: true }),
	archiveSession: async () => ({ ok: true }),
	sessionsChanged: () => {},
	listFiles: () => [],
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
