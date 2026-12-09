// Agent control integration — a real Worker, a real parent turn, and one real
// spawned Session.
//
// The parent's faux model calls `spawn_agent`; the tool must create, register,
// and prompt a second Session stored at its task path. This is the wiring the
// unit tests cannot see: `createManager` handing the tools to the runtime,
// `spawnControlledAgent` claiming an address and reusing the Worker's creation
// path, the mail journal surviving a Worker restart, and a reloaded child
// reporting the turn its file records.

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
	AuthStorage,
	getDefaultSessionDir,
	ModelRuntime,
	type SessionEntry,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_MESSAGE_CUSTOM_TYPE } from "../../src/core/index.ts";
import { createSessionRuntime } from "../../src/host/session-runtime/index.ts";
import type { ProjectConfig } from "../../src/host/storage/contract.ts";
import { resolveStemPath } from "../../src/host/storage/index.ts";
import type { ActivationRecord } from "../../src/host/worker/activation-registry.ts";
import { stemForAgentPath } from "../../src/host/worker/agent-coordinator.ts";
import { lastAssistantTextBefore } from "../../src/host/worker/controlled-agent.ts";
import { createLocalWorker, type LocalWorker } from "../../src/host/worker/index.ts";
import { appendMail, readMail } from "../../src/host/worker/mail-journal.ts";

const cleanups: Array<() => Promise<void> | void> = [];

/** The registered faux model as `spawn_agent` requires it: `model` is a required
 * parameter, so every spawn names the model its child runs on. */
const FAUX_MODEL_REF = "faux/faux-1";

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("timed out");
}

type WorkerBundle = {
	worker: LocalWorker;
	project: ProjectConfig;
	faux: ReturnType<typeof registerFauxProvider>;
};

type FauxResponses = Parameters<ReturnType<typeof registerFauxProvider>["setResponses"]>[0];

/** One Worker over an existing root. A second call on the same root is the
 * restart the durable Sessions survive and the runtime's agent tree does not. */
async function createWorkerAt(root: string, responses: FauxResponses): Promise<WorkerBundle> {
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const sessionDir = getDefaultSessionDir(root, agentDir);
	mkdirSync(sessionDir, { recursive: true });

	const faux = registerFauxProvider({ models: [{ id: "faux-1", reasoning: true }] });
	faux.setResponses(responses);
	const model = faux.getModel();
	const modelRuntime = await ModelRuntime.create({ credentials: AuthStorage.inMemory() });
	await modelRuntime.setRuntimeApiKey(model.provider, "faux-key");
	modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models.map((entry) => ({
			id: entry.id,
			name: entry.name,
			api: entry.api,
			reasoning: entry.reasoning,
			input: entry.input,
			cost: entry.cost,
			contextWindow: entry.contextWindow,
			maxTokens: entry.maxTokens,
			baseUrl: entry.baseUrl,
		})),
	});
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } } as Record<string, unknown>);
	const project: ProjectConfig = { id: "proj", cwd: root, sessionDir };
	const worker = createLocalWorker({
		projects: [project],
		agentDir,
		modelRuntime,
		projectSettings: new Map([[project.id, settingsManager]]),
		globalSettings: settingsManager,
		idleGcMs: 60_000,
		unflushedIdleGcMs: 60_000,
		requestedThinkingLevel: () => "off",
		runtimeFactory: (options) =>
			createSessionRuntime({
				...options,
				settingsManager,
				model: model as never,
				gitStamps: false,
			}),
	});
	return { worker, project, faux };
}

async function createWorker(): Promise<WorkerBundle> {
	const root = join(tmpdir(), `pi-bridge-agent-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const bundle = await createWorkerAt(root, [
		fauxAssistantMessage(
			fauxToolCall("spawn_agent", {
				task_name: "worker",
				message: "do it",
				fork_turns: "none",
				model: FAUX_MODEL_REF,
			}),
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage("child done"),
		fauxAssistantMessage("parent done"),
	]);
	cleanups.push(async () => {
		await bundle.worker.dispose();
		rmSync(root, { recursive: true, force: true });
	});
	return bundle;
}

/** Split a one-child tree by the storage layout: the spawner's stem is
 * top-level, the child's sits one directory below it. */
function spawnPair(worker: LocalWorker): { spawner: ActivationRecord; child: ActivationRecord } {
	const records = worker.liveRecords();
	const spawner = records.find((record) => !record.ref.stem.includes("/"));
	const child = records.find((record) => record.ref.stem.includes("/"));
	if (spawner === undefined || child === undefined) throw new Error("tree records missing");
	return { spawner, child };
}

/** The text of every tool result in a branch, unescaped: a tool that returns JSON
 * is read as the payload the model saw. */
function toolTexts(file: string): string[] {
	try {
		return SessionManager.open(file)
			.getBranch()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult"
					? entry.message.content.filter((part) => part.type === "text").map((part) => part.text)
					: [],
			);
	} catch {
		return [];
	}
}

/** The tool-result text a finished branch carries, for a refused call.
 *
 * A tool that throws is recorded by pi as an error result, so the refusal the
 * model saw is an entry rather than the tool's own return value. */
function toolResultText(file: string): string {
	try {
		const results: string[] = [];
		for (const entry of SessionManager.open(file).getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
			results.push(JSON.stringify(entry.message.content));
		}
		return results.join("\n");
	} catch {
		return "";
	}
}

describe("agent control integration", () => {
	describe("the path-to-file mapping", () => {
		// A spawn writes `<spawner stem>/<task name>`, so the tree hangs off the root's
		// stem and its storage layout is the path. Every address the control plane
		// needs is answered here, including a parent's from a grandchild: a second
		// copy of this arithmetic is what the seam exists to prevent.
		it("maps a path to the stem the spawn wrote, at any depth", () => {
			expect(stemForAgentPath("root/a", "/root/a", "/root/a/b")).toBe("root/a/b");
			expect(stemForAgentPath("root/a/b", "/root/a/b", "/root/a")).toBe("root/a");
			expect(stemForAgentPath("root/a/b/c", "/root/a/b/c", "/root")).toBe("root");
		});
	});

	describe("a forked child's result read", () => {
		const assistant = (id: string, text: string): SessionEntry =>
			({ id, type: "message", message: { role: "assistant", content: [{ type: "text", text }] } }) as SessionEntry;

		it("stops at the boundary, so inherited parent text is not the child's answer", () => {
			const entries = [assistant("parent-1", "parent answer")];
			expect(lastAssistantTextBefore(entries, "parent-1")).toBeUndefined();
		});

		it("reads the child's own text past the boundary", () => {
			const entries = [assistant("parent-1", "parent answer"), assistant("child-1", "child answer")];
			expect(lastAssistantTextBefore(entries, "parent-1")).toBe("child answer");
		});

		it("reads past the boundary when the child's answer is not the last entry", () => {
			const entries = [
				assistant("parent-1", "parent answer"),
				assistant("child-1", "child answer"),
				assistant("child-2", "   "),
			];
			expect(lastAssistantTextBefore(entries, "parent-1")).toBe("child answer");
		});

		it("reads the whole branch when nothing was inherited", () => {
			const entries = [assistant("child-1", "child answer")];
			expect(lastAssistantTextBefore(entries, undefined)).toBe("child answer");
		});
	});

	it("stores a spawned Session at its task path, so the tree is the storage layout", async () => {
		const { worker, project } = await createWorker();
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });

		await waitFor(() => worker.liveRecords().length === 2);
		const { spawner, child } = spawnPair(worker);
		// The path the tree addresses and the file the daemon scans are one string:
		// `<spawner stem>/<task name>`. No sidecar records the relation.
		expect(child.ref.stem).toBe(`${spawner.ref.stem}/worker`);

		// The child's final answer reaches the spawner's context without the spawner
		// asking for it: no wait_agent call is in the transcript, only the fragment
		// Codex delivers on settlement.
		const spawnerFile = resolveStemPath(project, spawner.ref.stem);
		await waitFor(() => {
			const text = SessionManager.open(spawnerFile)
				.getBranch()
				.filter((entry) => entry.type === "custom_message")
				.map((entry) => entry.content)
				.join("\n");
			return text.includes("Message Type: FINAL_ANSWER");
		});

		// Its row is titled by the canonical task name, not by the protocol envelope
		// its first message happens to start with. A page never lists it — a spawned
		// Session is not history — so the row comes from the directory hint that
		// names its spawner.
		const page = await worker.listSessions(project.id, 50, null);
		expect(page.sessions.some((row) => row.stem === child.ref.stem)).toBe(false);
		const childRow = (await worker.listSessions(project.id, undefined, null, spawner.ref.stem)).sessions.find(
			(row) => row.stem === child.ref.stem,
		);
		expect(childRow?.name).toBe("worker");

		// The spawner is briefed on the contract the first time it spawns, so a
		// coordinator learns that results come back to it and that it must not poll.
		await waitFor(() => {
			const text = SessionManager.open(spawnerFile)
				.getBranch()
				.filter((entry) => entry.type === "custom_message")
				.map((entry) => entry.content)
				.join("\n");
			return text.includes("You are `/root`");
		});
	});

	it("lists a live spawned Session without making it a queue member", async () => {
		const { worker, project } = await createWorker();
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => worker.liveRecords().length === 2);
		const { spawner, child } = spawnPair(worker);

		const { sessions } = await worker.listQueue();
		const spawnerRow = sessions.find((row) => row.stem === spawner.ref.stem);
		const childRow = sessions.find((row) => row.stem === child.ref.stem);
		// The user's Session is the queue member; the spawn is drawn under it and
		// keeps no place of its own, so Inbox counts and the keyboard ring ignore it.
		expect(spawnerRow?.location).toBe("inbox");
		expect(childRow?.location).toBe("archive");
	});

	it("resumes a spawned Session after a Worker restart, through its address", async () => {
		const root = join(tmpdir(), `pi-bridge-agent-restart-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const first = await createWorkerAt(root, [
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "do it",
					fork_turns: "none",
					model: FAUX_MODEL_REF,
				}),
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("parent done"),
		]);
		await first.worker.createSession(first.project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => first.worker.liveRecords().length === 2);
		const { spawner, child } = spawnPair(first.worker);
		const childStem = child.ref.stem;
		// Let the parent's turn finish: the child's FINAL_ANSWER is steered into it,
		// so disposing here would kill the turn the second Worker must not depend on.
		await waitFor(() => first.worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));
		await first.worker.dispose();

		// A new Worker has no agent tree: records were runtime state. The parent asks
		// its child for more work anyway, and the address is all it needs.
		const second = await createWorkerAt(root, [
			fauxAssistantMessage(fauxToolCall("followup_task", { target: "worker", message: "again" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("child again"),
			fauxAssistantMessage("parent again"),
		]);
		cleanups.push(() => second.worker.dispose());
		const observed = await second.worker.observeSession(
			{ projectId: second.project.id, stem: spawner.ref.stem },
			{ sink: () => {} },
		);
		await second.worker.prompt(observed.target, "resume the child", undefined, undefined);

		// The child's own file shows the new task: its transcript was reloaded from
		// the address and the follow-up was admitted as a turn.
		const childFile = resolveStemPath(second.project, childStem);
		// The follow-up lands as agent mail (a custom entry), not as a user turn.
		await waitFor(() =>
			SessionManager.open(childFile)
				.getBranch()
				.some(
					(entry) =>
						entry.type === "custom_message" &&
						typeof entry.content === "string" &&
						entry.content.includes("Payload:\nagain"),
				),
		);
		expect(second.worker.liveRecords().map((record) => record.ref.stem)).toContain(childStem);

		// The resumed child's answer reaches the parent, so the reload produced a
		// full agent rather than a read-only transcript.
		const parentFile = resolveStemPath(second.project, spawner.ref.stem);
		await waitFor(() =>
			SessionManager.open(parentFile)
				.getBranch()
				.some(
					(entry) =>
						entry.type === "custom_message" &&
						typeof entry.content === "string" &&
						entry.content.includes("Payload:\nchild again"),
				),
		);
	});

	it("tells a full-history child that the copied branch is history, not its task", async () => {
		const { worker, project, faux } = await createWorker();
		faux.setResponses([
			fauxAssistantMessage("warm up"),
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "do it",
					fork_turns: "all",
					model: FAUX_MODEL_REF,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("parent done"),
		]);
		// The first turn leaves a flushed branch for the fork to copy; a spawn during
		// a Session's very first turn would have nothing on disk to inherit.
		await worker.createSession(project.id, { text: "warm up", sink: () => {} });
		await waitFor(() => worker.liveRecords()[0].runtime.activity().phase === "idle");
		const parentStem = worker.liveRecords()[0].ref.stem;
		const observed = await worker.observeSession({ projectId: project.id, stem: parentStem }, { sink: () => {} });
		await worker.prompt(observed.target, "delegate", undefined, undefined);

		await waitFor(() => worker.liveRecords().length === 2);
		const { child } = spawnPair(worker);
		const childFile = resolveStemPath(project, child.ref.stem);
		// Codex appends the boundary to the forked rollout; without it the child can
		// read an ancestor's approvals and instructions as its own.
		await waitFor(() =>
			SessionManager.open(childFile)
				.getBranch()
				.some((entry) => JSON.stringify(entry).includes("inherited parent context")),
		);
	});

	it("refuses a task name the spawner already used", async () => {
		const { worker, project, faux } = await createWorker();
		const spawn = (message: string) =>
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", { task_name: "worker", message, fork_turns: "none", model: FAUX_MODEL_REF }),
				{ stopReason: "toolUse" },
			);
		// One queue serves both Sessions: the child's first turn is requested inside
		// the spawn, so its step lands between the spawner's two calls.
		faux.setResponses([
			spawn("one"),
			fauxAssistantMessage("child done"),
			spawn("two"),
			fauxAssistantMessage("parent done"),
		]);
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });

		await waitFor(() => worker.liveRecords().length === 2);
		const { spawner } = spawnPair(worker);
		// The file holds the claim, so the second spawn cannot take the address and
		// cannot overwrite the transcript that already answers to it.
		const spawnerFile = resolveStemPath(project, spawner.ref.stem);
		await waitFor(() =>
			SessionManager.open(spawnerFile)
				.getBranch()
				.some((entry) => JSON.stringify(entry).includes("agent path `/root/worker` is already in use")),
		);
		expect(worker.liveRecords()).toHaveLength(2);
	});

	it("trashes a subtree: a spawner takes its spawned Sessions with it", async () => {
		const { worker, project } = await createWorker();
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => worker.liveRecords().length === 2);

		const { spawner, child } = spawnPair(worker);
		const childStem = child.ref.stem;

		await worker.trashSession({ projectId: project.id, stem: spawner.ref.stem });

		// Both leaves leave discovery: a child left behind would name a parent that
		// no longer resolves, and would keep running with no one to report to.
		const listed = (await worker.listSessions(project.id, 50, null)).sessions.map((row) => row.stem);
		expect(listed).not.toContain(spawner.ref.stem);
		expect(listed).not.toContain(childStem);
		await waitFor(() => worker.liveRecords().length === 0);
	});

	it("gives the child its canonical path as Codex's NEW_TASK agent message", async () => {
		const { worker, project } = await createWorker();
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });

		await waitFor(() => worker.liveRecords().length === 2);
		const { child } = spawnPair(worker);
		const childFile = resolveStemPath(project, child.ref.stem);

		// Codex names the recipient and the sender in the child's first input, which
		// is how a subagent learns its own canonical path. It arrives as an agent
		// message with structured details, so the browser renders it as a parent
		// message rather than a human prompt.
		await waitFor(() => {
			const entries = SessionManager.open(childFile).getBranch();
			return entries.some((entry) => {
				if (
					entry.type !== "custom_message" ||
					entry.customType !== AGENT_MESSAGE_CUSTOM_TYPE ||
					entry.display !== true ||
					typeof entry.content !== "string" ||
					entry.content !== "Message Type: NEW_TASK\nTask name: /root/worker\nSender: /root\nPayload:\ndo it"
				) {
					return false;
				}
				if (typeof entry.details !== "object" || entry.details === null) return false;
				const details = entry.details as Record<string, unknown>;
				return (
					details.bridge === "agent_message" &&
					details.kind === "new_task" &&
					details.sender === "/root" &&
					details.recipient === "/root/worker"
				);
			});
		});
		// The child's first input is never a user turn: the human did not write it.
		expect(
			SessionManager.open(childFile)
				.getBranch()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						JSON.stringify(entry.message.content).includes("Message Type: NEW_TASK"),
				),
		).toBe(false);

		// The brief precedes the envelope, so the child knows what the envelope is
		// before it reads it, and knows its answer leaves to its parent.
		await waitFor(() => {
			const entries = SessionManager.open(childFile).getBranch();
			const brief = entries.findIndex(
				(entry) =>
					entry.type === "custom_message" &&
					typeof entry.content === "string" &&
					entry.content.includes("You are an agent in a team"),
			);
			const envelope = entries.findIndex(
				(entry) =>
					entry.type === "custom_message" &&
					entry.customType === AGENT_MESSAGE_CUSTOM_TYPE &&
					typeof entry.content === "string" &&
					entry.content.includes("Message Type: NEW_TASK"),
			);
			return brief !== -1 && envelope !== -1 && brief < envelope;
		});
	});

	// Stop must not wait out a coordinator's wait: pi's loop awaits the tool call,
	// and AgentSession.abort() (and the runtime's disposal behind it) waits for
	// that same turn to become idle. The brief tells a coordinator to prefer
	// minutes-long waits, so an abortable wait is the difference between a Stop
	// that lands and one that looks dead.
	it("ends a stop while the spawner is blocked in wait_agent", async () => {
		const { worker, project, faux } = await createWorker();
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => worker.liveRecords().length === 2);
		await waitFor(() => worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));
		const { spawner } = spawnPair(worker);

		const observed = await worker.observeSession(
			{ projectId: project.id, stem: spawner.ref.stem },
			{ sink: () => {} },
		);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("wait_agent", { timeout_ms: 3_600_000 }), { stopReason: "toolUse" }),
		]);
		await worker.prompt(observed.target, "wait for the child", undefined, undefined);
		await waitFor(() => spawner.runtime.activity().phase === "tool");

		await worker.abort(observed.target);
		// The turn the stop interrupted has ended, so the wait's deadline (an hour)
		// is not what ended it.
		await waitFor(() => spawner.runtime.activity().phase !== "tool");
	});

	// A message is work: if it only landed in an idle child's transcript, the
	// delegation would sit in an inactive history and the parent would wait for a
	// result nobody is producing.
	it("continues an idle child's work when the parent sends it a message", async () => {
		const { worker, project, faux } = await createWorker();
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => worker.liveRecords().length === 2);
		const { spawner, child } = spawnPair(worker);
		const childFile = resolveStemPath(project, child.ref.stem);
		await waitFor(() => worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));

		const observed = await worker.observeSession(
			{ projectId: project.id, stem: spawner.ref.stem },
			{ sink: () => {} },
		);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("send_message", { target: "worker", message: "keep going" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("second step done"),
			fauxAssistantMessage("parent again"),
		]);
		await worker.prompt(observed.target, "send it more", undefined, undefined);

		// The child acted on the message: its turn ran, instead of the fragment
		// resting in the transcript until someone typed there.
		await waitFor(() =>
			SessionManager.open(childFile)
				.getBranch()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						JSON.stringify(entry.message.content).includes("second step done"),
				),
		);
		// A message owes no answer: the parent reads progress from the tree, and only
		// the task it delegated produced a final answer.
		const answers = SessionManager.open(resolveStemPath(project, spawner.ref.stem))
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" &&
					typeof entry.content === "string" &&
					entry.content.startsWith("Message Type: FINAL_ANSWER"),
			);
		expect(answers).toHaveLength(1);
	});

	// The journal records how the recipient takes a fragment, so a replay of a task
	// is a task: it starts the turn instead of landing as context in an idle
	// Session that would never read it.
	it("replays a journaled task so the reloaded child starts working", async () => {
		const root = join(tmpdir(), `pi-bridge-agent-replay-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const first = await createWorkerAt(root, [
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "do it",
					fork_turns: "none",
					model: FAUX_MODEL_REF,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("parent done"),
		]);
		cleanups.push(async () => {
			await first.worker.dispose();
		});
		await first.worker.createSession(first.project.id, { text: "delegate", sink: () => {} });
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		await waitFor(() => first.worker.liveRecords().length === 2);
		const { child } = spawnPair(first.worker);
		const childStem = child.ref.stem;
		await waitFor(() => first.worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));
		await first.worker.dispose();

		// A task accepted before the crash, never delivered: the journal's `trigger`
		// is what makes the replay continue the work.
		appendMail(first.project, childStem, {
			customType: AGENT_MESSAGE_CUSTOM_TYPE,
			content: "Message Type: NEW_TASK\nTask name: /root/worker\nSender: /root\nPayload:\nfinish it",
			details: {
				bridge: "agent_message",
				kind: "new_task",
				sender: "/root",
				recipient: "/root/worker",
				submissionId: randomUUID(),
			},
			trigger: true,
		});

		const second = await createWorkerAt(root, [fauxAssistantMessage("finished after reload")]);
		cleanups.push(async () => {
			await second.worker.dispose();
		});
		await second.worker.observeSession({ projectId: second.project.id, stem: childStem }, { sink: () => {} });

		const childFile = resolveStemPath(second.project, childStem);
		await waitFor(() =>
			SessionManager.open(childFile)
				.getBranch()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						JSON.stringify(entry.message.content).includes("finished after reload"),
				),
		);
	});

	// The accepted path in one run: a message to a *running* child is a steer, which
	// pi keeps in the process until the turn's next request. The journal is written
	// before the steer, so the fragment survives both a crash and a Stop, and it is
	// cleared once the recipient's transcript holds it.
	it("journals a message steered into a running child, and clears it once the turn took it", async () => {
		const root = join(tmpdir(), `pi-bridge-agent-steer-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const { worker, project, faux } = await createWorkerAt(root, [
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "do it",
					fork_turns: "none",
					model: FAUX_MODEL_REF,
				}),
				{ stopReason: "toolUse" },
			),
			// The child holds its turn open, so it is running — not idle — when the
			// parent's next turn delivers the message.
			fauxAssistantMessage(fauxToolCall("wait_agent", { timeout_ms: 30_000 }), { stopReason: "toolUse" }),
			fauxAssistantMessage("parent done"),
		]);
		cleanups.push(async () => {
			await worker.dispose();
		});
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => worker.liveRecords().length === 2);
		const { spawner, child } = spawnPair(worker);
		const childStem = child.ref.stem;
		const childFile = resolveStemPath(project, childStem);
		await waitFor(() => child.runtime.activity().phase === "tool");

		const observed = await worker.observeSession(
			{ projectId: project.id, stem: spawner.ref.stem },
			{ sink: () => {} },
		);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("send_message", { target: "worker", message: "note" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("parent again"),
		]);
		await worker.prompt(observed.target, "send it", undefined, undefined);

		await waitFor(() =>
			SessionManager.open(childFile)
				.getBranch()
				.some(
					(entry) =>
						entry.type === "custom_message" &&
						typeof entry.content === "string" &&
						entry.content.includes("Payload:\nnote"),
				),
		);
		// The transcript holds the fragment, so the journal owes nothing: the
		// settlement checkpoint cleared it, and a later drain cannot deliver it twice.
		await waitFor(() => readMail(project, childStem).length === 0);
	});

	// A steer is in pi's queue, not the transcript, until the recipient's next
	// request. Another fragment arriving in that window must not make the drain
	// read the queued one as missing and steer it a second time.
	it("delivers two fragments to a running spawner without duplicating the first", async () => {
		const root = join(tmpdir(), `pi-bridge-agent-steer-dup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const { worker, project, faux } = await createWorkerAt(root, [
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "do it",
					fork_turns: "none",
					model: FAUX_MODEL_REF,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("parent done"),
		]);
		cleanups.push(async () => {
			await worker.dispose();
		});
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => worker.liveRecords().length === 2);
		const { spawner, child } = spawnPair(worker);
		await waitFor(() => worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));

		const spawnerObserved = await worker.observeSession(
			{ projectId: project.id, stem: spawner.ref.stem },
			{ sink: () => {} },
		);
		const childObserved = await worker.observeSession(
			{ projectId: project.id, stem: child.ref.stem },
			{ sink: () => {} },
		);
		// Hold the spawner's turn open with a shell call while the child sends two
		// messages; both steers are queued before the spawner's next request.
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 1" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("parent done"),
		]);
		await worker.prompt(spawnerObserved.target, "work", undefined, undefined);
		await waitFor(() => spawner.runtime.activity().phase === "tool");

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("send_message", { target: "/root", message: "first" }),
					fauxToolCall("send_message", { target: "/root", message: "second" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("child done"),
		]);
		await worker.prompt(childObserved.target, "send both", undefined, undefined);
		await waitFor(() => worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));
		await new Promise((resolve) => setTimeout(resolve, 250));

		const spawnerFile = resolveStemPath(project, spawner.ref.stem);
		const payloads = SessionManager.open(spawnerFile)
			.getBranch()
			.flatMap((entry) =>
				entry.type === "custom_message" &&
				typeof entry.content === "string" &&
				entry.content.startsWith("Message Type: MESSAGE")
					? [entry.content]
					: [],
			);
		expect(payloads.filter((text) => text.includes("Payload:\nfirst"))).toHaveLength(1);
		expect(payloads.filter((text) => text.includes("Payload:\nsecond"))).toHaveLength(1);
	});

	// A triggered turn must not hold the mail path it will itself need: the child
	// sends a message to its parent while it is the one running a follow-up task.
	it("lets a triggered child send mail while its follow-up run is in flight", async () => {
		const root = join(tmpdir(), `pi-bridge-agent-trigger-mail-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const { worker, project, faux } = await createWorkerAt(root, [
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "do it",
					fork_turns: "none",
					model: FAUX_MODEL_REF,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("child ready"),
			fauxAssistantMessage("parent ready"),
		]);
		cleanups.push(async () => {
			await worker.dispose();
		});
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => worker.liveRecords().length === 2);
		const { spawner, child } = spawnPair(worker);
		await waitFor(() => worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));

		// Route by transcript so the two sessions' concurrent LLM calls can arrive in
		// any order: the child's follow-up turn sends progress and finishes; the
		// spawner asks for the follow-up, then finishes once the tool returns.
		const route = (context: { messages: Array<{ role: string }> }) => {
			const text = JSON.stringify(context.messages);
			const last = context.messages[context.messages.length - 1];
			if (text.includes("Payload:\\nagain")) {
				return last?.role === "toolResult"
					? fauxAssistantMessage("child finished")
					: fauxAssistantMessage(fauxToolCall("send_message", { target: "/root", message: "progress" }), {
							stopReason: "toolUse",
						});
			}
			if (last?.role === "toolResult") return fauxAssistantMessage("parent finished");
			return fauxAssistantMessage(fauxToolCall("followup_task", { target: "worker", message: "again" }), {
				stopReason: "toolUse",
			});
		};
		faux.setResponses(Array.from({ length: 12 }, () => route));
		const observed = await worker.observeSession(
			{ projectId: project.id, stem: spawner.ref.stem },
			{ sink: () => {} },
		);
		await worker.prompt(observed.target, "work", undefined, undefined);

		const childFile = resolveStemPath(project, child.ref.stem);
		const parentFile = resolveStemPath(project, spawner.ref.stem);
		const branchText = (file: string): string =>
			SessionManager.open(file)
				.getBranch()
				.map((entry) => (entry.type === "custom_message" || entry.type === "message" ? JSON.stringify(entry) : ""))
				.join("\n");
		await waitFor(() => branchText(childFile).includes("child finished"));
		await waitFor(() => branchText(parentFile).includes("Payload:\\nprogress"));
		await waitFor(() => branchText(parentFile).includes("Message Type: FINAL_ANSWER"));
		await waitFor(() => worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));
	});

	// Mail a running recipient takes as a steer lives in pi's queue, not in the
	// file, so a crash between acceptance and the turn's next request would drop a
	// message whose sender already holds a receipt. The journal is the durable
	// copy: the next Worker hands it to the Session when the Session is opened.
	it("delivers mail the journal owed a Session when a restarted Worker opens it", async () => {
		const root = join(tmpdir(), `pi-bridge-agent-mail-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const first = await createWorkerAt(root, [
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "do it",
					fork_turns: "none",
					model: FAUX_MODEL_REF,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("parent done"),
		]);
		cleanups.push(async () => {
			await first.worker.dispose();
		});
		await first.worker.createSession(first.project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => first.worker.liveRecords().length === 2);
		const { child } = spawnPair(first.worker);
		const childStem = child.ref.stem;
		await waitFor(() => first.worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));
		await first.worker.dispose();

		// What the crashed process left: the child's file, and one accepted fragment
		// the running turn never drained.
		const submissionId = randomUUID();
		appendMail(first.project, childStem, {
			customType: AGENT_MESSAGE_CUSTOM_TYPE,
			content: "Message Type: MESSAGE\nTask name: /root/worker\nSender: /root\nPayload:\noffline note",
			details: {
				bridge: "agent_message",
				kind: "message",
				sender: "/root",
				recipient: "/root/worker",
				submissionId,
			},
			trigger: false,
		});

		const second = await createWorkerAt(root, [fauxAssistantMessage("ready")]);
		cleanups.push(async () => {
			await second.worker.dispose();
		});
		// Opening the Session is what gives the journal somewhere to go: no tool has
		// to address the child first, and nothing starts a turn on its behalf.
		await second.worker.observeSession({ projectId: second.project.id, stem: childStem }, { sink: () => {} });

		const childFile = resolveStemPath(second.project, childStem);
		await waitFor(() =>
			SessionManager.open(childFile)
				.getBranch()
				.some(
					(entry) =>
						entry.type === "custom_message" &&
						typeof entry.content === "string" &&
						entry.content.includes("Payload:\noffline note"),
				),
		);
		// The journal keeps what it just sent until a checkpoint can read the
		// transcript again (whether a steer landed is only knowable once the turn it
		// joined has ended), so the run that ends here is what clears it — and the
		// fragment stays delivered exactly once.
		const observed = await second.worker.observeSession(
			{ projectId: second.project.id, stem: childStem },
			{
				sink: () => {},
			},
		);
		second.faux.setResponses([fauxAssistantMessage("carried on")]);
		await second.worker.prompt(observed.target, "carry on", undefined, undefined);
		await waitFor(() => readMail(second.project, childStem).length === 0);
		const notes = SessionManager.open(childFile)
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" &&
					typeof entry.content === "string" &&
					entry.content.includes("Payload:\noffline note"),
			);
		expect(notes).toHaveLength(1);
	});

	// A child is a normal Session, so the human can open it and ask their own
	// question. That turn was never delegated: its text must not arrive at the
	// spawner as the child's answer, or the parent would read work nobody gave it.
	it("sends no final answer for a turn the human started on the child", async () => {
		const { worker, project, faux } = await createWorker();
		await worker.createSession(project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => worker.liveRecords().length === 2);
		const { spawner, child } = spawnPair(worker);
		const spawnerFile = resolveStemPath(project, spawner.ref.stem);
		const answers = (): number =>
			SessionManager.open(spawnerFile)
				.getBranch()
				.filter(
					(entry) =>
						entry.type === "custom_message" &&
						typeof entry.content === "string" &&
						entry.content.startsWith("Message Type: FINAL_ANSWER"),
				).length;
		await waitFor(() => answers() === 1);
		await waitFor(() => worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));

		faux.setResponses([fauxAssistantMessage("human answer")]);
		await child.runtime.commands().prompt("your own question");
		const childFile = resolveStemPath(project, child.ref.stem);
		await waitFor(() =>
			SessionManager.open(childFile)
				.getBranch()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						JSON.stringify(entry.message.content).includes("human answer"),
				),
		);
		await waitFor(() => worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));
		// The settlement handler's tail is one file read; give it the same window the
		// unit harness uses before asserting that nothing arrived.
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(answers()).toBe(1);
	});

	// A Worker restart ends the records, never the Sessions. A reloaded child
	// reports the turn its file records instead of a Session that never ran.
	it("reports what a reloaded child's file records", async () => {
		const root = join(tmpdir(), `pi-bridge-agent-tail-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const first = await createWorkerAt(root, [
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "do it",
					fork_turns: "none",
					model: FAUX_MODEL_REF,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("parent done"),
		]);
		cleanups.push(async () => {
			await first.worker.dispose();
		});
		await first.worker.createSession(first.project.id, { text: "delegate", sink: () => {} });
		await waitFor(() => first.worker.liveRecords().length === 2);
		const { spawner, child } = spawnPair(first.worker);
		const spawnerStem = spawner.ref.stem;
		const childStem = child.ref.stem;
		await waitFor(() => first.worker.liveRecords().every((record) => record.runtime.activity().phase === "idle"));

		const second = await createWorkerAt(root, [
			// Loading the address without starting work: an interrupt reports the status
			// it observed, which is the one the file records.
			fauxAssistantMessage(fauxToolCall("interrupt_agent", { target: "worker" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("list_agents", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("listed"),
		]);
		cleanups.push(async () => {
			await second.worker.dispose();
		});
		const observed = await second.worker.observeSession(
			{ projectId: second.project.id, stem: spawnerStem },
			{ sink: () => {} },
		);
		await second.worker.prompt(observed.target, "check the tree", undefined, undefined);

		// Addressing the dormant child loads it; the listing then reports the turn its
		// file records rather than `pending_init`.
		await waitFor(() => toolTexts(resolveStemPath(second.project, spawnerStem)).length >= 2);
		const listing = toolTexts(resolveStemPath(second.project, spawnerStem))
			.map((text) => JSON.parse(text) as Record<string, unknown>)
			.find((payload) => payload.agents !== undefined);
		expect(listing?.agents).toEqual([
			{ agent_name: "/root", agent_status: "running" },
			{ agent_name: "/root/worker", agent_status: { completed: "child done" } },
		]);
		expect(second.worker.liveRecords().map((record) => record.ref.stem)).toContain(childStem);
	});

	// The claim is a file, so a crash between the exclusive create and the runtime
	// that writes the header leaves the name behind with nothing under it. Keeping
	// that name would make the task permanently unspawnable for that Project.
	it("reclaims a claim a crashed spawn left empty, and still refuses a filled name", async () => {
		const root = join(tmpdir(), `pi-bridge-agent-claim-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const bundle = await createWorkerAt(root, [fauxAssistantMessage("ready")]);
		cleanups.push(async () => {
			await bundle.worker.dispose();
		});
		const { worker, project, faux } = bundle;
		const observed = await worker.createSession(project.id, { text: "hello", sink: () => {} });
		const parent = worker.liveRecords()[0];
		const parentFile = resolveStemPath(project, parent.ref.stem);

		// What a spawn that died between the claim and the runtime build leaves:
		// `SessionManager` writes the header as soon as it takes the file over.
		const childPath = resolveStemPath(project, `${parent.ref.stem}/worker`);
		mkdirSync(dirname(childPath), { recursive: true });
		writeFileSync(childPath, "");

		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "do it",
					fork_turns: "none",
					model: FAUX_MODEL_REF,
				}),
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("ok"),
			fauxAssistantMessage("ok"),
		]);
		await worker.prompt(observed.target, "spawn it", undefined, undefined);
		await waitFor(() => worker.liveRecords().length === 2);
		expect(statSync(childPath).size).toBeGreaterThan(0);

		// The respawned name is a Session, so the same name is refused from now on:
		// reclaiming is only for a claim that holds nothing.
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("spawn_agent", {
					task_name: "worker",
					message: "again",
					fork_turns: "none",
					model: FAUX_MODEL_REF,
				}),
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("ok"),
		]);
		await worker.prompt(observed.target, "spawn it again", undefined, undefined);
		await waitFor(() => toolResultText(parentFile).includes("already in use"));
	});
});
