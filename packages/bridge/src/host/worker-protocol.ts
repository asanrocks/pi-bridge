// ============================================================================
// Worker protocol — registration and operation delivery between a Daemon and a
// Worker (ADR 18).
//
// Both ends use one framing rule: a frame with an `id` and a `verb` is a
// request, a frame with an `id` and `ok` is its reply, and a frame with no `id`
// is a push. That is the same dual-channel shape the browser protocol uses, so
// there is one mental model and no second envelope vocabulary.
//
// The Daemon never inspects a Document. A Worker filters lazy demand itself
// (demand belongs to one observation) and pushes already-framed updates, which
// the Daemon forwards after stamping the observation it assigned.
//
// Acquisition is one Worker operation. An `observeSession` request names its
// target and an observation id; the Worker retains the Activation, emits initial
// sync, and keeps the record until `releaseObservation`. Commands name their
// target and are executed under a Worker-owned hold, so there is no
// remotely-granted access to identify, await, time out, or separately free.
// ============================================================================

import type {
	DirectoryListing,
	GitDiffFileStat,
	ImageContent,
	ModelRef,
	ObservationFrame,
	OperationTarget,
	PrefixCursor,
	PullRequestItem,
	PullResponseItem,
	SessionInfo,
	SessionListCursor,
	SessionRef,
	SnapshotFile,
} from "../core/index.ts";
import { LifecycleScope, type Slot } from "./lifecycle.ts";
import type { Link } from "./transport.ts";
import { Worker, type WorkerOptions } from "./worker.ts";
import type {
	ObservationLease,
	ObservationRequest,
	SessionAccess,
	WorkerEvent,
	WorkerInfo,
	WorkerLink,
} from "./worker-link.ts";

/** Wire version of the daemon↔worker protocol. A `ping` reply carrying a
 * different value means the listener is a different bridge, which is an
 * actionable error rather than something to guess about. */
export const WORKER_PROTOCOL_VERSION = 1;

/** The Daemon's Worker registration endpoint, outside the asset surface. */
export const WORKER_ENDPOINT = "/__worker";

/** One extra round trip is enough for most operations; a slow link that
 * exceeds this has already failed its bounded-queue contract. Commands whose
 * duration is the turn itself opt out (see `LinkRequestOptions`). */
const REQUEST_TIMEOUT_MS = 30_000;

/** Per-request deadline. `null` disables it: `prompt` and `recoverTurn` run for
 * as long as the turn does, so a fixed deadline would report a healthy turn as
 * failed while it is still executing. A closed link still rejects them. */
export interface LinkRequestOptions {
	timeoutMs?: number | null;
}

/** How often each end sends a link-local heartbeat. A registration is a claim on
 * Project names, so a peer that stopped reading must lose its link instead of
 * keeping names, observation accesses, and Sessions pinned: silence is detected
 * by a heartbeat rather than by the absence of work, because an idle Session is
 * healthy and produces no traffic. */
const HEARTBEAT_INTERVAL_MS = 15_000;
/** How long a peer may send nothing before the link is treated as dead. Must be
 * a multiple of the interval; a half-open socket is otherwise reclaimed only by
 * TCP, which can take hours. */
const HEARTBEAT_DEADLINE_MS = 45_000;

/** Link-liveness tuning. Tests shorten the intervals; `heartbeatMs: null`
 * disables the heartbeat entirely. */
export interface LinkPeerOptions {
	heartbeatMs?: number | null;
	deadlineMs?: number;
}

/** The link-local frame that proves the peer is still reading. It carries no
 * `id`, so it is neither a request nor a reply, and `LinkPeer` consumes it
 * before push delivery: it is not a verb and needs no handler. */
const HEARTBEAT_KIND = "heartbeat";

type Frame = Record<string, unknown>;
type RequestHandler = (body: Frame) => Promise<Frame>;

interface PendingRequest {
	resolve: (frame: Frame) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout> | null;
}

/**
 * One side of a link: request/reply correlation plus request handling and push
 * delivery. A malformed frame is dropped rather than failing the link, and a
 * closed link rejects every outstanding request instead of hanging.
 */
export class LinkPeer {
	private link: Link;
	private pending = new Map<string, PendingRequest>();
	private handler: RequestHandler | null = null;
	private pushListeners = new Set<(frame: Frame) => void>();
	private closeListeners = new Set<(reason?: Error) => void>();
	private nextId = 0;
	private closed = false;
	private heartbeat: ReturnType<typeof setInterval> | null = null;
	private lastInboundAt = Date.now();
	private readonly deadlineMs: number;

	constructor(link: Link, options: LinkPeerOptions = {}) {
		this.link = link;
		this.deadlineMs = options.deadlineMs ?? HEARTBEAT_DEADLINE_MS;
		const heartbeatMs = options.heartbeatMs === undefined ? HEARTBEAT_INTERVAL_MS : options.heartbeatMs;
		link.onMessage((frame) => this.inbound(frame));
		link.onClose((reason) => this.dispose(reason ?? new Error("Worker link closed")));
		if (heartbeatMs !== null && heartbeatMs > 0) {
			const timer = setInterval(() => this.beat(), heartbeatMs) as ReturnType<typeof setInterval> & {
				unref?: () => void;
			};
			// A heartbeat is background liveness, not work: it must not keep a process
			// (or a test run) alive on its own.
			timer.unref?.();
			this.heartbeat = timer;
		}
	}

	/** Answer requests from the other side. One handler owns every verb. */
	onRequest(handler: RequestHandler): void {
		this.handler = handler;
	}

	/** Receive pushes (frames with no `id`). */
	onPush(listener: (frame: Frame) => void): void {
		this.pushListeners.add(listener);
	}

	/** One heartbeat tick: a silent peer loses the link, a live one gets proof
	 * that its own silence would be noticed. */
	private beat(): void {
		if (this.closed) return;
		if (Date.now() - this.lastInboundAt >= this.deadlineMs) {
			this.dispose(new Error("Worker link closed: peer stopped answering"));
			return;
		}
		this.link.send({ kind: HEARTBEAT_KIND });
	}

	/** Every inbound frame proves the peer is alive, including one this end only
	 * consumes. */
	private inbound(frame: Frame): void {
		this.lastInboundAt = Date.now();
		if (frame.id === undefined && frame.kind === HEARTBEAT_KIND) return;
		this.onFrame(frame);
	}

	onClose(listener: (reason?: Error) => void): void {
		this.closeListeners.add(listener);
	}

	send(frame: Frame): void {
		if (this.closed) return;
		this.link.send(frame);
	}

	async request(body: Frame, options: LinkRequestOptions = {}): Promise<Frame> {
		if (this.closed) throw new Error("Worker link closed");
		const id = String(++this.nextId);
		const timeoutMs = options.timeoutMs === undefined ? REQUEST_TIMEOUT_MS : options.timeoutMs;
		return new Promise<Frame>((resolve, reject) => {
			// No timer for a turn-length command: the link close (or the reply)
			// is the only outcome, so a slow model is never mistaken for a fault.
			const timer =
				timeoutMs === null
					? null
					: setTimeout(() => {
							this.pending.delete(id);
							reject(new Error(`Worker link request timed out: ${String(body.verb)}`));
						}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.send({ id, ...body });
		});
	}

	dispose(reason?: Error): void {
		if (this.closed) return;
		this.closed = true;
		if (this.heartbeat !== null) {
			clearInterval(this.heartbeat);
			this.heartbeat = null;
		}
		for (const [, pending] of this.pending) {
			if (pending.timer !== null) clearTimeout(pending.timer);
			pending.reject(reason ?? new Error("Worker link closed"));
		}
		this.pending.clear();
		for (const listener of this.closeListeners) listener(reason);
		this.closeListeners.clear();
		this.link.close();
	}

	private onFrame(frame: Frame): void {
		const id = frame.id;
		if (typeof id === "string") {
			// A reply carries `ok`; anything else with an id is a request.
			if (typeof frame.ok === "boolean") {
				const pending = this.pending.get(id);
				if (!pending) return;
				this.pending.delete(id);
				if (pending.timer !== null) clearTimeout(pending.timer);
				pending.resolve(frame);
				return;
			}
			void this.answer(id, frame);
			return;
		}
		for (const listener of this.pushListeners) listener(frame);
	}

	private async answer(id: string, frame: Frame): Promise<void> {
		if (!this.handler) {
			this.send({ id, ok: false, error: `No handler for verb: ${String(frame.verb)}` });
			return;
		}
		try {
			const result = await this.handler(frame);
			this.send({ id, ok: true, ...result });
		} catch (err) {
			this.send({ id, ok: false, error: (err as Error).message });
		}
	}
}

// ============================================================================
// Daemon side — a WorkerLink backed by a link
// ============================================================================

/**
 * A Worker reached over a link. Every operation is addressed by Project or by
 * an observation the Worker owns; nothing here holds a Manager or a Document.
 */
export class RemoteWorkerLink implements WorkerLink {
	private peer: LinkPeer;
	/** One observation's routing sink. The slot owns the lifetime; this map is the
	 * delivery index, installed before the request leaves and removed by the
	 * slot's stop so a release that races acquisition still reaches the Worker. */
	private observationSinks = new Map<string, (frame: ObservationFrame) => void>();
	/** Owns the remote wrappers for this link. A link close drains it, and a
	 * failed wrapper cannot outlive its registration. */
	private observations = new LifecycleScope("Worker link");
	private observers = new Set<(event: WorkerEvent) => void>();
	/** Link-local observation ids. A browser names its own observations, and two
	 * sockets both start at `obs-1`: forwarding that id unchanged would make two
	 * tabs share one Worker observation (their frames would cross and a release
	 * from either would end the other). The link is the sharing boundary, so it
	 * allocates the id the Worker sees and keeps the browser's id local. */
	private nextObservation = 0;

	constructor(peer: LinkPeer) {
		this.peer = peer;
		peer.onPush((frame) => this.onPush(frame));
		// Link loss is the end of every wrapper this link owns: drain on the close
		// itself instead of waiting for a caller that may never come back (ADR 18).
		// A later `dispose()` joins the same drain, so the report is shared.
		peer.onClose(() => {
			void this.observations.drain("Worker link closed");
		});
	}

	private onPush(frame: Frame): void {
		if (frame.kind === "frame" && typeof frame.observation === "string") {
			const sink = this.observationSinks.get(frame.observation);
			if (sink) sink(frame.frame as ObservationFrame);
			return;
		}
		if (frame.kind === "event") {
			for (const listener of this.observers) listener(frame.event as WorkerEvent);
		}
	}

	observeSession(request: ObservationRequest, sink: (frame: ObservationFrame) => void): ObservationLease {
		const observation = `wo-${++this.nextObservation}`;
		this.observationSinks.set(observation, sink);
		// Reserve before the request leaves: the Worker installs its record when it
		// receives the request, so the wrapper and its release must exist already
		// (ADR 18).
		const slot = this.observations.reserve<SessionRef>(`observation:${observation}`, {
			stop: () => {
				// Stop immediately, including while readiness is pending: waiting for the
				// reply would leave Worker-side demand until the acquisition settles.
				this.observationSinks.delete(observation);
				void this.peer.request({ verb: "releaseObservation", observation }).catch(() => {
					// A closed link already released everything on the Worker side.
				});
			},
			dispose: () => {},
			onSettled: () => {
				this.observationSinks.delete(observation);
			},
		});
		// The Worker emits initial sync while handling `observeSession` and answers
		// only afterwards, so this reply is the readiness boundary: by the time it
		// resolves, the frame has already reached the sink. That keeps initial sync
		// ahead of the client's open reply (ADR 18).
		slot.start(async () => {
			const reply = await this.peer.request({
				verb: "observeSession",
				target: request.target,
				observation,
				cursor: request.cursor,
			});
			if (reply.ok !== true) throw new Error(String(reply.error ?? "Observation failed"));
			return reply.session as SessionRef;
		});

		return {
			ready: slot.ready,
			pull: async (requests: PullRequestItem[]): Promise<PullResponseItem[]> => {
				await slot.ready;
				if (slot.state !== "live") throw new Error("Observation is released");
				const reply = await this.peer.request({ verb: "pull", observation, requests });
				if (reply.ok !== true) throw new Error(String(reply.error ?? "Pull failed"));
				return (reply.values ?? []) as PullResponseItem[];
			},
			release: () => slot.release(),
		};
	}

	async createSession(
		projectId: string,
		text: string,
		options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
	): Promise<SessionRef> {
		const reply = await this.command({ verb: "createSession", projectId, text, ...(options ?? {}) });
		return reply.session as SessionRef;
	}

	async closeSession(projectId: string, stem: string): Promise<void> {
		await this.command({ verb: "closeSession", projectId, stem });
	}

	async archiveSession(projectId: string, stem: string): Promise<void> {
		await this.command({ verb: "archiveSession", projectId, stem });
	}

	prompt(target: OperationTarget, text: string, images?: ImageContent[]): Promise<void> {
		// The reply is the end of the turn, not an acknowledgement: no deadline.
		return this.command(
			images && images.length > 0 ? { verb: "prompt", target, text, images } : { verb: "prompt", target, text },
			{ timeoutMs: null },
		).then(() => {});
	}

	abort(target: OperationTarget): Promise<void> {
		return this.command({ verb: "abort", target }).then(() => {});
	}

	discardSteer(target: OperationTarget): Promise<void> {
		return this.command({ verb: "discardSteer", target }).then(() => {});
	}

	setModel(target: OperationTarget, provider: string, modelId: string): Promise<void> {
		return this.command({ verb: "setModel", target, provider, model: modelId }).then(() => {});
	}

	setThinkingLevel(target: OperationTarget, level: string): Promise<void> {
		return this.command({ verb: "setThinkingLevel", target, level }).then(() => {});
	}

	renameSession(target: OperationTarget, name: string): Promise<void> {
		return this.command({ verb: "renameSession", target, name }).then(() => {});
	}

	setLabel(target: OperationTarget, entryId: string, label: string): Promise<void> {
		return this.command({ verb: "setLabel", target, entryId, label }).then(() => {});
	}

	navigate(target: OperationTarget, entryId: string | null): Promise<void> {
		return this.command({ verb: "navigate", target, entryId }).then(() => {});
	}

	async recoverTurn(target: OperationTarget): Promise<"retry" | "continue"> {
		// A recovery continuation runs a whole turn silently: same rule as prompt.
		const reply = await this.command({ verb: "recoverTurn", target }, { timeoutMs: null });
		return reply.action === "continue" ? "continue" : "retry";
	}

	async gitShow(target: OperationTarget, commit: string): Promise<{ output: string; truncated: boolean }> {
		const reply = await this.command({ verb: "gitShow", target, commit });
		return { output: String(reply.output ?? ""), truncated: reply.truncated === true };
	}

	async listSessions(
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
	): Promise<{ sessions: SessionInfo[]; hasMore: boolean; nextCursor?: SessionListCursor }> {
		const reply = await this.peer.request({ verb: "listSessions", projectId, max, cursor });
		if (reply.ok !== true) throw new Error(String(reply.error ?? "Listing failed"));
		const result: { sessions: SessionInfo[]; hasMore: boolean; nextCursor?: SessionListCursor } = {
			sessions: (reply.sessions ?? []) as SessionInfo[],
			hasMore: reply.hasMore === true,
		};
		if (reply.nextCursor) result.nextCursor = reply.nextCursor as SessionListCursor;
		return result;
	}

	async listActiveSessions(): Promise<SessionInfo[]> {
		const reply = await this.peer.request({ verb: "listActiveSessions" });
		if (reply.ok !== true) return [];
		return (reply.sessions ?? []) as SessionInfo[];
	}

	async info(): Promise<WorkerInfo> {
		const reply = await this.peer.request({ verb: "info" });
		if (reply.ok !== true) throw new Error(String(reply.error ?? "Worker info failed"));
		return reply as unknown as WorkerInfo;
	}

	async setModelPinned(provider: string, modelId: string, pinned: boolean): Promise<void> {
		await this.command({ verb: "setModelPinned", provider, modelId, pinned });
	}

	async listFiles(prefix: string, projectId: string): Promise<Array<{ path: string; isDirectory: boolean }>> {
		const reply = await this.peer.request({ verb: "listFiles", prefix, projectId });
		if (reply.ok !== true) throw new Error(String(reply.error ?? "Completion failed"));
		return (reply.entries ?? []) as Array<{ path: string; isDirectory: boolean }>;
	}

	async readFile(path: string, state?: string): Promise<SnapshotFile> {
		return (await this.query({ verb: "readFile", path, state })) as unknown as SnapshotFile;
	}

	async listDirectory(path: string, state?: string): Promise<DirectoryListing> {
		return (await this.query({ verb: "listDirectory", path, state })) as unknown as DirectoryListing;
	}

	async gitBase(directory: string, commit: string): Promise<{ baseline: string }> {
		const reply = await this.query({ verb: "gitBase", directory, commit });
		return { baseline: String(reply.baseline ?? "") };
	}

	async gitDiff(
		directory: string,
		oldState: string,
		newState: string,
	): Promise<{ files: GitDiffFileStat[]; filesOmitted?: number; untrackedOmitted: number }> {
		const reply = await this.query({ verb: "gitDiff", directory, old: oldState, new: newState });
		return {
			files: (reply.files ?? []) as GitDiffFileStat[],
			filesOmitted: reply.filesOmitted as number | undefined,
			untrackedOmitted: Number(reply.untrackedOmitted ?? 0),
		};
	}

	onEvent(listener: (event: WorkerEvent) => void): () => void {
		this.observers.add(listener);
		return () => this.observers.delete(listener);
	}

	async dispose(): Promise<void> {
		// Drain the wrappers first so their stops can still send releases, then drop
		// the peer. A poisoned wrapper keeps the link until the peer is gone.
		await this.observations.drain("Worker link disposed");
		this.observationSinks.clear();
		this.observers.clear();
		this.peer.dispose(new Error("Worker link disposed"));
	}

	private async command(body: Frame, options: LinkRequestOptions = {}): Promise<Frame> {
		const reply = await this.peer.request(body, options);
		if (reply.ok !== true) throw new Error(String(reply.error ?? "Worker refused the command"));
		return reply;
	}

	/** A query whose reply fields are the result. */
	private async query(body: Frame): Promise<Frame> {
		const reply = await this.peer.request(body);
		if (reply.ok !== true) throw new Error(String(reply.error ?? "Worker query failed"));
		const { id: _id, ok: _ok, ...result } = reply;
		return result;
	}
}

// ============================================================================
// Worker side — serve a Worker over a link
// ============================================================================

export interface ServeWorkerOptions {
	/**
	 * Produce the Worker this registration serves, given the Daemon's name
	 * claim. A first registration creates one; a reconnecting process calls
	 * `Worker.reclaim` on its existing instance, because a lost link must not
	 * dispose a running turn (ADR 18).
	 */
	openWorker: (claimProjectNames: NonNullable<WorkerOptions["claimProjectNames"]>) => Promise<Worker>;
	/** Names this process held before, so a reconnect asks for the same ones
	 * instead of silently taking a suffixed name. */
	preferredNames?: string[];
}

/** The common opener: build this registration's Worker from its start options.
 * A Worker whose link may be lost passes `Worker.reclaim` instead, so a
 * re-registration never disposes a running turn (ADR 18). */
export function createWorkerFor(
	options: Omit<WorkerOptions, "claimProjectNames">,
): (claimProjectNames: NonNullable<WorkerOptions["claimProjectNames"]>) => Promise<Worker> {
	return (claimProjectNames) => Worker.create({ ...options, claimProjectNames });
}

/** One served Worker plus the link it answers on. */
export interface ServedWorker {
	worker: Worker;
	/** The names the Daemon accepted for this registration. */
	acceptedNames: string[];
	peer: LinkPeer;
	/** Resolves when the link closes, after every observation and command hold
	 * it owned has been released. A launcher reconnects from here. */
	closed: Promise<void>;
}

/**
 * Serve one Worker over `link`: claim Project names through the Daemon, then
 * answer operations and forward served-state events. Requests that arrive
 * before the Worker exists wait on the same promise that creates it, so a
 * Daemon that routes immediately after registration cannot race startup.
 */
export async function serveWorker(link: Link, options: ServeWorkerOptions): Promise<ServedWorker> {
	const peer = new LinkPeer(link);
	/** Observations this registration owns, keyed by the link's own id. The
	 * lifecycle scope installs each slot before the Worker is asked to acquire, so
	 * a link close during synchronous initial delivery has an owner to release.
	 * The map is the routing index; the slot is the lifetime. */
	const observations = new Map<string, Slot<ObservationLease>>();
	const lifecycle = new LifecycleScope("Worker registration");
	let acceptedNames: string[] = [];
	let worker: Worker | null = null;
	// A closed link owns no Worker-side demand: everything this registration
	// started is released here, and a handler that finishes after the close
	// releases what it just created instead of retaining it (ADR 18).
	let closed = false;
	// The served-state subscription is ours to drop: a reconnecting Worker
	// reuses one instance, so a release that skipped it would accumulate a
	// listener (and a closed peer) per lost registration.
	let unsubscribeEvents: (() => void) | null = null;
	let resolveClosed!: () => void;
	const closedPromise = new Promise<void>((resolve) => {
		resolveClosed = resolve;
	});

	/** Release every observation this registration owns, then resolve `closed`.
	 * Idempotent: a second close finds an empty scope. */
	const releaseAll = async (): Promise<void> => {
		closed = true;
		unsubscribeEvents?.();
		unsubscribeEvents = null;
		await lifecycle.drain("Worker registration link closed");
	};
	peer.onClose(() => {
		void releaseAll().then(resolveClosed);
	});

	const requireWorker = (): Worker => {
		if (!worker) throw new Error("Worker is not ready");
		return worker;
	};
	/** Run one command under a Worker-owned hold for its whole lifetime. */
	const withTarget = (frame: Frame, run: (access: SessionAccess) => Promise<void>): Promise<void> => {
		const target = frame.target as OperationTarget | undefined;
		if (!target || typeof target.projectId !== "string" || typeof target.stem !== "string") {
			throw new Error("Missing `target`");
		}
		return requireWorker().withSession(target.projectId, target.stem, run);
	};

	peer.onRequest(async (frame) => {
		const verb = String(frame.verb);
		switch (verb) {
			// ── Observation lifecycle ──────────────────────────────────────
			case "observeSession": {
				const id = String(frame.observation);
				const target = frame.target as OperationTarget;
				if (!target || typeof target.projectId !== "string" || typeof target.stem !== "string") {
					throw new Error("Missing `target`");
				}
				// Retire a reused id before reserving its replacement: overwriting the
				// routing index would leave the previous lease unreleasable.
				observations.get(id)?.release();
				// Reserve before acquisition: the Worker may deliver initial sync
				// synchronously, and a link close during that delivery must find this
				// slot instead of running against an empty map (ADR 18).
				const slot = lifecycle.reserve<ObservationLease>(`observation:${id}`, {
					dispose: (lease) => lease.release(),
					onSettled: () => {
						if (observations.get(id) === slot) observations.delete(id);
					},
				});
				observations.set(id, slot);
				slot.start(() =>
					requireWorker().observeSession(
						target.projectId,
						target.stem,
						(frame.cursor ?? null) as PrefixCursor | null,
						(documentFrame) => {
							if (closed) return;
							peer.send({ kind: "frame", observation: id, frame: documentFrame });
						},
					),
				);
				const lease = await slot.ready;
				// The Worker emits initial sync before `ready` resolves, so this reply
				// is the readiness boundary the Daemon waits for (ADR 18).
				let session: SessionRef;
				try {
					session = await lease.ready;
				} catch (err) {
					// A failed acquisition owns nothing: remove the routing record and
					// release the lease rather than waiting for a later release or link
					// close to do it (ADR 18).
					if (observations.get(id) === slot) {
						observations.delete(id);
						slot.release();
					}
					throw err;
				}
				return { session };
			}
			case "releaseObservation": {
				const id = String(frame.observation);
				const slot = observations.get(id);
				if (!slot) return {};
				observations.delete(id);
				slot.release();
				return {};
			}
			case "pull": {
				const slot = observations.get(String(frame.observation));
				if (!slot) throw new Error(`Unknown observation: ${String(frame.observation)}`);
				const lease = await slot.ready;
				const values = await lease.pull((frame.requests ?? []) as PullRequestItem[]);
				return { values };
			}
			// ── Session commands (target-addressed) ─────────────────────────
			case "prompt":
				await withTarget(frame, (access) =>
					access.prompt(String(frame.text), frame.images as ImageContent[] | undefined),
				);
				return {};
			case "abort":
				await withTarget(frame, (access) => access.abort());
				return {};
			case "discardSteer":
				await withTarget(frame, (access) => access.discardSteer());
				return {};
			case "setModel":
				await withTarget(frame, (access) => access.setModel(String(frame.provider), String(frame.model)));
				return {};
			case "setThinkingLevel":
				await withTarget(frame, (access) => access.setThinkingLevel(String(frame.level)));
				return {};
			case "renameSession":
				await withTarget(frame, (access) => access.renameSession(String(frame.name)));
				return {};
			case "setLabel":
				await withTarget(frame, (access) => access.setLabel(String(frame.entryId), String(frame.label)));
				return {};
			case "navigate":
				await withTarget(frame, (access) => access.navigate((frame.entryId ?? null) as string | null));
				return {};
			case "recoverTurn": {
				let action: "retry" | "continue" = "retry";
				await withTarget(frame, async (access) => {
					action = await access.recoverTurn();
				});
				return { action };
			}
			case "gitShow": {
				let result: { output: string; truncated: boolean } = { output: "", truncated: false };
				await withTarget(frame, async (access) => {
					result = await requireWorker().gitShow(String(frame.commit), access.cwd);
				});
				return { ...result };
			}

			// ── Project operations ─────────────────────────────────────────
			case "createSession": {
				const session = await requireWorker().createSession(String(frame.projectId), String(frame.text), {
					images: frame.images as ImageContent[] | undefined,
					model: frame.model as ModelRef | undefined,
					thinkingLevel: frame.thinkingLevel as string | undefined,
				});
				return { session };
			}
			case "closeSession":
				await requireWorker().closeSession(String(frame.projectId), String(frame.stem));
				return {};
			case "archiveSession":
				await requireWorker().archiveSession(String(frame.projectId), String(frame.stem));
				return {};
			case "listSessions": {
				const page = requireWorker().listSessions(
					String(frame.projectId),
					frame.max as number | undefined,
					(frame.cursor ?? null) as SessionListCursor | null,
				);
				const result: Frame = { sessions: page.sessions, hasMore: page.hasMore };
				if (page.nextCursor) result.nextCursor = page.nextCursor;
				return result;
			}
			case "listActiveSessions":
				return { sessions: requireWorker().listActiveSessions() };
			case "info":
				return { ...(await requireWorker().info()) };
			case "setModelPinned":
				await requireWorker().setModelPinned(String(frame.provider), String(frame.modelId), frame.pinned === true);
				return {};
			case "listFiles":
				return { entries: requireWorker().listFiles(String(frame.prefix), String(frame.projectId)) };
			case "readFile":
				return { ...(await requireWorker().readFile(String(frame.path), frame.state as string | undefined)) };
			case "listDirectory":
				return {
					...(await requireWorker().listDirectory(String(frame.path), frame.state as string | undefined)),
				};
			case "gitBase":
				return { ...(await requireWorker().gitBase(String(frame.directory), String(frame.commit))) };
			case "gitDiff":
				return {
					...(await requireWorker().gitDiff(String(frame.directory), String(frame.old), String(frame.new))),
				};

			default:
				throw new Error(`Unknown worker verb: ${verb}`);
		}
	});

	// Registration is the Worker's own outbound request; the Daemon answers with
	// the names it accepted, and the Worker materializes exactly those.
	try {
		worker = await options.openWorker(async (planned) => {
			const reply = await peer.request({
				verb: "register",
				projects: planned.map((project) => ({ name: project.suggestedName, explicit: project.explicit })),
				...(options.preferredNames ? { preferred: options.preferredNames } : {}),
			});
			if (reply.ok !== true) throw new Error(String(reply.error ?? "Registration refused"));
			acceptedNames = (reply.projects ?? []) as string[];
			return acceptedNames;
		});
	} catch (err) {
		// A refused registration leaves nothing to serve: drop the link rather
		// than leaving a half-started peer behind for the launcher's retry.
		peer.dispose(err instanceof Error ? err : new Error(String(err)));
		throw err;
	}

	// The link can close while the Worker is still being created (a daemon
	// restart, a dropped socket). `releaseAll` already ran, and it can only drop
	// a subscription that exists, so installing one now would outlive the owner
	// responsible for it: nothing later collects the events it buffers (ADR 18).
	if (closed) {
		const reason = new Error("Worker registration link closed during startup");
		peer.dispose(reason);
		throw reason;
	}

	// Subscribe before the readiness handshake. A lost link is a transport
	// relationship, not execution lifetime (ADR 18): the reconnecting process
	// keeps serving in the window between the two registrations, and an event
	// that fires there (a settle, a rename) must not be dropped. Delivery waits
	// for `ready` so the directory still names a Project before its rows do.
	const buffered: WorkerEvent[] = [];
	let published = false;
	unsubscribeEvents = worker.onEvent((event) => {
		if (published) peer.send({ kind: "event", event });
		else buffered.push(event);
	});
	try {
		// Publish the accepted names only now: the directory is what makes a
		// Project addressable, and a claim made mid-initialization answers every
		// operation with "Worker is not ready" (ADR 18).
		await peer.request({ verb: "ready" });
	} catch (err) {
		// A registration that never published owns nothing: drop the subscription
		// here too, so the failure path cannot leave one behind. A link close during
		// the handshake already did this, which is why it is idempotent.
		unsubscribeEvents?.();
		unsubscribeEvents = null;
		peer.dispose(err instanceof Error ? err : new Error(String(err)));
		throw err;
	}
	published = true;

	if (!closed) {
		// Buffered events precede the seed: they describe states that led to this
		// one, and the snapshot sent last is the newest truth.
		for (const event of buffered.splice(0)) peer.send({ kind: "event", event });
		// Seed the Daemon's delivery aggregation without an extra round trip: a
		// registration reply cannot carry this snapshot because the Worker does
		// not exist until the reply that creates it.
		peer.send({
			kind: "event",
			event: { kind: "active_sessions_changed", sessions: worker.listActiveSessions() } satisfies WorkerEvent,
		});
	}

	return { worker, acceptedNames, peer, closed: closedPromise };
}
