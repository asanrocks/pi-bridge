// Git-stamp integration tests (host/git-stamps.md): identity stamps written by the bridge-bundled
// extension, driven through the full Manager + faux-provider stack in a real
// temporary git repository. Failure paths that need a fake process (missing
// binary, timeout, abort) are covered by git-stamp-extension.test.ts.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Entry } from "../../src/core/index.ts";
import { GIT_STAMP_CUSTOM_TYPE, parseGitStampEntry } from "../../src/core/index.ts";
import type { GitRunner } from "../../src/host/git-stamps/contract.ts";
import type { TurnVM } from "../../src/viewmodel/index.ts";
import { computeViewModel } from "../../src/viewmodel/index.ts";
import type { BridgeHarness } from "./harness.ts";
import { createBridgeHarness } from "./harness.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface StampInfo {
	id: string;
	parentId: string | null;
	anchor: string;
	commit: string | null;
	branch: string | null;
	commitSubject: string | null;
}

/** Valid git stamps in the document, ordered by file position (ord). */
function stamps(h: BridgeHarness): StampInfo[] {
	return Object.values(h.manager.document.entries)
		.filter((e) => e.kind === "custom" && e.customType === GIT_STAMP_CUSTOM_TYPE)
		.sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0))
		.map((e) => {
			const s = parseGitStampEntry(e);
			if (!s) throw new Error("stamp in document failed to parse");
			return {
				id: e.id,
				parentId: e.parentId,
				anchor: s.anchor,
				commit: s.commit,
				branch: s.branch,
				commitSubject: s.v === 2 ? s.commitSubject : null,
			};
		});
}

/** Wait until the document holds n stamps (stamps land asynchronously:
 * the user-bash observation is queued, not awaited). */
async function waitForStamps(h: BridgeHarness, n: number): Promise<StampInfo[]> {
	for (let i = 0; i < 200 && stamps(h).length < n; i++) {
		await new Promise((r) => setTimeout(r, 10));
	}
	return stamps(h);
}

function userMessageEntry(h: BridgeHarness, text: string): Entry {
	const found = Object.values(h.manager.document.entries).find(
		(e) => e.kind === "message" && e.role === "user" && e.content.some((c) => c.type === "text" && c.text === text),
	);
	if (!found) throw new Error(`user message not found: ${text}`);
	return found;
}

/** Custom tool that commits in the harness repo — wired to h.git per test. */
let toolGit: (...args: string[]) => Promise<string> = async () => "";
const commitTool: ToolDefinition = {
	name: "git-commit",
	label: "Git Commit",
	description: "Create an empty commit in the test repository.",
	parameters: Type.Object({}),
	async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
		await toolGit("commit", "--allow-empty", "-q", "-m", `agent commit in ${ctx.cwd}`);
		return { content: [{ type: "text", text: "committed" }], details: {} };
	},
};

async function commit(h: BridgeHarness, message: string): Promise<string> {
	await h.git("commit", "--allow-empty", "-q", "-m", message);
	return h.git("rev-parse", "HEAD");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("git identity stamps (integration)", () => {
	it("dispose drains a running git observation before the runtime goes", async () => {
		// The teardown order is the invariant: abort/finalize, stop admitting
		// observations, drain the admitted ones (their appends land on a live
		// runtime), then dispose the runtime. A gated runner reproduces a
		// slow git without one on PATH.
		let releaseObservation!: () => void;
		const observed = new Promise<void>((resolve) => {
			releaseObservation = resolve;
		});
		let runs = 0;
		const runner: GitRunner = async (args) => {
			runs += 1;
			if (runs === 1) await observed; // hold the observation's first query
			if (args[0] === "rev-parse") return { code: 0, stdout: `${"a1".repeat(20)}\n`, killed: false };
			if (args[0] === "symbolic-ref") return { code: 0, stdout: "main\n", killed: false };
			return { code: 0, stdout: "gated subject\n", killed: false };
		};
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("ok")],
			gitStamps: true,
			gitStampRunner: runner,
		});
		harnesses.push(h);

		// The user-bash boundary enqueues an observation; the gated runner
		// holds its first git query.
		await h.manager.executeBash("true");
		await vi.waitFor(() => expect(runs).toBeGreaterThanOrEqual(1));

		let disposed = false;
		const disposing = h.manager.dispose().then(() => {
			disposed = true;
		});
		await new Promise((r) => setTimeout(r, 30));
		// The observation still runs: the runtime is not torn down beside it.
		expect(disposed).toBe(false);

		releaseObservation();
		await disposing;
		expect(disposed).toBe(true);
		// The drained observation appended its stamp to the session before the
		// runtime went — no append reached a disposed runtime. The bridge
		// Document is not refreshed after the event subscription is gone, so
		// assert on pi's authoritative entry list.
		const appended = h.sessionManager
			.getEntries()
			.filter((e) => (e as { customType?: string }).customType === GIT_STAMP_CUSTOM_TYPE);
		expect(appended).toHaveLength(1);

		// No git spawn starts after dispose resolved, and a second dispose
		// joins the first teardown instead of running it again.
		const runsAfter = runs;
		await h.manager.dispose();
		await new Promise((r) => setTimeout(r, 30));
		expect(runs).toBe(runsAfter);
	});

	const harnesses: BridgeHarness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("first prompt writes one baseline stamp, parented before the user message", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("ok")],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);
		const head = await h.git("rev-parse", "HEAD");

		await h.manager.prompt("stamp me");

		const s = stamps(h);
		expect(s).toHaveLength(1);
		expect(s[0]).toMatchObject({ anchor: "prompt", commit: head, branch: "main" });
		// The stamp is appended during the awaited message_start handler, so
		// the user message parents onto it.
		expect(userMessageEntry(h, "stamp me").parentId).toBe(s[0]!.id);
	});

	it("stamp append patches precede the user message append", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("ok")],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);

		await h.manager.prompt("patch order");

		const user = userMessageEntry(h, "patch order");
		const stamp = stamps(h)[0]!;
		// Index of the first op that mentions the entry id, in wire order. The wire
		// may compact single-append patches, so match on serialized content.
		// Upstream commits a turn's boundary drafts (system message, stamp, user
		// message) before one refresh installs them, so compare op order rather than patch
		// order: the stamp's append still precedes the user message's parentId
		// update, which is what the live identity fold depends on.
		const opIndexOf = (id: string) =>
			h.ops.findIndex((op) => (op.op === "append" || op.op === "add") && JSON.stringify(op).includes(`"${id}"`));
		expect(opIndexOf(user.id)).toBeGreaterThanOrEqual(0);
		expect(opIndexOf(stamp.id)).toBeGreaterThanOrEqual(0);
		expect(opIndexOf(stamp.id)).toBeLessThan(opIndexOf(user.id));
	});

	it("unchanged identity writes no further stamps across prompts and turn ends", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);

		await h.manager.prompt("first");
		await h.manager.prompt("second");
		await h.manager.prompt("third");

		expect(stamps(h)).toHaveLength(1);
	});

	it("a commit between turns produces a prompt-anchored transition with its subject", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("one"), fauxAssistantMessage("two")],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);

		await h.manager.prompt("before commit");
		const head2 = await commit(h, "between turns");
		await h.manager.prompt("after commit");

		const s = stamps(h);
		expect(s).toHaveLength(2);
		expect(s[1]).toMatchObject({ anchor: "prompt", commit: head2, branch: "main", commitSubject: "between turns" });
	});

	it("an agent tool that commits produces a tool_end transition between its tool call and result", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [
				fauxAssistantMessage(fauxToolCall("git-commit", {}), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("committed"),
			],
			customTools: [commitTool],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);
		toolGit = h.git;
		const head1 = await h.git("rev-parse", "HEAD");

		await h.manager.prompt("commit for me");

		const s = stamps(h);
		expect(s).toHaveLength(2);
		expect(s[0]).toMatchObject({ anchor: "prompt", commit: head1 });
		expect(s[1]).toMatchObject({
			anchor: "tool_end",
			commit: await h.git("rev-parse", "HEAD"),
			commitSubject: expect.stringContaining("agent commit in"),
		});
		// The tool-end stamp is appended in the awaited tool_execution_end
		// handler: after the assistant tool-call entry, before the tool result.
		const parent = h.manager.document.entries[s[1]!.parentId!];
		expect(
			parent !== undefined &&
				parent.kind === "message" &&
				parent.role === "assistant" &&
				parent.content.some((c) => c.type === "toolCall"),
		).toBe(true);
		const toolResultEntry = Object.values(h.manager.document.entries).find(
			(e) => e.kind === "tool_result" && e.parentId === s[1]!.id,
		);
		expect(toolResultEntry).toBeDefined();
	});

	it("a user bash commit produces a user_bash_end transition after the bash entry", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("one"), fauxAssistantMessage("two")],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);

		await h.manager.prompt("before bash");
		const head1 = await h.git("rev-parse", "HEAD");
		await h.manager.executeBash("git commit --allow-empty -q -m 'user bash commit'");

		const s = await waitForStamps(h, 2);
		expect(s).toHaveLength(2);
		// The bash stamp carries no ord until the next refresh installs it, so
		// select by anchor rather than position.
		const promptStamp = s.find((x) => x.anchor === "prompt");
		const bashStamp = s.find((x) => x.anchor === "user_bash_end");
		expect(promptStamp).toMatchObject({ commit: head1 });
		expect(bashStamp).toMatchObject({
			commit: await h.git("rev-parse", "HEAD"),
			commitSubject: "user bash commit",
		});
		// Parented onto the bash entry (no later append intervenes).
		const bashEntry = Object.values(h.manager.document.entries).find(
			(e) => e.kind === "bash_execution" && e.command.includes("user bash commit"),
		);
		expect(bashEntry).toBeDefined();
		expect(bashStamp!.parentId).toBe(bashEntry!.id);
	});

	it("two separate committing turns produce two transitions", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);

		await h.manager.prompt("t1");
		await commit(h, "c1");
		await h.manager.prompt("t2");
		await commit(h, "c2");
		await h.manager.prompt("t3");

		const s = stamps(h);
		expect(s).toHaveLength(3);
		expect(s.map((x) => x.anchor)).toEqual(["prompt", "prompt", "prompt"]);
	});

	it("forking from an earlier entry uses that path's baseline, not the abandoned one", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);

		await h.manager.prompt("root turn");
		const head2 = await commit(h, "advance main");
		await h.manager.prompt("second turn");
		// The fork path's last stamp is the first prompt's (head1), so the
		// unchanged head2 is still a transition relative to that path.
		await h.manager.navigate(userMessageEntry(h, "root turn").id);
		await h.manager.prompt("forked turn");

		const s = stamps(h);
		expect(s).toHaveLength(3);
		expect(s[2]).toMatchObject({ anchor: "prompt", commit: head2 });
		// The forked stamp's parent chain must not include the abandoned branch.
		expect(s[2]!.parentId).toBe(userMessageEntry(h, "root turn").id);
		expect(userMessageEntry(h, "forked turn").parentId).toBe(s[2]!.id);
	});

	it("a non-git working directory stays silent", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("one"), fauxAssistantMessage("two")],
			gitStamps: true,
		});
		harnesses.push(h);

		await h.manager.prompt("no repo here");
		await h.manager.prompt("still no repo");

		expect(stamps(h)).toHaveLength(0);
		expect(userMessageEntry(h, "no repo here").kind).toBe("message");
	});

	it("a repository created mid-session establishes a baseline on the next prompt", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("one"), fauxAssistantMessage("two")],
			gitStamps: true,
		});
		harnesses.push(h);

		await h.manager.prompt("before git init");
		expect(stamps(h)).toHaveLength(0);

		await h.git("init", "-q", "-b", "main");
		await h.git("config", "user.email", "bridge@test");
		await h.git("config", "user.name", "Bridge Test");
		await h.git("commit", "--allow-empty", "-q", "-m", "initial");
		const head = await h.git("rev-parse", "HEAD");

		await h.manager.prompt("after git init");
		const s = stamps(h);
		expect(s).toHaveLength(1);
		expect(s[0]).toMatchObject({ anchor: "prompt", commit: head, branch: "main" });
	});

	it("a detached HEAD is recorded with a null branch", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [fauxAssistantMessage("one"), fauxAssistantMessage("two")],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);

		await h.manager.prompt("attached");
		const head = await h.git("rev-parse", "HEAD");
		await h.git("checkout", "-q", "--detach");
		await h.manager.prompt("detached");

		const s = stamps(h);
		expect(s).toHaveLength(2);
		expect(s[1]).toMatchObject({ anchor: "prompt", commit: head, branch: null });
	});

	// Regression (profiled live failure, 2026-09-22, fixed by the stable-id
	// projection): a mid-turn tool_end stamp was appended with parentId = the
	// REAL assistant entry id from the session file, which the live document
	// did not know yet under its provisional naming. entry_appended moved
	// status.leafId onto the stamp, the leaf-path walk stopped at the unknown
	// parent, and the ViewModel collapsed to the lone git card — the client
	// unmounted the whole conversation (blank page), then the turn-end
	// refresh restored it with zero identity reuse: every turn remounted and
	// every Markdown block re-parsed (a 500ms main-thread task in the wild).
	it("a mid-turn tool_end stamp never collapses the turn list or breaks turn identity", async () => {
		const h = await createBridgeHarness({
			fixturePath: FIXTURE_URL.pathname,
			responses: [
				fauxAssistantMessage(fauxToolCall("git-commit", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("Committed as 55cfb24ef — 1 file, 2 insertions."),
			],
			customTools: [commitTool],
			gitStamps: true,
			initGitRepo: true,
		});
		harnesses.push(h);
		toolGit = h.git;

		const keyOf = (t: TurnVM) => (t.kind === "assistant" ? t.turnKey : t.entryId);
		// Identity reuse is not expected for: (a) user-bash turns, which do not
		// participate in prevTurns reuse at all (a separate gap), and (b) the
		// turn that is actively growing — the trailing turn while the session
		// streams, whose content legitimately changes on every flush.
		const isGrowing = (t: TurnVM, vm: ReturnType<typeof computeViewModel>) =>
			t === vm.turns[vm.turns.length - 1] && h.manager.document.status.isStreaming;

		// Checked after every emitted patch, against the previous projection.
		const failures: string[] = [];
		let prev = computeViewModel({ document: h.manager.document, models: [] });
		const baseline = prev.turns.length; // the fixture-resumed history
		expect(baseline).toBeGreaterThan(10);

		h.manager.onPatch(() => {
			const vm = computeViewModel({ document: h.manager.document, models: [] }, prev);
			if (vm.turns.length < baseline) {
				failures.push(`turn list collapsed mid-turn: ${baseline} -> ${vm.turns.length}`);
			}
			// One patch appends or seals at most one entry; a mass re-add is the
			// blank-page remount signature.
			const added = vm.turns.filter((t) => !prev.turns.some((p) => keyOf(p) === keyOf(t))).length;
			if (added > 3) failures.push(`patch materialized ${added} turns (identity reuse lost)`);
			for (const t of vm.turns) {
				const key = keyOf(t);
				if (t.kind === "userBash" || isGrowing(t, vm)) continue;
				const p = prev.turns.find((x) => keyOf(x) === key);
				// Sealing replaces an entry with its persisted form on purpose, so a
				// new object is only a break when nothing rendered changed.
				if (p !== undefined && p !== t && JSON.stringify(p) === JSON.stringify(t)) {
					failures.push(`turn identity broken: ${key}`);
				}
			}
			prev = vm;
		});

		await h.manager.prompt("commit for me");
		expect(failures).toEqual([]);

		// The stamp must fold inline into the open assistant turn (its
		// tool_end anchor, pending non-empty), never surface as a standalone
		// GitChangeTurn.
		const final = computeViewModel({ document: h.manager.document, models: [] });
		expect(final.turns.some((t) => t.kind === "gitChange")).toBe(false);
		const last = final.turns[final.turns.length - 1]!;
		expect(last.kind).toBe("assistant");
		if (last.kind === "assistant") {
			expect(last.gitChanges?.[0]?.identity.commit).toBe(await h.git("rev-parse", "HEAD"));
		}
	});
});
