import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { AuthStorage, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { LabelEntry } from "../../src/core/document/contract.ts";
import type { Patch, PatchOp } from "../../src/core/index.ts";
import { createManager, type Manager } from "./runtime-stub.ts";

const FIXTURE_URL = new URL("../../../coding-agent/test/fixtures/before-compaction.jsonl", import.meta.url);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface VerbHarness {
	manager: Manager;
	faux: ReturnType<typeof registerFauxProvider>;
	patches: Patch[];
	tempCwd: string;
	tempAgentDir: string;
	cleanup: () => void;
}

async function createVerbHarness(useFixture = true): Promise<VerbHarness> {
	const tempCwd = join(tmpdir(), `pi-bridge-verbs-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempCwd, { recursive: true });
	const tempAgentDir = join(tempCwd, "agent");
	mkdirSync(tempAgentDir, { recursive: true });
	const fixtureCopy = join(tempCwd, "session.jsonl");
	if (useFixture) copyFileSync(FIXTURE_URL.pathname, fixtureCopy);

	const faux = registerFauxProvider({
		models: [
			{ id: "faux-1", reasoning: true },
			{ id: "faux-2", reasoning: true },
		],
	});
	const authStorage = AuthStorage.inMemory();
	const model = faux.getModel("faux-1")!;
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage });
	await modelRuntime.setRuntimeApiKey(model.provider, "faux-key");
	modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models.map((m) => ({
			id: m.id,
			name: m.name,
			api: m.api,
			reasoning: m.reasoning,
			input: m.input,
			cost: m.cost,
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
			baseUrl: m.baseUrl,
		})),
	});
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		// The relay test asserts byte-exact image pass-through. Upstream's
		// prompt path now normalizes images for the provider (resize/convert),
		// which re-encodes or drops the fake fixture image; disable it so the
		// test observes only the Manager's relay behavior.
		images: { autoResize: false },
	} as Record<string, unknown>);
	const sessionManager = useFixture ? SessionManager.open(fixtureCopy, undefined, tempCwd) : undefined;

	const manager = await createManager({
		cwd: tempCwd,
		agentDir: tempAgentDir,
		modelRuntime,
		settingsManager,
		...(sessionManager ? { sessionManager } : {}),
		model,
	});

	const patches: Patch[] = [];
	manager.onPatch((p) => patches.push(p));

	return {
		manager,
		faux,
		patches,
		tempCwd,
		tempAgentDir,
		cleanup() {
			manager.dispose();
			faux.unregister();
			if (existsSync(tempCwd)) rmSync(tempCwd, { recursive: true, force: true });
		},
	};
}

function opsOfKind(patches: Patch[], opKind: string): PatchOp[] {
	return patches.flatMap((p) => p.ops).filter((o) => o.op === opKind);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Manager verbs", () => {
	const harnesses: VerbHarness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	// ── prompt model carries (the stateless client API) ─────────────────

	/** The path's model_change entries in file order. */
	const modelChanges = (m: Manager) =>
		Object.values(m.document.entries)
			.filter((e) => e.kind === "model_change")
			.sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));

	it("prompt applies a carried model and level before the turn", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		const before = modelChanges(h.manager).length;
		await h.manager.prompt("hello", undefined, { provider: "faux", modelId: "faux-2" }, "high");

		// The carry was applied (a model_change entry, the status pair, the level)
		// and the turn ran on it.
		const changes = modelChanges(h.manager);
		expect(changes).toHaveLength(before + 1);
		expect(changes.at(-1)).toMatchObject({ provider: "faux", modelId: "faux-2" });
		expect(h.manager.document.status.model).toEqual({ provider: "faux", modelId: "faux-2" });
		expect(h.manager.document.status.thinkingLevel).toBe("high");
	});

	it("prompt skips the carry when it names the current model", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		const before = modelChanges(h.manager).length;
		await h.manager.prompt("hello", undefined, { provider: "faux", modelId: "faux-1" });

		// No new model_change: carrying the in-force selection is a no-op, so a
		// client that always carries its inherited model spams no entries.
		expect(modelChanges(h.manager)).toHaveLength(before);
	});

	it("promptAdmitted replies at admission, while the turn still runs", async () => {
		const h = await createVerbHarness(false);
		harnesses.push(h);

		let releaseTurn: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		h.faux.setResponses([() => gate.then(() => fauxAssistantMessage("done"))]);

		// The wire `prompt` verb's lifetime (ADR 12 Reply semantics): the reply
		// lands at preflight, never at turn settle. A client that disconnects
		// mid-turn therefore never sees a failed send for a turn that is running.
		let replied = false;
		const reply = h.manager.promptAdmitted("hello").then(() => {
			replied = true;
		});
		await new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (h.manager.document.status.isStreaming) {
					clearInterval(timer);
					resolve();
				}
			}, 10);
		});
		expect(replied).toBe(true);
		expect(h.manager.document.status.isStreaming).toBe(true);

		releaseTurn!();
		await reply;
	});

	it("promptAdmitted applies a carried model and level before admission", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		const before = modelChanges(h.manager).length;
		await h.manager.promptAdmitted("hello", undefined, { provider: "faux", modelId: "faux-2" }, "high");

		// The reply describes the selection the run will use, so the carry must
		// already be applied when admission resolves.
		const changes = modelChanges(h.manager);
		expect(changes).toHaveLength(before + 1);
		expect(changes.at(-1)).toMatchObject({ provider: "faux", modelId: "faux-2" });
		expect(h.manager.document.status.model).toEqual({ provider: "faux", modelId: "faux-2" });
		expect(h.manager.document.status.thinkingLevel).toBe("high");
	});

	it("prompt rejects an unknown carried model", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		await expect(h.manager.prompt("hello", undefined, { provider: "nope", modelId: "nope-1" })).rejects.toThrow(
			"Model not found",
		);
	});

	it("prompt drops a differing carry while streaming (a queued steer keeps the running model)", async () => {
		const h = await createVerbHarness(false);
		harnesses.push(h);

		let releaseTurn: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		h.faux.setResponses([() => gate.then(() => fauxAssistantMessage("done"))]);

		const promptPromise = h.manager.prompt("hello");
		await new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (h.manager.document.status.isStreaming) {
					clearInterval(timer);
					resolve();
				}
			}, 10);
		});

		// A steer mid-turn with a different model carry: queued, and the carry
		// is NOT applied mid-run (the model under the in-flight turn would
		// change otherwise). The count is relative: a fresh session records
		// its initial model_change at creation (pi's sdk), which is not this
		// path's business.
		const before = modelChanges(h.manager).length;
		const steerPromise = h.manager.prompt("steer", undefined, { provider: "faux", modelId: "faux-2" });
		expect(h.manager.document.status.model).toEqual({ provider: "faux", modelId: "faux-1" });
		expect(modelChanges(h.manager)).toHaveLength(before);

		releaseTurn!();
		await promptPromise;
		await steerPromise;
	});

	// ── setModel ─────────────────────────────────────────────────────────

	it("setModel rejects invalid model", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		await expect(h.manager.setModel("nonexistent", "no-such-model")).rejects.toThrow("Model not found");
	});

	it("setModel emits patches with model_change entry and status update", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		h.patches.length = 0;
		await h.manager.setModel("faux", "faux-2");

		// Status model updated
		expect(h.manager.document.status.model).toEqual({ provider: "faux", modelId: "faux-2" });

		// model_change entry exists in document
		const kinds = Object.values(h.manager.document.entries).map((e) => e.kind);
		expect(kinds).toContain("model_change");

		// Patch was emitted with an add op for the new entry
		const addOps = opsOfKind(h.patches, "add");
		expect(addOps.length).toBeGreaterThan(0);
	});

	it("setModel repairs status.model when only the provider differs", async () => {
		// Same model id offered by two providers: switching between them must
		// re-key /status/model on the full pair, not just the id. The refresh
		// boundary (the Manager) is the owner of this status repair.
		const tempCwd = join(tmpdir(), `pi-bridge-verbs-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempCwd, { recursive: true });
		const tempAgentDir = join(tempCwd, "agent");
		mkdirSync(tempAgentDir, { recursive: true });
		const fauxA = registerFauxProvider({ provider: "faux-a", models: [{ id: "shared" }] });
		const fauxB = registerFauxProvider({ provider: "faux-b", models: [{ id: "shared" }] });
		const authStorage = AuthStorage.inMemory();
		const modelRuntime = await ModelRuntime.create({ credentials: authStorage });
		for (const faux of [fauxA, fauxB]) {
			const model = faux.getModel();
			await modelRuntime.setRuntimeApiKey(model.provider, "faux-key");
			modelRuntime.registerProvider(model.provider, {
				baseUrl: model.baseUrl,
				apiKey: "faux-key",
				api: faux.api,
				models: faux.models.map((m) => ({
					id: m.id,
					name: m.name,
					api: m.api,
					reasoning: m.reasoning,
					input: m.input,
					cost: m.cost,
					contextWindow: m.contextWindow,
					maxTokens: m.maxTokens,
					baseUrl: m.baseUrl,
				})),
			});
		}
		const manager = await createManager({
			cwd: tempCwd,
			agentDir: tempAgentDir,
			modelRuntime,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } } as Record<string, unknown>),
			model: fauxA.getModel(),
		});
		harnesses.push({
			manager,
			faux: fauxA,
			patches: [],
			tempCwd,
			tempAgentDir,
			cleanup() {
				manager.dispose();
				fauxA.unregister();
				fauxB.unregister();
				if (existsSync(tempCwd)) rmSync(tempCwd, { recursive: true, force: true });
			},
		});
		const patches: Patch[] = [];
		manager.onPatch((p) => patches.push(p));

		await manager.setModel("faux-a", "shared");
		expect(manager.document.status.model).toEqual({ provider: "faux-a", modelId: "shared" });

		patches.length = 0;
		await manager.setModel("faux-b", "shared");
		// The provider is the only difference, and the status still moved.
		expect(manager.document.status.model).toEqual({ provider: "faux-b", modelId: "shared" });
		const modelOps = patches.flatMap((p) => p.ops).filter((o) => o.path === "/status/model");
		expect(modelOps).toHaveLength(1);
		expect(modelOps[0]).toEqual({
			op: "replace",
			path: "/status/model",
			value: { provider: "faux-b", modelId: "shared" },
		});
	});

	// ── setThinkingLevel ─────────────────────────────────────────────────

	it("setThinkingLevel emits event-driven status update", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		h.patches.length = 0;
		await h.manager.setThinkingLevel("high");

		// Status thinkingLevel updated via event + refresh
		expect(h.manager.document.status.thinkingLevel).toBe("high");
		expect(h.patches.length).toBeGreaterThan(0);
	});

	// ── renameSession ────────────────────────────────────────────────────

	it("renameSession updates status.name and emits patches", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		h.patches.length = 0;
		await h.manager.renameSession("test-session-name");

		// Status name updated via session_info_changed event
		expect(h.manager.document.status.name).toBe("test-session-name");

		// Patches emitted (at minimum: status.name update)
		expect(h.patches.length).toBeGreaterThan(0);
	});

	// ── setLabel ─────────────────────────────────────────────────────────

	it("setLabel appends a label entry, publishes it via the refresh boundary, and clears with empty string", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		const entryIds = Object.keys(h.manager.document.entries).filter((id) => !id.startsWith("pending:"));
		const target = entryIds[0]!;

		h.patches.length = 0;
		await h.manager.setLabel(target, "checkpoint");

		// The label entry is in the Document (appendLabelChange appends
		// silently; the verb's refresh is what publishes it).
		const labelEntries = Object.values(h.manager.document.entries).filter(
			(e): e is LabelEntry => e.kind === "label" && e.targetId === target,
		);
		expect(labelEntries).toHaveLength(1);
		expect(labelEntries[0]!.label).toBe("checkpoint");
		expect(h.patches.length).toBeGreaterThan(0);

		// Clearing: an empty string maps to appendLabelChange(undefined).
		await h.manager.setLabel(target, "");
		// Ordered by file position: an all-digit entry id enumerates before every
		// string key in a JS object, so map order is not append order.
		const after = Object.values(h.manager.document.entries)
			.filter((e): e is LabelEntry => e.kind === "label" && e.targetId === target)
			.sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
		expect(after.at(-1)!.label).toBeUndefined();
	});

	it("a silent append published before a child keeps the parent chain resolvable", async () => {
		// A label is appended with no event of its own. A later entry parents on
		// the label, so publishing the child without first reading the label from
		// pi's entry list would leave the consumer with an unresolvable leaf.
		const h = await createVerbHarness();
		harnesses.push(h);

		const target = Object.keys(h.manager.document.entries)[0]!;
		await h.manager.setLabel(target, "checkpoint");
		await h.manager.executeBash("echo chained");

		const entries = h.manager.document.entries;
		const label = Object.values(entries).find((e) => e.kind === "label" && e.targetId === target);
		const bash = Object.values(entries).find((e) => e.kind === "bash_execution");
		expect(label).toBeDefined();
		expect(bash).toBeDefined();
		// The child's parent is in the same document — the label was read from
		// pi's entry list, not from an event payload that never arrived.
		expect(bash?.parentId === null || entries[bash!.parentId!] !== undefined).toBe(true);

		// Every entry's parent resolves, from the leaf back to the root.
		let cursor: string | null = h.manager.document.status.leafId;
		const seen = new Set<string>();
		while (cursor !== null) {
			expect(entries[cursor], `unresolved parent ${cursor}`).toBeDefined();
			expect(seen.has(cursor)).toBe(false);
			seen.add(cursor);
			cursor = entries[cursor]!.parentId;
		}
	});

	it("setLabel rejects an unknown target", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		await expect(h.manager.setLabel("nonexistent-id", "x")).rejects.toThrow();
	});

	it("setLabel rejects while a turn is in flight (server-side mutation lock)", async () => {
		const h = await createVerbHarness(false);
		harnesses.push(h);

		let releaseTurn: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		h.faux.setResponses([() => gate.then(() => fauxAssistantMessage("done"))]);

		const promptPromise = h.manager.prompt("hello");
		await new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (h.manager.document.status.isStreaming) {
					clearInterval(timer);
					resolve();
				}
			}, 10);
		});

		const entryIds = Object.keys(h.manager.document.entries);
		await expect(h.manager.setLabel(entryIds[0]!, "x")).rejects.toThrow();

		releaseTurn!();
		await promptPromise;
	});

	// ── navigate ─────────────────────────────────────────────────────────

	it("navigate updates leafId and emits leafId patch", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		// Navigate to the first committed entry
		const entryIds = Object.keys(h.manager.document.entries).filter((id) => !id.startsWith("pending:"));
		expect(entryIds.length).toBeGreaterThan(0);

		// Navigate to an entry that is NOT the current leaf
		const originalLeafId = h.manager.document.status.leafId;
		// Pick a non-leaf target if possible
		const nonLeafId = entryIds.find((id) => id !== originalLeafId) ?? entryIds[0];

		h.patches.length = 0;
		await h.manager.navigate(nonLeafId);

		// leafId should point to the navigation target
		expect(h.manager.document.status.leafId).toBe(nonLeafId);

		// Patch emitted for leafId change
		expect(h.patches.length).toBeGreaterThan(0);
	});

	it("navigate recomputes the branch statistics of the new selection", async () => {
		// The projection owns the leaf: a branch move must re-derive the stats
		// that describe the selected branch. Publishing the leaf alone left the
		// previous branch's message/token rollup in place.
		const h = await createVerbHarness();
		harnesses.push(h);

		const before = h.manager.document.status.stats;
		const originalLeafId = h.manager.document.status.leafId;
		expect(before.messages).toBeGreaterThan(0);

		// Reset to the root: the empty branch has no messages at all.
		await h.manager.navigate(null);
		expect(h.manager.document.status.leafId).toBeNull();
		expect(h.manager.document.status.stats.messages).toBe(0);
		expect(h.manager.document.status.stats.tokens.total).toBe(0);

		await h.manager.navigate(originalLeafId);
		expect(h.manager.document.status.stats).toEqual(before);
	});

	it("navigate rejects invalid entry id", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		await expect(h.manager.navigate("nonexistent-id")).rejects.toThrow();
	});

	it("navigate rejects while a turn is in flight (server-side mutation lock)", async () => {
		const h = await createVerbHarness(false);
		harnesses.push(h);

		// Gated faux response: hold the turn open so streaming state is real.
		let releaseTurn: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		h.faux.setResponses([() => gate.then(() => fauxAssistantMessage("done"))]);

		const promptPromise = h.manager.prompt("hello");
		await new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (h.manager.document.status.isStreaming) {
					clearInterval(timer);
					resolve();
				}
			}, 10);
		});

		// Client-side discipline aside, the daemon is the enforcement point:
		// a raw RPC or second tab must not fork mid-turn.
		await expect(h.manager.navigate(null)).rejects.toThrow(/in flight/);
		const committed = Object.keys(h.manager.document.entries).filter((id) => !id.startsWith("pending:"));
		if (committed.length > 0) {
			await expect(h.manager.navigate(committed[0])).rejects.toThrow(/in flight/);
		}

		releaseTurn!();
		await promptPromise;
		await expect(h.manager.navigate(null)).resolves.toBeUndefined();
	});

	// ── fresh session allocation (architecture.md §2) ────────────────────────────────

	it("allocates a fresh session inside the Manager's agentDir session directory", async () => {
		const h = await createVerbHarness(false);
		harnesses.push(h);

		// SessionManager.create would use the process-global agent dir; the daemon
		// computes Project session storage from its own agentDir. They must agree.
		expect(h.manager.sessionFile.startsWith(join(h.tempAgentDir, "sessions"))).toBe(true);
		expect(h.manager.sessionFile.endsWith(".jsonl")).toBe(true);
		expect(h.manager.liveSessionId.length).toBeGreaterThan(0);
	});

	// ── abort ────────────────────────────────────────────────────────────

	it("abort completes without error when idle", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		await expect(h.manager.abort()).resolves.toBeUndefined();
	});

	it("abort during prompt does not throw and settles streaming", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		const promptPromise = h.manager.prompt("hello");
		const abortPromise = h.manager.abort();
		await Promise.all([promptPromise, abortPromise]);

		// After abort, streaming flag should be false
		expect(h.manager.document.status.isStreaming).toBe(false);
	});

	it("prompt relays image attachments into the user message", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		// Scripted response factory captures the request context; the last user
		// message must carry the image attachment Manager.prompt was given.
		let lastContext: Context | undefined;
		h.faux.setResponses([
			(context: Context) => {
				lastContext = context;
				return fauxAssistantMessage("ok");
			},
		]);

		await h.manager.prompt("look at this", [{ type: "image", data: "aGk=", mimeType: "image/png" }]);

		expect(lastContext).toBeDefined();
		const lastUser = [...(lastContext?.messages ?? [])].reverse().find((m) => m.role === "user");
		expect(lastUser).toBeDefined();
		const content = lastUser!.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		expect(content.some((c) => c.type === "text" && c.text === "look at this")).toBe(true);
		expect(content.some((c) => c.type === "image" && c.data === "aGk=" && c.mimeType === "image/png")).toBe(true);
	});

	it("promptAdmitted resolves at admission, while the turn is still streaming", async () => {
		const h = await createVerbHarness(false); // fresh session: empty history
		harnesses.push(h);

		// A gated faux response: the turn cannot settle until the test releases it.
		let releaseTurn: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		h.faux.setResponses([() => gate.then(() => fauxAssistantMessage("done"))]);

		await h.manager.promptAdmitted("hello");

		// Admission resolved while the gated turn runs: the user message is
		// recorded once the turn's events begin to flow…
		const rolesOf = () =>
			Object.values(h.manager.document.entries)
				.filter((e) => e.kind === "message")
				.map((e) => (e.kind === "message" ? e.role : ""));
		await new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (rolesOf().includes("user")) {
					clearInterval(timer);
					resolve();
				}
			}, 10);
		});
		const roles = rolesOf();
		// …but the assistant reply cannot arrive while the gate holds — the
		// resolution really did precede turn completion.
		expect(roles).not.toContain("assistant");

		releaseTurn!();
		await new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (!h.manager.document.status.isStreaming) {
					clearInterval(timer);
					resolve();
				}
			}, 10);
		});
		const settled = Object.values(h.manager.document.entries)
			.filter((e) => e.kind === "message")
			.map((e) => (e.kind === "message" ? e.role : ""));
		expect(settled).toContain("assistant");
	});

	// ── idle-state refresh ────────────────────────────────────────────────

	it("setModel refreshes immediately when idle", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		h.patches.length = 0;
		await h.manager.setModel("faux", "faux-2");

		expect(h.patches.length).toBeGreaterThan(0);
	});

	it("setThinkingLevel refreshes immediately when idle", async () => {
		const h = await createVerbHarness();
		harnesses.push(h);

		h.patches.length = 0;
		await h.manager.setThinkingLevel("high");

		expect(h.patches.length).toBeGreaterThan(0);
	});
}, 30000);
