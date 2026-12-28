// gitHistory (paged commit log) + gitRefs (branches, tags, worktree
// checkouts) — wire-level tests through a real Connection, plus direct calls
// for the cases a fixture repository cannot easily express. The daemon verbs
// are the real `runGitHistory` / `runGitRefs`, so the git invocation, its
// bounded runner, and the wire shapes are all exercised.
//
// Covers: HEAD ancestry vs every local branch/tag, ref-scoped walks, paging
// (`skip`/`hasMore`), on-demand full messages (`withMessage`), an unknown ref,
// a detached HEAD, an unborn repository, annotated-tag peeling, and the
// worktree list with its current marker.

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { runGitHistory, runGitRefs, runGitReset, runGitResetPreview } from "../../src/host/repository/index.ts";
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

const historyVerbs: DaemonVerbs = {
	...mockDaemonVerbs,
	gitHistory: (directory, options) => runGitHistory(directory, options),
	gitRefs: (directory) => runGitRefs(directory),
	gitResetPreview: (directory, target) => runGitResetPreview(directory, target),
	gitReset: (directory, target, options) => runGitReset(directory, target, options),
};

describe("gitHistory / gitRefs verbs", () => {
	const harnesses: BridgeHarness[] = [];
	const scratch: string[] = [];

	afterEach(() => {
		vi.unstubAllEnvs();
		while (harnesses.length) harnesses.pop()?.cleanup();
		while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
	});

	async function withConnection(fn: (clientWs: WebSocket, frames: unknown[]) => Promise<void>): Promise<void> {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname, initGitRepo: true });
		harnesses.push(bh);
		const { serverWs, clientWs } = await createWsPair();
		const frames = collectFrames(clientWs);
		const conn = new Connection(serverWs, historyVerbs, null, false);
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

	/** `main`: seed → c1 → c2; `side` forks at c1 with c3. Tags: `light` at
	 * c1 (lightweight), `release` at c2 (annotated). */
	async function seedBranches(): Promise<{ c1: string; c2: string; c3: string }> {
		const bh = harnesses[0]!;
		writeFileSync(join(bh.tempCwd, "a.txt"), "one\n");
		await bh.git("add", ".");
		await bh.git("commit", "-q", "-m", "c1 subject");
		const c1 = await bh.git("rev-parse", "HEAD");
		await bh.git("tag", "light", c1);
		writeFileSync(join(bh.tempCwd, "a.txt"), "one\ntwo\n");
		await bh.git("commit", "-q", "-am", "c2 subject");
		const c2 = await bh.git("rev-parse", "HEAD");
		await bh.git("tag", "-a", "release", "-m", "release tag", c2);
		await bh.git("checkout", "-q", "-b", "side", c1);
		writeFileSync(join(bh.tempCwd, "side.txt"), "side\n");
		await bh.git("add", ".");
		await bh.git("commit", "-q", "-m", "c3 side");
		const c3 = await bh.git("rev-parse", "HEAD");
		await bh.git("checkout", "-q", "main");
		return { c1, c2, c3 };
	}

	it("walks HEAD's ancestry by default and names the head branch", async () => {
		await withConnection(async (clientWs, frames) => {
			const { c1, c2, c3 } = await seedBranches();
			const reply = await call(clientWs, frames, "h1", { verb: "gitHistory", directory: harnesses[0]!.tempCwd });
			expect(reply.ok).toBe(true);
			expect(reply.hasMore).toBe(false);
			const commits = reply.commits as Array<{
				oid: string;
				subject: string;
				author: string;
				authoredAt: string;
				committer: string;
				committedAt: string;
			}>;
			expect(commits.map((c) => c.oid)).toEqual([
				c2,
				c1,
				await harnesses[0]!.git("rev-list", "--max-parents=0", "HEAD"),
			]);
			expect(commits[0]!.subject).toBe("c2 subject");
			expect(commits[0]!.authoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
			// The committer is its own field: a rebase rewrites it and not the author.
			expect(commits[0]!.committer).not.toBe("");
			expect(commits[0]!.committedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
			expect(commits.map((c) => c.oid)).not.toContain(c3);
			const refs = await call(clientWs, frames, "r1", { verb: "gitRefs", directory: harnesses[0]!.tempCwd });
			expect(refs.ok).toBe(true);
			expect(refs.head).toMatchObject({ oid: c2, branch: "main" });
		});
	});

	it("walks every local branch and tag in the all scope", async () => {
		await withConnection(async (clientWs, frames) => {
			const { c1, c2, c3 } = await seedBranches();
			const reply = await call(clientWs, frames, "h2", {
				verb: "gitHistory",
				directory: harnesses[0]!.tempCwd,
				scope: "all",
			});
			expect(reply.ok).toBe(true);
			const oids = (reply.commits as Array<{ oid: string }>).map((c) => c.oid);
			expect(oids).toContain(c2);
			expect(oids).toContain(c3);
			// One shared ancestor is listed once, not twice.
			expect(oids.filter((oid) => oid === c1)).toHaveLength(1);
		});
	});

	it("walks a named ref's ancestry and refuses an unknown one", async () => {
		await withConnection(async (clientWs, frames) => {
			const { c1, c3 } = await seedBranches();
			const reply = await call(clientWs, frames, "h3", {
				verb: "gitHistory",
				directory: harnesses[0]!.tempCwd,
				ref: "refs/heads/side",
			});
			expect(reply.ok).toBe(true);
			const oids = (reply.commits as Array<{ oid: string }>).map((c) => c.oid);
			expect(oids).toEqual([c3, c1, await harnesses[0]!.git("rev-list", "--max-parents=0", "HEAD")]);
			const missing = await call(clientWs, frames, "h3b", {
				verb: "gitHistory",
				directory: harnesses[0]!.tempCwd,
				ref: "refs/heads/missing",
			});
			expect(missing.ok).toBe(false);
		});
	});

	it("pages with skip and reports whether the walk continues", async () => {
		await withConnection(async (clientWs, frames) => {
			await seedBranches();
			const all = await call(clientWs, frames, "h4a", {
				verb: "gitHistory",
				directory: harnesses[0]!.tempCwd,
				scope: "all",
			});
			const allOids = (all.commits as Array<{ oid: string }>).map((c) => c.oid);
			const page = await call(clientWs, frames, "h4b", {
				verb: "gitHistory",
				directory: harnesses[0]!.tempCwd,
				scope: "all",
				max: 2,
			});
			expect(page.ok).toBe(true);
			expect(page.hasMore).toBe(true);
			expect((page.commits as Array<{ oid: string }>).map((c) => c.oid)).toEqual(allOids.slice(0, 2));
			const next = await call(clientWs, frames, "h4c", {
				verb: "gitHistory",
				directory: harnesses[0]!.tempCwd,
				scope: "all",
				max: 2,
				skip: 2,
			});
			expect(next.ok).toBe(true);
			expect((next.commits as Array<{ oid: string }>).map((c) => c.oid)).toEqual(allOids.slice(2, 4));
		});
	});

	it("reads a commit's full message only when asked", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			writeFileSync(join(bh.tempCwd, "message.txt"), "body\n");
			await bh.git("add", ".");
			await bh.git("commit", "-q", "-m", "message subject", "-m", "message body line one\nmessage body line two");
			const oid = await bh.git("rev-parse", "HEAD");

			const list = await call(clientWs, frames, "hm1", {
				verb: "gitHistory",
				directory: bh.tempCwd,
				ref: oid,
				max: 1,
			});
			expect(list.ok).toBe(true);
			expect((list.commits as Array<{ message?: string }>)[0]!.message).toBeUndefined();

			const detail = await call(clientWs, frames, "hm2", {
				verb: "gitHistory",
				directory: bh.tempCwd,
				ref: oid,
				max: 1,
				withMessage: true,
			});
			expect(detail.ok).toBe(true);
			const commit = (detail.commits as Array<{ oid: string; subject: string; message: string }>)[0]!;
			expect(commit.oid).toBe(oid);
			expect(commit.subject).toBe("message subject");
			expect(commit.message).toContain("message subject");
			expect(commit.message).toContain("message body line one\nmessage body line two");
		});
	});

	it("lists branches, peeled tags, and worktree checkouts", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			const { c1, c2 } = await seedBranches();
			const linked = mkdtempSync(join(tmpdir(), "pi-bridge-wt-"));
			scratch.push(linked);
			await bh.git("worktree", "add", "-q", join(linked, "side"), "side");
			const reply = await call(clientWs, frames, "r2", { verb: "gitRefs", directory: bh.tempCwd });
			expect(reply.ok).toBe(true);
			const refs = reply.refs as Array<{ kind: string; name: string; oid: string; current: boolean; ref: string }>;
			expect(refs).toEqual(
				expect.arrayContaining([
					{ kind: "branch", name: "side", ref: "refs/heads/side", oid: expect.any(String), current: false },
					{ kind: "branch", name: "main", ref: "refs/heads/main", oid: c2, current: true },
					{ kind: "tag", name: "light", ref: "refs/tags/light", oid: c1, current: false },
					// Annotated tag: the tag object is peeled to the commit it names.
					{ kind: "tag", name: "release", ref: "refs/tags/release", oid: c2, current: false },
				]),
			);
			// Remote-tracking namespaces are not this pane's object.
			expect(refs.some((ref) => ref.kind !== "branch" && ref.kind !== "tag")).toBe(false);
			const worktrees = reply.worktrees as Array<{ path: string; branch: string | null; current: boolean }>;
			expect(worktrees.find((w) => w.current)).toMatchObject({ branch: "main" });
			const other = worktrees.find((w) => {
				try {
					return realpathSync(w.path) === realpathSync(join(linked, "side"));
				} catch {
					return false;
				}
			});
			expect(other).toMatchObject({ branch: "side", current: false });
		});
	});

	it("walks a detached linked checkout's commit in the all scope", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			await seedBranches();
			// A commit no branch, tag, or this worktree's HEAD names: only a
			// linked checkout's detached HEAD keeps it reachable.
			await bh.git("checkout", "-q", "--detach", "side");
			writeFileSync(join(bh.tempCwd, "detached.txt"), "detached\n");
			await bh.git("add", ".");
			await bh.git("commit", "-q", "-m", "detached only");
			const detached = await bh.git("rev-parse", "HEAD");
			const linked = mkdtempSync(join(tmpdir(), "pi-bridge-wt-"));
			scratch.push(linked);
			await bh.git("worktree", "add", "-q", "--detach", join(linked, "detached"), detached);
			await bh.git("checkout", "-q", "main");

			const reply = await call(clientWs, frames, "h-wt", {
				verb: "gitHistory",
				directory: bh.tempCwd,
				scope: "all",
			});
			expect(reply.ok).toBe(true);
			const oids = (reply.commits as Array<{ oid: string }>).map((c) => c.oid);
			expect(oids).toContain(detached);
		});
	});

	it.skipIf(process.platform === "win32")(
		"falls back to line-based worktree porcelain on git without -z",
		async () => {
			const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname, initGitRepo: true });
			harnesses.push(bh);
			await bh.git("checkout", "-q", "--detach", "HEAD");
			writeFileSync(join(bh.tempCwd, "detached.txt"), "detached\n");
			await bh.git("add", ".");
			await bh.git("commit", "-q", "-m", "detached only");
			const detached = await bh.git("rev-parse", "HEAD");
			const linked = mkdtempSync(join(tmpdir(), "pi-bridge-wt-"));
			scratch.push(linked);
			const linkedPath = join(linked, "detached\ncheckout");
			await bh.git("worktree", "add", "-q", "--detach", linkedPath, detached);
			await bh.git("checkout", "-q", "main");

			const bin = mkdtempSync(join(tmpdir(), "pi-bridge-git-"));
			scratch.push(bin);
			const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
			writeFileSync(
				join(bin, "git"),
				`#!/bin/sh
if [ "$1" = "worktree" ] && [ "$2" = "list" ]; then
  for arg in "$@"; do
    if [ "$arg" = "-z" ]; then
      echo "error: unknown switch z" >&2
      exit 129
    fi
  done
fi
exec "$PI_TEST_REAL_GIT" "$@"
`,
				{ mode: 0o755 },
			);
			vi.stubEnv("PI_TEST_REAL_GIT", realGit);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);

			const refs = await runGitRefs(bh.tempCwd);
			expect(refs.worktrees.find((worktree) => worktree.path === linkedPath)).toMatchObject({
				oid: detached,
				branch: null,
				current: false,
			});
			const log = await runGitHistory(bh.tempCwd, { scope: "all" });
			expect(log.commits.map((commit) => commit.oid)).toContain(detached);
		},
	);

	it("names a detached HEAD and keeps an unborn repository an empty value", async () => {
		await withConnection(async (clientWs, frames) => {
			const bh = harnesses[0]!;
			await bh.git("checkout", "-q", "--detach", "HEAD");
			const detached = await call(clientWs, frames, "r3", { verb: "gitRefs", directory: bh.tempCwd });
			expect(detached.ok).toBe(true);
			expect((detached.head as { branch: string | null }).branch).toBeNull();
			// The commit log still walks the detached tip.
			const log = await call(clientWs, frames, "h5", { verb: "gitHistory", directory: bh.tempCwd });
			expect(log.ok).toBe(true);
			expect((log.commits as unknown[]).length).toBeGreaterThan(0);

			const empty = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
			harnesses.push(empty);
			await empty.git("init", "-q", "-b", "main");
			const emptyRefs = await call(clientWs, frames, "r4", { verb: "gitRefs", directory: empty.tempCwd });
			expect(emptyRefs.ok).toBe(true);
			expect(emptyRefs.head).toBeNull();
			expect(emptyRefs.refs).toEqual([]);
			const emptyLog = await call(clientWs, frames, "h6", { verb: "gitHistory", directory: empty.tempCwd });
			expect(emptyLog.ok).toBe(true);
			expect(emptyLog).toMatchObject({ commits: [], hasMore: false });
		});
	});

	it("serves history and refs with no attachment", async () => {
		const bh = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname, initGitRepo: true });
		harnesses.push(bh);
		const { serverWs, clientWs } = await createWsPair();
		const frames = collectFrames(clientWs);
		const conn = new Connection(serverWs, historyVerbs, null, false);
		await new Promise((r) => clientWs.once("open", r));

		const log = await call(clientWs, frames, "h7", { verb: "gitHistory", directory: bh.tempCwd });
		expect(log.ok).toBe(true);
		expect((log.commits as unknown[]).length).toBeGreaterThan(0);
		const refs = await call(clientWs, frames, "r5", { verb: "gitRefs", directory: bh.tempCwd });
		expect(refs.ok).toBe(true);
		conn.dispose();
		serverWs.close();
		clientWs.close();
	});
});
