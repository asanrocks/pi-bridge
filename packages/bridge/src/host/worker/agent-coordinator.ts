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
import type { SessionOutcome, SessionRef } from "../../core/index.ts";
import {
	type AgentAddress,
	type AgentControl,
	type AgentResumeContext,
	type AgentSpawnContext,
	type AgentStatus,
	type AgentToolProvider,
	type ControlledAgent,
	createAgentControl,
	MAX_CONCURRENT_TURNS,
	mailEnvelope,
	POLICY_CUSTOM_TYPE,
	ROOT_PATH,
	type SpawnAgentRequest,
	settledStatus,
	subAgentPolicy,
} from "../agent-control/index.ts";
import type { ContextAdmission, SessionRuntime, SessionRuntimeBuilder } from "../session-runtime/index.ts";
import type { ProjectConfig } from "../storage/contract.ts";
import { reserveSessionFile, resolveStemPath, stemFromSessionPath } from "../storage/index.ts";
import type { ActivationRecord, ActivationRegistry } from "./activation-registry.ts";
import { bindControlledAgent, lastAssistantText } from "./controlled-agent.ts";
import { appendMail, type JournaledMail, readMail, rewriteMail } from "./mail-journal.ts";

/** The submission ids a Session's transcript already holds: the journal's own
 * verification, so a fragment is delivered unless its entry is already there.
 * `undefined` when the file cannot be read, which keeps the mail rather than
 * risking a duplicate. */
function landedIds(sessionFile: string): Set<string> | undefined {
	try {
		const ids = new Set<string>();
		for (const entry of SessionManager.open(sessionFile).getBranch()) {
			if (entry.type !== "custom_message") continue;
			const details = entry.details;
			if (typeof details !== "object" || details === null || Array.isArray(details)) continue;
			const id = (details as Record<string, unknown>).submissionId;
			if (typeof id === "string") ids.add(id);
		}
		return ids;
	} catch {
		return undefined;
	}
}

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
	 * one it was given to, and hand it the mail its journal still owes. */
	rearm(record: ActivationRecord): void;
	/** Deliver what a Session's mail journal still owes it. The settle-triggered
	 * checkpoint: a fragment steered into the turn that just ended either landed or
	 * was cleared, so the journal can be verified against the transcript. */
	drainMailbox(ref: SessionRef): void;
	/** The registry collected a Session's Activation: drop the control plane's
	 * dead runtime handle while keeping the record's identity and settlement. */
	agentCollected(record: ActivationRecord): void;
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

	/** The controlled binding for each runtime, so collection can identify the
	 * exact handle it is invalidating. */
	const boundByRuntime = new WeakMap<SessionRuntime, ControlledAgent>();

	/** Every live runtime, for the fragments a tool addresses. The link is by
	 * `sessionId` rather than by record: a Session's id is minted by its file, so
	 * it can differ from the one a record captured at registration, and the
	 * spawner's id is whatever the runtime reports when a child is created. */
	const runtimeFor = (sessionId: string): SessionRuntime | undefined => {
		for (const record of deps.registry.live()) if (record.runtime.sessionId === sessionId) return record.runtime;
		return undefined;
	};

	/** The live runtime an address names, for the mail journal's checkpoint. */
	const runtimeAt = (ref: SessionRef): SessionRuntime | undefined => {
		for (const record of deps.registry.live()) {
			if (record.ref.projectId === ref.projectId && record.ref.stem === ref.stem) return record.runtime;
		}
		return undefined;
	};

	/** Submission ids a runtime already took as a steer that has not reached its
	 * transcript yet. A queued steer is invisible to `landedIds`, so without this
	 * the next delivery to the same Session would read the journal, call the
	 * pending fragment missing, and steer it a second time. Keyed by the runtime:
	 * a replaced runtime lost the old queue and must replay from the journal. */
	const outstanding = new WeakMap<SessionRuntime, Set<string>>();

	/** Per-recipient serialization of journal work. Entries for one stem are
	 * appended, drained, and sent in acceptance order, while another stem's
	 * delivery never waits behind it. The journal file is one per Project, but
	 * its reads and rewrites are synchronous: no await separates the read and
	 * the write, so another recipient's delivery cannot interleave inside one. */
	const mailChains = new Map<string, Promise<void>>();
	const serialized = <T>(projectId: string, stem: string, op: () => Promise<T>): Promise<T> => {
		const key = `${projectId}\0${stem}`;
		const previous = mailChains.get(key) ?? Promise.resolve();
		const run = previous.then(op, op);
		const tail = run.then(
			() => {},
			() => {},
		);
		mailChains.set(key, tail);
		void tail.then(() => {
			if (mailChains.get(key) === tail) mailChains.delete(key);
		});
		return run;
	};

	/** Deliver what the journal still owes a Session, in journal order. Presence is
	 * read from the recipient's own transcript, which is what makes the replay
	 * idempotent: a fragment that landed is never sent twice, and one a Stop
	 * cleared — or one a crash never sent — is sent again. A recipient with no
	 * runtime keeps its mail for the next registration.
	 *
	 * What was just sent stays journaled: whether a steer landed is only knowable
	 * once the turn it joined has ended, so the clear belongs to the next
	 * checkpoint, which reads the transcript again. Dropping the entries already
	 * present keeps the file from growing. */
	const drainJournal = async (
		project: ProjectConfig,
		ref: SessionRef,
		fresh?: string,
	): Promise<ContextAdmission | undefined> => {
		const owed = readMail(project, ref.stem);
		if (owed.length === 0) return undefined;
		const runtime = runtimeAt(ref);
		if (runtime === undefined) {
			// No runtime yet: a dormant Session keeps its mail for the next
			// registration, while an address with no file at all — a trashed Session —
			// can never take it, so the line goes rather than lingering forever.
			if (!existsSync(resolveStemPath(project, ref.stem))) rewriteMail(project, ref.stem, []);
			return undefined;
		}
		const replay = fresh === undefined;
		let freshAdmission: ContextAdmission | undefined;
		// A fragment journaled a moment ago is not in the transcript yet, and it is the
		// only thing owed: the presence read has nothing to decide, so the delivery
		// path pays no transcript parse. A replay (no `fresh`) always reads.
		const onlyFresh = owed.length === 1 && owed[0]?.details.submissionId === fresh;
		const landed = onlyFresh ? new Set<string>() : landedIds(runtime.sessionFile);
		// An unreadable transcript is not an empty one: keep the mail rather than
		// re-deliver fragments whose arrival cannot be checked.
		if (landed === undefined) return undefined;
		const keep = owed.filter((mail) => !landed.has(mail.details.submissionId));
		if (keep.length === 0) {
			rewriteMail(project, ref.stem, []);
			return undefined;
		}
		const pending = outstanding.get(runtime);
		for (const mail of keep) {
			// A steer still queued in pi is not in the transcript yet; it is already
			// delivered, so another fragment's drain must leave it alone.
			if (pending?.has(mail.details.submissionId) === true) continue;
			// The mode is the fragment's, not the caller's: a task starts an idle turn
			// and steers a running one, a message only joins it. A standalone replay
			// goes through the control plane so the replayed task's pending turn and
			// owed answer are tracked; a fresh tool delivery is already tracked by the
			// caller's own admission.
			let admission: ContextAdmission | undefined;
			if (mail.trigger) {
				const start = (): Promise<ContextAdmission> =>
					runtime.commands().startWithContextMessage(mail.customType, mail.content, {
						display: true,
						details: mail.details,
					});
				const bound = boundByRuntime.get(runtime);
				admission = replay
					? await control.replayTask(runtime.sessionId, bound, mail.details.kind === "new_task", async () => ({
							mode: await start(),
							settlementSeq: bound?.settlementSequence() ?? 0,
						}))
					: await start();
			} else {
				await runtime.commands().sendContextMessage(mail.customType, mail.content, {
					display: true,
					details: mail.details,
				});
			}
			if (mail.details.submissionId === fresh) freshAdmission = admission;
			let sent = outstanding.get(runtime);
			if (sent === undefined) {
				sent = new Set();
				outstanding.set(runtime, sent);
			}
			sent.add(mail.details.submissionId);
		}
		rewriteMail(project, ref.stem, keep);
		return freshAdmission;
	};

	/** Write one accepted fragment down before it is steered, then drain it in the
	 * same serialized step. A crash between the two leaves the fragment in the
	 * journal, which is the whole point: the sender already holds a receipt. */
	const queueMail = (
		runtime: SessionRuntime,
		mail: Omit<JournaledMail, "stem">,
	): Promise<ContextAdmission | undefined> => {
		const project = deps.project(runtime.ref.projectId);
		return serialized(project.id, runtime.ref.stem, async () => {
			appendMail(project, runtime.ref.stem, mail);
			return drainJournal(project, runtime.ref, mail.details.submissionId);
		});
	};

	/** A task handed to an agent: journaled first, then delivered as pi's
	 * trigger-turn input, so an idle recipient starts working and a crash replays
	 * the task as a task rather than as inert context. */
	const startTask = async (
		record: ActivationRecord,
		mail: Omit<JournaledMail, "stem" | "trigger">,
	): Promise<ContextAdmission> => {
		const admission = await queueMail(record.runtime, { ...mail, trigger: true });
		if (admission === undefined) throw new Error("agent task was not admitted");
		return admission;
	};

	/** The registry path the controlled-agent adapter's close uses. The registry
	 * owns disposal and the address bookkeeping, so the adapter only asks. */
	const agentDeps = {
		collect: (record: ActivationRecord) => deps.registry.collect(record),
		startTask,
	};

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
				boundByRuntime.set(record.runtime, agent);
				// Codex briefs a subagent before its first input: the team contract, which
				// is what tells the child its final answer leaves to its parent without a
				// tool call. The envelope alone names only the path. A full fork adds the
				// inherited-history boundary, because the copied branch is context, not
				// the child's own task.
				const childPolicy = subAgentPolicy(MAX_CONCURRENT_TURNS, forkParent);
				await runtime.commands().sendContextMessage(POLICY_CUSTOM_TYPE, childPolicy);
				rearmPolicy(runtime, childPolicy);
				// The child's first input is Codex's NEW_TASK envelope carried as an agent
				// message: the details name the recipient and sender, so the browser
				// renders it as a parent message instead of a human prompt. It still
				// starts the child's first turn through the trigger-turn path.
				const first = mailEnvelope("NEW_TASK", context.path, context.parentPath, request.message);
				await agent.startTask(first.content, first.details);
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

	/** The public checkpoint: a settlement is where steered mail has either landed
	 * or been cleared, so the journal is verified against the transcript there.
	 * The runtime's outstanding set is dropped first: the steer queue is empty at
	 * that point, so whatever the transcript lacks was really cleared. */
	const drainMailbox = (ref: SessionRef): void => {
		if (deps.shuttingDown()) return;
		void serialized(ref.projectId, ref.stem, () => {
			const runtime = runtimeAt(ref);
			if (runtime !== undefined) outstanding.delete(runtime);
			return drainJournal(deps.project(ref.projectId), ref);
		}).catch(() => {});
	};

	const control: AgentControl = createAgentControl({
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
			const agent = bindControlledAgent(record, context, agentDeps);
			boundByRuntime.set(record.runtime, agent);
			// Mail the journal owes this Session may have outlived the runtime that
			// could not take it. Deliver it before the caller's own fragment, so a
			// reloaded recipient reads its mail in the order it was accepted.
			await serialized(project.id, record.ref.stem, () => drainJournal(project, record.ref)).catch(() => {});
			return agent;
		},
		// Every durable address the control plane needs comes from the layout the
		// Worker owns: a spawner's address for a settlement, the root's for a reply.
		addressOf: (session, sessionPath, path) => ({
			projectId: session.projectId,
			stem: stemForAgentPath(session.stem, sessionPath, path),
		}),
		// A fragment is Codex's mailbox drain: it lands in the Session's context at
		// its next request and never starts work on the recipient's behalf. It is
		// journaled first and drained, always: whether pi appends it or steers it into
		// the running turn is pi's decision, and a decision this layer guessed from
		// the published phase would be one event behind the run it describes.
		deliver: async (agentId, fragment, address) => {
			const runtime = runtimeFor(agentId) ?? (address === undefined ? undefined : await loadForDelivery(address));
			if (runtime === undefined) throw new Error(`agent with id ${agentId} not found`);
			if (fragment.kind === "policy") {
				// Policy is a brief, not mail: the transcript never shows it, it carries no
				// receipt, and a compaction re-sends it.
				await runtime.commands().sendContextMessage(fragment.customType, fragment.content, { display: false });
				rearmPolicy(runtime, fragment.content);
				return;
			}
			await queueMail(runtime, {
				customType: fragment.customType,
				content: fragment.content,
				details: fragment.details,
				trigger: false,
			});
		},
		// A collected Session has no turn left to steer, so it cannot wake a wait.
		watchInput: (agentId, listener) => runtimeFor(agentId)?.onInput(listener) ?? (() => {}),
		// The snapshot a wait compares against after installing its listener: input
		// admitted in between is still counted, so the wake cannot be lost.
		inputSequence: (agentId) => runtimeFor(agentId)?.inputSequence() ?? 0,
		// The root's running turn counts against capacity alongside its children,
		// and its liveness is the live runtime's phase, read synchronously at claim
		// time so the claim sees the same truth an agent's `isBusy` reports.
		isRootRunning: (rootId) => {
			const runtime = runtimeFor(rootId);
			return runtime !== undefined && runtime.activity().phase !== "idle";
		},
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
		// registration re-arms it here, before the first turn. A registration is also
		// the first moment queued mail has somewhere to go — a Session the human
		// opens receives what its recipient could not take.
		rearm: (record) => {
			const briefing = policyBriefings.get(record.ref.sessionId);
			if (briefing !== undefined) rearmPolicy(record.runtime, briefing);
			drainMailbox(record.ref);
		},
		drainMailbox,
		agentCollected: (record) => control.agentCollected(record.ref.sessionId, boundByRuntime.get(record.runtime)),
	};
}
