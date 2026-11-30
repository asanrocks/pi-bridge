// ============================================================================
// Agent coordination — the Worker's half of the collaboration plane.
//
// The control plane (`src/host/agent-control/`) owns the tree, the tool
// semantics, and the capacity, wait, and residency policies. This module owns
// what only the Worker can do: build and register a spawned child's Session,
// load a dormant one from its address, deliver a fragment into a runtime, and
// keep the per-Session state that outlives a runtime — the collaboration brief
// that must survive compaction, and the last execution outcome the root has no
// controlled record for.
//
// What it reaches the rest of the Worker through is injected: the Project
// resolver, the registry operations it owns, the shutdown gate, and a runtime
// builder. It holds no listing, Connection, or Manager, and `worker-local.ts`
// only composes it.
// ============================================================================

import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionOutcome } from "../../core/index.ts";
import {
	type AgentAddress,
	type AgentResumeContext,
	type AgentSpawnContext,
	type AgentStatus,
	type AgentToolProvider,
	type ControlledAgent,
	createAgentControl,
	interAgentBody,
	MAX_CONCURRENT_TURNS,
	POLICY_CUSTOM_TYPE,
	ROOT_PATH,
	type SpawnAgentRequest,
	settledStatus,
	subAgentPolicy,
} from "../agent-control/index.ts";
import type { SessionRuntime, SessionRuntimeBuilder } from "../session-runtime/index.ts";
import type { ProjectConfig } from "../storage/contract.ts";
import { reserveSessionFile, resolveStemPath, stemFromSessionPath } from "../storage/index.ts";
import type { ActivationRecord, ActivationRegistry } from "./activation-registry.ts";
import { bindControlledAgent, lastAssistantText } from "./controlled-agent.ts";

/** The file stem a canonical task path names, read from any Session in the same
 * tree: a child is stored at `<spawner stem>/<task name>`, so the tree hangs off
 * the root's stem and everything below `/root` is a directory below it. Exported
 * for its unit test; this module is the only caller.
 *
 * The one place the path/stem mapping exists. The control plane asks the Worker
 * for an address instead of deriving one, so a layout change stops here. */
export function stemForAgentPath(sessionStem: string, sessionPath: string, path: string): string {
	const suffix = sessionPath.slice(ROOT_PATH.length);
	const rootStem = suffix === "" ? sessionStem : sessionStem.slice(0, -suffix.length);
	return `${rootStem}${path.slice(ROOT_PATH.length)}`;
}

/** One spawned child's runtime request. `sessionManager` already carries the
 * child's directory and, for a full fork, its inherited branch; the coordinator
 * owns that layout, the Worker owns the environment the runtime is built in. */
export interface AgentRuntimeRequest {
	readonly project: ProjectConfig;
	readonly sessionPath: string;
	readonly sessionManager: SessionManager;
	/** The tools the coordinator binds into the Sessions it creates. */
	readonly agentTools: AgentToolProvider;
}

export interface AgentCoordinatorDeps {
	/** Resolve a configured Project or throw (`Unknown project: <id>`). */
	readonly project: (projectId: string) => ProjectConfig;
	/** The registry operations a spawn owns: tracked creation, the address index
	 * for duplicate refusal and runtime lookup, registration, opening a dormant
	 * child, and collecting a child on close. */
	readonly registry: Pick<
		ActivationRegistry,
		"runCreation" | "register" | "byAddressAny" | "open" | "collect" | "live"
	>;
	/** True once the Worker began shutting down: a spawn or resume must not start
	 * work the drain cannot see. */
	readonly shuttingDown: () => boolean;
	/** Build a spawned child's runtime, unbound. */
	readonly createRuntime: (request: AgentRuntimeRequest) => Promise<SessionRuntimeBuilder>;
}

export interface AgentCoordinator {
	/** The collaboration tools every Session runtime is given. */
	readonly control: AgentToolProvider;
	/** Record an execution-boundary outcome. The tree root has no controlled
	 * record, so this is the only truthful source for its `list_agents` status. */
	noteOutcome(sessionId: string, outcome: SessionOutcome): void;
	/** Reinstate the brief a Session was given, on the runtime that replaced the
	 * one it was given to. */
	rearm(record: ActivationRecord): void;
}

export function createAgentCoordinator(deps: AgentCoordinatorDeps): AgentCoordinator {
	/** The last execution outcome each Session reported, by session id. */
	const lastOutcomes = new Map<string, SessionOutcome>();

	/** The collaboration brief each Session was given, by session id, and the
	 * runtimes already watching for compaction. A brief is a context fragment, so
	 * a summary can replace the history it lived in; re-sending it after the
	 * compaction keeps Codex's role instructions in front of the model. */
	const policyBriefings = new Map<string, string>();
	const watchedRuntimes = new WeakSet<SessionRuntime>();

	/** Keep a Session's brief across compaction. One subscription per runtime: a
	 * resumed Session gets a new runtime, and the briefing map outlives it. */
	const rearmPolicy = (runtime: SessionRuntime, content: string): void => {
		policyBriefings.set(runtime.sessionId, content);
		if (watchedRuntimes.has(runtime)) return;
		watchedRuntimes.add(runtime);
		runtime.onCompacted(() => {
			const briefing = policyBriefings.get(runtime.sessionId);
			if (briefing === undefined) return;
			void runtime
				.commands()
				.sendContextMessage(POLICY_CUSTOM_TYPE, briefing)
				.catch(() => {});
		});
	};

	/** Every live runtime, for the fragments a tool addresses. The link is by
	 * `sessionId` rather than by record: a Session's id is minted by its file, so
	 * it can differ from the one a record captured at registration, and the
	 * spawner's id is whatever the runtime reports when a child is created. */
	const runtimeFor = (sessionId: string): SessionRuntime | undefined => {
		for (const record of deps.registry.live()) if (record.runtime.sessionId === sessionId) return record.runtime;
		return undefined;
	};

	/** The registry path the controlled-agent adapter's close uses. The registry
	 * owns disposal and the address bookkeeping, so the adapter only asks. */
	const agentDeps = { collect: (record: ActivationRecord) => deps.registry.collect(record) };

	const splitModelRef = (value: string): { provider: string; modelId: string } => {
		const slash = value.indexOf("/");
		if (slash <= 0 || slash === value.length - 1) {
			throw new Error(`model must be provider/modelId, got ${JSON.stringify(value)}`);
		}
		return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
	};

	/** A claimed address whose file was never filled. `SessionManager` writes the
	 * header as soon as the runtime takes the file over, so an empty file is the
	 * name a spawn reserved and never used: a crash between the exclusive create
	 * and the runtime build. No Session is there, and no lock distinguishes it
	 * from one whose write has not landed yet. */
	const isEmptyClaim = (abs: string): boolean => {
		try {
			return statSync(abs).size === 0;
		} catch {
			return false;
		}
	};

	/** Claim paths this process reserved and has not finished with. One Daemon owns
	 * a Project's session directory, so a claim outside this set that is still
	 * empty belongs to a process that is gone rather than to a concurrent spawn. */
	const liveClaims = new Set<string>();

	/** Claim a child's address before anything is created. The exclusive create is
	 * the reservation, so two concurrent spawns cannot both take one task name and
	 * a name already on disk — a closed child's file, or a crashed spawn's — is
	 * refused instead of being overwritten. A claim that was never filled is the
	 * exception: nothing is stored under that name, and keeping it would make the
	 * task name unusable for the life of the Project. */
	const claimChildAddress = (project: ProjectConfig, stem: string, path: string): string => {
		// One reclaim attempt: a name that is taken again after the delete is refused
		// like any other, so a racing writer can never be deleted twice.
		for (let attempt = 0; ; attempt += 1) {
			try {
				const claimed = reserveSessionFile(project, stem);
				liveClaims.add(claimed);
				return claimed;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const abs = resolveStemPath(project, stem);
				if (attempt > 0 || liveClaims.has(abs) || !isEmptyClaim(abs)) {
					throw new Error(`agent path \`${path}\` is already in use`);
				}
				rmSync(abs, { force: true });
			}
		}
	};

	/** Load the Session an address names, for a fragment whose recipient has no
	 * runtime. Returns `undefined` when the file no longer exists, or when it holds
	 * only a claim: a fragment must not resurrect a Session that was never built. */
	const loadForDelivery = async (address: AgentAddress): Promise<SessionRuntime | undefined> => {
		const project = deps.project(address.projectId);
		const abs = resolveStemPath(project, address.stem);
		if (!existsSync(abs) || isEmptyClaim(abs)) return undefined;
		const record = await deps.registry.open(project, address.stem, abs);
		return runtimeFor(record.ref.sessionId);
	};

	/** Create one controlled Session. The whole runtime-owning phase is tracked
	 * as a registry creation, so shutdown drains any factory still running. */
	const spawnControlledAgent = async (
		context: AgentSpawnContext,
		request: SpawnAgentRequest,
	): Promise<ControlledAgent> => {
		if (deps.shuttingDown()) throw new Error("worker is shutting down");
		const project = deps.project(context.parent.projectId);
		const parentSessionPath = resolveStemPath(project, context.parent.stem);
		// A spawned Session's address *is* its file name: the child is stored at
		// `<spawner stem>/<task name>`, so the path a parent addresses and the file the
		// daemon scans are one string. Nothing records the relation, and the sidebar's
		// nesting is a projection of the rows themselves.
		const childPath = claimChildAddress(
			project,
			stemForAgentPath(context.parent.stem, context.parentPath, context.path),
			context.path,
		);
		const childDir = dirname(childPath);
		// `all` inherits everything the parent has. A Session that has not been
		// flushed yet has appended no message (`SessionManager` only creates the
		// file with a user or assistant turn), so there is nothing to inherit and
		// `all` is `none` — the failure Codex cannot produce, avoided.
		const forkParent = request.forkTurns === "all" && existsSync(parentSessionPath);
		return deps.registry.runCreation(async () => {
			let record: ActivationRecord | undefined;
			let agent: ControlledAgent | undefined;
			let builder: SessionRuntimeBuilder;
			try {
				const sessionManager = forkParent
					? SessionManager.forkFrom(parentSessionPath, project.cwd, childDir)
					: SessionManager.create(project.cwd, childDir);
				if (forkParent) {
					// A fork allocates its own leaf and writes it immediately, so the fork is
					// moved onto the claim before the runtime opens it: the history it carries
					// is the parent's, the address stays the task name.
					const forked = sessionManager.getSessionFile();
					if (forked === undefined) throw new Error("forked Session has no file");
					renameSync(forked, childPath);
				}
				builder = await deps.createRuntime({
					project,
					sessionPath: childPath,
					sessionManager,
					agentTools: control,
				});
			} catch (error) {
				// Nothing was registered, so the claim goes with the failure and a retry can
				// use the name.
				rmSync(childPath, { force: true });
				throw error;
			} finally {
				// The runtime wrote the header, so the claim is a Session and a concurrent
				// spawn's EEXIST must be refused from here on; a failed creation removed
				// its claim above, so no entry outlives this build either way.
				liveClaims.delete(childPath);
			}
			// A full fork copies the parent's branch into the child's file, so the
			// child's own result cannot be read past the entry the copy ended at. Codex
			// reports the turn's text; the boundary is how a file scan can agree.
			let forkBoundary: string | undefined;
			if (forkParent) {
				const inherited = SessionManager.open(builder.sessionFile).getBranch();
				forkBoundary = inherited[inherited.length - 1]?.id;
			}
			try {
				const stem = stemFromSessionPath(project, builder.sessionFile);
				if (deps.registry.byAddressAny(project.id, stem) !== undefined) {
					throw new Error(`Session already active: ${stem}`);
				}
				record = await deps.registry.register(builder, {
					projectId: project.id,
					sessionId: builder.sessionId,
					stem,
				});
				const runtime = record.runtime;
				// The row's title is the canonical task name. Without it a child is titled
				// by its first message, which is the protocol envelope.
				await runtime.commands().renameSession(request.taskName);
				if (request.model !== undefined) {
					const model = splitModelRef(request.model);
					await runtime.commands().setModel(model.provider, model.modelId);
				}
				if (request.reasoningEffort !== undefined) {
					await runtime.commands().setThinkingLevel(request.reasoningEffort);
				}
				// A spawn is agent-initiated work, so it writes no queue place: Inbox and
				// Later are the user's attention list, and only a user's own prompt may put
				// a Session there. The child stays Archive (the absence of a place); the
				// sidebar draws live descendants of a queued Session from the queue
				// snapshot, so the tree is visible without joining the queue.
				// Bind before the first prompt: a fast turn can settle before
				// admission returns, and the completion event must not be lost.
				agent = bindControlledAgent(record, context, agentDeps, {
					model: request.model,
					boundary: forkBoundary,
				});
				// Codex briefs a subagent before its first input: the team contract, which
				// is what tells the child its final answer leaves to its parent without a
				// tool call. The envelope alone names only the path. A full fork adds the
				// inherited-history boundary, because the copied branch is context, not
				// the child's own task.
				const childPolicy = subAgentPolicy(MAX_CONCURRENT_TURNS, forkParent);
				await runtime.commands().sendContextMessage(POLICY_CUSTOM_TYPE, childPolicy);
				rearmPolicy(runtime, childPolicy);
				// The child's first input is Codex's NEW_TASK envelope: it names the
				// recipient — the child's own canonical path — and the sender, which is
				// how a subagent learns who and where it is.
				await agent.prompt(interAgentBody("NEW_TASK", context.path, context.parentPath, request.message));
			} catch (error) {
				if (agent !== undefined) await agent.close();
				else if (record !== undefined) await deps.registry.collect(record);
				else await builder.discard();
				throw error;
			}
			if (agent === undefined) throw new Error("agent Session was not registered");
			return agent;
		});
	};

	const control: AgentToolProvider = createAgentControl({
		spawn: spawnControlledAgent,
		// A dormant child is loaded from the address the tree names: the file is the
		// identity, so a Worker restart or idle collection cannot make a known agent
		// unreachable. `open` reuses a live registration when the browser already has
		// the Session open.
		resume: async (context: AgentResumeContext) => {
			if (deps.shuttingDown()) throw new Error("worker is shutting down");
			const project = deps.project(context.caller.projectId);
			// The address is the path below the tree root, hung off the root's stem: the
			// caller's own stem carries it, so the caller's path measures the suffix to
			// strip. An absolute target may leave the caller's subtree, which is why the
			// suffix is measured from the caller rather than from the target.
			const stem = stemForAgentPath(context.caller.stem, context.callerPath, context.path);
			const abs = resolveStemPath(project, stem);
			// A claim that was never filled names no Session: report it missing rather
			// than bind a phantom agent that can neither answer nor be spawned again.
			if (!existsSync(abs) || isEmptyClaim(abs)) return undefined;
			const record = await deps.registry.open(project, stem, abs);
			return bindControlledAgent(record, context, agentDeps);
		},
		// Every durable address the control plane needs comes from the layout the
		// Worker owns: a spawner's address for a settlement, the root's for a reply.
		addressOf: (session, sessionPath, path) => ({
			projectId: session.projectId,
			stem: stemForAgentPath(session.stem, sessionPath, path),
		}),
		// A fragment is Codex's mailbox drain: it lands in the Session's context at
		// its next request and never starts work on the recipient's behalf.
		deliver: async (agentId, fragment, address) => {
			const runtime = runtimeFor(agentId) ?? (address === undefined ? undefined : await loadForDelivery(address));
			if (runtime === undefined) throw new Error(`agent with id ${agentId} not found`);
			// Only agent mail is transcript content; the collaboration brief is policy
			// the model reads and the human does not see.
			const mail =
				fragment.kind === "agent_message" ? { display: true, details: fragment.details } : { display: false };
			await runtime.commands().sendContextMessage(fragment.customType, fragment.content, mail);
			if (fragment.kind === "policy") rearmPolicy(runtime, fragment.content);
		},
		// A collected Session has no turn left to steer, so it cannot wake a wait.
		watchInput: (agentId, listener) => runtimeFor(agentId)?.onInput(listener) ?? (() => {}),
		// The snapshot a wait compares against after installing its listener: input
		// admitted in between is still counted, so the wake cannot be lost.
		inputSequence: (agentId) => runtimeFor(agentId)?.inputSequence() ?? 0,
		// The tree root is a Session like any other but holds no control capability,
		// so its status comes from the runtime and the last execution outcome, not
		// from a record: a transcript read cannot tell an interrupted root from a
		// completed one.
		probe: async (agentId): Promise<AgentStatus | undefined> => {
			const runtime = runtimeFor(agentId);
			const outcome = lastOutcomes.get(agentId);
			if (runtime === undefined) return outcome === undefined ? undefined : settledStatus(outcome, undefined);
			if (runtime.activity().phase !== "idle") return "running";
			const message = lastAssistantText(runtime.sessionFile);
			return outcome === undefined
				? message === undefined
					? "pending_init"
					: { completed: message }
				: settledStatus(outcome, message);
		},
	});

	return {
		control,
		noteOutcome: (sessionId, outcome) => {
			lastOutcomes.set(sessionId, outcome);
		},
		// A resumed Session's brief outlives the runtime it was given to, so a new
		// registration re-arms it here, before the first turn.
		rearm: (record) => {
			const briefing = policyBriefings.get(record.ref.sessionId);
			if (briefing !== undefined) rearmPolicy(record.runtime, briefing);
		},
	};
}
