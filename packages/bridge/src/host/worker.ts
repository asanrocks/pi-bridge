// ============================================================================
// Worker — the execution owner for Projects, Sessions, and Activations.
//
// A Worker owns the runtime dependencies (model runtime, settings, extensions),
// Project configuration and Session storage, Activation reservations and idle
// collection, and the repository read surface. It holds no transport: in this
// composition the Daemon runs in the same process, subscribes to the Worker's
// events, and turns them into wire pushes (ADR 18, first migration step).
//
// What a Worker must never do is serve web assets or know about Connections.
// What a Daemon must never do is construct Managers, scan Session storage, or
// read a Project's files, credentials, or model catalogue.
// ============================================================================

import { Buffer } from "node:buffer";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	DEFAULT_THINKING_LEVEL,
	DefaultResourceLoader,
	findInitialModel,
	getAgentDir,
	ModelRuntime,
	resolveModelScopeWithDiagnostics,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
	Content,
	DirectoryListing,
	Document,
	GitDiffFileStat,
	ImageContent,
	JsonValue,
	ModelInfo,
	ModelRef,
	ObservationFrame,
	PatchOp,
	PinnedModelInfo,
	PrefixCursor,
	ProjectInfo,
	PullResponseItem,
	SessionAddress,
	SessionInfo,
	SessionListCursor,
	SessionRef,
	SnapshotFile,
} from "../core/index.ts";
import { filterPatchForSocket, resolveFieldPath } from "../core/index.ts";
import { type ClaimHandle, LifecycleScope, type Slot, type SlotOutcome } from "./lifecycle.ts";
import { createManager, type Manager } from "./manager.ts";
import { resolveVisibleModelKeys } from "./model-visibility.ts";
import {
	archiveStemFile,
	containedSessionFile,
	isArchivedStem,
	materializeProjects,
	normalizeStem,
	type PlannedProject,
	type ProjectConfig,
	planProjects,
	resolveStemPath,
	stemFromSessionPath,
} from "./projects.ts";
import { listDirectory, listFiles, readFileAtSnapshot, resolveGitBase, runGitDiff, runGitShow } from "./repository.ts";
import { readBridgeSettings } from "./settings.ts";
import { acquireStorageLock } from "./storage-lock.ts";
import type { ObservationHandle, ObservationLease, SessionAccess, WorkerEvent, WorkerInfo } from "./worker-link.ts";

/** First page size for `sessions_changed` refreshes. */
const SESSION_PAGE_SIZE = 10;

/**
 * Activation GC policy (ADR 11). A durable or empty session is collected after
 * the idle delay; an entry-bearing unflushed session only after the longer cap,
 * because collecting it drops its non-durable entries. Not user-configurable;
 * injectable for tests.
 */
const DEFAULT_IDLE_GC_MS = 5 * 60_000;
const DEFAULT_UNFLUSHED_IDLE_GC_MS = 30 * 60_000;

/** Thinking levels pi's models expose; reported to the picker. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface WorkerOptions {
	agentDir?: string;
	/** `--allow` entries: `<path>` or `<id>=<path>` (ADR 11). Defaults to
	 * `[process.cwd()]`. Duplicate ids and shared session storage are rejected. */
	allow?: string[];
	/** Injectable Manager factory (default: createManager). Test seam. */
	managerFactory?: (opts: Parameters<typeof createManager>[0]) => Promise<Manager>;
	/** Shared model runtime (for tests). */
	modelRuntime?: ModelRuntime;
	/** Idle GC delays in ms (ADR 11). Test seam. */
	idleGcMs?: number;
	unflushedIdleGcMs?: number;
	/** Ids the serving Daemon has reserved for its web asset roots. A Project
	 * id that collides with one would make the Project's route unreachable, so
	 * registration rejects it. The Daemon owns that list; the Worker only
	 * enforces it. */
	reservedProjectIds?: Iterable<string>;
	/** Claim public Project names with the serving Daemon (ADR 18). The Daemon
	 * resolves collisions atomically and returns the accepted names in the same
	 * order; omitting it keeps the identity naming rule for a Worker that runs
	 * alone. A rejected claim throws, so a Worker never serves a partial set. */
	claimProjectNames?: (advertised: PlannedProject[]) => string[] | Promise<string[]>;
}

/** One page of a Project's Session history. */
/** Re-exported so callers of the Worker keep one import site. */
export type { SessionAccess, SessionPage, WorkerEvent, WorkerInfo } from "./worker-link.ts";

interface FileMeta {
	/** The durable Session id from the file header. Absent when the header exists
	 * but carries no readable id: the row stays navigable by stem and no cache
	 * key is invented for it. */
	sessionId?: string;
	name?: string;
	firstMessageText?: string;
	lastMessageText?: string;
	lastActivityAt?: string;
	messageCount?: number;
}

interface Activation {
	ref: SessionRef;
	manager: Manager;
	/** Outstanding accesses. GC is gated on this being zero. */
	accesses: number;
	gcTimer: ReturnType<typeof setTimeout> | null;
	lastStreaming: boolean;
	/** Live observations. Disposal ends each one explicitly so no client keeps a
	 * Mirror of a runtime that no longer exists. */
	observations: Set<(reason: string) => void>;
}

/** One attached observation owned by an Activation and its lease. */
interface LiveObservation {
	ref: SessionRef;
	access: SessionAccess;
	/** Null while the Manager subscription is still being installed: initial
	 * sync is delivered synchronously from inside that call, so a release can
	 * arrive before the handle exists. */
	handle: ObservationHandle | null;
	/** End by the lease owner (release or link loss): no terminal frame. */
	release: () => void;
	/** End by the runtime: emit the terminal frame and release the hold. */
	end: (reason: string) => void;
}

/**
 * One Session address's lifecycle. The record is the address reservation, and
 * its slot is the runtime: acquisition is creation, settlement is disposal. The
 * slot is reserved before the Manager factory runs, so shutdown sees an
 * in-flight creation instead of releasing storage beside it (ADR 18).
 *
 * `closing` marks a close that owns this runtime. It is installed synchronously
 * so an open joining the same creation retries instead of attaching to a
 * Manager that is about to be disposed; the open that started the creation
 * still takes its access first (ADR 18).
 */
interface SessionRecord {
	address: SessionAddress;
	slot: Slot<Activation>;
	activation: Activation | null;
	closing: Promise<void> | null;
}

interface ScanEntry {
	stem: string;
	abs: string;
	sortTimeMs: number;
	active?: Activation;
}

/** What a close-issued operation resolves to (see `Worker.closeTarget`). */
type CloseTarget = { kind: "live"; record: SessionRecord } | { kind: "joined" } | { kind: "dormant" };

export class Worker {
	private projects = new Map<string, ProjectConfig>();
	/** Per-project settings (pi resolves defaults from the Project cwd's
	 * settings.json — the default model can differ per Project). */
	private projectSettings = new Map<string, SettingsManager>();
	/** Worker-wide global settings (cwd-independent): the `enabledModels` scope
	 * reported for the Project home's Pinned group. */
	private globalSettings: SettingsManager | null = null;
	private records = new Map<string, SessionRecord>();
	private sessionOwnerById = new Map<string, { projectId: string; stem: string }>();
	/** Archive operations in flight, keyed by Session address. An entry is the
	 * whole operation: an open waits on it, so no Manager can be constructed for a
	 * stem whose file is being renamed away. Worker-scope exclusion protects the
	 * process boundary; this reserves the address the effect actually changes. */
	private archiving = new Map<string, Promise<void>>();
	/** Owner of every admitted effect and every exclusion or identity claim. A
	 * poison retains the claims; a successful drain releases them (ADR 18). */
	private execution = new LifecycleScope("Worker");
	private storageClaims: ClaimHandle[] = [];
	private sessionClaims = new Map<string, ClaimHandle>();
	/** Manager teardown runs sequentially: they may share the Worker's settings
	 * file, and flushing them concurrently buys nothing. The scope still requests
	 * every stop before it waits, which is what makes the ordering safe. */
	private disposalTail: Promise<void> = Promise.resolve();
	/** Set by the first poison, so the withdrawal announcement is emitted once. */
	private poisonAnnounced = false;
	private eventListeners = new Set<(event: WorkerEvent) => void>();
	private agentDir: string = "";
	private managerFactory: NonNullable<WorkerOptions["managerFactory"]> = createManager;
	private modelRuntime!: ModelRuntime;
	private idleGcMs = DEFAULT_IDLE_GC_MS;
	private unflushedIdleGcMs = DEFAULT_UNFLUSHED_IDLE_GC_MS;
	/** Set by `dispose` (through the scope). A late access release must not arm a
	 * timer for an activation this Worker has already torn down. */
	private get disposed(): boolean {
		return !this.execution.accepting;
	}
	/** The configured `--allow` entries and reserved ids, kept so a losing link
	 * can re-claim its Project names on the same Worker (ADR 18). */
	private allow: string[] = [];
	private reservedProjectIds: string[] | undefined;

	/** Per-file mtime cache: only re-read session files whose mtime changed. */
	private sessionMetaCache = new Map<string, { mtimeMs: number; meta: FileMeta }>();

	/**
	 * Build a Worker: pi-core's offline mode, Project configuration, model
	 * runtime, extensions, and the Session-id uniqueness check all belong to
	 * the execution side, so they happen before the Daemon starts serving.
	 */
	static async create(options: WorkerOptions = {}): Promise<Worker> {
		const worker = new Worker();
		await worker.start(options);
		return worker;
	}

	private async start(options: WorkerOptions): Promise<void> {
		// pi-core is always offline in the bridge: the worker owns no background
		// network work. pi reads these variables at call time (tool binary
		// downloads, catalog and package refreshes), so writing them before the
		// ModelRuntime and extensions are created covers the whole embedded runtime.
		process.env.PI_OFFLINE = "1";
		process.env.PI_SKIP_VERSION_CHECK = "1";

		this.agentDir = options.agentDir ?? getAgentDir();
		this.idleGcMs = options.idleGcMs ?? DEFAULT_IDLE_GC_MS;
		this.unflushedIdleGcMs = options.unflushedIdleGcMs ?? DEFAULT_UNFLUSHED_IDLE_GC_MS;

		// Projects are static Worker configuration (ADR 11). Invalid ids,
		// duplicate ids, shared session storage, and web-asset collisions fail
		// startup.
		const planned = planForRegistration(options.allow ?? [process.cwd()]);
		const claimed = options.claimProjectNames
			? await options.claimProjectNames(planned)
			: planned.map((project) => project.suggestedName);
		// Kept for `reclaim`: a registration's link can be lost and re-established
		// while the runtimes this Worker owns keep executing.
		this.allow = [...(options.allow ?? [process.cwd()])];
		this.reservedProjectIds = options.reservedProjectIds ? [...options.reservedProjectIds] : undefined;
		this.applyProjectNames(planned, claimed);
		// Execution ownership starts before anything reads or writes Session
		// storage: another process over the same directory must stop here instead
		// of constructing a second Manager. A Daemon registration cannot provide
		// this — it ends with the link, while execution continues.
		await this.acquireStorage();
		try {
			// Global settings are cwd-independent; created even when no Projects are
			// configured so `info()` can still report the global model scope.
			try {
				this.globalSettings = SettingsManager.create(process.cwd(), this.agentDir);
			} catch {
				this.globalSettings = null;
			}

			// Duplicate session ids are unsupported input: fail startup rather than
			// serve two addresses that would collide in the activation registry.
			this.assertNoSessionIdConflicts();

			// Injectable deps (test seam)
			this.modelRuntime =
				options.modelRuntime ?? (await ModelRuntime.create({ authPath: join(this.agentDir, "auth.json") }));
			this.managerFactory = options.managerFactory ?? createManager;

			// Load extensions onto the worker's modelRuntime so they are visible
			// in the catalogue before any session is activated.
			await this.loadExtensions();
		} catch (err) {
			// A startup that never serves must not keep the directory excluded.
			await this.releaseStorage();
			throw err;
		}
	}

	/**
	 * Take execution ownership of every configured Session directory.
	 *
	 * Directories are locked in sorted order so two Workers configured with the
	 * same set cannot deadlock. Each lock is a claim of the Worker scope, so a
	 * successful teardown releases it and a poisoned teardown retains it.
	 */
	private async acquireStorage(): Promise<void> {
		const sessionDirs = [...new Set([...this.projects.values()].map((project) => project.sessionDir))].sort();
		try {
			for (const sessionDir of sessionDirs) {
				const lock = await acquireStorageLock(sessionDir);
				try {
					this.storageClaims.push(
						this.execution.hold({ name: `storage:${sessionDir}`, release: () => lock.release() }),
					);
				} catch (err) {
					// The claim was refused: this process does not own the lock, so it must
					// not outlive startup.
					await lock.release();
					throw err;
				}
			}
		} catch (err) {
			await this.releaseStorage();
			throw err;
		}
	}

	/** Release the storage claims acquired by this process. Used for startup
	 * rollback; a normal shutdown releases them through the scope after every
	 * admitted effect has drained. */
	private async releaseStorage(): Promise<void> {
		const claims = this.storageClaims;
		this.storageClaims = [];
		for (const claim of claims.reverse()) await claim.release();
	}

	/** Track a storage write that is not owned by a Session record (currently an
	 * archive move), so disposal cannot release exclusion while it is still
	 * moving files. Work reserved after teardown begins is refused: it would run
	 * without the lock. */
	private async runStorageOperation<T>(run: () => Promise<T>): Promise<T> {
		const slot = this.execution.reserve<T>("storage operation", { dispose: () => {} });
		slot.start(run);
		try {
			return await slot.ready;
		} finally {
			slot.release();
		}
	}

	/**
	 * Re-claim this Worker's Project names for a new Daemon registration. A
	 * registration is a transport relationship, not execution lifetime: when the
	 * link drops, in-flight turns must keep running, so a reconnecting process
	 * reuses one Worker instance instead of creating a successor that would dispose
	 * every Manager. The accepted names are re-applied to the existing Project
	 * configuration.
	 */
	async reclaim(claimProjectNames: NonNullable<WorkerOptions["claimProjectNames"]>): Promise<Worker> {
		if (this.disposed) throw new Error("Worker is disposed");
		const planned = planForRegistration(this.allow);
		const claimed = await claimProjectNames(planned);
		this.applyProjectNames(planned, claimed);
		return this;
	}

	/**
	 * Install the accepted Project names. A live Session is addressed by its
	 * public Project name, so a re-registration that no longer accepts one
	 * would leave its runtime unreachable: refuse the registration rather than
	 * serve Sessions under an address the directory does not name.
	 */
	private applyProjectNames(planned: PlannedProject[], claimed: string[]): void {
		const accepted = new Set(claimed);
		for (const projectId of this.projects.keys()) {
			if (!accepted.has(projectId)) {
				throw new Error(`Project ${projectId} is no longer accepted; refusing to re-address its live Sessions`);
			}
		}
		const projects = materializeProjects(
			planned,
			claimed,
			this.agentDir,
			this.reservedProjectIds ? new Set(this.reservedProjectIds) : undefined,
		);
		this.projects = new Map(projects.map((p) => [p.id, p]));
		for (const project of projects) {
			// Settings survive a re-registration: they are Worker configuration,
			// not registration state.
			if (this.projectSettings.has(project.id)) continue;
			try {
				this.projectSettings.set(project.id, SettingsManager.create(project.cwd, this.agentDir));
			} catch {
				// Unreadable settings degrade to the model-runtime defaults.
			}
		}
	}

	/** Subscribe to served-state changes. Returns an unsubscribe function. */
	onEvent(listener: (event: WorkerEvent) => void): () => void {
		this.eventListeners.add(listener);
		return () => this.eventListeners.delete(listener);
	}

	private emit(event: WorkerEvent): void {
		for (const listener of this.eventListeners) listener(event);
	}

	async dispose(): Promise<void> {
		// Drain is the whole teardown: it stops admission, releases every Session
		// runtime and storage operation, waits for their cleanup, and only then
		// releases storage exclusion and Session-id claims. A failure poisons the
		// scope and retains those claims until process exit.
		const draining = this.execution.drain("Worker disposed");
		this.eventListeners.clear();
		const report = await draining;
		if (report.state === "poisoned") {
			throw report.errors[0] ?? this.execution.poisonError ?? new Error("Worker teardown failed");
		}
	}

	/** Start sibling teardown without making the failing child await its own
	 * drain. Poison retains exclusion even after the remaining runtimes stop.
	 *
	 * A poisoned Worker cannot release its claims in place, so it can never serve
	 * again: it announces that once, and the Daemon withdraws its registration
	 * instead of advertising Projects whose every operation is refused (ADR 18). */
	private poisonExecution(reason: unknown): void {
		this.execution.poison(reason);
		void this.execution.drain("Worker poisoned");
		if (this.poisonAnnounced) return;
		this.poisonAnnounced = true;
		const error = reason instanceof Error ? reason : new Error(String(reason));
		this.emit({ kind: "unavailable", reason: error.message });
	}

	/**
	 * Load disk extensions (agentDir, cwd, settings) onto the worker's shared
	 * modelRuntime so extension-registered providers are visible in the
	 * catalogue before any session exists.
	 */
	private async loadExtensions(): Promise<void> {
		try {
			const cwd = process.cwd();
			const settingsManager = SettingsManager.create(cwd, this.agentDir);
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir: this.agentDir,
				settingsManager,
			});
			await resourceLoader.reload();
			const extensionsResult = resourceLoader.getExtensions();
			for (const { name, config } of extensionsResult.runtime.pendingProviderRegistrations) {
				this.modelRuntime.registerProvider(name, config);
			}
			for (const { provider } of extensionsResult.runtime.pendingNativeProviderRegistrations) {
				this.modelRuntime.registerNativeProvider(provider);
			}
			this.modelRuntime.setProxyResolvers(extensionsResult.runtime.proxyResolvers);
		} catch (error) {
			console.error(`Worker: extension load failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	// ── Session scanning ──────────────────────────────────────────────────

	/**
	 * Startup check (ADR 11): a `sessionId` claimed by two distinct
	 * `(projectId, stem)` addresses is unsupported input. Header-only read, so
	 * a large history costs one short read per file, not a full parse.
	 */
	private assertNoSessionIdConflicts(): void {
		const owners = new Map<string, string>();
		for (const project of this.projects.values()) {
			let rels: string[];
			try {
				rels = readdirSync(project.sessionDir, { recursive: true }) as string[];
			} catch {
				continue;
			}
			for (const rel of rels) {
				if (!rel.endsWith(".jsonl")) continue;
				const stem = rel.split(sep).join("/").slice(0, -".jsonl".length);
				// Archived sessions are outside discovery, so they must not
				// participate in the uniqueness invariant either: a manual copy into
				// `.archive/` would otherwise fail worker startup.
				if (isArchivedStem(stem)) continue;
				// A symlinked `.jsonl` that escapes the namespace must not leak a
				// foreign session id into the conflict registry.
				const real = containedSessionFile(project.sessionDir, join(project.sessionDir, rel));
				if (real === null) continue;
				const sessionId = readSessionHeaderId(real);
				if (sessionId === null) continue;
				const address = `${project.id}/${stem}`;
				const owner = owners.get(sessionId);
				if (owner !== undefined && owner !== address) {
					throw new Error(`Duplicate session id "${sessionId}" in ${owner} and ${address}`);
				}
				owners.set(sessionId, address);
			}
		}
	}

	/** Recursively discover session files plus live (possibly unflushed)
	 * activations, keyed by stem. Active entries win over disk rows. */
	private scanProjectSessions(project: ProjectConfig): ScanEntry[] {
		const byStem = new Map<string, ScanEntry>();

		let rels: string[] = [];
		try {
			rels = readdirSync(project.sessionDir, { recursive: true }) as string[];
		} catch {
			rels = [];
		}
		for (const rel of rels) {
			if (!rel.endsWith(".jsonl")) continue;
			const stem = rel.split(sep).join("/").slice(0, -".jsonl".length);
			// The archive prefix is a storage namespace, not discovery: an
			// archived session is not listed and has no address.
			if (isArchivedStem(stem)) continue;
			// Containment first: statSync follows symlinks, so a symlinked file
			// pointing outside the namespace would otherwise expose foreign
			// metadata (name, first message) in listSessions (ADR 11 boundary).
			const real = containedSessionFile(project.sessionDir, join(project.sessionDir, rel));
			if (real === null) continue;
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(real);
			} catch {
				continue;
			}
			byStem.set(stem, { stem, abs: real, sortTimeMs: st.mtimeMs });
		}

		for (const record of this.records.values()) {
			const activation = record.activation;
			if (!activation || activation.ref.projectId !== project.id) continue;
			// A closing record is mid-disposal: it is no longer active, but its
			// address stays reserved (see collectRecord). A durable file still
			// appears through the disk scan above; an unflushed one disappears.
			if (record.closing !== null) continue;
			const abs = activation.manager.sessionFile;
			let sortTimeMs = Date.parse(activation.manager.createdAt);
			if (existsSync(abs)) {
				try {
					sortTimeMs = statSync(abs).mtimeMs;
				} catch {
					// fall back to the header creation time
				}
			}
			byStem.set(activation.ref.stem, { stem: activation.ref.stem, abs, sortTimeMs, active: activation });
		}

		return [...byStem.values()];
	}

	listSessions(
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
	): { sessions: SessionInfo[]; hasMore: boolean; nextCursor?: SessionListCursor } {
		const project = this.projects.get(projectId);
		if (!project) throw new Error(`Unknown project: ${projectId}`);

		const all = this.scanProjectSessions(project);
		// Total order: sort time desc, then canonical stem desc (ADR 11).
		all.sort((a, b) => {
			if (a.sortTimeMs !== b.sortTimeMs) return b.sortTimeMs - a.sortTimeMs;
			if (a.stem === b.stem) return 0;
			return a.stem < b.stem ? 1 : -1;
		});
		const after = cursor
			? all.filter(
					(e) => e.sortTimeMs < cursor.sortTimeMs || (e.sortTimeMs === cursor.sortTimeMs && e.stem < cursor.stem),
				)
			: all;

		const limit = max !== undefined && max > 0 ? max : after.length;
		const sliced = after.slice(0, limit);
		const hasMore = after.length > sliced.length;
		const sessions = sliced.map((e) => this.toSessionInfo(project, e));
		const last = sliced[sliced.length - 1];
		return {
			sessions,
			hasMore,
			nextCursor: last ? { sortTimeMs: last.sortTimeMs, stem: last.stem } : undefined,
		};
	}

	/** Global active/streaming snapshot over the activation registry. */
	listActiveSessions(): SessionInfo[] {
		const out: SessionInfo[] = [];
		for (const record of this.records.values()) {
			const activation = record.activation;
			if (!activation || record.closing !== null) continue;
			const project = this.projects.get(activation.ref.projectId);
			if (!project) continue;
			const abs = activation.manager.sessionFile;
			let sortTimeMs = Date.parse(activation.manager.createdAt);
			if (existsSync(abs)) {
				try {
					sortTimeMs = statSync(abs).mtimeMs;
				} catch {
					// fall back to the header creation time
				}
			}
			out.push(this.toSessionInfo(project, { stem: activation.ref.stem, abs, sortTimeMs, active: activation }));
		}
		out.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
		return out;
	}

	private toSessionInfo(project: ProjectConfig, entry: ScanEntry): SessionInfo {
		const activation = entry.active;
		// A durable file is the metadata source even while active; only an
		// unflushed activation has no file to read, so its document is used.
		const durable = existsSync(entry.abs);
		const meta = durable ? this.readFileMeta(entry.abs) : null;
		const doc = activation?.manager.document;
		const live = doc ? documentSummary(doc) : undefined;
		// An unreadable file has no durable identity, and a live Activation's ref
		// always carries one. Never substitute the stem: it is an address, not a
		// cache key, and a fabricated id would bind cached history to a Session it
		// never described (ADR 09, ADR 18 cache scoping).
		const sessionId = meta?.sessionId ?? activation?.ref.sessionId;
		return {
			projectId: project.id,
			...(sessionId === undefined ? {} : { sessionId }),
			stem: entry.stem,
			active: activation !== undefined,
			isStreaming: activation ? activation.manager.document.status.isStreaming : false,
			name: meta?.name ?? (doc ? doc.status.name || undefined : undefined),
			timestamp: new Date(entry.sortTimeMs).toISOString(),
			firstMessageText: meta?.firstMessageText ?? live?.firstMessageText,
			// The live preview/activity win over the last flush for an active row;
			// an inactive row has only the file scan.
			lastMessageText: live?.lastMessageText ?? meta?.lastMessageText,
			lastActivityAt: live?.lastActivityAt ?? meta?.lastActivityAt,
			messageCount: meta?.messageCount ?? (doc ? doc.status.stats.messages || undefined : undefined),
		};
	}

	private readFileMeta(filePath: string): FileMeta | null {
		let mtimeMs: number;
		try {
			mtimeMs = statSync(filePath).mtimeMs;
		} catch {
			return null;
		}
		const cached = this.sessionMetaCache.get(filePath);
		if (cached && cached.mtimeMs === mtimeMs) return cached.meta;
		const meta = parseSessionFile(filePath);
		if (meta) this.sessionMetaCache.set(filePath, { mtimeMs, meta });
		return meta;
	}

	// ── Session lifecycle ─────────────────────────────────────────────────

	/**
	 * Resolve-or-activate `(projectId, stem)` and hand the live Activation to `use`
	 * in the same continuation that resolved it. An existing runtime cancels its
	 * idle timer; an in-flight creation is joined; a disposal in flight is awaited
	 * and the reservation retried, so a GC racing an open never disposes a
	 * re-attached Session.
	 *
	 * `use` runs synchronously on purpose: an open must install its access (and
	 * its observation) before control returns, or a close that resolved the same
	 * creation first would start disposing the runtime this open is about to
	 * attach to.
	 */
	private async withActivation<T>(
		project: ProjectConfig,
		stem: string,
		abs: string,
		use: (record: SessionRecord, activation: Activation) => T,
	): Promise<T> {
		const key = addressKey(project.id, stem);
		for (;;) {
			const archiving = this.archiving.get(key);
			if (archiving !== undefined) {
				// The address is being archived: constructing a Manager here would
				// register a runtime over the file the archive is moving, and the runtime
				// would then write a live stem back into existence. Wait for the move, then
				// resolve the address again — an archived stem is unaddressable, so the
				// retry reports the missing Session.
				await archiving.catch(() => {});
				continue;
			}
			let record = this.records.get(key);
			let created = false;
			if (!record) {
				record = this.createRecord(project.id, stem);
				this.records.set(key, record);
				created = true;
				// Reserve and start before awaiting anything: creation is an admitted
				// effect from the first moment, and this continuation is registered ahead
				// of any close that reserves the same creation.
				record.slot.start(() => this.buildActivation(project, stem, abs, record as SessionRecord));
			}
			if (record.closing !== null) {
				// The disposal releases the address when it settles; re-reading the map
				// picks up a stale reference, so loop and resolve it again.
				await record.closing;
				continue;
			}
			if (record.slot.state === "live" && record.activation !== null) {
				this.cancelGc(record.activation);
				return use(record, record.activation);
			}
			if (record.slot.state === "acquiring") {
				let activation: Activation;
				try {
					activation = await record.slot.ready;
				} catch (err) {
					// A failed creation leaves no runtime behind; the slot removed its
					// reservation when it settled. A retry starts clean instead of joining a
					// dead record.
					if (this.records.get(key) === record) this.records.delete(key);
					throw err;
				}
				// The open that created this runtime takes its access first. A joiner that
				// arrives after a close claimed the creation re-resolves instead of
				// attaching to a Manager that is about to be disposed.
				if (!created && record.closing !== null) {
					await record.closing;
					continue;
				}
				this.cancelGc(activation);
				return use(record, activation);
			}
			if (record.slot.state === "poisoned") {
				throw record.slot.error ?? new Error(`Disposal failed: ${stem}`);
			}
			// A terminal reservation that is not poisoned has already removed itself
			// when it settled. Drop the stale reference and re-resolve.
			if (this.records.get(key) === record) this.records.delete(key);
		}
	}

	/** Reserve the address and its runtime. The slot is installed in the Worker
	 * scope synchronously, before any Manager factory can run. */
	private createRecord(projectId: string, stem: string): SessionRecord {
		let record: SessionRecord;
		const slot = this.execution.reserve<Activation>(`session:${addressKey(projectId, stem)}`, {
			dispose: (activation) => this.disposeActivation(record, activation),
			onSettled: (outcome) => this.releaseReservation(record, outcome),
		});
		record = { address: { projectId, stem }, slot, activation: null, closing: null };
		return record;
	}

	/** Acquire one Session runtime: construct the Manager and register it. Runs
	 * inside the record's slot, so shutdown waits for it before releasing
	 * storage exclusion. */
	private async buildActivation(
		project: ProjectConfig,
		stem: string,
		abs: string,
		record: SessionRecord,
	): Promise<Activation> {
		if (!existsSync(abs)) throw new Error(`No such session: ${stem}`);
		const manager = await this.managerFactory({
			cwd: project.cwd,
			agentDir: this.agentDir,
			modelRuntime: this.modelRuntime,
			sessionPath: abs,
		});
		// Shutdown can overtake creation: a Worker that is no longer admitting work
		// has no admitted slot for this runtime, so it is disposed here and the open
		// fails rather than outliving the Worker.
		if (!this.execution.accepting) {
			await this.discardManager(manager, new Error("Worker is disposed"));
		}
		const sessionId = manager.liveSessionId;
		const owner = this.sessionOwnerById.get(sessionId);
		if (owner && (owner.projectId !== project.id || owner.stem !== stem)) {
			await this.discardManager(
				manager,
				new Error(`Session id is already addressed as ${owner.projectId}/${owner.stem}`),
			);
		}
		return this.adoptActivation(record, manager, { projectId: project.id, sessionId, stem });
	}

	/** Install a freshly constructed Manager as this address's runtime. A refused
	 * adoption — the durable Session-id claim belongs to another address — disposes
	 * the Manager instead of leaving a live runtime the Worker does not own. */
	private async adoptActivation(record: SessionRecord, manager: Manager, ref: SessionRef): Promise<Activation> {
		try {
			return this.registerActivation(record, manager, ref);
		} catch (err) {
			throw await this.discardManager(manager, err instanceof Error ? err : new Error(String(err)));
		}
	}

	/** Dispose a Manager whose acquisition was refused. A failed disposal is an
	 * uncertain runtime: poison the Worker instead of leaving the effect
	 * unowned. */
	private async discardManager(manager: Manager, reason: Error): Promise<never> {
		try {
			await manager.dispose();
		} catch (err) {
			this.poisonExecution(err);
			throw err;
		}
		throw reason;
	}

	private registerActivation(record: SessionRecord, manager: Manager, ref: SessionRef): Activation {
		const activation: Activation = {
			ref,
			manager,
			accesses: 0,
			gcTimer: null,
			lastStreaming: manager.document.status.isStreaming,
			observations: new Set(),
		};
		// The durable Session-id reservation is a claim: releasing it before this
		// runtime has drained would let another address open the same id. It is
		// taken first, so a refused claim leaves no half-installed record behind
		// (the caller disposes the Manager it produced).
		const claim = this.execution.hold({
			name: `session-id:${ref.sessionId}`,
			release: () => {
				const owner = this.sessionOwnerById.get(ref.sessionId);
				if (owner && owner.projectId === ref.projectId && owner.stem === ref.stem) {
					this.sessionOwnerById.delete(ref.sessionId);
				}
				this.sessionClaims.delete(ref.sessionId);
			},
		});
		record.activation = activation;
		this.sessionOwnerById.set(ref.sessionId, { projectId: ref.projectId, stem: ref.stem });
		this.sessionClaims.set(ref.sessionId, claim);

		manager.onSettled(() => {
			// The first settle after newSession flushes the file — rescan so the
			// session moves to mtime ordering and its metadata appears.
			this.publishSessionsChanged(ref.projectId);
			this.broadcastActiveSessions();
		});
		manager.onPatch(() => {
			const streaming = manager.document.status.isStreaming;
			if (streaming !== activation.lastStreaming) {
				activation.lastStreaming = streaming;
				this.broadcastActiveSessions();
			}
		});

		this.broadcastActiveSessions();
		return activation;
	}

	/**
	 * Idle collection. The eligibility check and the disposal share the
	 * record's `closing` reservation, so a concurrent open cannot dispose a
	 * runtime it has just re-accessed.
	 */
	private armGc(record: SessionRecord): void {
		const activation = record.activation;
		if (this.disposed || !activation) return;
		if (activation.gcTimer !== null || record.closing !== null) return;
		if (activation.accesses > 0) return;
		const durable = existsSync(activation.manager.sessionFile);
		const empty = Object.keys(activation.manager.document.entries).length === 0;
		const delay = durable || empty ? this.idleGcMs : this.unflushedIdleGcMs;
		activation.gcTimer = setTimeout(() => {
			activation.gcTimer = null;
			// Idle collection has no caller to report a failed disposal to. Keep the
			// address poisoned and the storage lock held instead of surfacing an
			// unhandled rejection from a timer.
			void this.maybeCollect(record).catch(() => {});
		}, delay);
	}

	private cancelGc(activation: Activation): void {
		if (activation.gcTimer !== null) {
			clearTimeout(activation.gcTimer);
			activation.gcTimer = null;
		}
	}

	private async maybeCollect(record: SessionRecord): Promise<void> {
		const activation = record.activation;
		if (!activation || record.closing !== null || activation.accesses > 0) return;
		const status = activation.manager.document.status;
		if (status.isStreaming || status.isCompacting) {
			this.armGc(record);
			return;
		}
		await this.collectRecord(record);
	}

	/** Dispose `record` under its `closing` reservation. Shared by idle GC (via
	 * maybeCollect, after eligibility checks) and the explicit closeSession
	 * verb (no eligibility checks — a close is a user-initiated kill, so
	 * streaming state and accesses do not defer it). */
	private async collectRecord(record: SessionRecord): Promise<void> {
		await this.startCollection(record);
	}

	/** Take the record's disposal reservation, or return the disposal already in
	 * flight. Synchronous on purpose: the reservation must exist before an
	 * awaiting caller can observe the record as live. */
	private startCollection(record: SessionRecord): Promise<void> {
		if (record.closing !== null) return record.closing;
		if (record.activation !== null) this.cancelGc(record.activation);
		const closing = this.releaseRecord(record);
		record.closing = closing;
		// A failed disposal stays as the record's reservation; an idle collection
		// has no caller to observe the rejection.
		void closing.catch(() => {});
		return closing;
	}

	/** Release the record's slot and wait for its cleanup. A creation in flight is
	 * released only after it settles, so the open that started it takes its access
	 * first and a joiner re-resolves (ADR 18). The slot's `onSettled` removes the
	 * address when cleanup succeeded, and keeps it when the slot poisoned. */
	private async releaseRecord(record: SessionRecord): Promise<void> {
		if (record.slot.state === "acquiring") {
			void record.slot.ready.then(
				() => record.slot.release(),
				() => {},
			);
		} else {
			record.slot.release();
		}
		const outcome = await record.slot.settled;
		if (outcome === "poisoned") {
			throw record.slot.error ?? new Error(`Disposal failed: ${record.address.stem}`);
		}
	}

	/** End a disposal reservation and free the address, unless the slot poisoned:
	 * a failed teardown keeps the address reserved so no later open can create a
	 * second Manager beside a runtime that may still be live. */
	private releaseReservation(record: SessionRecord, outcome: SlotOutcome): void {
		const key = addressKey(record.address.projectId, record.address.stem);
		if (outcome === "released" && this.records.get(key) === record) this.records.delete(key);
		this.broadcastActiveSessions();
	}

	/** Stop one runtime, end its observations, and release its Session-id claim.
	 * The claim is released only after the Manager has actually stopped; a failed
	 * disposal retains it and poisons the Worker through the slot. */
	private async disposeActivation(record: SessionRecord, activation: Activation): Promise<void> {
		this.cancelGc(activation);
		let failure: unknown = null;
		try {
			await this.serializeDisposal(() => activation.manager.dispose());
		} catch (err) {
			// A failed flush does not make the runtime observable again. Terminate its
			// observations and report the failure below.
			failure = err;
			this.poisonExecution(err);
		}
		// The runtime no longer exists: end every observation before releasing the
		// address. A late command may create a replacement Manager, but an old
		// Mirror must not silently continue against a Document nothing updates.
		// A throwing sink is that observation's transport failure: its own `end`
		// already released its handle and access, and the remaining observations
		// and the address release must still happen.
		for (const end of [...activation.observations]) {
			try {
				end("Session closed");
			} catch {
				// Continue: one failed delivery must not strand the others.
			}
		}
		activation.observations.clear();
		record.activation = null;
		activation.accesses = 0;
		if (failure === null) {
			// Releasing an id whose Manager did stop is safe; a refused release keeps
			// the claim and poisons the Worker through the scope.
			await this.sessionClaims.get(activation.ref.sessionId)?.release();
		} else {
			throw failure instanceof Error ? failure : new Error(String(failure));
		}
	}

	/** Run one Manager teardown after the previous one. Both outcomes advance the
	 * queue, so one failed disposal cannot block the rest. */
	private serializeDisposal(run: () => Promise<void>): Promise<void> {
		const next = this.disposalTail.then(run, run);
		this.disposalTail = next.then(
			() => {},
			() => {},
		);
		return next;
	}

	/** Take one access on a live activation. The access is the command surface
	 * and the observation factory: the Worker owns Document sync and lazy
	 * filtering, so a remote Daemon never needs the Manager (ADR 18). */
	private acquire(record: SessionRecord, activation: Activation): SessionAccess {
		activation.accesses++;
		this.cancelGc(activation);
		const manager = activation.manager;
		let released = false;
		return {
			ref: activation.ref,
			cwd: manager.cwd,
			observe: (cursor, sink) => observeManager(manager, activation.ref, cursor, sink),
			prompt: (text, images) => manager.prompt(text, images),
			abort: () => manager.abort(),
			discardSteer: () => manager.discardSteer(),
			setModel: (provider, modelId) => manager.setModel(provider, modelId),
			setThinkingLevel: (level) => manager.setThinkingLevel(level),
			renameSession: async (name) => {
				await manager.renameSession(name);
				// The Worker owns the page's metadata: a rename is the one command
				// whose effect is not carried by a Document patch or settle.
				this.publishSessionsChanged(activation.ref.projectId);
			},
			setLabel: (entryId, label) => manager.setLabel(entryId, label),
			navigate: (entryId) => manager.navigate(entryId),
			recoverTurn: () => manager.recoverTurn(),
			release: () => {
				if (released) return;
				released = true;
				activation.accesses = Math.max(0, activation.accesses - 1);
				if (activation.accesses === 0) this.armGc(record);
			},
		};
	}

	// ── Broadcasts (events only; the Daemon encodes frames) ───────────────

	publishSessionsChanged(projectId: string): void {
		try {
			this.emit({
				kind: "sessions_changed",
				projectId,
				page: this.listSessions(projectId, SESSION_PAGE_SIZE),
			});
		} catch {
			// A failed refresh is recoverable: clients still hold a previous page
			// and re-query on the next navigation.
		}
	}

	private broadcastActiveSessions(): void {
		this.emit({ kind: "active_sessions_changed", sessions: this.listActiveSessions() });
	}

	/** Announce that this Worker's global pinned list changed (ADR 15). The
	 * client re-reads the scoped catalogue; the event carries no list because a
	 * Daemon multiplexes Workers and a pin belongs to one of them. */
	private broadcastPinnedModels(): void {
		this.emit({ kind: "pinned_models_changed" });
	}

	// ── Session operations ────────────────────────────────────────────────

	/**
	 * Resolve-or-activate `(projectId, stem)` and take an access on it. The
	 * caller owns the returned access and must release it.
	 */
	async openSession(projectId: string, stem: string): Promise<SessionAccess> {
		const { project, normalized, abs } = this.sessionTarget(projectId, stem);
		return this.withActivation(project, normalized, abs, (record, activation) => this.acquire(record, activation));
	}

	/** Validate an address and resolve its Session file within the Project's
	 * namespace. Shared by the two open paths, which must both reach
	 * `withActivation` without an extra continuation in between. */
	private sessionTarget(projectId: string, stem: string): { project: ProjectConfig; normalized: string; abs: string } {
		if (this.disposed) {
			// A poisoned Worker names the cause: the failure is the reason no new
			// execution may start (ADR 18).
			const cause = this.execution.state === "poisoned" ? this.execution.poisonError : null;
			throw new Error(cause === null ? "Worker is disposed" : `Worker is disposed: ${cause.message}`);
		}
		const project = this.projects.get(projectId);
		if (!project) throw new Error(`Unknown project: ${projectId}`);
		const normalized = normalizeStem(stem);
		return { project, normalized, abs: resolveStemPath(project.sessionDir, normalized) };
	}

	/**
	 * Resolve-or-activate `(projectId, stem)` and start one Document observation.
	 * The Worker owns the whole acquisition: the access that retains the
	 * Activation, the Manager subscription, and the release that ends both — so
	 * every caller (in-process or over a link) gets the same lease and none of
	 * them re-implements cancellation.
	 *
	 * The lease exists before acquisition starts. Releasing it while the Session
	 * is still resolving suppresses the initial sync, frees whatever the
	 * completion produced, and rejects `ready`; a frame the sink has already
	 * received is the caller's to drop.
	 */
	observeSession(
		projectId: string,
		stem: string,
		cursor: PrefixCursor | null,
		sink: (frame: ObservationFrame) => void,
	): ObservationLease {
		const { project, normalized, abs } = this.sessionTarget(projectId, stem);
		/** Caller release. It wins even after a runtime terminal until readiness
		 * settles (ADR 18). */
		let cancelled = false;
		/** Set when the runtime ended the observation after initial sync. The
		 * acquisition still succeeded; the terminal frame follows the snapshot. */
		let ended = false;
		let endedRef: SessionRef | null = null;
		/** Set once acquisition has attached; null while it is still pending. */
		let live: LiveObservation | null = null;
		let resolveReady!: (ref: SessionRef) => void;
		let rejectReady!: (err: Error) => void;
		const ready = new Promise<SessionRef>((resolve, reject) => {
			resolveReady = resolve;
			rejectReady = reject;
		});
		// A release during acquisition rejects `ready`, and the caller may already
		// be gone: never leave it unhandled.
		void ready.catch(() => {});

		// The observation is installed in the resolving continuation (see
		// `withActivation`): a close that resolved the same creation must never
		// start disposing before this attach.
		this.withActivation(project, normalized, abs, (record, activation) => {
			const access = this.acquire(record, activation);
			const observation: LiveObservation = {
				ref: access.ref,
				access,
				handle: null,
				release: () => {
					if (live !== observation) return;
					live = null;
					activation.observations.delete(observation.end);
					const handle = observation.handle;
					if (handle === null) {
						// The subscription is still being installed (initial sync is delivered
						// from inside `observe`). The install path finishes cleanup when it
						// returns, so the access is never dropped under a live subscription.
						return;
					}
					observation.handle = null;
					try {
						handle.release();
					} finally {
						access.release();
					}
				},
				end: (reason) => {
					if (live !== observation) return;
					// Mark it stopped before publishing the terminal frame: a release
					// triggered by that frame must not run the cleanup twice.
					live = null;
					ended = true;
					endedRef = observation.ref;
					activation.observations.delete(observation.end);
					try {
						sink({ kind: "observation_ended", reason });
					} finally {
						const handle = observation.handle;
						if (handle !== null) {
							observation.handle = null;
							try {
								handle.release();
							} finally {
								access.release();
							}
						}
					}
				},
			};
			// Install before delivery: a release from inside initial sync (a link
			// closing on the sink) finds this observation and is completed by the
			// install path once the handle exists (ADR 18).
			live = observation;
			activation.observations.add(observation.end);
			if (cancelled) {
				live = null;
				activation.observations.delete(observation.end);
				access.release();
				throw new Error("Observation was released during acquisition");
			}
			let handle: ObservationHandle;
			try {
				handle = access.observe(cursor, (frame) => {
					if (!cancelled && !ended) sink(frame);
				});
			} catch (err) {
				live = null;
				activation.observations.delete(observation.end);
				access.release();
				throw err;
			}
			observation.handle = handle;
			if (live !== observation) {
				// Released or ended during synchronous initial delivery: the cleanup
				// that ran before the handle existed finishes now.
				observation.handle = null;
				try {
					handle.release();
				} finally {
					access.release();
				}
			}
		}).then(
			() => {
				// A caller release accepted while the result is pending wins over an
				// earlier runtime terminal (ADR 18). Cleanup already ran, but the
				// acquisition result is still cancellation.
				if (cancelled) {
					live = null;
					rejectReady(new Error("Observation was released during acquisition"));
					return;
				}
				// The runtime may have disposed the Manager after initial sync but
				// before this continuation. The acquisition still succeeded; the
				// terminal frame was already delivered and the caller must learn the
				// Session address rather than treating the open as a failed one.
				if (ended && endedRef !== null) {
					resolveReady(endedRef);
					return;
				}
				const observation = live;
				// Defensive: neither cancelled nor terminal, but no attach exists.
				if (observation === null) {
					rejectReady(new Error("Observation was released during acquisition"));
					return;
				}
				resolveReady(observation.ref);
			},
			(err: unknown) => rejectReady(err instanceof Error ? err : new Error(String(err))),
		);

		return {
			ready,
			pull: async (requests) => {
				// A pull belongs to a live observation: wait for readiness so the
				// lazily-filtered subscription exists, and fail once released.
				await ready;
				const observation = live;
				if (cancelled || ended || observation === null || observation.handle === null) {
					throw new Error("Observation is released");
				}
				return observation.handle.pull(requests);
			},
			release: () => {
				if (cancelled) return;
				cancelled = true;
				try {
					live?.release();
				} finally {
					live = null;
				}
			},
		};
	}

	/**
	 * Run one command under a live access. The hold covers the command's whole
	 * lifetime, including asynchronous preflight and admission, so a Session
	 * cannot idle-collect between lookup and execution. The Worker, not the
	 * Daemon, decides when the hold ends.
	 *
	 * The invocation is one admitted child of the Worker scope, reserved before
	 * acquisition: a command can await asynchronous preflight after admission, so
	 * shutdown must wait for that effect instead of releasing storage beside it
	 * (ADR 18).
	 */
	async withSession<T>(projectId: string, stem: string, run: (access: SessionAccess) => Promise<T>): Promise<T> {
		const slot = this.execution.reserve<T>(`command:${addressKey(projectId, stem)}`, { dispose: () => {} });
		slot.start(async () => {
			const access = await this.openSession(projectId, stem);
			try {
				return await run(access);
			} finally {
				access.release();
			}
		});
		try {
			return await slot.ready;
		} finally {
			// A drain that cancelled the invocation already released the slot; release
			// is idempotent, and a completed command must not stay tracked.
			slot.release();
		}
	}

	/**
	 * Create a fresh, initially unflushed Session and admit its first prompt.
	 * A refused admission or unknown model disposes the fresh activation —
	 * nothing empty survives to idle-collect later. The caller observes the new
	 * address; events that arrive before it does are covered by initial sync,
	 * because the Document is canonical.
	 */
	async createSession(
		projectId: string,
		text: string,
		options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
	): Promise<SessionRef> {
		const { images, model, thinkingLevel } = options ?? {};
		if (!this.execution.accepting) throw new Error("Worker is disposed");
		const project = this.projects.get(projectId);
		if (!project) throw new Error(`Unknown project: ${projectId}`);
		// The address is not knowable until the Manager allocates its session file,
		// so the Worker scope admits the construction itself. Shutdown then waits
		// for it instead of releasing storage exclusion beside a Manager it cannot
		// see (ADR 18).
		let record: SessionRecord | null = null;
		const slot = this.execution.reserve<Activation>("session creation", {
			dispose: async (activation) => {
				if (record !== null) await this.disposeActivation(record, activation);
			},
			onSettled: (outcome) => {
				if (record !== null) this.releaseReservation(record, outcome);
			},
		});
		slot.start(async () => {
			const manager = await this.managerFactory({
				cwd: project.cwd,
				agentDir: this.agentDir,
				modelRuntime: this.modelRuntime,
			});
			// A fresh Session created after shutdown would have no admitted slot to
			// collect it, so admission is refused instead.
			if (!this.execution.accepting) {
				await this.discardManager(manager, new Error("Worker is disposed"));
			}
			let stem: string;
			try {
				stem = stemFromSessionPath(project.sessionDir, manager.sessionFile);
			} catch (err) {
				throw await this.discardManager(manager, err instanceof Error ? err : new Error(String(err)));
			}
			const key = addressKey(projectId, stem);
			if (this.records.has(key)) {
				throw await this.discardManager(manager, new Error(`Session already active: ${stem}`));
			}
			record = {
				address: { projectId, stem },
				slot,
				activation: null,
				closing: null,
			};
			this.records.set(key, record);
			const activation = await this.adoptActivation(record, manager, {
				projectId,
				sessionId: manager.liveSessionId,
				stem,
			});
			// Pre-session choices from the Project home (ADR 12 slice): apply the
			// picked model and thinking level before the caller attaches, so the
			// client's initial sync carries the in-flight turn on the chosen model.
			try {
				if (model) {
					await manager.setModel(model.provider, model.modelId);
					// A model pick without an explicit level must resolve like a fresh
					// session on the picked model — the level the Project home
					// displayed. `setModel` would otherwise re-derive the level as
					// `perModel ?? settings default ?? current`, where `current` is the
					// placeholder default model's already-clamped level (the session
					// was created on it) — leaking that model's clamp (e.g. a default
					// model that runs `medium` as `high`) into the picked model.
					if (thinkingLevel === undefined) {
						const level = this.requestedThinkingLevel(projectId, model.provider, model.modelId);
						await manager.setThinkingLevel(level);
					}
				}
				if (thinkingLevel) await manager.setThinkingLevel(thinkingLevel);
			} catch (err) {
				// A refused configuration creates nothing: dispose what the reservation
				// produced before reporting the failure.
				try {
					await this.disposeActivation(record, activation);
				} catch (disposalError) {
					this.poisonExecution(disposalError);
				}
				throw err;
			}
			return activation;
		});
		const activation = await slot.ready;
		if (record === null) throw new Error("Worker is disposed");
		const created = record;
		// The first prompt is its own child: shutdown must be able to stop the
		// runtime while admission is still pending, and still wait for admission to
		// unwind before releasing exclusion (ADR 18).
		const admission = this.execution.reserve<void>("first prompt", { dispose: () => {} });
		admission.start(() => activation.manager.promptAdmitted(text, images));
		try {
			await admission.ready;
		} catch (err) {
			await this.collectRecord(created);
			throw err;
		} finally {
			admission.release();
		}
		// No caller holds the Activation yet; observing it cancels the idle timer
		// that this arms. The Session stays addressable meanwhile because its
		// record is registered, and a creation nobody follows cannot pin a runtime
		// forever.
		this.armGc(created);
		return activation.ref;
	}

	/** Explicit kill: dispose the live Activation regardless of accesses,
	 * streaming state, or idle policy. The Session file survives. */
	async closeSession(projectId: string, stem: string): Promise<void> {
		const project = this.projects.get(projectId);
		if (!project) throw new Error(`Unknown project: ${projectId}`);
		const normalized = normalizeStem(stem);
		const target = await this.closeTarget(projectId, normalized);
		// A disposal already in flight ends the Session just as this close would:
		// joining it is the truthful outcome, not "not active".
		if (target.kind === "dormant") throw new Error(`Session is not active: ${normalized}`);
		if (target.kind === "live") await this.collectRecord(target.record);
		// Refresh the Project's first page: the kill's flush (and an unflushed
		// session's disappearance) reorders history.
		this.publishSessionsChanged(projectId);
	}

	/** Close a Session, then move its file into the reserved archive prefix.
	 * The file survives; it is no longer discovered or addressable. */
	async archiveSession(projectId: string, stem: string): Promise<void> {
		const project = this.projects.get(projectId);
		if (!project) throw new Error(`Unknown project: ${projectId}`);
		// Rejects the archive prefix itself, so an archived stem can never be
		// re-addressed (see ARCHIVE_DIR).
		const normalized = normalizeStem(stem);
		const key = addressKey(projectId, normalized);
		// A concurrent archive of the same address joins the first: the file moves
		// once, and a failure reaches both callers.
		const inFlight = this.archiving.get(key);
		if (inFlight !== undefined) return inFlight;
		// The reservation is installed synchronously, before the operation's first
		// await, so an open that arrives from here on observes it. Ending the
		// address is the effect; the storage slot only protects the process
		// boundary (ADR 18).
		const archiving = this.runStorageOperation(() => this.archiveAddress(project, normalized));
		this.archiving.set(key, archiving);
		try {
			await archiving;
		} finally {
			if (this.archiving.get(key) === archiving) this.archiving.delete(key);
		}
	}

	private async archiveAddress(project: ProjectConfig, stem: string): Promise<void> {
		// Close first, unconditionally: disposal finalizes an in-flight turn, which
		// can create or advance the file, so the move must follow it. A creation
		// still in flight is waited for, because the move must not race the Manager
		// about to create the file; a disposal in flight is waited out for the same
		// reason. A dormant Session has no record and only the move remains.
		const target = await this.closeTarget(project.id, stem);
		if (target.kind === "live") await this.collectRecord(target.record);
		archiveStemFile(project.sessionDir, stem);
		// The row leaves the history pages. A live session's row already left
		// the active snapshot via collectRecord's broadcast.
		this.publishSessionsChanged(project.id);
	}

	/** Resolve what a close-issued operation must act on. A creation in flight is
	 * joined so the close disposes what actually exists; a disposal in flight is
	 * awaited and reported as `joined`, because the Session does end up closed
	 * and its file is settled. `dormant` means there is no Activation and no
	 * disposal to wait for — the truthful "not active" case. */
	private async closeTarget(projectId: string, normalizedStem: string): Promise<CloseTarget> {
		const key = addressKey(projectId, normalizedStem);
		for (;;) {
			const record = this.records.get(key);
			if (!record) return { kind: "dormant" };
			if (record.closing !== null) {
				await record.closing;
				return { kind: "joined" };
			}
			if (record.slot.state === "acquiring") {
				// A close issued while the Session is being created owns what that
				// creation produces. The reservation is taken now — before the creation
				// settles — so an open joining the same creation re-resolves instead of
				// attaching to a runtime this close is about to dispose. A refused
				// creation leaves nothing to close and reports as dormant.
				const reserved = this.startCollection(record);
				const created = await record.slot.ready.then(
					() => true,
					() => false,
				);
				await reserved;
				return created ? { kind: "joined" } : { kind: "dormant" };
			}
			if (record.activation === null) return { kind: "dormant" };
			return { kind: "live", record };
		}
	}

	// ── Catalogue, settings, and repository queries ───────────────────────

	/** Everything a Daemon needs to report this Worker's capabilities. */
	async info(): Promise<WorkerInfo> {
		const runtime = this.modelRuntime;
		let models: ModelInfo[] = [];
		if (runtime) {
			models = runtime.getAvailableSnapshot().map((m) => ({
				provider: m.provider,
				providerName: runtime.getProvider(m.provider)?.name,
				id: m.id,
				name: m.name ?? m.id,
				reasoning: m.reasoning ?? false,
				supportedThinkingLevels: getSupportedThinkingLevels(m),
				contextWindow: m.contextWindow,
			}));
		}
		// The pinned list is worker-global (ADR 15): pi's global `enabledModels`,
		// never a project override.
		const pinnedModels = await this.resolvePinnedModels();
		// Bridge settings own the picker's "normal" tier (ADR 15). Resolve the
		// patterns host-side so the client needs no glob engine; an absent or
		// empty scope means "everything normal".
		const visiblePatterns = readBridgeSettings(this.agentDir).visibleModels ?? [];
		const visibleModels = visiblePatterns.length > 0 ? resolveVisibleModelKeys(visiblePatterns, models) : [];

		const projects: ProjectInfo[] = [];
		for (const project of this.projects.values()) {
			const defaults = await this.projectDefaults(project.id);
			projects.push({
				id: project.id,
				cwd: project.cwd,
				defaultModel: defaults.model,
				defaultThinkingLevel: defaults.thinkingLevel,
			});
		}
		return { projects, models, pinnedModels, visibleModels, thinkingLevels: THINKING_LEVELS };
	}

	/** Resolve pi's global `enabledModels` scope into the pinned list (ADR 15).
	 * Project-level overrides are intentionally ignored: pinned models is one
	 * worker-global concept, not a per-Project setting. */
	private async resolvePinnedModels(): Promise<PinnedModelInfo[]> {
		const patterns = this.globalSettings?.getGlobalSettings().enabledModels;
		if (!patterns || patterns.length === 0) return [];
		const { scopedModels: resolved } = await resolveModelScopeWithDiagnostics(patterns, this.modelRuntime);
		return resolved.map((sm) => ({
			provider: sm.model.provider,
			id: sm.model.id,
			name: sm.model.name ?? sm.model.id,
			thinkingLevel: sm.thinkingLevel,
		}));
	}

	/** Pin or unpin one model in the worker-global list, then report the new
	 * list. */
	async setModelPinned(provider: string, modelId: string, pinned: boolean): Promise<void> {
		const settings = this.globalSettings;
		if (!settings) throw new Error("No global settings available");
		// Resolve the raw scope to concrete ids (pi's TUI normalizes globs the
		// same way on save), then add or remove this one model.
		const patterns = settings.getGlobalSettings().enabledModels ?? [];
		const { scopedModels: resolved } = await resolveModelScopeWithDiagnostics(patterns, this.modelRuntime);
		const key = `${provider}/${modelId}`;
		const ids = resolved.map((sm) => `${sm.model.provider}/${sm.model.id}`);
		const next = pinned
			? ids.some((id) => id.toLowerCase() === key.toLowerCase())
				? ids
				: [...ids, key]
			: ids.filter((id) => id.toLowerCase() !== key.toLowerCase());
		settings.setEnabledModels(next.length > 0 ? next : undefined);
		await settings.flush();
		this.broadcastPinnedModels();
	}

	/** The model and thinking level a fresh session in `projectId` resolves
	 * to — the same `findInitialModel` call a fresh Manager's session performs
	 * (scopedModels empty, not continuing, the Project's settings). The level
	 * is the pre-clamp resolution (per-model override for the default model,
	 * else the settings default, else `DEFAULT_THINKING_LEVEL`); the client
	 * clamps it to the displayed model's supported levels, which is what the
	 * session runs at (`createAgentSession` clamps the same way at creation).
	 * A `newSession` model pick resolves its own level through
	 * `requestedThinkingLevel`, so a display for a picked model matches the run
	 * except when the pick has a per-model override of its own — the one known
	 * gap, documented on `ProjectInfo.defaultThinkingLevel`. */
	private async projectDefaults(projectId: string): Promise<{ model: ModelRef | null; thinkingLevel: string | null }> {
		const settings = this.projectSettings.get(projectId);
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: false,
			...(settings
				? {
						defaultProvider: settings.getDefaultProvider(),
						defaultModelId: settings.getDefaultModel(),
						defaultThinkingLevel: settings.getDefaultThinkingLevel(),
						modelThinkingLevels: settings.getAllModelThinkingLevels(),
					}
				: {}),
			modelRuntime: this.modelRuntime,
		});
		return {
			model: result.model ? { provider: result.model.provider, modelId: result.model.id } : null,
			thinkingLevel: result.model ? result.thinkingLevel : null,
		};
	}

	/** The thinking level a fresh session on `provider/modelId` resolves to
	 * before clamping to the model's supported levels: the per-model override,
	 * else the Project's settings default, else `DEFAULT_THINKING_LEVEL` — the
	 * chain `createAgentSession` applies for a session created on that model.
	 * `newSession` uses it for a model pick without an explicit level, so the
	 * level the Project home displayed is the level the session runs at
	 * (`manager.setThinkingLevel` clamps to the picked model). */
	private requestedThinkingLevel(projectId: string, provider: string, modelId: string): string {
		const settings = this.projectSettings.get(projectId);
		return (
			settings?.getModelThinkingLevel(provider, modelId) ??
			settings?.getDefaultThinkingLevel() ??
			DEFAULT_THINKING_LEVEL
		);
	}

	/** Path completion resolved against a Project's cwd (ADR 12), so the
	 * Project home completes before anything is attached. */
	listFiles(prefix: string, projectId: string): Array<{ path: string; isDirectory: boolean }> {
		const project = this.projects.get(projectId);
		if (!project) throw new Error(`Unknown project: ${projectId}`);
		return listFiles(prefix, project.cwd);
	}

	/** One absolute path at one repository state (ADR 14). */
	readFile(path: string, state?: string): Promise<SnapshotFile> {
		return readFileAtSnapshot(path, state ?? "worktree");
	}

	/** One absolute directory's immediate children at one repository state. */
	listDirectory(path: string, state?: string): Promise<DirectoryListing> {
		return listDirectory(path, state ?? "worktree");
	}

	gitShow(commit: string, cwd?: string): Promise<{ output: string; truncated: boolean }> {
		return runGitShow(commit, cwd ?? process.cwd());
	}

	gitBase(directory: string, commit: string): Promise<{ baseline: string }> {
		return resolveGitBase(directory, commit);
	}

	gitDiff(
		directory: string,
		oldState: string,
		newState: string,
	): Promise<{ files: GitDiffFileStat[]; filesOmitted?: number; untrackedOmitted: number }> {
		return runGitDiff(oldState, newState, directory);
	}
}

// ── Observation over a Manager ──────────────────────────────────────────

/**
 * Attach one observation to a Manager: initial sync is emitted synchronously,
 * and later patches are filtered against this observation's lazy demand, so a
 * Daemon forwards frames it never inspects (ADR 18). Exported as the seam that
 * keeps Connection-level tests on the Worker's exact filtering behavior.
 *
 * Initial sync is delivered before this returns, which is what lets the owning
 * lease resolve `ready` only after the snapshot went out.
 */
export function observeManager(
	manager: Manager,
	ref: SessionRef,
	cursor: PrefixCursor | null,
	sink: (frame: ObservationFrame) => void,
): ObservationHandle {
	const subscriptions = new Set<string>();
	const handle = {
		onPatch: (patch: { ops: PatchOp[] }) => {
			const filtered = filterPatchForSocket(patch.ops, subscriptions);
			if (filtered.length > 0) sink({ kind: "patch", ops: filtered });
		},
		onInitialSync: (frame: ObservationFrame) => {
			subscriptions.clear();
			sink(frame);
		},
	};
	try {
		manager.addConnection(handle, ref, cursor);
	} catch (err) {
		// Initial sync is delivered from inside `addConnection`. A throwing sink
		// must not leave the Manager subscription installed with no handle to
		// release it.
		try {
			manager.removeConnection(handle);
		} catch {
			// The failed attach owns no usable subscription.
		}
		throw err;
	}
	let released = false;
	return {
		pull: async (requests) => {
			const values: PullResponseItem[] = [];
			for (const req of requests) {
				const entry = manager.document.entries[req.entryId];
				if (!entry) continue;
				const value = resolveFieldPath(entry as unknown as Record<string, unknown>, req.fieldPath);
				if (value === undefined) continue;
				values.push({ entryId: req.entryId, fieldPath: req.fieldPath, value: value as JsonValue });
				// Provisional demand is live: the subscription set dies with the
				// handle, so releasing the observation releases its demand too.
				if (req.entryId.startsWith("pending:")) subscriptions.add(req.fieldPath);
			}
			return values;
		},
		release: () => {
			if (released) return;
			released = true;
			try {
				manager.removeConnection(handle);
			} catch {
				// A failing Manager must not turn observation cleanup into a leak.
			}
		},
	};
}

// ── Session address key ──────────────────────────────────────────────────

function addressKey(projectId: string, stem: string): string {
	return `${projectId}\0${stem}`;
}

/**
 * Plan the Projects this Worker will serve. Naming is the Daemon's; storage
 * exclusion is the Worker's own lock, taken after the claim commits.
 */
function planForRegistration(entries: string[]): PlannedProject[] {
	return planProjects(entries);
}

// ── Lightweight session file parser (avoids SessionManager.list re-read) ─

interface FileSessionEntry {
	type?: string;
	id?: string;
	name?: string;
	message?: { role?: string; content?: unknown; timestamp?: number };
	timestamp?: string;
	[key: string]: unknown;
}

/** Cap for the header-only scan. A pi session header is a single short line. */
const HEADER_SCAN_BYTES = 64 * 1024;

/** Read just the session id from a file's first line, or null. */
function readSessionHeaderId(filePath: string): string | null {
	let fd: number | undefined;
	try {
		const st = statSync(filePath);
		const len = Math.min(st.size, HEADER_SCAN_BYTES);
		const buf = Buffer.alloc(len);
		fd = openSync(filePath, "r");
		readSync(fd, buf, 0, len, 0);
		const firstLine = buf.toString("utf8").split("\n", 1)[0]?.trim();
		if (!firstLine) return null;
		const entry = JSON.parse(firstLine) as FileSessionEntry;
		if (entry.type !== "session") return null;
		return typeof entry.id === "string" ? entry.id : null;
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function parseSessionFile(filePath: string): FileMeta | null {
	try {
		const content = readFileSync(filePath, "utf8");
		const lines = content.split("\n");

		let sessionId: string | null = null;
		let name: string | undefined;
		let firstMessageText: string | undefined;
		let lastMessageText: string | undefined;
		let lastActivityAt: string | undefined;
		let messageCount = 0;
		let foundHeader = false;

		for (const raw of lines) {
			const line = raw.trim();
			if (!line) continue;
			try {
				const entry = JSON.parse(line) as FileSessionEntry;

				if (!foundHeader) {
					if (entry.type !== "session") return null;
					// Durable session id from the header (ADR 09) — the client cache
					// key. Never the file path: paths change across session dirs.
					sessionId = typeof entry.id === "string" ? entry.id : null;
					foundHeader = true;
					continue;
				}

				if (entry.type === "session_info") {
					if (entry.name !== undefined) {
						name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
					}
				}

				if (typeof entry.timestamp === "string" && entry.timestamp) {
					if (!lastActivityAt || entry.timestamp > lastActivityAt) lastActivityAt = entry.timestamp;
				}

				if (entry.type !== "message") continue;
				messageCount++;

				const msg = entry.message;
				if (msg?.role === "user" && !firstMessageText) {
					firstMessageText = extractSimpleText(msg.content);
				}
				// Most recent user/assistant text; thinking and tool-result blocks are
				// ignored so the preview matches the live-document extractor.
				if (msg?.role === "user" || msg?.role === "assistant") {
					const text = firstTextBlock(msg.content);
					if (text) lastMessageText = text;
				}
			} catch {
				// skip malformed lines
			}
		}

		if (!foundHeader) return null;

		return {
			...(sessionId === null ? {} : { sessionId }),
			name,
			firstMessageText: firstMessageText || undefined,
			lastMessageText: lastMessageText ? clampPreview(lastMessageText) : undefined,
			lastActivityAt,
			messageCount: messageCount || undefined,
		};
	} catch {
		return null;
	}
}

function extractSimpleText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const item of content) {
			const block = item as { type?: string; text?: string; thinking?: string };
			if (block.type === "text") {
				if (block.text) parts.push(block.text);
			} else if (block.type === "thinking") {
				if (block.thinking) parts.push(block.thinking);
			}
		}
		return parts.join(" ");
	}
	return "";
}

/** First `text` block of a durable message content. Thinking blocks are
 * ignored so the preview matches the live-document extractor. */
function firstTextBlock(content: unknown): string | undefined {
	if (typeof content === "string") return content || undefined;
	if (Array.isArray(content)) {
		for (const item of content) {
			const block = item as { type?: string; text?: string };
			if (block.type === "text" && block.text) return block.text;
		}
	}
	return undefined;
}

// ── Document-derived metadata (unflushed active sessions) ────────────────

const PREVIEW_MAX = 120;

/** Launcher-facing summary derived from a live Document (an unflushed or
 * active Session): the first user text, the most recent user/assistant message
 * text, and the latest entry timestamp. Text is clamped to one line. */
function documentSummary(doc: Document): {
	firstMessageText?: string;
	lastMessageText?: string;
	lastActivityAt?: string;
} {
	let first: string | undefined;
	let firstTs = "";
	let last: string | undefined;
	let lastTs: string | undefined;
	let lastActivityAt: string | undefined;
	for (const entry of Object.values(doc.entries)) {
		const ts = entry.timestamp ?? "";
		if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts;
		if (entry.kind !== "message") continue;
		const text = extractFirstText(entry.content);
		if (!text) continue;
		if (entry.role === "user" && (first === undefined || firstTs === "" || ts < firstTs)) {
			first = text;
			firstTs = ts;
		}
		if (lastTs === undefined || ts >= lastTs) {
			last = text;
			lastTs = ts;
		}
	}
	return {
		firstMessageText: first ? clampPreview(first) : undefined,
		lastMessageText: last ? clampPreview(last) : undefined,
		lastActivityAt,
	};
}

function extractFirstText(content: Content[]): string | undefined {
	for (const block of content) {
		if (block.type === "text" && block.text) return block.text;
	}
	return undefined;
}

function clampPreview(text: string): string {
	const single = text.replace(/\s+/g, " ").trim();
	if (single.length <= PREVIEW_MAX) return single;
	return `${single.slice(0, PREVIEW_MAX - 1)}…`;
}
