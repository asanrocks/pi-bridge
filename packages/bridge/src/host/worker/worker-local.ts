// ============================================================================
// Local Worker — the in-process implementation of the Worker service contract.
//
// It is the execution half of the host: Project configuration, Session
// storage, the Activation registry, pi runtimes, and the Session runtimes. The
// Daemon half (browser Connections, HTTP, delivery) reaches it only through
// `WorkerService`, so the process boundary is a deployment choice: a remote
// implementation would speak the same values over a socket.
//
// An **observation** is one Document sync of one target. Installing one mints
// a runtime capability (the counted liveness signal that keeps the Activation
// alive) and an observation handle over the runtime's patch stream; releasing
// it removes that handle and the capability, and nothing else. The registry
// owns addressing; the worker owns the observation table and ends an
// Activation's observations when its indexes are gone.
//
// Commands are target-addressed: the target capability
// (`target-commands.ts`) resolves the address to the record still holding that
// activation generation and durable session id, and admits through the
// record's registration-scoped commands. A target whose Activation was
// replaced is refused — never retargeted at the successor — which is what lets
// a remote link trust its own late work.
//
// The agent-control tools are the coordinator's (`agent-coordinator.ts`): it
// builds and registers a spawned child, loads a dormant one, delivers
// fragments, and keeps the state that outlives a runtime. The runtime-to-
// `ControlledAgent` adapter it binds through is `controlled-agent.ts`; spawn
// and resume share it, so both answer alike.
//
// The address-addressed lifecycle verbs — stop, Trash, placement — are their own
// capability (`session-lifecycle.ts`): they change what an address is rather than
// what its runtime is doing, so their ordering (wait out a creation, stop before
// moving, write the placement last) lives with them.
// ============================================================================

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	type ModelRuntime,
	ModelRuntime as ModelRuntimeImpl,
	type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	FailureError,
	type SessionListCursor,
	type SessionOutcome,
	type SessionRef,
	unknownProject,
} from "../../core/index.ts";
import {
	createSessionListings,
	type ListingLiveSession,
	type ListingPublication,
	type SessionListings,
} from "../listings/index.ts";
import { setWorkerTitle } from "../process-title.ts";
import {
	DEFAULT_IDLE_GC_MS,
	DEFAULT_UNFLUSHED_IDLE_GC_MS,
	type SessionRuntimeBuilder,
	type SessionRuntimeOptions,
} from "../session-runtime/index.ts";
import type { ProjectConfig, StorageLock } from "../storage/contract.ts";
import { acquireStorageLock, migrateLegacyTrashDir, normalizeStem, resolveStemPath } from "../storage/index.ts";
import { type ActivationRecord, ActivationRegistry } from "./activation-registry.ts";
import { createAgentCoordinator } from "./agent-coordinator.ts";
import type { SessionPage, WorkerEvent, WorkerRegistration, WorkerService } from "./contract.ts";
import { createObservationTable } from "./observation-table.ts";
import { createSessionCreation } from "./session-creation.ts";
import { createSessionLifecycle } from "./session-lifecycle.ts";
import { createTargetCommands } from "./target-commands.ts";
import { createLocalEnvironment, loadExtensionProviders } from "./worker-environment.ts";
/** How the Worker builds a Session runtime, unbound. The default is the
 * component's factory; tests inject one to control the pi runtime. */
export type LocalRuntimeFactory = (opts: SessionRuntimeOptions) => Promise<SessionRuntimeBuilder>;

export interface LocalWorkerOptions {
	/** The Project configuration this Worker serves. */
	projects: ProjectConfig[];
	agentDir: string;
	modelRuntime: ModelRuntime;
	runtimeFactory: LocalRuntimeFactory;
	/** Idle-collection delays (architecture.md §2; defaults from the runtime). */
	idleGcMs?: number;
	unflushedIdleGcMs?: number;
	/** Per-Project settings, created from `agentDir` when absent (test seam). */
	projectSettings?: Map<string, SettingsManager>;
	/** The daemon-global settings (the `enabledModels` scope), created from
	 * `agentDir` when absent (test seam). */
	globalSettings?: SettingsManager | null;
	/** The thinking level a fresh session on a picked model resolves to before
	 * clamping. Defaults to the Project-settings chain the environment owns. */
	requestedThinkingLevel?: (projectId: string, provider: string, modelId: string) => string;
	/** Session-directory exclusion claims this Worker holds (see the storage
	 * component). Released when the Worker disposes; a Worker built without them
	 * serves unsynchronized and is only safe in tests. */
	storageLocks?: StorageLock[];
}

/** The in-process Worker: the contract plus the registry it owns. Callers that
 * route through `WorkerService` never need the extra members. */
export interface LocalWorker extends WorkerService {
	readonly registration: WorkerRegistration;
	/** Live records, for tests and diagnostics. */
	liveRecords(): ActivationRecord[];
	/** The Projects this Worker serves (the Daemon routes by id). */
	projects(): ProjectConfig[];
	/** Report the Daemon link's state to the process title: a dialed-out Worker
	 * that lost its Daemon is neither idle nor busy, and the title says so. */
	setLink(state: "up" | "down"): void;
}

export function createLocalWorker(options: LocalWorkerOptions): LocalWorker {
	const projects = new Map(options.projects.map((project) => [project.id, project]));
	const idleGcMs = options.idleGcMs ?? DEFAULT_IDLE_GC_MS;
	const unflushedIdleGcMs = options.unflushedIdleGcMs ?? DEFAULT_UNFLUSHED_IDLE_GC_MS;
	const incarnation = randomUUID();
	const registration: WorkerRegistration = { id: `local-${incarnation}`, incarnation, generation: 1 };

	const observations = createObservationTable();
	const listeners = new Set<(event: WorkerEvent) => void>();
	let disposed = false;
	/** The Daemon link, as the dialed-out deployment sees it (always `up` for an
	 * in-process or socket-served Worker: those have no link of their own). */
	let link: "up" | "down" = "up";
	/** The memoized disposal drain: a second `dispose()` joins the first
	 * caller's drain instead of returning as if disposal had finished. The
	 * Worker process's socket shutdown and its signal handler both dispose —
	 * without the join, whichever ran second could proceed (and exit) before
	 * the runtime drain and the storage-claim releases completed. */
	let disposeDrain: Promise<void> | null = null;

	const emit = (event: WorkerEvent): void => {
		for (const listener of listeners) {
			try {
				listener(event);
			} catch {
				// A throwing listener cannot defeat the worker's own bookkeeping.
			}
		}
	};

	const liveEntries = (): ListingLiveSession[] =>
		registry.live().map((record) => ({ ref: record.ref, metadata: record.runtime.metadata() }));

	// A pre-rename `.archive/` namespace becomes `.trash/` before anything reads
	// storage: "archive" now names a location, and the directory that held
	// files moved away is what "trash" means.
	for (const project of projects.values()) migrateLegacyTrashDir(project, console.error);

	const requireProject = (projectId: string): ProjectConfig => {
		const project = projects.get(projectId);
		if (!project) throw new FailureError(unknownProject(projectId));
		return project;
	};

	/** The environment capability: Project settings, the model catalogue, the
	 * pinned scope, and the repository reads. It serves whether or not a Session
	 * is live, so it is built here and spread into the service below. */
	const environment = createLocalEnvironment({
		projects: [...projects.values()],
		project: requireProject,
		agentDir: options.agentDir,
		modelRuntime: options.modelRuntime,
		projectSettings: options.projectSettings,
		globalSettings: options.globalSettings,
		requestedThinkingLevel: options.requestedThinkingLevel,
		onPinnedModelsChanged: () => {
			if (disposed) return;
			emit({ kind: "pinned_models_changed" });
		},
	});

	/** The listings component's publications become this Worker's events: the
	 * component owns the slice, its version, the difference, and which changes
	 * stale a Project's cached history; the Worker owns the wire vocabulary. */
	function forwardPublication(publication: ListingPublication): void {
		if (disposed) return;
		if (publication.kind === "queue") {
			emit({
				kind: "queue_changed",
				version: publication.version,
				origin: publication.origin,
				upsert: publication.upsert,
				remove: publication.remove,
			});
			return;
		}
		emit({ kind: "history_changed", projectId: publication.projectId });
	}

	/** One execution ended, with how it ended. Membership is not consulted and
	 * nothing is withheld: whether a stop or a failure deserves a notification is
	 * the client's decision, so the report is the fact only (host/runtime.md §Queue publication). */
	const emitSettled = (ref: SessionRef, outcome: SessionOutcome): void => {
		if (disposed) return;
		const name = listings.nameOf({ projectId: ref.projectId, stem: ref.stem });
		emit({
			kind: "session_settled",
			session: ref,
			outcome,
			...(name !== undefined ? { name } : {}),
		});
	};

	const registry = new ActivationRegistry({
		incarnation,
		createRuntime: async (project, _stem, abs) =>
			options.runtimeFactory({
				cwd: project.cwd,
				agentDir: options.agentDir,
				modelRuntime: options.modelRuntime,
				sessionPath: abs,
				agentTools: agents.control,
			}),
		idleGcMs,
		unflushedIdleGcMs,
		onSettled: (ref, settlement) => {
			// The execution's own end is reported; whether it is a turn boundary or
			// the whole run decides the metadata rescan and the settlement event.
			// pi emits a turn boundary after every assistant step, so only the
			// execution boundary carries an outcome (host/runtime.md §Queue publication).
			listings.note({ kind: "settled", address: ref });
			if (settlement.boundary === "execution") {
				agents.noteOutcome(ref.sessionId, settlement.outcome);
				// The turn that just ended is where steered mail has either landed or been
				// cleared from the steer queue: the journal is verified against the
				// transcript here, so an accepted fragment cannot outlive its runtime
				// unread.
				agents.drainMailbox(ref);
				emitSettled(ref, settlement.outcome);
			}
			refreshTitle();
		},
		onStreamingChange: (ref) => {
			listings.note({ kind: "streaming", address: ref });
			refreshTitle();
		},
		onRegistryChange: (ref, change) => {
			listings.note({ kind: change, address: ref });
			refreshTitle();
		},
		onActivityChange: (ref) => {
			// The runtime changed phase (a tool started, text began streaming):
			// the queue's activity line moved. The runtime dedupes these to phase
			// transitions, so this cannot fire per token.
			listings.note({ kind: "activity", address: ref });
			refreshTitle();
		},
		onRegistered: (record) => {
			// A resumed Session's brief outlives the runtime it was given to, so a
			// new registration re-arms it here, before the first turn.
			agents.rearm(record);
		},
		onCollected: (record) => {
			agents.agentCollected(record);
			observations.endFor(record);
		},
	});

	/**
	 * Publish this Worker's half of the process title.
	 *
	 * The phase is read from the live Sessions at publish time rather than
	 * tracked here: one Worker serves many Sessions and the interesting one is
	 * "whichever is furthest along", a decision that belongs to the formatter.
	 */
	function refreshTitle(): void {
		if (disposed) return;
		setWorkerTitle({
			projects: [...projects.keys()],
			sessions: registry.live().map((record) => record.runtime.activity()),
			link,
		});
	}

	refreshTitle();

	// The listings component seeds its slice from the registry, so it is built
	// after it; its publications become this Worker's events.
	const listings: SessionListings = createSessionListings({ projects, live: liveEntries });
	listings.onPublication(forwardPublication);

	// ── Agent control (Codex-style multi-agent tools) ────────────────────
	//
	// The coordinator owns spawn, resume, delivery, the path/stem mapping, the
	// collaboration briefs, and the last execution outcome. A spawned child is a
	// normal Session: built and registered here, then bound through
	// `controlled-agent.ts` so idle collection cannot reap an agent its parent
	// still controls.
	const agents = createAgentCoordinator({
		project: requireProject,
		registry,
		shuttingDown: () => disposed,
		createRuntime: ({ project, sessionPath, sessionManager, agentTools }) =>
			options.runtimeFactory({
				cwd: project.cwd,
				agentDir: options.agentDir,
				modelRuntime: options.modelRuntime,
				sessionManager,
				sessionPath,
				agentTools,
			}),
	});

	/** Target-addressed commands: the identity a client's target names, the
	 * admission rule that refuses an identity that ended, and the placement a
	 * submitted turn implies. */
	const commands = createTargetCommands({
		registration,
		recordAt: (projectId, stem) => registry.byAddressAny(projectId, stem),
		admit: (address, run) => listings.admit(address, run),
		note: (change) => listings.note(change),
	});

	/** Fresh-Session creation: the tracked creation window, its address
	 * reservation, the pre-session selection, and the first prompt. The Worker
	 * supplies the runtime factory (environment and agent tools) and installs
	 * the observation afterwards. */
	const creation = createSessionCreation({
		registry,
		createRuntime: (project) =>
			options.runtimeFactory({
				cwd: project.cwd,
				agentDir: options.agentDir,
				modelRuntime: options.modelRuntime,
				agentTools: agents.control,
			}),
		requestedThinkingLevel: (projectId, provider, modelId) =>
			environment.requestedThinkingLevel(projectId, provider, modelId),
		admit: (address, run) => listings.admit(address, run),
		note: (change) => listings.note(change),
	});

	/** Session lifecycle: the address-addressed stop, Trash, and placement verbs.
	 * They own the ordering a creation in flight and a finalized turn impose, so
	 * the Worker only supplies the seams. */
	const lifecycle = createSessionLifecycle({
		project: requireProject,
		registry,
		liveStems: (projectId) =>
			registry
				.live()
				.filter((record) => record.ref.projectId === projectId)
				.map((record) => record.ref.stem),
		durableStems: (projectId) => listings.durableStems(projectId),
		note: (change) => listings.note(change),
		place: (address, location) => listings.place(address, location),
		prune: (addresses) => listings.prune(addresses),
	});

	return {
		registration,
		...environment.service,

		observeSession: async (address, sessionOptions) => {
			if (disposed) throw new Error("worker is shutting down");
			const project = requireProject(address.projectId);
			const stem = normalizeStem(address.stem);
			const abs = resolveStemPath(project, stem);
			const record = await registry.open(project, stem, abs);
			const observation = observations.install({
				record,
				target: commands.targetOf(record),
				sink: sessionOptions.sink,
				cursor: sessionOptions.cursor ?? null,
			});
			return { target: observation.target, observation };
		},

		createSession: async (projectId, sessionOptions) => {
			if (disposed) throw new Error("worker is shutting down");
			const project = requireProject(projectId);
			const record = await creation.create(project, sessionOptions);
			const observation = observations.install({
				record,
				target: commands.targetOf(record),
				sink: sessionOptions.sink,
				cursor: null,
			});
			return { target: observation.target, observation };
		},

		// ── Session lifecycle (address-addressed) ───────────────────────
		...lifecycle.service,

		// ── Session commands (target-addressed) ─────────────────────────
		...commands.service,

		// ── Queries ─────────────────────────────────────────────────────
		listSessions: async (
			projectId: string,
			max?: number,
			cursor?: SessionListCursor | null,
			parentStem?: string | null,
		): Promise<SessionPage> => listings.listSessions(projectId, max, cursor ?? null, parentStem ?? null),
		// The materialized slice: the same state the deltas are diffed against,
		// so a seed and the delta that follows it cannot disagree. A query is a
		// full rebuild, which is also where external filesystem edits are
		// discovered — they publish as an ordinary delta (host/runtime.md §Queue publication).
		listQueue: async () => listings.listQueue(),

		onEvent: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		liveRecords: () => registry.live(),

		projects: () => [...projects.values()],

		setLink: (state) => {
			if (state === link) return;
			link = state;
			refreshTitle();
		},

		dispose: (): Promise<void> => {
			if (disposeDrain !== null) return disposeDrain;
			disposed = true;
			setWorkerTitle(null);
			disposeDrain = (async () => {
				observations.endAll();
				listeners.clear();
				await registry.dispose();
				await environment.close();
				// Exclusion is released last: every runtime is gone before the
				// directory can be served by a successor.
				for (const lock of options.storageLocks ?? []) await lock.release().catch(() => {});
			})();
			return disposeDrain;
		},
	};
}

/**
 * pi-core runs offline in the bridge: the Worker owns no background network
 * work. pi reads these variables at call time (tool binary downloads, catalog
 * and package refreshes), so they must be set before the ModelRuntime or any
 * extension exists.
 *
 * This lives with the Worker, not the Daemon: a standalone `--worker-serve`
 * process creates the runtimes, so it must establish the mode itself. Setting
 * it in only one entry point would leave the other silently online.
 */
export function enterOfflineMode(): void {
	process.env.PI_OFFLINE = "1";
	process.env.PI_SKIP_VERSION_CHECK = "1";
}

/** Build a Worker with the environment it owns: the model runtime (created
 * when the caller did not inject one), the extension-registered providers, and
 * the Session-directory exclusion claims.
 *
 * This is the entry the Worker process and the in-process Daemon both use, so
 * neither of them has to know how pi's runtime or its extensions are set up.
 * A caller that already holds a runtime (tests, an embedding host) keeps
 * passing it and skips creation.
 *
 * Exclusion is acquired here, before any runtime can exist: a directory already
 * served by a live owner fails the start rather than being written
 * unsynchronized. */
export async function startLocalWorker(
	options: Omit<LocalWorkerOptions, "modelRuntime" | "storageLocks"> & {
		modelRuntime?: ModelRuntime;
		/** Skip exclusion (tests that build throwaway fixtures). */
		skipStorageLock?: boolean;
	},
): Promise<LocalWorker> {
	// Offline before anything can reach the network (see `enterOfflineMode`).
	enterOfflineMode();
	const modelRuntime =
		options.modelRuntime ?? (await ModelRuntimeImpl.create({ authPath: join(options.agentDir, "auth.json") }));
	await loadExtensionProviders(modelRuntime, options.agentDir);

	const storageLocks: StorageLock[] = [];
	if (options.skipStorageLock !== true) {
		try {
			// One claim per distinct Session directory: two Projects may not share
			// storage (validated below), but the dedupe keeps the claim count honest.
			const directories = new Set(options.projects.map((project) => project.sessionDir));
			for (const directory of directories) storageLocks.push(await acquireStorageLock(directory));
		} catch (error) {
			for (const lock of storageLocks) await lock.release().catch(() => {});
			throw error;
		}
	}
	try {
		return createLocalWorker({ ...options, modelRuntime, storageLocks });
	} catch (error) {
		for (const lock of storageLocks) await lock.release().catch(() => {});
		throw error;
	}
}
