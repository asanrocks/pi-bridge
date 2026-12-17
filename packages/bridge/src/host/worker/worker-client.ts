// ============================================================================
// Worker client — the Daemon's `WorkerService` over a socket.
//
// It is the mirror of `worker-server.ts`: requests are correlated by an id the
// Daemon mints, observation frames are routed to the sink that allocated the
// observation, and Worker events are handed to the Daemon's listeners. The
// Daemon cannot tell this implementation from the in-process one, which is the
// property the whole split exists for.
//
// Liveness: an idle Session produces no traffic, so silence is not evidence of
// a dead peer. The client pings on an interval and treats a link that has not
// ponged within the timeout as lost — the same close path as a socket error —
// so a half-open socket cannot pin a Registration, its Projects, or its
// observations.
//
// A lost link is not a crash: pending requests reject, every observation ends,
// and `unavailable` listeners fire once. The Daemon withdraws the registration
// and can reconnect; the Worker keeps its runtimes (losing a Daemon is not a
// reason to kill in-flight turns).
// ============================================================================

import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { BuildStamp } from "../../core/build-identity.ts";
import {
	type BuildMismatch,
	type Failure,
	FailureError,
	failure,
	failureFromWire,
	type ImageContent,
	isReleaseBuild,
	type PullRequestItem,
	parseBuildStamp,
	sameBuild,
} from "../../core/index.ts";
import { buildStamp } from "../../version.ts";
import type {
	ObservedSession,
	ObserveSessionOptions,
	SessionAddress,
	SessionTarget,
	WorkerEvent,
	WorkerInfo,
	WorkerObservation,
	WorkerObservationSink,
	WorkerRegistration,
	WorkerService,
} from "./contract.ts";
import { endpointUrl } from "./daemon-socket.ts";
import {
	WORKER_HEARTBEAT_INTERVAL_MS,
	WORKER_HEARTBEAT_TIMEOUT_MS,
	WORKER_REJECTED_CLOSE_CODE,
	type WorkerPush,
	type WorkerRequest,
	type WorkerRequestInput,
} from "./worker-protocol.ts";
import { decodeWorkerFrame, type WorkerResult, workerResultFailure } from "./worker-schema.ts";

/** A registration the Daemon refused (or a peer it cannot speak to). It is
 * terminal for the link: retrying the same handshake cannot succeed, so a
 * spawning caller must fail instead of waiting out its start deadline. */
export class WorkerRegistrationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkerRegistrationError";
	}
}

/** The handshake a caller may reject: throwing withdraws the registration
 * before any Project is routed. */
export interface WorkerHello {
	readonly build: BuildStamp;
	readonly registration: WorkerRegistration;
	readonly info: WorkerInfo;
}

export interface ConnectWorkerOptions extends AdoptWorkerOptions {
	/** `unix:/path/to.sock` or `ws://host:port`. */
	readonly endpoint: string;
}

/** How a Daemon adopts a socket it did not dial: a Worker's registration
 * arrives on it, so handshake validation and the heartbeat are the same as for
 * a dialed link. */
export interface AdoptWorkerOptions {
	/** Validate the advertised registration; throw to reject it. A rejected
	 * registration closes the socket and rejects the adoption. */
	readonly accept?: (hello: WorkerHello) => void;
	/** The peer runs another build (or reports none). Reported, never enforced:
	 * the link is kept, because the frames that follow are still the only stream
	 * there is, and the Daemon is the canonical side that decides whether the
	 * comparison runs at all. */
	readonly onBuildMismatch?: (mismatch: BuildMismatch) => void;
	/** The canonical stamp this side compares against; defaults to this process's
	 * build. Named explicitly because the comparison is the Daemon's, so an
	 * embedder that owns the canonical build states it here. */
	readonly ownBuild?: BuildStamp;
	/** The handshake frame the caller already read. A registration socket peeks
	 * its first frame to tell a probe from a Worker, so the hello may be consumed
	 * before adoption starts; seeding it keeps handshake ordering intact. */
	readonly hello?: WorkerHello;
	readonly heartbeatIntervalMs?: number;
	readonly heartbeatTimeoutMs?: number;
	/** Handshake deadline. */
	readonly handshakeTimeoutMs?: number;
}

export interface RemoteWorker extends WorkerService {
	/** The registration and environment reported by the handshake. */
	readonly hello: WorkerHello;
	/** Resolves once the link is gone (socket close, error, or heartbeat loss). */
	readonly closed: Promise<void>;
	onUnavailable(listener: (why: Failure) => void): () => void;
	/** Drop this link without asking the Worker to stop. A Daemon disposes a
	 * Worker it spawned; a Worker that dialed in owns its own lifetime, so losing
	 * the Daemon must not end its runtimes. */
	closeLink(): void;
}

interface Pending {
	/** The request kind, so the reply is checked against the result that kind
	 * declares before it settles this call. */
	readonly kind: WorkerRequest["kind"];
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
}

export function connectWorker(options: ConnectWorkerOptions): Promise<RemoteWorker> {
	return adoptWorkerConnection(new WebSocket(endpointUrl(options.endpoint)), options);
}

/**
 * Wrap a socket the caller already has — dialed by `connectWorker`, or accepted
 * by a registration listener — as a `WorkerService`. The two directions differ
 * only in who opened the socket: correlation, observation routing, the
 * heartbeat, and the handshake are identical, so they share one implementation.
 */
export function adoptWorkerConnection(ws: WebSocket, options: AdoptWorkerOptions = {}): Promise<RemoteWorker> {
	const heartbeatIntervalMs = options.heartbeatIntervalMs ?? WORKER_HEARTBEAT_INTERVAL_MS;
	const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? WORKER_HEARTBEAT_TIMEOUT_MS;
	const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;

	return new Promise<RemoteWorker>((resolveConnect, rejectConnect) => {
		const pending = new Map<string, Pending>();
		/** Live observations, with the address their terminal frame names. */
		const observations = new Map<string, { sink: WorkerObservationSink; address: SessionAddress | null }>();
		const eventListeners = new Set<(event: WorkerEvent) => void>();
		const unavailableListeners = new Set<(why: Failure) => void>();
		let hello: WorkerHello | null = null;
		let settled = false;
		let closedResolve: () => void = () => {};
		const closed = new Promise<void>((resolve) => {
			closedResolve = resolve;
		});
		let lastPong = Date.now();
		let heartbeat: ReturnType<typeof setInterval> | null = null;
		let unavailable = false;

		/** Why the link can serve nothing, once it cannot: the failure every
		 * request admitted afterwards is refused with. `unavailable` is its flag,
		 * set with it in `withdraw`. */
		let unavailableFailure: Failure = failure("unavailable", "worker is unavailable");

		const fail = (error: Error): void => {
			if (!settled) {
				settled = true;
				rejectConnect(error);
				return;
			}
			for (const [, entry] of pending) entry.reject(error);
			pending.clear();
			observations.clear();
		};

		const withdraw = (why: Failure): void => {
			if (unavailable) return;
			unavailable = true;
			unavailableFailure = why;
			for (const listener of unavailableListeners) {
				try {
					listener(why);
				} catch {
					// A throwing listener cannot defeat the withdrawal.
				}
			}
		};

		/**
		 * End the link: withdraw the registration, settle everything that was
		 * waiting on it, and drop the socket. `unavailable` is terminal for the
		 * same reason a socket close is — the registration it names can serve
		 * nothing more — so both take this one path. Without it, requests admitted
		 * before the push would wait for replies that can never come.
		 */
		const terminate = (why: Failure): void => {
			withdraw(why);
			// Every observation ends with the registration: the Daemon must learn
			// that its Session's stream is gone, or the browser keeps an attachment
			// that can never progress.
			for (const [, held] of observations) {
				if (held.address === null) continue;
				try {
					held.sink({ kind: "closed", address: held.address });
				} catch {
					// A throwing sink is the Daemon's bug, not the link's.
				}
			}
			fail(new FailureError(why));
			if (heartbeat !== null) clearInterval(heartbeat);
			heartbeat = null;
			try {
				ws.terminate();
			} catch {
				// Already gone.
			}
		};

		const request = <K extends WorkerRequest["kind"]>(
			body: WorkerRequestInput & { readonly kind: K },
		): Promise<WorkerResult<K>> => {
			if (unavailable) return Promise.reject(new FailureError(unavailableFailure));
			const id = randomUUID();
			return new Promise<WorkerResult<K>>((resolve, reject) => {
				pending.set(id, {
					kind: body.kind,
					// The reply's result is checked against this kind's schema before it
					// lands here, and `worker-schema-conformance.ts` holds that schema
					// equal to the service method's return type. This assertion is the
					// one place the two are joined at run time.
					resolve: (result) => resolve(result as WorkerResult<K>),
					reject,
				});
				try {
					ws.send(JSON.stringify({ ...body, id }));
				} catch (error) {
					pending.delete(id);
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			});
		};

		/** A request whose reply carries no value (the protocol's `null`). */
		const command = async (body: WorkerRequestInput & { readonly kind: WorkerRequest["kind"] }): Promise<void> => {
			await request(body);
		};

		const handlePush = (push: WorkerPush): void => {
			if (push.kind === "observation") {
				const held = observations.get(push.observation);
				if (held === undefined) return;
				// A terminal frame ends the observation on both sides.
				if (push.frame.kind === "closed") observations.delete(push.observation);
				try {
					held.sink(push.frame);
				} catch {
					// A throwing sink is the Daemon's bug, not the link's.
				}
				return;
			}
			if (push.kind === "event") {
				for (const listener of eventListeners) {
					try {
						listener(push.event);
					} catch {
						// see above
					}
				}
				return;
			}
			if (push.kind === "unavailable") terminate(push.failure);
		};

		/** Validate one handshake and make the link live. A rejection is terminal
		 * for the registration, so the socket closes with the rejected code and the
		 * caller's promise rejects with `WorkerRegistrationError`. */
		const acceptHello = (candidate: WorkerHello): void => {
			if (hello !== null || settled) return;
			// Identity is the Daemon's stamp — the canonical side — so a checkout
			// Daemon switches the comparison off for every peer. A disagreement is
			// reported and the registration proceeds: refusing would trade a warning
			// for a stopped Worker, and the frames after it are the only ones there
			// are. Wire input: the peer wrote this stamp, and one built before the
			// field existed reports none.
			const ownBuild = options.ownBuild ?? buildStamp;
			const peerBuild = parseBuildStamp(candidate.build);
			if (isReleaseBuild(ownBuild) && (peerBuild === null || !sameBuild(peerBuild, ownBuild))) {
				options.onBuildMismatch?.({ peer: peerBuild, own: ownBuild });
			}
			try {
				options.accept?.(candidate);
			} catch (error) {
				settled = true;
				const reason = error instanceof Error ? error.message : String(error);
				// The caller's `accept` rejected the registration: terminal, not
				// transient, so a spawning host fails instead of polling and a
				// dialed-in Worker stops instead of reconnecting forever.
				ws.close(WORKER_REJECTED_CLOSE_CODE, reason);
				rejectConnect(new WorkerRegistrationError(reason));
				return;
			}
			hello = candidate;
			settled = true;
			clearTimeout(handshakeTimer);
			lastPong = Date.now();
			heartbeat = setInterval(() => {
				if (Date.now() - lastPong > heartbeatTimeoutMs) {
					terminate(failure("unavailable", "worker link lost: heartbeat timeout"));
					return;
				}
				try {
					ws.ping();
				} catch {
					// The close handler settles the link.
				}
			}, heartbeatIntervalMs);
			resolveConnect(worker);
		};

		ws.on("message", (data) => {
			const frame = decodeWorkerFrame(data.toString());

			if (frame.kind === "reply") {
				const reply = frame.reply;
				const entry = pending.get(reply.id);
				if (entry === undefined) return;
				pending.delete(reply.id);
				if (!reply.ok) {
					entry.reject(new FailureError(failureFromWire(reply.failure, "the worker refused without a reason")));
					return;
				}
				const malformed = workerResultFailure(entry.kind, reply.result);
				if (malformed !== null) {
					entry.reject(new Error(`malformed worker reply: ${malformed}`));
					return;
				}
				entry.resolve(reply.result);
				return;
			}

			if (frame.kind === "invalid") {
				// A malformed reply still names the call it answers: settle that call
				// instead of leaving it pending for the life of the link. Anything else
				// is dropped, because no caller is waiting on it.
				if (frame.id === null) return;
				const entry = pending.get(frame.id);
				if (entry === undefined) return;
				pending.delete(frame.id);
				entry.reject(new Error(frame.error));
				return;
			}

			// A request is the other direction's traffic: this end only sends them.
			if (frame.kind !== "push") return;
			const push = frame.push;
			if (push.kind === "hello") {
				acceptHello({ build: push.build, registration: push.registration, info: push.info });
				return;
			}
			handlePush(push);
		});

		ws.on("pong", () => {
			lastPong = Date.now();
		});

		ws.on("close", () => {
			if (heartbeat !== null) clearInterval(heartbeat);
			heartbeat = null;
			const why = failure("unavailable", "worker link closed");
			withdraw(why);
			fail(new FailureError(why));
			closedResolve();
		});

		ws.on("error", (error) => {
			if (!settled) {
				settled = true;
				rejectConnect(error instanceof Error ? error : new Error(String(error)));
			}
		});

		const handshakeTimer = setTimeout(() => {
			if (settled) return;
			settled = true;
			ws.terminate();
			rejectConnect(new Error("worker handshake timed out"));
		}, handshakeTimeoutMs);
		ws.once("open", () => {
			// The timer covers a peer that accepts TCP but never greets.
			ws.once("close", () => clearTimeout(handshakeTimer));
		});
		ws.once("close", () => clearTimeout(handshakeTimer));

		// A registration socket peeks its first frame and hands the hello over;
		// validate and settle the same way an in-band handshake does.
		const seeded = options.hello;

		const worker: RemoteWorker = {
			get registration(): WorkerRegistration {
				// `hello` is assigned before `resolveConnect`, so a caller that
				// holds the worker always sees it.
				return (hello as WorkerHello).registration;
			},
			get hello(): WorkerHello {
				return hello as WorkerHello;
			},
			closed,
			onUnavailable: (listener) => {
				unavailableListeners.add(listener);
				return () => unavailableListeners.delete(listener);
			},

			observeSession: async (
				address: SessionAddress,
				observeOptions: ObserveSessionOptions,
			): Promise<ObservedSession> => {
				const observation = randomUUID();
				observations.set(observation, { sink: observeOptions.sink, address });
				try {
					const target = await request({
						kind: "observeSession",
						address,
						cursor: observeOptions.cursor ?? null,
						observation,
					});
					return { target, observation: observationOf(observation, target) };
				} catch (error) {
					observations.delete(observation);
					throw error;
				}
			},

			createSession: async (projectId, createOptions): Promise<ObservedSession> => {
				const observation = randomUUID();
				observations.set(observation, { sink: createOptions.sink, address: null });
				try {
					const target = await request({
						kind: "createSession",
						projectId,
						observation,
						options: {
							text: createOptions.text,
							images: createOptions.images,
							model: createOptions.model,
							thinkingLevel: createOptions.thinkingLevel,
						},
					});
					// The created Session's address is only known now.
					observations.set(observation, { sink: createOptions.sink, address: { projectId, stem: target.stem } });
					return { target, observation: observationOf(observation, target) };
				} catch (error) {
					observations.delete(observation);
					throw error;
				}
			},

			closeSession: (address) => command({ kind: "closeSession", address }),
			trashSession: (address) => command({ kind: "trashSession", address }),

			prompt: (target, text, images, model, thinkingLevel) =>
				command({
					kind: "prompt",
					target,
					text,
					images,
					model,
					thinkingLevel,
				}),
			abort: (target) => command({ kind: "abort", target }),
			discardSteer: (target) => command({ kind: "discardSteer", target }),
			compact: (target, customInstructions) => request({ kind: "compact", target, customInstructions }),
			renameSession: (target, name) => command({ kind: "renameSession", target, name }),
			setLabel: (target, entryId, label) => command({ kind: "setLabel", target, entryId, label }),
			navigate: (target, entryId) => command({ kind: "navigate", target, entryId }),
			recoverTurn: (target) => request({ kind: "recoverTurn", target }),

			listSessions: (projectId, max, cursor, parentStem) =>
				request({ kind: "listSessions", projectId, max, cursor: cursor ?? null, parentStem: parentStem ?? null }),
			listQueue: () => request({ kind: "listQueue" }),
			setSessionLocation: (address, location) => command({ kind: "setSessionLocation", address, location }),

			info: () => request({ kind: "info" }),
			setPinnedModels: (models) => command({ kind: "setPinnedModels", models }),
			listFiles: (prefix, projectId) => request({ kind: "listFiles", prefix, projectId }),
			readFile: (path, state, encoding) => request({ kind: "readFile", path, state, encoding }),
			listDirectory: (path, state) => request({ kind: "listDirectory", path, state }),
			gitShow: (commit, cwd) => request({ kind: "gitShow", commit, cwd }),
			gitBase: (directory, commit) => request({ kind: "gitBase", directory, commit }),
			gitDiff: (directory, oldState, newState) => request({ kind: "gitDiff", directory, oldState, newState }),
			gitHistory: (directory, options) => request({ kind: "gitHistory", directory, ...options }),
			gitRefs: (directory) => request({ kind: "gitRefs", directory }),
			gitResetPreview: (directory, target) => request({ kind: "gitResetPreview", directory, target }),
			gitReset: (directory, target, options) =>
				request({ kind: "gitReset", directory, target, clean: options.clean, expectedHead: options.expectedHead }),

			onEvent: (listener) => {
				eventListeners.add(listener);
				return () => eventListeners.delete(listener);
			},

			closeLink: () => {
				if (heartbeat !== null) clearInterval(heartbeat);
				heartbeat = null;
				observations.clear();
				try {
					if (ws.readyState === WebSocket.OPEN) ws.close();
					else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
					// CLOSING: a close handshake is already in flight. Terminating
					// here would abort it and strip the close code the peer needs —
					// a refused registration reads its verdict from that code, so the
					// handshake must be allowed to finish.
				} catch {
					// Already gone.
				}
			},

			dispose: async () => {
				try {
					await command({ kind: "shutdown" });
				} catch {
					// An already-dead link is not an error for the caller that wanted
					// it gone.
				}
				if (heartbeat !== null) clearInterval(heartbeat);
				heartbeat = null;
				observations.clear();
				try {
					// Graceful close only on a live socket. After a terminal
					// withdrawal (`unavailable`, heartbeat loss) the socket is already
					// being destroyed, and `close()` would arm ws's close timer and
					// keep the process alive waiting for a handshake that cannot finish.
					if (ws.readyState === WebSocket.OPEN) ws.close();
					else ws.terminate();
				} catch {
					// see above
				}
			},
		};

		function observationOf(id: string, target: SessionTarget): WorkerObservation {
			return {
				id,
				target,
				pull: (requests: readonly PullRequestItem[]) => request({ kind: "pull", observation: id, requests }),
				release: async () => {
					if (!observations.delete(id)) return;
					try {
						await command({ kind: "releaseObservation", observation: id });
					} catch {
						// The link is gone; the server side released it with the socket.
					}
				},
			};
		}

		// Seeded after `worker` exists: `acceptHello` hands the settled link to the
		// caller through `resolveConnect`.
		if (seeded !== undefined) acceptHello(seeded);
	});
}

/** Convenience for the Daemon's typed verbs. */
export type WorkerImages = ImageContent[];
