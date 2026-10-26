// Startup discovery (ADR 18): which role a launch takes.
//
// The decision table is pure, so it is pinned here: join what answers, take an
// absent or stale socket, and report a refused path instead of silently
// choosing another address. The socket-file rules themselves are exercised by
// the daemon-socket integration test below.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeWorkerSocket, removeStaleSocket } from "../../src/host/daemon-socket.ts";
import { isSocketTaken, type ProbeResult, resolveStartupRole } from "../../src/host/discovery.ts";
import { Daemon } from "../../src/host/index.ts";

describe("resolveStartupRole", () => {
	function steps(probe: ProbeResult) {
		const calls: string[] = [];
		return {
			calls,
			value: {
				probe: async () => {
					calls.push("probe");
					return probe;
				},
				removeStale: () => calls.push("removeStale"),
			},
		};
	}

	it("joins a live daemon", async () => {
		const s = steps({ kind: "live" });
		expect(await resolveStartupRole(s.value)).toEqual({ role: "worker" });
		expect(s.calls).toEqual(["probe"]);
	});

	it("takes an absent socket", async () => {
		const s = steps({ kind: "absent" });
		expect(await resolveStartupRole(s.value)).toEqual({ role: "daemon" });
		expect(s.calls).toEqual(["probe"]);
	});

	it("removes a stale socket before taking it", async () => {
		const s = steps({ kind: "stale" });
		expect(await resolveStartupRole(s.value)).toEqual({ role: "daemon" });
		expect(s.calls).toEqual(["probe", "removeStale"]);
	});

	it("reports a refused socket without falling back to another address", async () => {
		const s = steps({ kind: "refused", reason: "different protocol" });
		expect(await resolveStartupRole(s.value)).toEqual({ error: "different protocol" });
		// No stale cleanup: the path is owned by something, not abandoned.
		expect(s.calls).toEqual(["probe"]);
	});

	it("recognizes a lost bind race", () => {
		expect(isSocketTaken({ code: "EADDRINUSE" })).toBe(true);
		expect(isSocketTaken({ code: "EACCES" })).toBe(false);
		expect(isSocketTaken(new Error("nope"))).toBe(false);
	});
});

describe("daemon socket", () => {
	const dirs: string[] = [];

	afterEach(() => {
		while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
	});

	it("distinguishes absent, stale, and live sockets", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bridge-discovery-"));
		dirs.push(dir);
		const socketPath = join(dir, "bridge.sock");

		expect(await probeWorkerSocket(socketPath)).toEqual({ kind: "absent" });

		const daemon = new Daemon();
		await daemon.start({ agentDir: join(dir, "agent"), allow: [], workerSocketPath: socketPath });
		expect(existsSync(socketPath)).toBe(true);
		expect(await probeWorkerSocket(socketPath)).toEqual({ kind: "live" });
		await daemon.dispose();

		// Disposal removes the file, so the next launch sees "absent" rather than
		// a misleading stale entry.
		expect(existsSync(socketPath)).toBe(false);
		expect(await probeWorkerSocket(socketPath)).toEqual({ kind: "absent" });
	});

	it("creates a missing socket directory", async () => {
		// The default socket is `$HOME/.pi/bridge.sock`, and the standalone daemon
		// hosts no Worker, so nothing else creates that directory. Binding into a
		// missing parent fails with EACCES and names no cause.
		const dir = mkdtempSync(join(tmpdir(), "pi-bridge-discovery-"));
		dirs.push(dir);
		const socketPath = join(dir, "nested", "deeper", "bridge.sock");

		const daemon = new Daemon();
		await daemon.start({ agentDir: join(dir, "agent"), allow: [], workerSocketPath: socketPath });
		try {
			expect(existsSync(socketPath)).toBe(true);
			expect(await probeWorkerSocket(socketPath)).toEqual({ kind: "live" });
		} finally {
			await daemon.dispose();
		}
	});

	it("refuses and preserves an entry that is not a socket", async () => {
		// A refused connect is not proof of an abandoned socket: Linux reports
		// ECONNREFUSED for a regular file too. Treating that as stale would let
		// startup unlink a file the user pointed `--socket` at by mistake.
		const dir = mkdtempSync(join(tmpdir(), "pi-bridge-discovery-"));
		dirs.push(dir);
		const socketPath = join(dir, "not-a-socket");
		writeFileSync(socketPath, "keep me");

		expect(await probeWorkerSocket(socketPath)).toEqual({
			kind: "refused",
			reason: expect.stringContaining("not a UNIX socket"),
		});
		// Even called directly with a stale verdict, removal must re-check the
		// entry rather than unlink whatever now occupies the path.
		expect(() => removeStaleSocket(socketPath)).toThrow(/not a UNIX socket/);
		expect(readFileSync(socketPath, "utf8")).toBe("keep me");
	});
});
