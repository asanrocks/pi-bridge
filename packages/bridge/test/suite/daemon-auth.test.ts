// Optional daemon authentication: a challenged socket carries only the auth
// handshake until the password matches, then becomes an ordinary Connection.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { Daemon } from "../../src/host/daemon.ts";
import { collectFrames, waitForFrame } from "./conn-helpers.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pi-bridge-auth-${label}-`));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

async function startDaemon(authPassword?: string, logPath?: string): Promise<Daemon> {
	const daemon = new Daemon();
	cleanups.push(() => daemon.dispose());
	await daemon.start({
		workerModes: [],
		agentDir: tempDir("agent"),
		...(authPassword !== undefined ? { authPassword } : {}),
		...(logPath !== undefined ? { logPath } : {}),
	});
	return daemon;
}

function openClient(daemon: Daemon): WebSocket {
	const addr = daemon.address;
	if (addr === null) throw new Error("daemon not listening");
	const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
	cleanups.push(() => ws.close());
	return ws;
}

function waitUntil(predicate: () => boolean, what: string, timeout = 5_000): Promise<void> {
	return new Promise((resolve, reject) => {
		if (predicate()) return resolve();
		const timer = setTimeout(() => {
			clearInterval(interval);
			reject(new Error(`timeout waiting for ${what}`));
		}, timeout);
		const interval = setInterval(() => {
			if (!predicate()) return;
			clearTimeout(timer);
			clearInterval(interval);
			resolve();
		}, 20);
	});
}

function kindOf(frame: unknown): string | undefined {
	return typeof frame === "object" && frame !== null
		? ((frame as { kind?: unknown }).kind as string | undefined)
		: undefined;
}

describe("daemon auth handshake", () => {
	it("challenges before the protocol and admits only the matching password", async () => {
		const daemon = await startDaemon("secret");
		const ws = openClient(daemon);
		const frames = collectFrames(ws);

		await waitForFrame(frames, (f) => kindOf(f) === "auth_challenge");
		expect(frames.some((f) => kindOf(f) === "queue_changed")).toBe(false);

		// A protocol frame before authentication is not admitted.
		ws.send(JSON.stringify({ id: "1", verb: "getDaemonInfo" }));
		await waitForFrame(frames, (f) => kindOf(f) === "auth_failed");
		expect(frames.some((f) => (f as { id?: string }).id === "1")).toBe(false);

		ws.send(JSON.stringify({ kind: "auth_response", password: "wrong" }));
		await waitUntil(() => frames.filter((f) => kindOf(f) === "auth_failed").length >= 2, "second refusal");
		expect(frames.some((f) => kindOf(f) === "queue_changed")).toBe(false);

		ws.send(JSON.stringify({ kind: "auth_response", password: "secret" }));
		await waitForFrame(frames, (f) => kindOf(f) === "auth_ok");
		await waitForFrame(frames, (f) => kindOf(f) === "queue_changed");

		const challengeIndex = frames.findIndex((f) => kindOf(f) === "auth_challenge");
		const okIndex = frames.findIndex((f) => kindOf(f) === "auth_ok");
		const snapshotIndex = frames.findIndex((f) => kindOf(f) === "queue_changed");
		expect(challengeIndex).toBeLessThan(okIndex);
		expect(okIndex).toBeLessThan(snapshotIndex);

		ws.send(JSON.stringify({ id: "2", verb: "getDaemonInfo" }));
		const reply = await waitForFrame(frames, (f) => (f as { id?: string }).id === "2");
		expect((reply as { ok?: boolean }).ok).toBe(true);
	});

	it("leaves sockets unchallenged when auth is off", async () => {
		const daemon = await startDaemon();
		const ws = openClient(daemon);
		const frames = collectFrames(ws);
		await waitForFrame(frames, (f) => kindOf(f) === "queue_changed");
		expect(frames.some((f) => kindOf(f) === "auth_challenge")).toBe(false);
	});

	it("redacts the password from the traffic log", async () => {
		const logPath = join(tempDir("log"), "trace.jsonl");
		const daemon = await startDaemon("top-secret", logPath);
		const ws = openClient(daemon);
		const frames = collectFrames(ws);
		await waitForFrame(frames, (f) => kindOf(f) === "auth_challenge");
		ws.send(JSON.stringify({ kind: "auth_response", password: "top-secret" }));
		await waitForFrame(frames, (f) => kindOf(f) === "auth_ok");
		await waitForFrame(frames, (f) => kindOf(f) === "queue_changed");
		const log = readFileSync(logPath, "utf8");
		expect(log).toContain("auth_response");
		expect(log).not.toContain("top-secret");
	});
});
