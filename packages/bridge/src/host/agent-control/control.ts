// ============================================================================
// Agent control — the live tree, its capacity and wait policy, and the command
// semantics the tools express.
//
// The contract is Codex's MultiAgentV2 one rather than an approximation of it,
// because the model's behaviour is part of the contract:
//
//   - `wait_agent` yields on steered input or on mail landing in the caller's
//     mailbox, a follow-up included.
//   - A child's final answer arrives as a queue-only context fragment pushed on
//     settlement and delivered before the spawner's next request, so a
//     coordinator that follows the tool guidance — spawn, then do other work, do
//     not poll — still receives it inside the turn it spawned it from.
//   - Every Session is briefed on the collaboration contract: a child before its
//     first input, a spawner on its first spawn. Tool descriptions do not tell a
//     model that its final answer leaves to its parent, or that it should not
//     poll, and those are the two things that shape its behaviour.
//   - Capacity is claimed, not counted: a spawn or an idle follow-up reserves its
//     turn before the first await, so two concurrent callers cannot both pass a
//     check that predates either child.
//   - Liveness comes from the runtime and the terminal state from the settlement
//     event. Tool handlers never write a status, so a tool can neither invent nor
//     overwrite a turn's result.
//   - The tree has no depth cap: Codex documents its depth limit as v1-only and
//     bounds concurrency by admitted turns instead.
//   - Task names and references are validated with Codex's own messages, and an
//     address resolves only by id or by path: no bare-name search exists, so an
//     ambiguous reference fails instead of reaching the wrong agent.
//
// Creating, registering, and collecting runtimes stay in the Worker: this file
// reaches them only through `AgentControlDeps`, and a Session runtime receives
// only the tool provider this factory returns.
// ============================================================================

import type { SessionOutcome, SessionRef } from "../../core/index.ts";
import { isPathReference, matchesPathPrefix, ROOT_PATH, resolveAgentPath, validateAgentName } from "./addressing.ts";
import type {
	AgentAddress,
	AgentControlDeps,
	AgentResumeContext,
	AgentSpawnContext,
	AgentStatus,
	AgentToolProvider,
	ControlledAgent,
	SpawnAgentRequest,
} from "./contract.ts";
import { type AgentMailType, mailEnvelope, settledStatus, statusPayload } from "./mail.ts";
import { POLICY_CUSTOM_TYPE, rootAgentPolicy } from "./policy.ts";
import { type AgentListing, type AgentToolOperations, createAgentTools, type WaitReason } from "./tools.ts";

/** Codex's `max_concurrent_threads_per_session`: admitted turns, not live
 * agents. A settled agent holds no slot, which is why v2 needs no close tool. */
export const MAX_CONCURRENT_TURNS = 4;
/** Residency high-water. Codex unloads idle children and reloads them on demand;
 * the Worker can only unload, so an evicted target reports `closed` where Codex
 * would reload it. Kept well above any working fan-out so it stays a bound. */
const MAX_RESIDENT_AGENTS = 32;

/** The word before the colon names the tool family that hit the limit; Codex
 * reports the same two prefixes. */
type CapacityPrefix = "collab spawn failed" | "collab tool failed";

/** The terminal state one turn reported. Written only by the settlement handler;
 * the payload arrives after a file read and upgrades the state it cannot change. */
interface AgentSettlement {
	readonly outcome: SessionOutcome;
	message?: string;
}

interface AgentRecord {
	readonly id: string;
	readonly rootId: string;
	readonly parentId: string;
	readonly path: string;
	readonly depth: number;
	readonly ancestry: readonly string[];
	/** Absent once the runtime was unloaded; the record and its settlement survive. */
	agent: ControlledAgent | undefined;
	/** A turn admitted but not yet reporting liveness: the spawn itself, or a
	 * follow-up accepted a moment ago. Counts as running, so an admitted turn can
	 * never be missed by capacity, and pi's phase cannot lag the admission. */
	pendingTurn: boolean;
	settled?: AgentSettlement;
}

/** A target after resolution: a spawned agent, or the tree root, which has no
 * record or capability because it is the Session doing the calling. */
type ResolvedTarget =
	| { readonly kind: "agent"; readonly record: AgentRecord }
	| { readonly kind: "root"; readonly id: string };

/** The control plane: the live tree, one activity signal per Session, one waiter
 * per blocked `wait_agent`, and the residency bound. */
export function createAgentControl(deps: AgentControlDeps): AgentToolProvider {
	const records = new Map<string, AgentRecord>();
	/** Per-caller activity counter: bumped when mail lands or input is steered,
	 * so a wait can compare a snapshot instead of subscribing to a queue. */
	const activity = new Map<string, number>();
	const waiters = new Set<() => void>();

	/** Turns claimed but not yet admitted, per tree. A claim is taken synchronously,
	 * before the spawn's first await, so the limit binds the first caller too. */
	const admitting = new Map<string, number>();
	/** One load per dormant path, so concurrent callers share a registration. */
	const resuming = new Map<string, Promise<AgentRecord | undefined>>();

	/** Sessions already briefed on the collaboration contract. A spawned Session is
	 * marked by `register`, because the Worker briefs it as a subagent at spawn: it
	 * must not later receive the root brief when it spawns its own children. */
	const briefed = new Set<string>();

	const rootIdOf = (ref: SessionRef): string => records.get(ref.sessionId)?.rootId ?? ref.sessionId;
	const pathOf = (ref: SessionRef): string => records.get(ref.sessionId)?.path ?? ROOT_PATH;
	const isRunning = (record: AgentRecord): boolean => record.pendingTurn || record.agent?.isBusy() === true;

	/** Liveness from the runtime, terminal state from the settlement event. A record
	 * with neither has been admitted and not yet run — Codex's `pending_init`. */
	const statusOf = (record: AgentRecord): AgentStatus =>
		isRunning(record)
			? "running"
			: record.settled === undefined
				? "pending_init"
				: settledStatus(record.settled.outcome, record.settled.message);

	const signal = (agentId: string): void => {
		activity.set(agentId, (activity.get(agentId) ?? 0) + 1);
		for (const notify of [...waiters]) notify();
	};

	/** Queue one agent message into the recipient and return its submission id:
	 * the sender's tool result carries it, so a visible recipient transcript can
	 * be paired with the call that produced it. */
	const deliverMessage = async (
		agentId: string,
		recipientPath: string,
		senderPath: string,
		type: AgentMailType,
		payload: string,
		address?: AgentAddress,
		outcome?: "completed" | "errored",
	): Promise<string> => {
		const fragment = mailEnvelope(type, recipientPath, senderPath, payload, outcome);
		await deps.deliver(agentId, fragment, address);
		signal(agentId);
		return fragment.details.submissionId;
	};

	/** Codex briefs the spawner with the root policy. Best effort, and deliberately
	 * not signalled: a policy the caller cannot receive must not fail its spawn, and
	 * a policy is not activity a `wait_agent` should wake for. */
	const briefSpawner = (agentId: string): void => {
		if (briefed.has(agentId)) return;
		briefed.add(agentId);
		void deps
			.deliver(agentId, {
				kind: "policy",
				customType: POLICY_CUSTOM_TYPE,
				content: rootAgentPolicy(MAX_CONCURRENT_TURNS),
			})
			.catch(() => {});
	};

	/** Codex's capacity rule — admitted turns, not live agents — plus the claims in
	 * flight. Throws before claiming, so a refused caller reserves nothing. */
	const claimCapacity = (rootId: string, prefix: CapacityPrefix): (() => void) => {
		const running = [...records.values()].filter((record) => record.rootId === rootId && isRunning(record));
		const claimed = admitting.get(rootId) ?? 0;
		if (running.length + claimed >= MAX_CONCURRENT_TURNS) {
			throw new Error(`${prefix}: agent thread limit reached`);
		}
		admitting.set(rootId, claimed + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const remaining = (admitting.get(rootId) ?? 1) - 1;
			if (remaining <= 0) admitting.delete(rootId);
			else admitting.set(rootId, remaining);
		};
	};

	/** Resolve a target to a spawned agent or to the tree root, which has neither
	 * a record nor a capability: it is the Session doing the calling. A record
	 * without a runtime is loaded from its address first, so the caller's process
	 * having forgotten the tree never makes a known agent unreachable. */
	const resolveTarget = async (caller: SessionRef, target: string): Promise<ResolvedTarget> => {
		const rootId = rootIdOf(caller);
		if (target === rootId) return { kind: "root", id: rootId };
		const live = [...records.values()].filter((record) => record.rootId === rootId);
		const byId = live.find((record) => record.id === target);
		if (byId !== undefined) return { kind: "agent", record: await ensureLive(caller, byId) };
		// Codex parses a thread id before a path. Bridge ids are UUIDs, which no
		// agent name may contain, so a hyphen identifies the id form.
		if (!isPathReference(target)) throw new Error(`agent with id ${target} not found`);
		const path = resolveAgentPath(pathOf(caller), target);
		if (path === ROOT_PATH) return { kind: "root", id: rootId };
		const byPath = live.find((record) => record.path === path);
		if (byPath !== undefined) return { kind: "agent", record: await ensureLive(caller, byPath) };
		// No record at all: a Worker restart ends the tree, but the address is
		// durable, so the Session the path names is loaded on demand.
		const resumed = await resumeAt(caller, path);
		if (resumed === undefined) throw new Error(`live agent path \`${path}\` not found`);
		return { kind: "agent", record: resumed };
	};

	/** Load the Session at one canonical path and register it as a controlled
	 * agent. One load per path is in flight: two callers addressing the same
	 * dormant child share the registration instead of binding it twice. */
	const resumeAt = (caller: SessionRef, path: string, existing?: AgentRecord): Promise<AgentRecord | undefined> => {
		const rootId = rootIdOf(caller);
		const key = `${rootId}\0${path}`;
		const inflight = resuming.get(key);
		if (inflight !== undefined) return inflight;
		const depth = path.split("/").length - 2;
		const parentPath = path.slice(0, path.lastIndexOf("/")) || ROOT_PATH;
		const known = [...records.values()].filter((record) => record.rootId === rootId);
		const spawner = known.find((record) => record.path === parentPath);
		const ancestry = known
			.filter((record) => record.depth < depth && path.startsWith(`${record.path}/`))
			.sort((left, right) => left.depth - right.depth)
			.map((record) => record.id);
		const context: AgentResumeContext = {
			caller,
			callerPath: pathOf(caller),
			rootId,
			path,
			parentPath,
			depth,
			parentId: spawner?.id ?? (parentPath === ROOT_PATH ? rootId : parentPath),
			ancestry,
		};
		const pending = deps.resume(context).then((agent) => {
			if (agent === undefined) return undefined;
			return existing === undefined ? register(agent, false) : attachAgent(agent, existing);
		});
		resuming.set(key, pending);
		return pending.finally(() => resuming.delete(key));
	};

	/** A record whose runtime was unloaded is reloaded before a tool uses it. */
	const ensureLive = async (caller: SessionRef, record: AgentRecord): Promise<AgentRecord> => {
		if (record.agent !== undefined) return record;
		const resumed = await resumeAt(caller, record.path, record);
		if (resumed === undefined) throw new Error(`agent with id ${record.id} is closed`);
		return resumed;
	};

	/** The settlement observer one runtime gets. Its terminal state is written only
	 * here, never by a tool handler. */
	const watch = (record: AgentRecord): void => {
		const agent = record.agent;
		if (agent === undefined) return;
		agent.onSettled((outcome) => {
			// The runtime is still registered when the event arrives; a record that
			// was already replaced belongs to a dead registration.
			if (records.get(agent.id) !== record) return;
			// Record the terminal state before the file read: status must not lag the
			// settlement, and a later payload only fills in what the state already is.
			record.pendingTurn = false;
			const settlement: AgentSettlement = { outcome };
			record.settled = settlement;
			void agent.lastMessage().then((message) => {
				// A later turn's settlement replaced this one; its read owns the record.
				if (records.get(agent.id) !== record || record.settled !== settlement) return;
				record.settled = { outcome, ...(message === undefined ? {} : { message }) };
				const parent = record.path.slice(0, record.path.lastIndexOf("/")) || ROOT_PATH;
				const status = statusOf(record);
				const payload = statusPayload(status);
				// The transcript labels the row from this; the payload already rides in
				// the envelope text, which is all the model reads.
				const label = typeof status === "object" ? ("completed" in status ? "completed" : "errored") : undefined;
				if (payload !== undefined) {
					// Best effort, as Codex's terminal-result delivery is: the spawner may
					// have been collected first, and a settlement is not a message the
					// model sent, so its absence must not surface as a tool failure. The
					// address lets the Worker load the spawner instead of dropping the
					// result when its runtime is gone.
					void deliverMessage(
						record.parentId,
						parent,
						record.path,
						"FINAL_ANSWER",
						payload,
						deps.addressOf(agent.ref, record.path, parent),
						label,
					).catch(() => {});
				}
				evictOverflow(record.rootId);
			});
		});
	};

	const register = (agent: ControlledAgent, admitted: boolean): AgentRecord => {
		const record: AgentRecord = {
			id: agent.id,
			rootId: agent.rootId,
			parentId: agent.parentId,
			path: agent.path,
			depth: agent.depth,
			ancestry: agent.ancestry,
			agent,
			// A spawn's first turn was admitted before `spawn` returned; a resumed
			// agent starts idle, so its status is `pending_init` until it runs.
			pendingTurn: admitted,
		};
		records.set(agent.id, record);
		// The Worker briefed this Session as a subagent before its first input.
		briefed.add(agent.id);
		watch(record);
		return record;
	};

	/** Reuse a record whose runtime was unloaded: the identity, path, and last
	 * settlement stay, and only the runtime handle is replaced. */
	const attachAgent = (agent: ControlledAgent, record: AgentRecord): AgentRecord => {
		record.agent = agent;
		briefed.add(agent.id);
		watch(record);
		return record;
	};

	/** Unload settled runtimes past the residency high-water. The record keeps the
	 * settlement so the tree still reads correctly; only the runtime is released. */
	const evictOverflow = (rootId: string): void => {
		const resident = [...records.values()].filter((record) => record.rootId === rootId && record.agent !== undefined);
		if (resident.length <= MAX_RESIDENT_AGENTS) return;
		const idle = resident.filter((record) => !isRunning(record)).slice(0, resident.length - MAX_RESIDENT_AGENTS);
		for (const record of idle) {
			const agent = record.agent;
			if (agent === undefined) continue;
			record.agent = undefined;
			void agent.close();
		}
	};

	/** A spawn's turn is claimed before `deps.spawn` can await, and the caller
	 * releases the claim however the spawn ends. */
	const spawn = async (caller: SessionRef, request: SpawnAgentRequest): Promise<ControlledAgent> => {
		const record = records.get(caller.sessionId);
		const rootId = record?.rootId ?? caller.sessionId;
		const basePath = record?.path ?? ROOT_PATH;
		// Codex validates the name when it joins the path, before capacity.
		validateAgentName(request.taskName);
		const release = claimCapacity(rootId, "collab spawn failed");
		const context: AgentSpawnContext = {
			parent: caller,
			parentId: caller.sessionId,
			rootId,
			depth: record === undefined ? 1 : record.depth + 1,
			parentPath: basePath,
			path: `${basePath}/${request.taskName}`,
			ancestry: record === undefined ? [] : [...record.ancestry, record.id],
		};
		try {
			const agent = await deps.spawn(context, request);
			// Registration hands the claim over to the record's admitted turn.
			register(agent, true);
			briefSpawner(caller.sessionId);
			return agent;
		} finally {
			release();
		}
	};

	const message = async (caller: SessionRef, target: string, content: string): Promise<string> => {
		const resolved = await resolveTarget(caller, target);
		if (resolved.kind === "root") {
			return deliverMessage(
				resolved.id,
				ROOT_PATH,
				pathOf(caller),
				"MESSAGE",
				content,
				deps.addressOf(caller, pathOf(caller), ROOT_PATH),
			);
		}
		const ref = resolved.record.agent?.ref;
		if (ref === undefined) throw new Error(`agent with id ${resolved.record.id} is closed`);
		return deliverMessage(resolved.record.id, resolved.record.path, pathOf(caller), "MESSAGE", content, {
			projectId: ref.projectId,
			stem: ref.stem,
		});
	};

	const followUp = async (caller: SessionRef, target: string, content: string): Promise<string> => {
		const resolved = await resolveTarget(caller, target);
		if (resolved.kind === "root") throw new Error("Follow-up tasks can't target the root agent");
		const record = resolved.record;
		const agent = record.agent;
		if (agent === undefined) throw new Error(`agent with id ${record.id} is closed`);
		// A running target is steered, not admitted, so only an idle one consumes a slot.
		const wasRunning = isRunning(record);
		const release = wasRunning ? (): void => {} : claimCapacity(record.rootId, "collab tool failed");
		// The turn is claimed before the first await, not after it: pi's trigger-turn
		// admission awaits the whole run, so its settlement can land while `startTask`
		// is still pending, and a later write would erase the result that ended it and
		// hold the slot it freed. Claiming first is also what makes a concurrent
		// follow-up see this target as running and steer instead of claiming again.
		const previousSettled = record.settled;
		record.settled = undefined;
		record.pendingTurn = true;
		try {
			const fragment = mailEnvelope("NEW_TASK", record.path, pathOf(caller), content);
			await agent.startTask(fragment.content, fragment.details);
			// Codex counts trigger-turn mail as mailbox activity, so a caller blocked in
			// `wait_agent` wakes on it instead of sitting out the deadline.
			signal(record.id);
			return fragment.details.submissionId;
		} catch (error) {
			// An admission that never happened leaves no turn behind it, so the record
			// returns to what it said before instead of claiming work that never ran.
			if (record.settled === undefined) {
				record.settled = previousSettled;
				record.pendingTurn = wasRunning;
			}
			throw error;
		} finally {
			release();
		}
	};

	/** A wait compares two monotonic snapshots so a signal landing between
	 * subscription and block still yields immediately: mail is counted here, input
	 * by the Worker, and the turn's abort is a third wake. The abort is not
	 * optional detail: pi awaits this tool call, so a Stop that could not end it
	 * would keep the turn's idle-wait — and the runtime's disposal, which awaits
	 * the same — behind the deadline. The listener alone cannot see what already
	 * happened. */
	const wait = (caller: SessionRef, timeoutMs: number, signal?: AbortSignal): Promise<WaitReason> => {
		const seenMail = activity.get(caller.sessionId) ?? 0;
		const seenInput = deps.inputSequence(caller.sessionId);
		return new Promise((settle) => {
			let done = false;
			let stopWatching = (): void => {};
			let stopListeningForAbort = (): void => {};
			const finish = (reason: WaitReason): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				waiters.delete(check);
				stopWatching();
				stopListeningForAbort();
				settle(reason);
			};
			const check = (): void => {
				if ((activity.get(caller.sessionId) ?? 0) !== seenMail) finish("mailbox");
				else if (deps.inputSequence(caller.sessionId) !== seenInput) finish("steered");
			};
			const timer = setTimeout(() => finish("timed_out"), timeoutMs);
			// A pending tool wait must not keep a shutting-down Worker alive.
			timer.unref();
			waiters.add(check);
			stopWatching = deps.watchInput(caller.sessionId, () => finish("steered"));
			if (signal !== undefined) {
				const onAbort = (): void => finish("aborted");
				signal.addEventListener("abort", onAbort, { once: true });
				stopListeningForAbort = () => signal.removeEventListener("abort", onAbort);
			}
			check();
			// Subscribed before this check, so a stop that landed in the window still
			// ends the wait instead of being missed by the listener.
			if (signal?.aborted === true) finish("aborted");
		});
	};

	const interrupt = async (caller: SessionRef, target: string): Promise<AgentStatus> => {
		const resolved = await resolveTarget(caller, target);
		// Codex applies v2 rules: root and self are rejected before inspection.
		if (resolved.kind === "root") throw new Error("root is not a spawned agent");
		const record = resolved.record;
		if (record.id === caller.sessionId) {
			throw new Error(
				"an agent cannot interrupt itself; return your result and let the parent interrupt you if needed",
			);
		}
		// An unloaded runtime is a known identity whose status is not observable.
		if (record.agent === undefined) return "not_found";
		// Codex reports the status observed before dispatch. The abort's own
		// settlement reports `interrupted`, and a turn that settles meanwhile wins.
		const previous = statusOf(record);
		await record.agent.interrupt();
		return previous;
	};

	const list = async (caller: SessionRef, pathPrefix: string | undefined): Promise<readonly AgentListing[]> => {
		const rootId = rootIdOf(caller);
		// Codex resolves the prefix against the caller, so a child can ask for
		// "task_2" meaning its own child rather than the canonical form.
		const prefix = pathPrefix === undefined ? undefined : resolveAgentPath(pathOf(caller), pathPrefix);
		const agents: AgentListing[] = [];
		const rootStatus = await deps.probe(rootId);
		if (rootStatus !== undefined && matchesPathPrefix(ROOT_PATH, prefix)) {
			agents.push({ name: ROOT_PATH, status: rootStatus });
		}
		const children = [...records.values()]
			.filter(
				(record) =>
					record.rootId === rootId &&
					// Codex omits an agent it cannot report on; an unloaded record is
					// still addressable, but it has no status to list.
					record.agent !== undefined &&
					matchesPathPrefix(record.path, prefix),
			)
			.sort((left, right) => left.path.localeCompare(right.path))
			.map((record) => ({ name: record.path, status: statusOf(record) }));
		return [...agents, ...children];
	};

	const operations: AgentToolOperations = { spawn, message, followUp, wait, interrupt, list };
	return { toolsFor: (parent) => createAgentTools(operations, parent) };
}
