// Worker re-registration (ADR 18): a lost link is a transport relationship,
// not execution lifetime — the reconnecting process reuses its Worker
// instance, so runtimes keep serving while the new registration is being
// established. That window sits between the previous registration's event
// subscription (released with the lost link) and the next one's installation,
// and a served-state event that fires inside it — a turn settling, a rename —
// must still reach the Daemon, or clients keep a stale Project page until an
// unrelated refresh.
//
// These run `serveWorker` over an in-memory link pair against a scripted
// Daemon peer, so the `ready` handshake can be held open on a gate: that is
// what places an emission deterministically inside the window.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Worker } from "../../src/host/index.ts";
import { createLinkPair, type Link } from "../../src/host/transport.ts";
import { LinkPeer, type ServedWorker, serveWorker } from "../../src/host/worker-protocol.ts";

describe("Worker re-registration", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length) await cleanups.pop()?.();
	});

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

	/** A scripted Daemon side over one end of a link pair: it answers
	 * registration and holds the `ready` handshake on a gate the test
	 * controls. The gate stands in for the real Daemon's capability read,
	 * which can hold a Worker in the window for seconds. */
	function scriptedDaemon(): {
		workerEnd: Link;
		pushes: Array<Record<string, unknown>>;
		setReadyGate: (gate: Promise<void>) => void;
		readyArrived: Promise<void>;
	} {
		const [daemonEnd, workerEnd] = createLinkPair();
		const peer = new LinkPeer(daemonEnd);
		const pushes: Array<Record<string, unknown>> = [];
		let readyGate: Promise<void> = Promise.resolve();
		let signalReady!: () => void;
		const readyArrived = new Promise<void>((resolve) => {
			signalReady = resolve;
		});
		peer.onPush((frame) => pushes.push(frame));
		peer.onRequest(async (frame) => {
			switch (String(frame.verb)) {
				case "register":
					return { projects: ["proj"] };
				case "ready":
					signalReady();
					await readyGate;
					return {};
				default:
					return {};
			}
		});
		cleanups.push(() => peer.dispose(new Error("test teardown")));
		return {
			workerEnd,
			pushes,
			setReadyGate: (gate) => {
				readyGate = gate;
			},
			readyArrived,
		};
	}

	function receivedSessionsChanged(pushes: Array<Record<string, unknown>>): boolean {
		return pushes.some(
			(frame) =>
				frame.kind === "event" && (frame.event as { kind?: string } | undefined)?.kind === "sessions_changed",
		);
	}

	it("delivers a served-state event that fires while the new registration is still establishing", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-bridge-reconnect-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const projectDir = join(root, "proj");
		mkdirSync(projectDir, { recursive: true });

		const worker = await Worker.create({ agentDir: join(root, "agent"), allow: [projectDir] });
		cleanups.push(() => worker.dispose());

		// First registration: the event subscription is installed and a
		// served-state event crosses the link. This is the control that proves
		// the plumbing, so the window assertion below can only fail on the
		// lost event.
		const first = scriptedDaemon();
		const servedFirst: ServedWorker = await serveWorker(first.workerEnd, {
			openWorker: async () => worker,
		});
		worker.publishSessionsChanged("proj");
		await settle();
		expect(receivedSessionsChanged(first.pushes)).toBe(true);

		// The link drops. `releaseAll` drops this registration's event
		// subscription; the Worker instance — and any turn it is running —
		// stays alive for the re-registration.
		servedFirst.peer.dispose(new Error("link lost"));
		await servedFirst.closed;
		await settle();
		expect(worker.listActiveSessions()).toEqual([]);

		// The reconnect reclaims its previous names and parks inside the
		// `ready` handshake.
		const gate = deferred<void>();
		const second = scriptedDaemon();
		second.setReadyGate(gate.promise);
		const servedSecondPromise = serveWorker(second.workerEnd, {
			openWorker: (claimProjectNames) => worker.reclaim(claimProjectNames),
			preferredNames: ["proj"],
		});
		await second.readyArrived;

		// A served-state event inside the window: the Worker is live, and its
		// clients' Project pages are waiting for exactly this refresh.
		worker.publishSessionsChanged("proj");
		gate.resolve();
		const servedSecond = await servedSecondPromise;
		cleanups.push(() => servedSecond.peer.dispose(new Error("test teardown")));
		await settle();

		expect(receivedSessionsChanged(second.pushes)).toBe(true);
	});
});
