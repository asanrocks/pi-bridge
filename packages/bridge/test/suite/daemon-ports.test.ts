// Web listener binding (ADR 18). A bind failure is a role or configuration
// decision, never a crash: an unhandled `error` event on the HTTP server would
// kill the process instead of rejecting `Daemon.start`. An explicitly requested
// port reports its conflict; a launch with no preference advances past an
// occupied candidate.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "../../src/host/index.ts";

const FIRST_CANDIDATE = 33334;

const daemons: Daemon[] = [];
const holders: Server[] = [];
const dirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "bridge-ports-"));
	dirs.push(dir);
	return dir;
}

/** Bind `port`, or null when this machine already holds it. */
function hold(port: number): Promise<Server | null> {
	return new Promise((resolve) => {
		const server = createServer();
		server.once("error", () => resolve(null));
		server.listen(port, "::", () => {
			holders.push(server);
			resolve(server);
		});
	});
}

function portOf(server: Server): number {
	const address = server.address();
	return typeof address === "object" && address !== null ? address.port : 0;
}

afterEach(async () => {
	for (const daemon of daemons.splice(0)) await daemon.dispose();
	for (const holder of holders.splice(0)) {
		await new Promise<void>((resolve) => holder.close(() => resolve()));
	}
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("web listener", () => {
	it("reports an explicit port conflict instead of crashing", async () => {
		const holder = await hold(0);
		if (!holder) throw new Error("could not bind a test port");
		const port = portOf(holder);

		const daemon = new Daemon();
		daemons.push(daemon);
		await expect(daemon.start({ agentDir: tempDir(), localWorker: false, port })).rejects.toThrow(
			new RegExp(`${port} is already in use`),
		);
		// Nothing was served on another port behind the user's back.
		expect(daemon.address).toBeNull();
	});

	it("advances past an occupied preferred port", async () => {
		const holder = await hold(FIRST_CANDIDATE);
		const daemon = new Daemon();
		daemons.push(daemon);

		await daemon.start({ agentDir: tempDir(), localWorker: false });
		const address = daemon.address;
		expect(address?.port).toBeGreaterThan(0);
		if (holder) expect(address?.port).not.toBe(FIRST_CANDIDATE);
	});

	it("serves the shell on an OS-assigned port", async () => {
		const daemon = new Daemon();
		daemons.push(daemon);
		await daemon.start({ agentDir: tempDir(), localWorker: false, port: 0 });

		const port = daemon.address?.port ?? 0;
		expect(port).toBeGreaterThan(0);
		const response = await fetch(`http://127.0.0.1:${port}/`);
		expect([200, 404]).toContain(response.status);
	});
});
