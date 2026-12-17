// ============================================================================
// Worker protocol — the frames one Daemon↔Worker socket carries.
//
// The Worker service contract (`contract.ts`) is the semantic boundary; this
// module is only its encoding. Every request carries an `id` the reply
// echoes, so the Daemon can correlate out-of-order replies. Observation frames
// and Worker events are pushes: they name the observation they belong to (or,
// for events, no observation at all), never a browser attachment.
//
// The handshake is the Worker's `hello` push. It is sent immediately after the
// socket opens and before any request is answered, so a Daemon never routes a
// Project it has not accepted. A Daemon that rejects the advertised Project set
// closes the socket: registration is all-or-nothing, which is what makes Project
// name claiming atomic without a second protocol round trip.
//
// Reading a frame is not this module's job. `worker-schema.ts` declares each
// frame's runtime shape and admits or refuses it; a peer's bytes are checked
// there before any kind in this file is trusted.
// ============================================================================

import type { BuildStamp } from "../../core/build-identity.ts";
import type {
	Failure,
	GitHistoryScope,
	JsonValue,
	PinnedModelSelection,
	PrefixCursor,
	PullRequestItem,
	SessionCommandName,
	SessionCommandPayload,
	SessionListCursor,
	SessionLocation,
} from "../../core/index.ts";
import { buildStamp } from "../../version.ts";
import type {
	CreateSessionOptions,
	ObservationId,
	SessionAddress,
	SessionTarget,
	WorkerEvent,
	WorkerInfo,
	WorkerObservationFrame,
	WorkerRegistration,
} from "./contract.ts";

/** Close code a Daemon uses when it refuses a Worker's registration. A refused
 * registration is terminal — the same handshake cannot succeed on a retry — so
 * a Worker that sees this code stops instead of reconnecting forever. */
export const WORKER_REJECTED_CLOSE_CODE = 4403;

/** Discovery probe: one request/reply over a throwaway socket. The probe is not
 * part of the worker protocol proper — it only answers "is this path a
 * compatible pi-bridge daemon?" before a Worker or a launch commits to it. */
export const WORKER_PROBE_ID = "probe";

/** The probe request a launcher sends as the first frame on a candidate socket. */
export function workerProbeRequest(): string {
	return JSON.stringify({ id: WORKER_PROBE_ID, verb: "ping" });
}

/** The probe reply. `ok` is false for an incompatible peer, which the launcher
 * reports instead of guessing. `web` is the daemon's browser base URL: the
 * probe is the only daemon→launcher reply that exists, and a Worker cannot
 * derive the port from a UNIX socket path, so this is where a joining Worker
 * learns where to look. Null while the listener is not bound yet. */
export interface WorkerProbeReply {
	readonly id: string;
	readonly ok: boolean;
	readonly build?: BuildStamp;
	readonly error?: string;
	readonly web?: string | null;
}

export function workerProbeReply(web: string | null): string {
	return JSON.stringify({ id: WORKER_PROBE_ID, ok: true, build: buildStamp, web });
}

/** How often the Daemon probes an idle link, and how long a silent link may
 * stay open. An idle Session produces no traffic, so absence of work is not
 * evidence of a live peer. */
export const WORKER_HEARTBEAT_INTERVAL_MS = 5_000;
export const WORKER_HEARTBEAT_TIMEOUT_MS = 15_000;

/** One target-addressed Session command, as this socket carries it.
 *
 * The verb set, the argument names, and the payload types are the shared
 * specification's (`core/command-spec.ts`, ADR 26): the browser declares the
 * payload once, and this socket adds only what its envelope needs — a
 * correlation `id` and the target the caller composed the work for. A command
 * therefore cannot be carried here without being carried by the browser first,
 * and `worker-schema-conformance.ts` holds each frame's field set to this
 * derivation, so the two wires cannot describe different payloads.
 *
 * `createSession` carries the same three optional choices and derives them the
 * same way, from the option bag the in-process Worker already takes. */
export type WorkerCommandRequest = {
	[K in SessionCommandName]: {
		readonly id: string;
		readonly kind: K;
		readonly target: SessionTarget;
	} & SessionCommandPayload<K>;
}[SessionCommandName];

/** One Unit of work the Daemon asks of a Worker. */
export type WorkerRequest =
	// ── Observations ────────────────────────────────────────────────────
	| {
			readonly id: string;
			readonly kind: "observeSession";
			readonly address: SessionAddress;
			readonly cursor: PrefixCursor | null;
			/** Allocated by the Daemon; frames for it carry this id. */
			readonly observation: ObservationId;
	  }
	| {
			readonly id: string;
			readonly kind: "createSession";
			readonly projectId: string;
			readonly observation: ObservationId;
			readonly options: Omit<CreateSessionOptions, "sink">;
	  }
	| { readonly id: string; readonly kind: "releaseObservation"; readonly observation: ObservationId }
	| {
			readonly id: string;
			readonly kind: "pull";
			readonly observation: ObservationId;
			readonly requests: readonly PullRequestItem[];
	  }
	// ── Session commands (target-addressed) ─────────────────────────────
	| WorkerCommandRequest
	// ── Lifecycle ───────────────────────────────────────────────────────
	| { readonly id: string; readonly kind: "closeSession"; readonly address: SessionAddress }
	| { readonly id: string; readonly kind: "trashSession"; readonly address: SessionAddress }
	// ── Queries and environment ─────────────────────────────────────────
	| {
			readonly id: string;
			readonly kind: "listSessions";
			readonly projectId: string;
			readonly max?: number;
			readonly cursor?: SessionListCursor | null;
			readonly parentStem?: string | null;
	  }
	| { readonly id: string; readonly kind: "listQueue" }
	| {
			readonly id: string;
			readonly kind: "setSessionLocation";
			readonly address: SessionAddress;
			readonly location: SessionLocation;
	  }
	| { readonly id: string; readonly kind: "info" }
	| {
			readonly id: string;
			readonly kind: "setPinnedModels";
			readonly models: PinnedModelSelection[];
	  }
	| { readonly id: string; readonly kind: "listFiles"; readonly prefix: string; readonly projectId: string }
	| {
			readonly id: string;
			readonly kind: "readFile";
			readonly path: string;
			readonly state?: string;
			readonly encoding?: "base64";
	  }
	| { readonly id: string; readonly kind: "listDirectory"; readonly path: string; readonly state?: string }
	| { readonly id: string; readonly kind: "gitShow"; readonly commit: string; readonly cwd: string }
	| { readonly id: string; readonly kind: "gitBase"; readonly directory: string; readonly commit: string }
	| {
			readonly id: string;
			readonly kind: "gitDiff";
			readonly directory: string;
			readonly oldState: string;
			readonly newState: string;
	  }
	| {
			readonly id: string;
			readonly kind: "gitHistory";
			readonly directory: string;
			readonly scope?: GitHistoryScope;
			readonly ref?: string;
			readonly max?: number;
			readonly skip?: number;
			readonly withMessage?: boolean;
	  }
	| { readonly id: string; readonly kind: "gitRefs"; readonly directory: string }
	| { readonly id: string; readonly kind: "gitResetPreview"; readonly directory: string; readonly target: string }
	| {
			readonly id: string;
			readonly kind: "gitReset";
			readonly directory: string;
			readonly target: string;
			readonly clean: boolean;
			readonly expectedHead: string;
	  }
	/** Stop serving: drain, dispose, then close the socket. */
	| { readonly id: string; readonly kind: "shutdown" };

/** A request before the caller mints its correlation id. A distributive omit
 * is required: the request is a union, and `Omit` over a union collapses the
 * discriminants. */
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
export type WorkerRequestInput = WithoutId<WorkerRequest>;

/** One reply. `result` is the request's value; a refused request carries the
 * failure the Daemon surfaces to the browser, in the same vocabulary the
 * browser's own reply uses (`core/protocol/failure.ts`), so one refusal is one
 * value however many hops it crosses.
 *
 * `failure` is optional here for the reason it is optional on the browser wire:
 * a refusal correlated to a pending call must settle that call, so a refusal
 * that states nothing is `internal` rather than a frame the caller cannot read.
 * A push states a failure it always owns (see `WorkerPush`). */
export type WorkerReply =
	| { readonly id: string; readonly ok: true; readonly result: JsonValue }
	| { readonly id: string; readonly ok: false; readonly failure?: Failure };

/** Worker → Daemon, not a reply to any request. */
export type WorkerPush =
	/** The registration handshake. Sent once, before any reply. */
	| {
			readonly kind: "hello";
			readonly build: BuildStamp;
			readonly registration: WorkerRegistration;
			readonly info: WorkerInfo;
	  }
	/** One observation frame. The Daemon stamps the browser attachment
	 * generation when it forwards it; a Worker serves many attachments and must
	 * not encode a client's identity. */
	| {
			readonly kind: "observation";
			readonly observation: ObservationId;
			readonly frame: WorkerObservationFrame;
	  }
	| { readonly kind: "event"; readonly event: WorkerEvent }
	/** Terminal: the Worker can serve nothing more. Sent once, before the socket
	 * closes, so the Daemon can withdraw the registration deliberately instead
	 * of treating a lost link as a crash. Required, unlike a reply's refusal: a
	 * push has no caller waiting on it, and losing one degrades to the link close
	 * that follows it. */
	| { readonly kind: "unavailable"; readonly failure: Failure };

export type WorkerFrame = WorkerRequest | WorkerReply | WorkerPush;
