// ============================================================================
// Manager — the pi-facing execution surface of one Session runtime.
//
// This is the composition root of the component and nothing more: the pi runtime
// is built by `runtime-bootstrap.ts`, the canonical Document and its publication
// boundary are owned by `publication.ts`, the reading of pi's event stream by
// `activity.ts`, the one run pi does not report by `recovery-run.ts`, and the
// context readout by `context-usage.ts`. What is left — and what belongs here —
// is the verbs with their timing policy, the event fold that decides which owner
// sees an event, and the joinable teardown.
//
// The Manager is internal to the component: the Worker holds the runtime handle
// `create.ts` wraps around it, never this surface (host/runtime.md §Session runtime).
// ============================================================================

import type { Model, ThinkingLevel } from "@earendil-works/pi-ai/compat";
import type {
	AgentSessionEvent,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
	Document,
	ImageContent,
	ModelRef,
	Patch,
	PrefixCursor,
	SessionCommandArgs,
	SessionCommandName,
	SessionCommandResult,
	SessionRef,
} from "../../core/index.ts";
import type { AgentToolProvider } from "../agent-control/contract.ts";
import type { GitStampDeps } from "../git-stamps/contract.ts";
import { createGitStampExtensionWithTrigger } from "../git-stamps/index.ts";
import { createRuntimeActivity } from "./activity.ts";
import { contextUsageOf } from "./context-usage.ts";
import type { ContextMail, SessionActivity, SessionObserver, Settlement } from "./contract.ts";
import { createSessionPublication } from "./publication.ts";
import { createTurnRecovery } from "./recovery-run.ts";
import { createPiRuntime } from "./runtime-bootstrap.ts";

// ============================================================================
// Types
// ============================================================================

export interface CreateManagerOptions {
	cwd?: string;
	agentDir?: string;
	/** Resume a session from this file (host/runtime.md §Session Operations). Omit to create a
	 * fresh, initially unflushed session (`newSession`). */
	sessionPath?: string;

	/** Injected model runtime. Default: ModelRuntime.create({ authPath }) */
	modelRuntime?: ModelRuntime;
	/** Injected settings. Default: SettingsManager.create(cwd, agentDir) */
	settingsManager?: SettingsManager;
	/** Pre-built session manager (e.g. fixture-resumed). Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;
	/** Pre-selected model. Default: resolved from modelRuntime/settings */
	model?: Model<string>;
	/** Custom tools to register. */
	customTools?: ToolDefinition[];
	/** Codex-style collaboration tools for this Session, through the one surface
	 * the runtime is given. `parent` resolves the Session's own address; it is
	 * read at tool-call time, after registration. */
	agentTools?: {
		readonly provider: AgentToolProvider;
		readonly parent: () => SessionRef;
	};
	/** Write git identity stamps (host/git-stamps.md). Default: true. Test seam. */
	gitStamps?: boolean;
	/** Overrides for the git-stamps observation deps (runner, timeout). Test
	 * seam: a gated runner reproduces a slow git under load without one on
	 * PATH. */
	gitStampDeps?: Partial<GitStampDeps>;
}

/**
 * One attached wire Connection, addressed individually (core/sync.md). The Manager
 * relays live patches via onPatch and the initial-sync frame (replace snapshot
 * or cursor delta, both carrying the session reference) via onInitialSync at
 * attach. There is no rebind: an activation serves exactly one session for its
 * lifetime (architecture.md §2).
 */
export type ConnectionHandle = SessionObserver;

/** The shared Session commands under this surface's timing policy: a promise
 * resolves when the work *finished* (the turn settled, the append landed),
 * where a `RuntimeCommands` promise resolves at admission. The eight verbs
 * declare themselves individually so their docs stay beside them; this alias is
 * the shape they must add up to, pinned in `test/suite/command-spec.test.ts`. */
export type CompletionTimedCommands = {
	[K in SessionCommandName]: (...args: SessionCommandArgs<K>) => Promise<SessionCommandResult<K>>;
};

export interface Manager {
	/** The canonical Document — mutated by the Manager, read by Connections. */
	document: Document;

	/** The current session id (from SessionManager). */
	readonly liveSessionId: string;

	/** The instance cwd this Manager is bound to. */
	readonly cwd: string;

	/** Absolute session file path. Always set: pi allocates the filename at
	 * session creation, before the first flush. Never null. */
	readonly sessionFile: string;

	/** Session header creation timestamp (ISO). Orders an unflushed session
	 * before its first flush (architecture.md §2). */
	readonly createdAt: string;

	// ── Callbacks (replaces BridgeBus) ────────────────────────────────────

	/** Register a patch listener. Returns unsubscribe function. */
	onPatch(listener: (patch: Patch) => void): () => void;
	/** Attach a Connection. Emits its initial sync synchronously (core/sync.md):
	 * a delta patch when `cursor` validates against the current session,
	 * otherwise a full replace. */
	addConnection(handle: ConnectionHandle, session: SessionRef, cursor?: PrefixCursor | null): void;
	/** Detach a Connection. Removes its handle. */
	removeConnection(handle: ConnectionHandle): void;
	/**
	 * Register a listener for session-settled events. The first such event on a
	 * new session triggers the deferred file write, so listeners can rescan
	 * sessions to pick up the now-on-disk metadata.
	 *
	 * The boundary is the tag the listener needs to tell the two apart: pi emits
	 * `turn_end` after every assistant step — a tool-using turn has one per tool
	 * batch — and `agent_settled` once, when the whole run is over. Metadata
	 * refreshes want both; a completion is the execution, and its outcome is
	 * reported rather than judged here (host/runtime.md §Queue publication). Returns unsubscribe function.
	 */
	onSettled(listener: (settlement: Settlement) => void): () => void;
	/**
	 * What this Session is doing right now, as pi's event stream reports it.
	 * Derived from the events themselves rather than from the projection: the
	 * process title needs one word, and building a ViewModel per delta for it
	 * would cost more than the title is worth.
	 */
	activity(): SessionActivity;
	/** Register a listener for real activity transitions (deduped here, so one
	 * turn's token stream is a handful of calls). Returns unsubscribe. */
	onActivityChange(listener: () => void): () => void;
	/** Register a listener for text admitted into this Session — a prompt, a
	 * steer, or a follow-up. A blocked agent wait yields on it, matching Codex's
	 * "wait interrupted by new input". Returns unsubscribe. */
	onInput(listener: () => void): () => void;
	/** Register a listener for the end of a compaction. The summary replaces the
	 * history an injected context fragment lived in, so a caller that must keep
	 * that fragment in front of the model re-sends it here. Returns unsubscribe. */
	onCompacted(listener: () => void): () => void;
	/** Monotonic count of text admitted into this Session's turns. A waiter
	 * snapshots it before subscribing, so input admitted between the snapshot and
	 * the listener cannot be lost; the listener alone cannot see the past. */
	inputSequence(): number;

	// ── Session verbs ─────────────────────────────────────────────────────
	//
	// These are the shared Session commands (ADR 26) with this surface's timing
	// policy: a promise here means the work *finished* — a turn settled, an
	// append landed — where `RuntimeCommands` means it was admitted. The
	// argument tuples are derived from the specification so the two surfaces
	// cannot drift apart; only the promise's meaning differs, and it is stated
	// once here rather than per method.

	/** Send a user message and await the whole turn. The optional carries are
	 * the stateless client API's selection: applied to pi's session before the
	 * turn (see the implementation) and recorded on the path, so the next
	 * send's inheritance and a cold resume agree with what ran. Completion, not
	 * admission — the wire path uses `promptAdmitted`. */
	prompt(...args: SessionCommandArgs<"prompt">): Promise<void>;
	/** Admit a prompt without awaiting the turn: resolves once pi's preflight
	 * accepts it (model/auth validated, message enqueued — the turn runs on in
	 * the background), rejects if admission fails. A rejection *after*
	 * admission never surfaces here; it becomes document state. This is the
	 * wire `prompt` verb's path (ADR 12 Reply semantics) and the first prompt of
	 * the text-bearing `newSession` (ADR 12 slice). Not a specification verb:
	 * admission timing is this surface's own. */
	promptAdmitted(text: string, images?: ImageContent[], model?: ModelRef, thinkingLevel?: string): Promise<void>;
	/** Run a user `!` command in the instance cwd. Recorded as a
	 * `bashExecution` entry — also an host/git-stamps.md user_bash_end observation
	 * boundary. */
	executeBash(command: string, options?: { excludeFromContext?: boolean }): Promise<void>;
	abort(): Promise<void>;
	/** Queue a context fragment for this Session's next model request without
	 * starting a turn. While a turn runs the fragment is steered, so it lands
	 * before that turn's next request — Codex's mailbox drain; while the Session
	 * is idle it is appended and waits for the next prompt, because queue-only
	 * mail never starts work. */
	sendContextMessage(customType: string, content: string, mail?: ContextMail): Promise<void>;
	/** Start a turn with the fragment, or steer the running one — Codex's
	 * `TriggerTurn` delivery. Used for agent messages, which must be visible as
	 * mail and never as a turn the human supposedly wrote. */
	startWithContextMessage(customType: string, content: string, mail?: ContextMail): Promise<"started" | "steered">;
	/** Clear all pending steer/follow-up messages from the session queue. */
	discardSteer(): Promise<void>;
	/** Compact the context now (pi's manual `compact()`), focusing the summary
	 * with optional custom instructions. Refuses while a turn is in flight: pi's
	 * manual compaction aborts the run first, which would silently kill a turn
	 * the client has a Stop for. Runs on the serialized mutation line, so a
	 * second compaction and a navigate/label cannot interleave with it. Returns
	 * pi's token estimates for the settled-state line. */
	compact(...args: SessionCommandArgs<"compact">): Promise<{ tokensBefore: number; estimatedTokensAfter?: number }>;
	/** Apply a model selection to pi's session (recorded as a `model_change`,
	 * level re-derived by pi for the switch). Not a wire verb: the prompt
	 * carries and `newSession`'s pre-session choices are the callers. */
	setModel(provider: string, modelId: string): Promise<void>;
	/** Apply a thinking level (clamped by pi; recorded only on change). Not a
	 * wire verb: the prompt carries and `newSession` are the callers. */
	setThinkingLevel(level: string): Promise<void>;
	renameSession(...args: SessionCommandArgs<"renameSession">): Promise<void>;
	/** Set or clear a user-defined label on one entry (pi `LabelEntry`, a
	 * metadata-only append that never enters LLM context). An empty string
	 * clears. Rejected while a turn is in flight (the append lands at the
	 * session leaf). */
	setLabel(...args: SessionCommandArgs<"setLabel">): Promise<void>;
	navigate(...args: SessionCommandArgs<"navigate">): Promise<void>;
	/** Recover the broken tail turn (ADR 16). Two actions (ADR 16
	 * terminology): "retry" — silently re-request from a clean boundary
	 * (`failedTurn`: branch past the dead assistant; `unfinishedTurn`: bare
	 * continue of the already-valid tail); "continue" — branch past the dead
	 * turn and send a visible "Continue." user message (`interruptedTools`:
	 * dangling calls or a tool terminated mid-run). Refuses (throws) when the
	 * tail is not recoverable or a turn is in flight. Returns which ran. The
	 * silent continuation is tracked by the Manager: `abort` and `dispose`
	 * await it, since pi's own idle-wait cannot see it. */
	recoverTurn(): Promise<"retry" | "continue">;

	// ── Lifecycle ─────────────────────────────────────────────────────────

	/** Finalize and tear down: the in-flight turn settles (client tabs see
	 * the final patches), the git-stamp observation scope stops admitting and
	 * drains (every admitted observation appends before the runtime goes),
	 * then the runtime is disposed. Idempotent and joinable: every caller
	 * observes the same teardown. */
	dispose(): Promise<void>;
}

// ============================================================================
// createManager
// ============================================================================

/** One pi custom message carrying a context fragment: `display` decides whether
 * the transcript shows it, `details` what the projection classifies it by. */
function contextMessage(
	customType: string,
	content: string,
	mail?: ContextMail,
): { customType: string; content: string; display: boolean; details?: unknown } {
	return {
		customType,
		content,
		display: mail?.display ?? false,
		...(mail?.details === undefined ? {} : { details: mail.details }),
	};
}

export async function createManager(options: CreateManagerOptions = {}): Promise<Manager> {
	const cwd = options.cwd ?? process.cwd();
	// host/git-stamps.md: one bundle per Manager that enables stamps. An activation
	// serves exactly one session for its lifetime (architecture.md §2), so the host
	// trigger never rebinds. The bundle is the whole runtime seam: factory, host
	// trigger, terminal lifetime. Null when disabled: the factory is never
	// bundled and the host user-bash trigger is never fired.
	const gitStamps = options.gitStamps === false ? null : createGitStampExtensionWithTrigger(options.gitStampDeps);

	const pi = await createPiRuntime({
		cwd,
		...(options.agentDir === undefined ? {} : { agentDir: options.agentDir }),
		...(options.sessionPath === undefined ? {} : { sessionPath: options.sessionPath }),
		...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
		...(options.settingsManager === undefined ? {} : { settingsManager: options.settingsManager }),
		...(options.sessionManager === undefined ? {} : { sessionManager: options.sessionManager }),
		...(options.model === undefined ? {} : { model: options.model }),
		...(options.customTools === undefined ? {} : { customTools: options.customTools }),
		...(options.agentTools === undefined ? {} : { agentTools: options.agentTools }),
		gitStamps,
	});
	const { session, sessionManager, runtime } = pi;

	const activityListeners = new Set<() => void>();
	/** Text admitted into this Session, for a blocked agent wait to yield on. */
	const inputListeners = new Set<() => void>();
	/** Ends of a compaction, for a context fragment that must survive it. */
	const compactedListeners = new Set<() => void>();

	// In-flight tool anchors and the live phase word belong to the runtime
	// activity owner: they are this session's interpretation of pi's event
	// stream, not Document state. The Manager applies the status operations it
	// hands back and fans the phase change out.
	const liveActivity = createRuntimeActivity({
		onPhaseChange: () => {
			for (const l of activityListeners) l();
		},
	});

	/** Admission is the signal: a refused prompt never woke an agent wait, and the
	 * count is what a blocked wait compares against its own snapshot. */
	let inputSequence = 0;
	const notifyInput = (): void => {
		inputSequence += 1;
		for (const l of inputListeners) l();
	};

	/** The canonical Document and its publication boundary. pi enters only
	 * through this source: the authoritative entry read and the status sample.
	 * The Manager keeps execution — the verbs, recovery, disposal — and asks
	 * this owner for every Document write and publication decision. */
	const publication = createSessionPublication({
		source: {
			readEntries: (from) => sessionManager.readEntries(from),
			status: (usage) => ({
				model: session.model ? { provider: session.model.provider, modelId: session.model.id } : undefined,
				thinkingLevel: session.thinkingLevel,
				contextUsage: usage ? contextUsageOf(session) : undefined,
			}),
		},
	});

	/**
	 * Bring the Document up to date with pi's entry list and live status.
	 *
	 * The single publication boundary (`publication.refresh`) does the work; this
	 * wrapper is the Manager's own caller of it, adding the recovery gate: a
	 * recovery continuation (ADR 16) runs outside pi's settle events while the
	 * Document reports idle, so its live forms survive until the continuation's
	 * own compensated end asks for a settle boundary. The owner is created below;
	 * the reference is read at call time and never during construction.
	 */
	const refresh = (options: { settle?: boolean; emit?: boolean; usage?: boolean } = {}): Patch | null =>
		publication.refresh({
			settle: options.settle === true && !recovery.isRunning(),
			...(options.emit === undefined ? {} : { emit: options.emit }),
			// A settle request samples usage even when the recovery gate suppresses the
			// settle itself: the readout moved, and only the live forms must survive.
			...(options.usage === true || options.settle === true ? { usage: true } : {}),
		});

	const recovery = createTurnRecovery({
		session,
		sessionManager,
		document: () => publication.document,
		refresh: (settleOptions) => refresh(settleOptions),
		publish: (ops) => publication.publish(ops),
		notifySettled: (settlement) => publication.notifySettled(settlement),
		admit: (text) => admitPrompt(text),
	});

	const processEvent = (event: AgentSessionEvent) => {
		// The projection owns both halves: the live form of the item in flight and
		// the persisted entries, which the refresh below reads from pi's list. An
		// event payload is never treated as proof that an entry exists.
		let compacted = false;
		// The activity owner hands back the status and anchor operations it derived.
		// They land in the same patch as the projection's transition, before it
		// publishes the phase word, so a listener reading `activity()` sees a
		// Document whose `isStreaming`, `isCompacting`, and `inFlightTools` agree
		// with the word it is reconciled against.
		publication.foldEvent(event, (install) => {
			compacted = liveActivity.onEvent(event, (plan) => {
				install([...plan.statusOps, ...plan.inFlightOps]);
			});
		});
		if (compacted) {
			// The summary replaced the history the collaboration brief lived in;
			// listeners re-inject what must stay in front of the model.
			for (const listener of [...compactedListeners]) listener();
		}
		// Read pi's entry list now: a refresh that finds nothing new is O(live
		// forms), and the Document and its patches stay in lockstep per event.
		publication.refresh();

		if (event.type === "turn_end" || event.type === "agent_settled") {
			const execution = event.type === "agent_settled";
			// Settle boundary: drop live forms that will never persist and re-derive
			// the recovery kind, except while a recovery continuation still runs.
			publication.refresh({ settle: execution && !recovery.isRunning() });
			// Notify connections that the session has settled — the first turn
			// after newSession writes the session file, and listeners can rescan
			// to pick up the now-on-disk metadata (name, message count, etc.).
			// The execution also reports how the run ended: the abort flag from
			// this event, else the last turn's stop reason.
			if (event.type === "turn_end") recovery.noteTurnOutcome(event.message);
			publication.notifySettled(
				execution ? { boundary: "execution", outcome: recovery.takeOutcome(event.aborted) } : { boundary: "turn" },
			);
		}

		// host/git-stamps.md: a persisted user bash entry (a `!`/`!!` command) is a Git
		// observation boundary. Fired after the entry is applied and published,
		// so the resulting stamp normally parents onto the bash entry. Deferred
		// bash (queued while streaming, flushed after the turn) is observed at
		// its actual persistence boundary here too.
		if (
			gitStamps &&
			event.type === "entry_appended" &&
			event.entry.type === "message" &&
			event.entry.message.role === "bashExecution"
		) {
			gitStamps.trigger.observe("user_bash_end", { cwd, sessionManager });
		}
	};

	// Subscribe to pi events
	const unsubscribe = session.subscribe(processEvent);

	/** Idle boundary: install silent entries (labels, extension entries) and
	 * refresh status. Refused mid-run, where the event path owns publication. */
	function tryReconcile(): void {
		if (publication.document.status.isStreaming || publication.document.status.isCompacting) return;
		refresh({ settle: true });
	}

	async function setSessionModel(provider: string, modelId: string): Promise<void> {
		const model = pi.modelRuntime.getModel(provider, modelId);
		if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
		await session.setModel(model);
		tryReconcile();
	}

	function setSessionThinkingLevel(level: string): void {
		session.setThinkingLevel(level as ThinkingLevel);
		tryReconcile();
	}

	/** The refusals of the mutation line. The client gates on the same state, but
	 * the daemon is the enforcement point for second tabs and raw RPC: a branch
	 * or an append that lands mid-run would swap the LLM context under it. */
	function refuseWhileInFlight(action: string): void {
		const status = publication.document.status;
		if (status.isStreaming || status.isCompacting) {
			throw new Error(action);
		}
	}

	/** The stateless client API's worker-side adapter: a send carries its
	 * selection, and this is where the carry meets pi's stateful session.
	 * Applied before the turn so the whole run (retries, continuations after
	 * tool results) uses it, and recorded on the path so a cold resume — the
	 * terminal client included — restores the same model. Only while idle: a
	 * queued steer keeps the running model, because a mid-turn swap would change
	 * the model under the in-flight run. An omitted carry leaves the session's
	 * current selection in force (the last applied one — the fallback
	 * unattended runs use too).
	 */
	async function applySelection(model?: ModelRef, thinkingLevel?: string): Promise<void> {
		if (model === undefined && thinkingLevel === undefined) return;
		const busy = publication.document.status.isStreaming || publication.document.status.isCompacting;
		if (busy) return;
		const same =
			model !== undefined &&
			session.model !== undefined &&
			session.model.provider === model.provider &&
			session.model.id === model.modelId;
		if (model !== undefined && !same) await setSessionModel(model.provider, model.modelId);
		if (thinkingLevel !== undefined) setSessionThinkingLevel(thinkingLevel);
	}

	/** Admit one prompt and resolve at preflight, the admission signal both the
	 * wire `prompt` verb and the recovery relay use (ADR 12 Reply semantics): a
	 * caller is told the turn was accepted, never that it finished, so a turn
	 * blocked in a tool cannot hold the request open. pi's `preflightResult` fires
	 * exactly once before the turn starts (or rejects after
	 * `preflightResult(false)` on refusal). After admission the turn's own
	 * rejection is document state, not this promise's — swallowed so the
	 * fire-and-forget turn never leaks an unhandled rejection.
	 */
	async function admitPrompt(text: string, images?: ImageContent[]): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let admitted = false;
			session
				.prompt(text, {
					source: "rpc",
					streamingBehavior: "steer",
					preflightResult: () => {
						admitted = true;
						notifyInput();
						resolve();
					},
					...(images && images.length > 0 ? { images } : {}),
				})
				.then(
					() => {
						// Belt for a resolution path pi takes without calling preflight —
						// resolve instead of hanging.
						if (!admitted) resolve();
					},
					(err) => {
						// A failure after admission is document state: the turn ran and
						// its outcome settles through the event stream.
						if (!admitted) reject(err instanceof Error ? err : new Error(String(err)));
					},
				);
		});
	}

	// The memoized teardown (see dispose): null until the first call.
	let disposed: Promise<void> | null = null;

	// ── Manager object ────────────────────────────────────────────────────

	const mgr: Manager = {
		get document() {
			return publication.document;
		},

		get liveSessionId() {
			return sessionManager.getSessionId();
		},

		get cwd() {
			return runtime.cwd;
		},

		get sessionFile() {
			// pi allocates the filename at session creation, so this is always
			// set — including for a session that has not flushed yet.
			return sessionManager.getSessionFile() ?? "";
		},

		get createdAt() {
			return sessionManager.getHeader()?.timestamp ?? new Date(0).toISOString();
		},

		onPatch(listener) {
			return publication.onPatch(listener);
		},
		addConnection(handle, sessionRef, cursor = null) {
			// Refresh the in-flight anchors so a (re)connecting client recovers the
			// elapsed of tools already running. Installed without a patch: live
			// clients tick from their own local anchor, and only the fresh snapshot
			// needs it.
			const anchors = liveActivity.inFlightOps();
			if (anchors !== null) publication.install(anchors);
			// Attach is a publication boundary: the owner refreshes (sampling context
			// usage), publishes the discovery to the clients already attached, then
			// registers the new handle so it receives that state once as its initial
			// sync rather than as a later live patch (core/sync.md §Convergence rules).
			publication.addConnection(handle, sessionRef, cursor);
		},
		removeConnection(handle) {
			publication.removeConnection(handle);
		},
		onSettled(listener) {
			return publication.onSettled(listener);
		},
		activity() {
			const status = publication.document.status;
			return liveActivity.word({
				streaming: status.isStreaming,
				compacting: status.isCompacting,
				recoverable: (status.recoverableTurn ?? null) !== null,
			});
		},
		onActivityChange(listener) {
			activityListeners.add(listener);
			return () => activityListeners.delete(listener);
		},
		onInput(listener) {
			inputListeners.add(listener);
			return () => inputListeners.delete(listener);
		},
		onCompacted(listener) {
			compactedListeners.add(listener);
			return () => compactedListeners.delete(listener);
		},
		inputSequence() {
			return inputSequence;
		},

		async sendContextMessage(customType: string, content: string, mail?: ContextMail) {
			// `triggerTurn` stays unset so an idle Session never starts work: only a
			// running turn can steer, and its next request is where Codex drains
			// queue-only mail. Leaving the fragment for the next prompt instead would
			// park every completion until the coordinator's turn had already ended.
			// A user Stop clears the steer queue, so it can drop a fragment Codex
			// would keep; that is the price of landing before the next request.
			await session.sendCustomMessage(contextMessage(customType, content, mail), { deliverAs: "steer" });
		},

		async startWithContextMessage(customType: string, content: string, mail?: ContextMail) {
			// A send during pi's agent-settled emission is deferred until that
			// emission ends. Waiting here keeps the admission below tied to a real
			// start or steer instead of to the deferred queue's immediate promise.
			if (session.isEmittingSettled) await session.waitForSettledEmission();
			const message = contextMessage(customType, content, mail);
			const steered = session.isStreaming;
			return new Promise<"started" | "steered">((resolve, reject) => {
				let settled = false;
				let stop = (): void => {};
				const finish = (result?: "started" | "steered", error?: unknown): void => {
					if (settled) return;
					settled = true;
					stop();
					if (error === undefined) resolve(result ?? (steered ? "steered" : "started"));
					else reject(error instanceof Error ? error : new Error(String(error)));
				};
				stop = session.subscribe((event) => {
					if (event.type === "agent_start" && !steered) finish("started");
				});
				let sending: Promise<void>;
				try {
					sending = session.sendCustomMessage(message, { triggerTurn: true });
				} catch (error) {
					finish(undefined, error);
					return;
				}
				sending.then(
					() => {
						if (steered) finish("steered");
						else finish("started");
					},
					(error) => finish(undefined, error),
				);
			});
		},

		async prompt(text: string, images?: ImageContent[], model?: ModelRef, thinkingLevel?: string) {
			await applySelection(model, thinkingLevel);
			await session.prompt(text, {
				source: "rpc",
				streamingBehavior: "steer",
				preflightResult: (admitted) => {
					if (admitted) notifyInput();
				},
				...(images && images.length > 0 ? { images } : {}),
			});
		},

		async promptAdmitted(text: string, images?: ImageContent[], model?: ModelRef, thinkingLevel?: string) {
			// Carries first: the selection must describe the run before it is admitted.
			await applySelection(model, thinkingLevel);
			await admitPrompt(text, images);
		},

		async executeBash(command: string, options?: { excludeFromContext?: boolean }) {
			await session.executeBash(command, undefined, options);
		},

		async abort() {
			// Server Stop contract: stop the assistant and clear the steer
			// queue. Clearing must precede the abort's idle-wait — otherwise
			// the post-abort auto-continue (_handlePostAgentRun →
			// hasQueuedMessages → agent.continue → steeringQueue.drain)
			// delivers the queued steer as a new turn and abort() never
			// returns. The clear is destructive by design; preserving the
			// draft text is the client's job — it reads /status/pendingSteer
			// and refills its input box before sending Stop.
			session.clearQueue();
			// The recovery continuation's end is reported by this Manager, not by
			// pi (ADR 16), so a stop has to be visible while it settles.
			recovery.beginStop();
			try {
				await session.abort();
				// A recovery continuation is invisible to session.abort()'s idle-wait
				// (ADR 16); await it so Stop's flush semantics hold — the aborted
				// tail is persisted and derived before the reply.
				await recovery.settle();
			} finally {
				recovery.endStop();
			}
		},

		async discardSteer() {
			// clearQueue is synchronous: it fires queue_update before this
			// resolves, so the patch push lands ahead of the RPC reply
			// (effects-via-push, §7.13).
			session.clearQueue();
		},

		async compact(customInstructions?: string) {
			// pi's compact() begins with `await this.abort()`: admitting one during
			// a turn would kill the run under the client's back, bypassing Stop's
			// steer salvage. A recovery continuation (ADR 16) runs outside pi's
			// streaming flag, so it is checked separately.
			if (publication.document.status.isStreaming || recovery.isRunning()) {
				throw new Error("Cannot compact while a turn is running");
			}
			if (publication.document.status.isCompacting) {
				throw new Error("Compaction already in progress");
			}
			const result = await session.compact(customInstructions);
			// pi emitted compaction_end (isCompacting false) and appended the
			// CompactionEntry, which the event path installed. Sample usage at this
			// boundary: post-compaction it is unknown until the next response, so
			// the readout must leave its pre-compaction number rather than keep it.
			tryReconcile();
			return { tokensBefore: result.tokensBefore, estimatedTokensAfter: result.estimatedTokensAfter };
		},

		async setModel(provider: string, modelId: string) {
			await setSessionModel(provider, modelId);
		},

		async setThinkingLevel(level: string) {
			setSessionThinkingLevel(level);
		},

		async renameSession(name: string) {
			await session.setSessionName(name);
		},

		async setLabel(entryId: string, label: string) {
			// Mutation lock, same rationale as navigate: the append lands at the
			// session leaf, and interleaving a metadata entry with a pending turn
			// buys nothing — labels are never urgent.
			refuseWhileInFlight("Cannot set a label while a turn is in flight");
			sessionManager.appendLabelChange(entryId, label === "" ? undefined : label);
			// appendLabelChange appends without an AgentSessionEvent. The refresh
			// reads it from the entry list, which is why a silent append needs no
			// notification of its own.
			tryReconcile();
		},

		async navigate(entryId: string | null) {
			// Server-side mutation lock: branching swaps the LLM context under the
			// running turn (agent.state.messages is rebuilt below), so a navigate
			// during an in-flight turn or compaction would corrupt the run.
			refuseWhileInFlight("Cannot navigate while a turn is in flight");
			if (entryId === null) {
				sessionManager.resetLeaf();
			} else {
				sessionManager.branch(entryId);
			}
			// Rebuild agent state from the new branch context.
			// Intentional coupling to pi internals — agent.state.messages
			// retains the old full conversation path after branching; the
			// next prompt would send stale history to the LLM.
			session.agent.state.messages = sessionManager.buildSessionContext().messages;
			// The projection owns the leaf: read pi's post-branch state back so
			// the leaf, the branch statistics, and the recovery kind all describe
			// the selected branch — publishing the leaf alone left the previous
			// branch's totals in place.
			tryReconcile();
		},

		recoverTurn() {
			return recovery.recover();
		},

		dispose(): Promise<void> {
			// Idempotent and joinable: every caller observes the same teardown,
			// so a direct dispose (the harness) and the registry's Session actor
			// close cannot interleave a second run through it.
			if (disposed !== null) return disposed;
			disposed = (async () => {
				// 1. Save: finalize + flush the in-flight turn — including a
				//    recovery continuation, which session.abort()'s idle-wait
				//    cannot see (ADR 16). Listeners are still attached, so client
				//    tabs see the final patches before teardown. Turn boundaries
				//    may enqueue git-stamp observations; they are admitted before
				//    the scope closes and drained below.
				// A disposal is a stop: the execution it finalizes did not finish, and
				// the outcome says so rather than being withheld (host/runtime.md §Queue publication).
				recovery.beginStop();
				try {
					await session.abort();
					await recovery.settle();
				} finally {
					recovery.endStop();
				}
				// 2. Stop event-driven observations, then drain the observation
				//    scope BEFORE the runtime goes: every observation the
				//    finalization admitted is awaited here (its append lands on
				//    a live runtime), and the closed scope plus the removed
				//    subscription admit nothing afterwards — so no `git` spawn
				//    starts once teardown proceeds past this point, and no append
				//    reaches a runtime being torn down. A no-op when stamps were
				//    never bound.
				unsubscribe();
				await gitStamps?.end();
				// 3. Tear down the pi runtime.
				await runtime.dispose();
			})();
			return disposed;
		},
	};

	return mgr;
}
