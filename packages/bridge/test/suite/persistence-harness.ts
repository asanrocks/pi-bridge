// ============================================================================
// Persistence harness (ADR 17, step 1) — serialized in-memory link.
//
// Wires the production Manager + Connection + BridgeClient through a
// JSON-round-tripped link, with explicit delivery control and accounting for
// frames, requests, copied bytes, and deferred computation. Later slices add
// the persistence client and storage adapters to the same harness; tests must
// not read `manager.document` to resolve payloads once those land.
// ============================================================================

import type {
	BridgeTransport,
	CacheEntryRecord,
	DerivedIndex,
	PayloadKey,
	PayloadListener,
	PayloadResult,
	PrefixCursor,
	ReleaseWatch,
	SessionRef,
	SessionStatusHint,
} from "../../src/core/index.ts";
import {
	BridgeClient,
	createWatchRegistry,
	deriveIndex,
	seedDocument,
	statusHintOfDocument,
} from "../../src/core/index.ts";
import type { ConnectionSocket, DaemonVerbs } from "../../src/host/connection.ts";
import { Connection } from "../../src/host/connection.ts";
import type { Manager } from "../../src/host/index.ts";
import { mockDaemonVerbs } from "./conn-helpers.ts";
import type { BridgeHarness, BridgeHarnessOptions } from "./harness.ts";
import { createBridgeHarness } from "./harness.ts";

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

export interface PersistenceHarnessMetrics {
	/** Raw frames accepted for delivery in each direction. */
	clientToServer: number;
	serverToClient: number;
	/** Bytes of re-encoded JSON that crossed the link. */
	copiedBytes: number;
	/** Client frames carrying an RPC id. */
	requests: number;
	/** Deferred-work units routed through computed(). */
	diffComputations: number;
	/** Hash work routed through hashed(). */
	hashComputations: number;
	hashedBytes: number;
}

function newMetrics(): PersistenceHarnessMetrics {
	return {
		clientToServer: 0,
		serverToClient: 0,
		copiedBytes: 0,
		requests: 0,
		diffComputations: 0,
		hashComputations: 0,
		hashedBytes: 0,
	};
}

// ---------------------------------------------------------------------------
// Serialized link
// ---------------------------------------------------------------------------

interface QueuedFrame {
	direction: "c2s" | "s2c";
	data: string;
}

export interface SerializedLink {
	readonly clientTransport: BridgeTransport;
	readonly serverSocket: ConnectionSocket;
	/** Stop automatic delivery; frames queue until flush() or resume(). */
	hold(): void;
	/** Deliver queued frames and keep delivering automatically. */
	resume(): void;
	/** Deliver everything queued now, staying held if hold() was called. */
	flush(): void;
	/** Deliver queued frames, allowing async handlers to enqueue replies. */
	flushAsync(): Promise<void>;
	/** Number of frames waiting for delivery. */
	pending(): number;
}

/**
 * A two-ended string pipe. Every frame is parsed and re-encoded before the
 * receiver sees it, so a delivery is a serialization boundary, not an object
 * hand-off. Delivery is reentrant-safe: sends made while draining queue behind
 * the current drain.
 */
function createSerializedLink(metrics: PersistenceHarnessMetrics, autoDeliver: boolean): SerializedLink {
	const queue: QueuedFrame[] = [];
	let serverListener: ((data: { toString(): string }) => void) | null = null;
	let delivering = false;
	let auto = autoDeliver;

	const drain = (): void => {
		if (delivering) return;
		delivering = true;
		try {
			while (queue.length > 0) {
				const frame = queue.shift();
				if (!frame) break;
				const parsed = JSON.parse(frame.data) as unknown;
				const encoded = JSON.stringify(parsed);
				metrics.copiedBytes += Buffer.byteLength(encoded, "utf8");
				if (frame.direction === "c2s") {
					metrics.clientToServer++;
					if (parsed !== null && typeof parsed === "object" && "id" in parsed) metrics.requests++;
					serverListener?.({ toString: () => encoded });
				} else {
					metrics.serverToClient++;
					clientTransport.onMessage?.(encoded);
				}
			}
		} finally {
			delivering = false;
		}
	};

	const enqueue = (direction: "c2s" | "s2c", data: string): void => {
		queue.push({ direction, data });
		if (auto) drain();
	};

	const clientTransport: BridgeTransport = {
		send(data) {
			enqueue("c2s", data);
		},
		onMessage: null,
	};

	const serverSocket: ConnectionSocket = {
		on(event, listener) {
			if (event === "message") serverListener = listener;
		},
		send(data) {
			enqueue("s2c", data);
		},
	};

	return {
		clientTransport,
		serverSocket,
		hold() {
			auto = false;
		},
		resume() {
			auto = true;
			drain();
		},
		flush() {
			drain();
		},
		async flushAsync() {
			// Async handlers (fingerprint hashing, IPC) may resolve on the event
			// loop rather than in a microtask, so give each round a macrotask
			// before draining again. A bounded number of rounds keeps this
			// deterministic without polling forever.
			for (let round = 0; round < 12; round++) {
				drain();
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
			}
			drain();
		},
		pending: () => queue.length,
	};
}

// ---------------------------------------------------------------------------
// Deferred values — controlled computation
// ---------------------------------------------------------------------------

export interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

export function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export interface PersistenceHarnessOptions extends BridgeHarnessOptions {
	/** Queue frames instead of delivering them immediately. Default false. */
	holdDelivery?: boolean;
}

export interface PersistenceHarness {
	readonly bridge: BridgeHarness;
	readonly manager: Manager;
	readonly metrics: PersistenceHarnessMetrics;

	readonly connection: Connection;
	readonly client: BridgeClient;

	/** Resolve the manager's own SessionRef. */
	sessionRef(): SessionRef;
	/** Attach the current Connection, emitting initial sync through the link. */
	attach(cursor?: PrefixCursor | null): void;
	detach(): void;

	/** Hold the host's selection preparation open (a test-only seam), so a
	 * cancellation or a command can be interleaved with the commit. */
	holdSelection(): { release(): void };

	/** Stop/resume delivery on the current link. */
	hold(): void;
	resume(): void;
	flush(): void;
	/** Flush, then let async handlers enqueue their replies, until idle. */
	flushAsync(): Promise<void>;
	pendingFrames(): number;

	/** Drop the client, its Connection, and the link, then build fresh ones
	 * against the same Manager (a page reload). Returns the new client. */
	recreateClient(): BridgeClient;
	/** Seed the current client mirror from local cache records (cold boot). */
	seedClient(records: readonly CacheEntryRecord[], hint?: SessionStatusHint): void;
	/** Derive the persistence index (sealed references with content revisions,
	 * then pending references) from the manager's canonical document. */
	deriveIndex(): Promise<DerivedIndex>;
	/** Watch one payload slot through the registry: the first watch issues one
	 * `fetchPayload` RPC, later owners join it. */
	watchPayload(entryId: string, key: PayloadKey | undefined, listener: PayloadListener): ReleaseWatch;
	/** Feed a simulated live payload frame into the registry. */
	deliverPayloadUpdate(entryId: string, key: PayloadKey | undefined, result: PayloadResult): void;
	/** Number of live backing watches. */
	watchCount(): number;

	/** Route one unit of deferred work through the harness so tests can assert
	 * that diffs/hashes were deferred rather than computed per event. */
	computed<T>(label: string, fn: () => T): T;
	hashed<T>(label: string, bytes: number, fn: () => T): T;
	computedLabels(): readonly string[];

	cleanup(): void;
}

export async function createPersistenceHarness(options: PersistenceHarnessOptions): Promise<PersistenceHarness> {
	const bridge = await createBridgeHarness(options);
	const manager = bridge.manager;
	const metrics = newMetrics();
	const computedLabels: string[] = [];
	let held = options.holdDelivery ?? false;

	const refOf = (mgr: Manager): SessionRef => ({
		projectId: "test-project",
		sessionId: mgr.liveSessionId,
		stem: "test-session",
	});
	// The daemon assigns the address at registration; the harness mirrors that
	// so live metadata transactions carry the ref like production.
	manager.setSessionRef(refOf(manager));
	const sessionRef = (): SessionRef => refOf(manager);

	let selectionGate: Promise<void> | null = null;
	let selectionGateRelease: (() => void) | null = null;

	let link = createSerializedLink(metrics, !held);
	let client = new BridgeClient(link.clientTransport);
	let connection = new Connection(
		link.serverSocket,
		daemonVerbs(manager, sessionRef, () => selectionGate),
		null,
		false,
	);

	const watchRegistry = createWatchRegistry({
		async start(entryId, key) {
			const reply = (await client.fetchPayload(entryId, key)) as unknown as {
				ok?: boolean;
				result?: PayloadResult;
				error?: string;
			};
			const pending = manager.document.entries[entryId]?.ord === undefined;
			if (reply.result) return { result: reply.result, live: pending };
			return { result: { state: "failed", revision: 0, error: reply.error ?? "fetchPayload failed" }, live: false };
		},
		stop: () => {},
	});

	const harness: PersistenceHarness = {
		bridge,
		manager,
		metrics,

		get connection() {
			return connection;
		},
		get client() {
			return client;
		},

		sessionRef,
		attach(cursor) {
			connection.attach(manager, sessionRef(), cursor ?? null);
		},
		detach() {
			connection.detach();
		},

		holdSelection() {
			const gate = new Promise<void>((resolve) => {
				selectionGateRelease = resolve;
			});
			selectionGate = gate;
			return {
				release: () => {
					selectionGate = null;
					selectionGateRelease?.();
					selectionGateRelease = null;
				},
			};
		},

		hold() {
			held = true;
			link.hold();
		},
		resume() {
			held = false;
			link.resume();
		},
		flush() {
			link.flush();
		},
		flushAsync() {
			return link.flushAsync();
		},
		pendingFrames() {
			return link.pending();
		},

		recreateClient() {
			connection.dispose();
			link = createSerializedLink(metrics, !held);
			client = new BridgeClient(link.clientTransport);
			connection = new Connection(
				link.serverSocket,
				daemonVerbs(manager, sessionRef, () => selectionGate),
				null,
				false,
			);
			return client;
		},
		seedClient(records, hint) {
			client.mirror.applyReplace(seedDocument([...records], hint ?? statusHintOfDocument(manager.document)));
		},
		deriveIndex() {
			return deriveIndex(manager.liveSessionId, Object.values(manager.document.entries));
		},
		watchPayload(entryId, key, listener) {
			return watchRegistry.watch(entryId, key, listener);
		},
		deliverPayloadUpdate(entryId, key, result) {
			watchRegistry.deliver(entryId, key, result);
		},
		watchCount() {
			return watchRegistry.size();
		},

		computed(label, fn) {
			metrics.diffComputations++;
			computedLabels.push(label);
			return fn();
		},
		hashed(label, bytes, fn) {
			metrics.hashComputations++;
			metrics.hashedBytes += bytes;
			computedLabels.push(label);
			return fn();
		},
		computedLabels() {
			return computedLabels;
		},

		cleanup() {
			connection.dispose();
			bridge.cleanup();
		},
	};

	return harness;
}

/** Daemon verbs for the harness: openSession attaches the production Manager
 * to the supplied Connection; unrelated daemon queries reuse the mock verbs. */
function daemonVerbs(manager: Manager, ref: () => SessionRef, selectionGate: () => Promise<void> | null): DaemonVerbs {
	return {
		...mockDaemonVerbs,
		resolveSession: async () => ({ session: ref(), manager }),
		selectSession: async (_projectId, stem, conn, operationId, cursor) => {
			if (stem === "error-session") return { ok: false, error: `No such session: ${stem}` };
			if (!conn.beginSelection(operationId)) return { ok: false, error: "Selection operation already used" };
			// Preparation is where the real host verifies history and builds the
			// snapshot; the gate lets a test interleave a cancel or a command.
			await selectionGate();
			if (conn.commitSelection(operationId) === "cancelled") {
				return { ok: true, outcome: { state: "cancelled", stage: "before_commit" } };
			}
			conn.attach(manager, ref(), cursor ?? null, operationId);
			return { ok: true, outcome: { state: "selected", session: ref(), selectionId: operationId } };
		},
		cancelSelection: async (conn, operationId) => {
			const stage = conn.cancelSelection(operationId);
			if (stage === "after_commit") conn.detach();
			return stage === "stale" ? { state: "stale" } : { state: "cancelled", stage };
		},
		detach: (conn) => conn.detach(),
		openSession: async (_projectId, _stem, conn, cursor) => {
			conn.attach(manager, ref(), cursor ?? null);
			return { ok: true, session: ref() };
		},
	};
}
