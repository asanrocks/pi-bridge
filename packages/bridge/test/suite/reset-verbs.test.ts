// gitResetPreview + gitReset — the repository surface's one write, tested
// wire-level through a real Connection. The preview must count what the write
// actually drops (`target..HEAD` commits, the tracked files it rewrites, the
// three uncommitted populations), and the write must act on the whole worktree
// even when the Project cwd is a subdirectory. The optimistic guard is tested
// on its own: a worktree that moved since the preview is refused, and the
// refusal leaves HEAD alone.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { runGitReset, runGitResetPreview } from "../../src/host/repository/index.ts";
import type { DaemonVerbs } from "../../src/host/transport/index.ts";
import { Connection } from "../../src/host/transport/index.ts";
import {
	attachTestManager,
	collectFrames,
	createWsPair,
	mockDaemonVerbs,
	mockSessionRef,
	waitForFrame,
} from "./conn-helpers.ts";
import type { BridgeHarness } from "./harness.ts";
import { createBridgeHarness } from "./harness.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

const resetVerbs: DaemonVerbs = {
	...mockDaemonVerbs,
	gitResetPreview: (directory, target) => runGitResetPreview(directory, target),
	gitReset: (directory, target, options) => runGitReset(directory, target, options),
};

describe("gitResetPreview / gitReset verbs", () => {
	const harnesses: BridgeHarness[] = [];

	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	async function withConnection(fn: (clientWs: WebSocket, frames: unknown[]) => Promise<void>): Promise<void> {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname, initGitRepo: true });
		harnesses.push(bh);
		const { serverWs, clientWs } = await createWsPair();
		const frames = collectFrames(clientWs);
		const conn = new Connection(serverWs, resetVerbs, null, false);
		await attachTestManager(conn, bh.manager, mockSessionRef, null);
		await waitForFrame(frames, (f) => (f as Record<string, unknown>).kind === "replace");
		try {
			await fn(clientWs, frames);
		} finally {
			serverWs.close();
			clientWs.close();
		}
	}

	async function call(
		clientWs: WebSocket,
		frames: unknown[],
		id: string,
		body: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		clientWs.send(JSON.stringify({ id, ...body }));
		return (await waitForFrame(frames, (f) => (f as Record<string, unknown>).id === id)) as Record<string, unknown>;
	}

	/** Two commits on `main`; returns both oids. */
	async function seedTwoCommits(): Promise<{ c1: string; c2: string }> {
		const bh = harnesses[0]!;
		writeFileSync(join(bh.tempCwd, "a.txt"), "one\n");
		await bh.git("add", ".");
		await bh.git("commit", "-q", "-m", "c1 subject");
		const c1 = await bh.git("rev-parse", "HEAD");
		writeFileSync(join(bh.tempCwd, "a.txt"), "one\ntwo\n");
		await bh.git("commit", "-q", "-am", "c2 subject");
		const c2 = await bh.git("rev-parse", "HEAD");
		return { c1, c2 };
	}

	it("counts the commits leaving the branch, the files rewritten, and the dirty populations", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			const { c1, c2 } = await seedTwoCommits();
			// Dirt after c2: one staged path, one unstaged path, one untracked.
			writeFileSync(join(bh.tempCwd, "b.txt"), "staged\n");
			await bh.git("add", "b.txt");
			writeFileSync(join(bh.tempCwd, "a.txt"), "one\ntwo\nthree\n");
			writeFileSync(join(bh.tempCwd, "u.txt"), "untracked\n");

			const reply = await call(clientWs, frames, "p1", {
				verb: "gitResetPreview",
				directory: bh.tempCwd,
				target: c1,
			});
			expect(reply.ok).toBe(true);
			expect(reply.head).toMatchObject({ oid: c2, branch: "main" });
			expect(reply.target).toMatchObject({ oid: c1, subject: "c1 subject" });
			expect(reply.commits).toEqual({ leaving: 1, unreachable: 1, subjects: ["c2 subject"] });
			// `a.txt` (dirty) and `b.txt` (staged, absent from c1) both change on disk.
			expect(reply.files).toEqual({ paths: ["a.txt", "b.txt"], changing: 2, updated: 1, removed: 1, restored: 0 });
			expect(reply.uncommitted).toEqual({
				staged: { paths: ["b.txt"], count: 1 },
				unstaged: { paths: ["a.txt"], count: 1 },
				untracked: { paths: ["u.txt"], count: 1 },
			});
		});
	});

	it("counts a dropped commit reachable from another ref as leaving but not unreachable", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			const { c1, c2 } = await seedTwoCommits();
			await bh.git("tag", "keep", c2);

			const reply = await call(clientWs, frames, "p2", {
				verb: "gitResetPreview",
				directory: bh.tempCwd,
				target: c1,
			});
			expect(reply.commits).toEqual({ leaving: 1, unreachable: 0, subjects: ["c2 subject"] });
		});
	});

	it("acts on the whole worktree when the Project cwd is a subdirectory", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			const { c1 } = await seedTwoCommits();
			const sub = join(bh.tempCwd, "sub");
			mkdirSync(sub);
			writeFileSync(join(sub, "inner.txt"), "inner\n");
			await bh.git("add", ".");
			await bh.git("commit", "-q", "-m", "c3 subject");

			// A root file differs from c1, so a cwd-scoped count would miss it.
			const preview = await call(clientWs, frames, "p3", {
				verb: "gitResetPreview",
				directory: sub,
				target: c1,
			});
			expect(preview.ok).toBe(true);
			expect(preview.files).toMatchObject({ changing: 2, updated: 1, removed: 1, restored: 0 });
			expect((preview.commits as { leaving: number }).leaving).toBe(2);

			const head = (preview.head as { oid: string }).oid;
			const reset = await call(clientWs, frames, "w3", {
				verb: "gitReset",
				directory: sub,
				target: c1,
				clean: false,
				expectedHead: head,
			});
			expect(reset.ok).toBe(true);
			expect(reset.head).toMatchObject({ oid: c1, branch: "main" });
			expect(await bh.git("rev-parse", "HEAD")).toBe(c1);
			expect(await bh.git("ls-tree", "--name-only", "HEAD")).not.toContain("sub");
		});
	});

	it("refuses a worktree that moved since the preview and leaves HEAD alone", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			const { c1, c2 } = await seedTwoCommits();
			const preview = await call(clientWs, frames, "p4", {
				verb: "gitResetPreview",
				directory: bh.tempCwd,
				target: c1,
			});
			expect(preview.ok).toBe(true);

			// The worktree moves under the dialog: a new commit lands.
			writeFileSync(join(bh.tempCwd, "c.txt"), "late\n");
			await bh.git("add", ".");
			await bh.git("commit", "-q", "-m", "c3 late");
			const moved = await bh.git("rev-parse", "HEAD");
			expect(moved).not.toBe(c2);

			const refused = await call(clientWs, frames, "w4", {
				verb: "gitReset",
				directory: bh.tempCwd,
				target: c1,
				clean: true,
				expectedHead: c2,
			});
			expect(refused.ok).toBe(false);
			expect(refused.failure).toMatchObject({ kind: "invalid" });
			expect(await bh.git("rev-parse", "HEAD")).toBe(moved);
		});
	});

	it("drops the index, rewrites the worktree, and removes untracked files only when asked", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			const { c1, c2 } = await seedTwoCommits();
			writeFileSync(join(bh.tempCwd, "a.txt"), "one\ntwo\nthree\n");
			writeFileSync(join(bh.tempCwd, "u.txt"), "untracked\n");

			const first = await call(clientWs, frames, "w5", {
				verb: "gitReset",
				directory: bh.tempCwd,
				target: c1,
				clean: false,
				expectedHead: c2,
			});
			expect(first.ok).toBe(true);
			expect(first.cleaned).toBe(0);
			expect(await bh.git("rev-parse", "HEAD")).toBe(c1);
			expect(await bh.git("status", "--porcelain")).toBe("?? u.txt");
			expect(await bh.git("show", "HEAD:a.txt")).toBe("one");

			const second = await call(clientWs, frames, "w6", {
				verb: "gitReset",
				directory: bh.tempCwd,
				target: c1,
				clean: true,
				expectedHead: c1,
			});
			expect(second.ok).toBe(true);
			expect(second.cleaned).toBeGreaterThanOrEqual(1);
			expect(await bh.git("status", "--porcelain")).toBe("");
		});
	});

	it("classifies a path the worktree deleted as restored, not lost", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			const { c1 } = await seedTwoCommits();
			rmSync(join(bh.tempCwd, "a.txt"));

			const reply = await call(clientWs, frames, "p5", {
				verb: "gitResetPreview",
				directory: bh.tempCwd,
				target: c1,
			});
			expect(reply.ok).toBe(true);
			// The target holds the file, so the reset writes it back: the deletion
			// in the worktree is dirt, not a lost file.
			expect(reply.files).toEqual({ paths: ["a.txt"], changing: 1, updated: 0, removed: 0, restored: 1 });
		});
	});

	it("ignores submodules in the changed and uncommitted lists", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			const { c2 } = await seedTwoCommits();
			const sub = mkdtempSync(join(tmpdir(), "bridge-reset-sub-"));
			try {
				const subGit = (...args: string[]) => execFileSync("git", args, { cwd: sub }).toString().trim();
				subGit("init", "-q", "-b", "main");
				subGit("config", "user.email", "bridge@test");
				subGit("config", "user.name", "Bridge Test");
				writeFileSync(join(sub, "s.txt"), "s\n");
				subGit("add", ".");
				subGit("commit", "-q", "-m", "sub commit");
				await bh.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
				await bh.git("commit", "-q", "-m", "c3 with submodule");
				// A dirty submodule checkout shows as modified in the parent status.
				writeFileSync(join(bh.tempCwd, "sub", "s.txt"), "changed\n");

				const reply = await call(clientWs, frames, "p8", {
					verb: "gitResetPreview",
					directory: bh.tempCwd,
					target: c2,
				});
				expect(reply.ok).toBe(true);
				// The submodule gitlink is added after c2 but left out; .gitmodules
				// is an ordinary tracked file the reset removes.
				expect(reply.files).toEqual({ paths: [".gitmodules"], changing: 1, updated: 0, removed: 1, restored: 0 });
				expect(reply.uncommitted).toEqual({
					staged: { paths: [], count: 0 },
					unstaged: { paths: [], count: 0 },
					untracked: { paths: [], count: 0 },
				});
			} finally {
				rmSync(sub, { recursive: true, force: true });
			}
		});
	});

	it("refuses a target that is not a commit", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			const { c1 } = await seedTwoCommits();
			const refused = await call(clientWs, frames, "p6", {
				verb: "gitResetPreview",
				directory: bh.tempCwd,
				target: "not-a-commit",
			});
			expect(refused.ok).toBe(false);
			expect(refused.failure).toMatchObject({ kind: "invalid" });

			// A well-formed oid that names nothing is the same refusal.
			const missing = await call(clientWs, frames, "p7", {
				verb: "gitResetPreview",
				directory: bh.tempCwd,
				target: "0".repeat(c1.length),
			});
			expect(missing.ok).toBe(false);
			expect(missing.failure).toMatchObject({ kind: "invalid" });
		});
	});
});
