// Physical startup acceptance (ADR 18): real processes, one socket, one app.
//
// Nothing here is simulated: the daemon and the worker are separate `node`
// invocations of the CLI, the browser is a real WebSocket, and the Project's
// file is read through the worker that owns it. This is the story the
// architecture exists for — start one daemon, add a project from another
// terminal, and see it in the same app without another web address.
//
// Processes are bounded: every spawn is killed on cleanup, and every wait has a
// deadline, so a hang fails the test instead of stranding a child.

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { collectFrames, waitForFrame, waitForOpen } from "./conn-helpers.ts";

const CLI = new URL("../../src/cli.ts", import.meta.url).pathname;
const START_TIMEOUT_MS = 30_000;

interface Running {
	child: ChildProcess;
	output: () => string;
}

describe("physical startup", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	const children: ChildProcess[] = [];

	afterEach(async () => {
		for (const child of children.splice(0)) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
		while (cleanups.length) await cleanups.pop()?.();
	});

	function tempDir(label: string): string {
		const dir = mkdtempSync(join(tmpdir(), `pi-bridge-physical-${label}-`));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		return dir;
	}

	function startCli(args: string[]): Running {
		const child = spawn(process.execPath, [CLI, ...args], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, NO_COLOR: "1" },
		});
		children.push(child);
		let output = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		return { child, output: () => output };
	}

	/** Wait for a line matching `pattern` on the child's combined output. */
	async function waitForOutput(run: Running, pattern: RegExp): Promise<RegExpMatchArray> {
		const deadline = Date.now() + START_TIMEOUT_MS;
		while (Date.now() < deadline) {
			const match = pattern.exec(run.output());
			if (match) return match;
			if (run.child.exitCode !== null) {
				throw new Error(`process exited (${run.child.exitCode}) before matching ${pattern}:\n${run.output()}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error(`timed out waiting for ${pattern}:\n${run.output()}`);
	}

	/** Wait for the `count`-th match, so a log line emitted twice (a
	 * re-registration) can be told apart from its first occurrence. */
	async function waitForRepeatedOutput(run: Running, pattern: RegExp, count: number): Promise<void> {
		const deadline = Date.now() + START_TIMEOUT_MS;
		const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
		while (Date.now() < deadline) {
			if ([...run.output().matchAll(global)].length >= count) return;
			if (run.child.exitCode !== null) {
				throw new Error(`process exited (${run.child.exitCode}) before ${count}x ${pattern}:\n${run.output()}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error(`timed out waiting for ${count}x ${pattern}:\n${run.output()}`);
	}

	/** Resolve once the child is gone, so a later port bind is not racy. */
	function waitForExit(run: Running): Promise<void> {
		if (run.child.exitCode !== null || run.child.signalCode !== null) return Promise.resolve();
		return new Promise((resolve) => run.child.once("exit", () => resolve()));
	}

	it("adds a project from another terminal to one daemon", async () => {
		const root = tempDir("flow");
		const projectDir = join(root, "proj");
		const socketPath = join(root, "bridge.sock");
		const projectId = "proj";
		const daemon = startCli(["--mode=daemon", `--socket=${socketPath}`, "--port", "0", `--allow=${projectDir}`]);
		// The daemon serves no Project of its own, so the Project directory can
		// even be absent until the worker registers.
		const web = await waitForOutput(daemon, /web: http:\/\/localhost:(\d+)\//);
		const port = Number(web[1]);
		expect(port).toBeGreaterThan(0);

		// A browser connected before the worker registers sees it appear.
		const browser = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(browser);
		await waitForOpen(browser);
		cleanups.push(() => browser.close());
		await waitForFrame(frames, (frame) => (frame as Record<string, unknown>).kind === "workers_changed");

		mkdirSync(projectDir, { recursive: true });
		writeFileSync(join(projectDir, "notes.md"), "# physical\n");

		const worker = startCli(["--mode=worker", `--socket=${socketPath}`, `--allow=${projectDir}`]);
		await waitForOutput(worker, new RegExp(`projects: ${projectId}`));

		await waitForFrame(frames, (frame) => {
			const candidate = frame as { kind?: string; workers?: Array<{ projects: string[] }> };
			return (
				candidate.kind === "workers_changed" &&
				(candidate.workers ?? []).some((entry) => entry.projects.includes(projectId))
			);
		});

		browser.send(
			JSON.stringify({
				id: "r1",
				verb: "readFile",
				projectId,
				path: join(projectDir, "notes.md"),
			}),
		);
		const read = (await waitForFrame(frames, (frame) => (frame as Record<string, unknown>).id === "r1")) as Record<
			string,
			unknown
		>;
		expect(read.ok).toBe(true);
		expect(read.content).toBe("# physical\n");

		// A default launch joins the running daemon instead of starting another.
		// Default mode: an existing daemon means "join as a Worker".
		const secondDir = join(root, "proj2");
		mkdirSync(secondDir, { recursive: true });
		const joining = startCli([`--socket=${socketPath}`, `--allow=${secondDir}`]);
		await waitForOutput(joining, /role: worker/);
		joining.child.kill("SIGTERM");
		await waitForExit(joining);

		// An explicit daemon mode must not take a socket a daemon already owns.
		const conflicting = startCli(["--mode=daemon", `--socket=${socketPath}`, "--port", "0"]);
		await waitForOutput(conflicting, /already owns/);
		await waitForExit(conflicting);

		// Stopping the worker removes its Project and leaves the daemon serving.
		worker.child.kill("SIGTERM");
		await waitForExit(worker);
		await waitForFrame(frames, (frame) => {
			const candidate = frame as { kind?: string; workers?: Array<{ projects: string[] }> };
			return (
				candidate.kind === "workers_changed" &&
				!(candidate.workers ?? []).some((entry) => entry.projects.includes(projectId))
			);
		});
		const stillServing = new WebSocket(`ws://127.0.0.1:${port}`);
		await waitForOpen(stillServing);
		stillServing.close();
	}, 60_000);

	it("re-registers a Worker after the daemon restarts", async () => {
		const root = tempDir("restart");
		const projectDir = join(root, "proj");
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(join(projectDir, "notes.md"), "# after restart\n");
		const socketPath = join(root, "bridge.sock");

		const daemon = startCli(["--mode=daemon", `--socket=${socketPath}`, "--port", "0"]);
		await waitForOutput(daemon, /web: http:\/\/localhost:(\d+)\//);

		// An explicit worker launch is conclusive: it fails when no daemon answers.
		const missing = startCli(["--mode=worker", `--socket=${join(root, "absent.sock")}`, `--allow=${projectDir}`]);
		await waitForOutput(missing, /no pi-bridge daemon/);
		await waitForExit(missing);

		const worker = startCli(["--mode=worker", `--socket=${socketPath}`, `--allow=${projectDir}`]);
		await waitForOutput(worker, /projects: proj/);

		// Kill the daemon without cleanup: the socket file survives, so the
		// replacement must both recover the stale path and let the Worker retry.
		daemon.child.kill("SIGKILL");
		await waitForExit(daemon);

		const replacement = startCli(["--mode=daemon", `--socket=${socketPath}`, "--port", "0"]);
		const web = await waitForOutput(replacement, /web: http:\/\/localhost:(\d+)\//);
		const port = Number(web[1]);

		// The Worker re-registers under the name it already published (a second
		// `projects:` report), and the new daemon serves it.
		await waitForRepeatedOutput(worker, /projects: proj/, 2);

		const browser = new WebSocket(`ws://127.0.0.1:${port}`);
		const frames = collectFrames(browser);
		await waitForOpen(browser);
		cleanups.push(() => browser.close());
		await waitForFrame(frames, (frame) => {
			const candidate = frame as { kind?: string; workers?: Array<{ projects: string[] }> };
			return (
				candidate.kind === "workers_changed" &&
				(candidate.workers ?? []).some((entry) => entry.projects.includes("proj"))
			);
		});
		browser.send(
			JSON.stringify({ id: "r1", verb: "readFile", projectId: "proj", path: join(projectDir, "notes.md") }),
		);
		const read = (await waitForFrame(frames, (frame) => (frame as Record<string, unknown>).id === "r1")) as Record<
			string,
			unknown
		>;
		expect(read.ok).toBe(true);
		expect(read.content).toBe("# after restart\n");
	}, 90_000);
});
