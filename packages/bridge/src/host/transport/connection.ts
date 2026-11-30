// ============================================================================
// Connection — the serialized protocol actor for one WebSocket.
//
// It owns the socket, RPC correlation, its own attachment-transition line,
// and the observation that is its current attachment. It interprets no
// Session state and enforces no navigation policy: the socket entry decodes
// one frame (`decode.ts`), and every verb that is not an attachment transition
// is a typed handler in connection-verbs.ts, reached through a context that
// exposes only the daemon seam, the attachment capture, and the reply path.
// The three attachment-changing transitions (openSession, newSession, detach)
// are the serialized line itself and stay here:
//
//   Connection transitions (openSession, newSession, detach): serialized
//     among themselves, in arrival order (this.transitions).
//   Session work (commands, mutations): serialized by the Session actor
//     behind the target-bound commands; the Connection adds no ordering of its own.
// ============================================================================

import type { WebSocket } from "ws";
import type { ClientMessage, Failure, NewSessionReply, OpenSessionReply, SessionRef } from "../../core/index.ts";
import { CompactCodec, FailureError, failure, failureOf } from "../../core/index.ts";
import { createLifecycleScope } from "../lifecycle-scope.ts";
import type { TrafficLogger } from "../logger.ts";
import type { SessionCommands } from "../session-commands.ts";
import type {
	SessionTarget,
	WorkerObservation,
	WorkerObservationFrame,
	WorkerObservationSink,
} from "../worker/contract.ts";
import { dispatchVerb } from "./connection-verbs.ts";
import type { DaemonVerbs, VerbContext } from "./contract.ts";
import { decodeClientFrame } from "./decode.ts";

/** One attached Session: the target its verbs address, the Worker observation
 * delivering its Document, and the typed commands bound to that target. The
 * Connection holds no runtime and no admission object — only these. */
export interface AttachedSession {
	readonly target: SessionTarget;
	readonly observation: WorkerObservation;
	readonly commands: SessionCommands;
}

/** What an attachment transition supplies: given the frame sink the Connection
 * will deliver on, establish the observation and report what it attached. */
export type SessionOpener = (sink: WorkerObservationSink) => Promise<AttachedSession>;

/** The Connection is gone: a transition that reached its turn after disposal is
 * refused with this, and it is `unavailable` because the same request may
 * succeed on the reconnecting socket. */
const connectionClosed = failure("unavailable", "connection closed");

/** A session verb arrived with no attachment: there is no Session to address,
 * and no later frame of this Connection will hold one, so the target is stale.
 * Raised per call rather than held as an instance, so each refusal carries the
 * stack of the handler that produced it. */
function noAttachment(): FailureError {
	return new FailureError(failure("unknown_session", "no session attached"));
}

export class Connection {
	private ws: WebSocket;
	private daemonVerbs: DaemonVerbs;
	private logger: TrafficLogger | null;
	private devMode: boolean;
	/** The current attachment: a Worker observation and the target it serves,
	 * never a Session runtime. Raw Manager access is a type error by
	 * construction. */
	private attachment: AttachedSession | null = null;
	/** The attachment generation (architecture.md §7): minted per attach, so every
	 * observation frame this Connection emits names the attachment whose
	 * stream it belongs to — even when the address is unchanged. */
	private attachmentGeneration = 0;
	/** The transport compaction pair's encode half (core/protocol/compact-codec.ts):
	 * a run of live patches that differs only in the appended string sends
	 * that string alone on this socket. */
	private codec = new CompactCodec();
	private _disposed = false;
	/** Serialized attachment-changing transitions (see runTransition),
	 * drained at disposal so a transition still in flight when the socket
	 * closed settles before the Connection is gone. */
	private transitions = createLifecycleScope();

	constructor(ws: WebSocket, daemonVerbs: DaemonVerbs, logger: TrafficLogger | null, devMode: boolean) {
		this.ws = ws;
		this.daemonVerbs = daemonVerbs;
		this.logger = logger;
		this.devMode = devMode;

		// A Connection starts unattached. The Daemon attaches it via openSession.
		ws.on("message", (data) => {
			let raw: unknown;
			try {
				raw = JSON.parse(data.toString());
			} catch {
				// Bytes that are not JSON name no request, so there is nothing to answer.
				return;
			}
			this.logger?.log("in", typeof raw === "object" && raw !== null ? raw : { frame: raw });
			const decoded = decodeClientFrame(raw);
			if (decoded.kind === "request") {
				void this.handleMessage(decoded.msg);
				return;
			}
			// A refused frame is answered with the protocol's error words; a
			// discarded one named no request (no `id`), so it has no answer and
			// the log line above is its only record.
			if (decoded.kind === "refused") this.sendReply(decoded.id, false, decoded.failure);
		});
	}

	// ── Attachment state ──────────────────────────────────────────────────

	/** True while an observation is held. */
	get isAttached(): boolean {
		return this.attachment !== null;
	}

	/** The address + identity of the attached session (architecture.md §2). */
	get attachedSession(): SessionRef | null {
		const target = this.attachment?.target;
		return target === undefined
			? null
			: { projectId: target.projectId, stem: target.stem, sessionId: target.sessionId };
	}

	/** The edit target a session verb addresses (this slice's admission seam). */
	get attachedTarget(): SessionTarget | null {
		return this.attachment?.target ?? null;
	}

	/** True once the socket closed and the Connection was disposed. A disposed
	 * Connection must never be attached: nothing would ever release it, so the
	 * daemon skips the attach and lets the activation idle-collect instead. */
	get isDisposed(): boolean {
		return this._disposed;
	}

	/** Establish this Connection's attachment and report the generation minted
	 * for it — the reply names that same generation. The generation is minted
	 * before the opening transition runs, so the initial-sync frame it emits
	 * during acquisition already names the new attachment (architecture.md §7);
	 * a socket that closed while the transition was in flight releases the
	 * observation it produced instead of pinning a runtime nothing would ever
	 * release.
	 *
	 * `attribution` is a creation's operation id. This call's frame sink captures
	 * it, so the frames it stamps are exactly the address-bearing frames this
	 * acquisition emitted: the window belongs to the attach, not to whichever
	 * transition happens to be running. */
	async attach(open: SessionOpener, attribution?: string): Promise<{ target: SessionTarget; generation: number }> {
		// The generation is minted before the transition runs, so the frames the
		// new observation emits during acquisition already belong to it. The
		// previous attachment stays installed until the new one exists: a failed
		// open must leave the Connection on the Session it still holds.
		const generation = this.attachmentGeneration + 1;
		const attached = await open((frame) => this.deliverObservation(frame, generation, attribution));
		if (this._disposed) {
			await attached.observation.release();
			throw new FailureError(connectionClosed);
		}
		const previous = this.attachment;
		this.attachmentGeneration = generation;
		this.attachment = attached;
		// The predecessor is released before the transition resolves: a caller
		// that follows an attach with a stream observation must not still see the
		// old stream delivering (the Worker filters per observation, so a held
		// predecessor would keep its own demand alive).
		try {
			await previous?.observation.release();
		} catch {
			// An already-released observation (a terminal close) is not an error.
		}
		return { target: attached.target, generation };
	}

	/** Deliver one Worker frame, stamped with the attachment generation that
	 * produced it and — for the address-bearing frame of a creation — the
	 * operation id that admitted the creation. A terminal frame always crosses
	 * the wire — the client's generation rule drops a stale one — but only the
	 * current attachment's terminal frame may end the attachment: a close of the
	 * observation a switch just left (its release can race a concurrent archive
	 * move) must not detach the successor server-side. */
	private deliverObservation(frame: WorkerObservationFrame, generation: number, operationId?: string): void {
		if (frame.kind === "replace") {
			this.send({ ...frame, generation, ...(operationId !== undefined ? { operationId } : {}) });
			return;
		}
		if (frame.kind === "patch") {
			// Already filtered for the observation's demand by the Worker. An
			// address-bearing delta (the initial sync) also carries its SessionRef
			// and, for a creation, the operation id that admitted it.
			const attributed = {
				...frame,
				generation,
				...(frame.session !== undefined && operationId !== undefined ? { operationId } : {}),
			};
			this.send(attributed);
			return;
		}
		this.send({ kind: "session_closed", projectId: frame.address.projectId, stem: frame.address.stem, generation });
		// Only the current attachment's terminal frame ends it: a stale one names
		// a generation the attachment has advanced past. The Worker already ended
		// that observation; releasing the current one is idempotent and keeps the
		// Connection from holding a dead stream.
		if (generation !== this.attachmentGeneration) return;
		const current = this.attachment;
		this.attachment = null;
		void current?.observation.release();
	}

	/** Release the current attachment: the observation ends and its actor capability
	 * leaves, so the Activation idles out if nothing else holds it. */
	detach(): void {
		void this.attachment?.observation.release();
		this.attachment = null;
	}

	/** Release the current attachment and drain the transition chain.
	 * Resolves once every admitted transition settled — the daemon's teardown
	 * awaits this, so a transition still in flight when the socket closed
	 * settles before the Connection is gone. Idempotent: the socket-close
	 * handler and the teardown both call it, and every caller observes the
	 * same drain. */
	dispose(): Promise<void> {
		this._disposed = true;
		this.detach();
		// A queued transition is refused with "connection closed" rather than
		// run — the socket is gone, so nothing is replied; the send no-ops.
		return this.transitions.close();
	}

	/** Push a daemon-originated frame (sessions_changed / queue_changed). */
	push(frame: object): void {
		this.send(frame);
	}

	// ── Message handler ──────────────────────────────────────────────────

	/**
	 * Run one attachment-changing verb (openSession, newSession, detach).
	 * Transitions are serialized: each runs to completion before the next
	 * begins, in arrival order. A connection has at most one attachment, so
	 * two concurrent transitions deciding independently which manager ends
	 * up attached — the last writer winning — would make the reply the
	 * client trusts and the attachment the server keeps different operations'
	 * results. A disposed connection refuses admission: a transition that
	 * arrives after the socket closed, or that reaches its turn after it,
	 * replies with an error instead of attaching something nothing would
	 * ever release.
	 */
	private runTransition(id: string, op: () => Promise<void>): void {
		void this.transitions
			.run(async () => {
				if (this._disposed) {
					this.sendReply(id, false, connectionClosed);
					return;
				}
				try {
					await op();
				} catch (err) {
					this.sendReply(id, false, failureOf(err));
				}
			})
			.catch(() => {
				// Refused by the scope after dispose: reply exactly as the
				// in-flight check above does. The socket is normally gone with
				// the disposal (send then no-ops), but a transition that queued
				// behind disposal must not hang its caller without an answer.
				this.sendReply(id, false, connectionClosed);
			});
	}

	/**
	 * The attachment a session command addresses, captured at handler entry —
	 * before any await. A transition that completes while the command runs
	 * cannot retarget it: the command executes against, and reports on, the
	 * session that was attached when the request arrived.
	 */
	/** The commands of the attachment a session verb addresses, captured at
	 * handler entry. They name the target they were bound to, so a transition
	 * that completes while a command runs cannot retarget it. */
	private requireCommands(): SessionCommands {
		if (!this.attachment) throw noAttachment();
		return this.attachment.commands;
	}

	/** The attachment's target: the address, identity, and reported cwd a verb
	 * needs for attachment-bound reads. */
	private requireTarget(): SessionTarget {
		if (!this.attachment) throw noAttachment();
		return this.attachment.target;
	}

	/** The verb handlers' context for one request: the daemon capabilities a
	 * handler may reach, the attachment capture, subscription registration, the
	 * reply path, and the attachment generation current when the request was
	 * admitted — nothing else of the Connection's state.
	 *
	 * One daemon implementation, five narrowed views: each field is the same
	 * value, so handing a handler only the capability its verb implies costs no
	 * allocation. */
	private verbsFor(attachmentGeneration: number): VerbContext {
		return {
			sessions: this.daemonVerbs,
			queries: this.daemonVerbs,
			repository: this.daemonVerbs,
			settings: this.daemonVerbs,
			services: this.daemonVerbs,
			devMode: this.devMode,
			requireCommands: () => this.requireCommands(),
			requireTarget: () => this.requireTarget(),
			reply: (id, ok, why) => this.sendReply(id, ok, why),
			send: (reply) => this.send(reply),
			attachmentGeneration,
		};
	}

	private async handleMessage(msg: ClientMessage): Promise<void> {
		try {
			// The switch narrows `msg` to the arm's request payload, so a
			// transition reads fields the protocol declares for that verb.
			switch (msg.verb) {
				// ── Attachment transitions (the serialized line itself) ──────
				case "openSession": {
					// `const m` keeps the arm's narrowed payload type inside the
					// transition closure, where a reassignable binding loses it.
					const m = msg;
					this.runTransition(m.id, async () => {
						const result = await this.daemonVerbs.openSession(m.projectId, m.stem, this, m.cursor ?? null);
						this.send({
							id: m.id,
							ok: true,
							session: result.session,
							generation: result.generation,
						} satisfies OpenSessionReply);
					});
					break;
				}
				case "newSession": {
					const m = msg;
					this.runTransition(m.id, async () => {
						// The creation's operation id reaches the attach, which stamps it on
						// the address-bearing frame that attach emits. It is not held on the
						// Connection, so no other transition's frames can be attributed to it.
						const result = await this.daemonVerbs.newSession(
							m.projectId,
							this,
							m.text,
							{ images: m.images, model: m.model, thinkingLevel: m.thinkingLevel },
							{ operationId: m.operationId },
						);
						this.send({
							id: m.id,
							ok: true,
							session: result.session,
							generation: result.generation,
							operationId: m.operationId,
						} satisfies NewSessionReply);
					});
					break;
				}
				case "detach": {
					const m = msg;
					this.runTransition(m.id, async () => {
						this.daemonVerbs.detach(this);
						this.sendReply(m.id, true);
					});
					break;
				}

				// ── Every other verb: a typed handler (connection-verbs.ts) ─
				default: {
					await dispatchVerb(this.verbsFor(this.attachmentGeneration), msg);
				}
			}
		} catch (err) {
			this.sendReply(msg.id, false, failureOf(err));
		}
	}

	// ── Helpers ───────────────────────────────────────────────────────────

	/** Encode and write one frame. The single assertion below is the boundary
	 * between the protocol's typed frames and the compact codec, which reads a
	 * frame as JSON keys (`ops`, `kind`, `generation`) before deciding how to
	 * encode it. */
	private send(data: object): void {
		try {
			// Transport compaction (core/protocol/compact-codec.ts): the frame travels in
			// full form unless it differs from the held template in exactly the
			// appended value, in which case that value alone crosses the wire and
			// the client decodes the identical envelope — the attachment
			// generation included — so ownership on the wire is preserved (architecture.md §7).
			this.ws.send(this.codec.encode(data as Record<string, unknown>));
			this.logger?.log("out", data);
		} catch {
			// Socket closed
		}
	}

	/** One acknowledgement or refusal. A refusal always states a failure: the
	 * kind the decision site raised, or `internal` for a throw that named none
	 * (`failureOf`). */
	private sendReply(id: string, ok: boolean, why?: Failure): void {
		const reply: Record<string, unknown> = { id, ok };
		if (why !== undefined) reply.failure = why;
		this.send(reply);
	}
}
