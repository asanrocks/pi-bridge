// ============================================================================
// Portable persistence client (ADR 17) — browser-safe.
//
// Implements the conversation-persistence contracts over a BridgeClient:
// fetchSession/selectSession/createSession plus a SessionHandle that owns
// entries, payloads, watches, and observation. All state comes from the host's
// explicit lifecycle (snapshots + transactions), never from re-deriving a
// stripped mirror, so a retained snapshot is a coherent immutable value and a
// payload carries the revision it belongs to.
//
// Full selection cancellation and the creation-receipt lifecycle are later
// slices; selection here is an attachment pointer (commit 6 makes it atomic).
// ============================================================================

import type { BridgeClient } from "./client.ts";
import type {
	ConversationPersistence,
	CreateSessionOptions,
	CreationAdmission,
	EntryReference,
	EntrySnapshot,
	FirstPrompt,
	IndexBaseline,
	ObservationChange,
	ObservationEvent,
	ObservationSnapshot,
	PayloadKey,
	PayloadResult,
	PersistenceAddressIndex,
	PersistenceStorage,
	ReleaseWatch,
	SealedEntryReference,
	SessionHandle,
	SessionMetadata,
	Unsubscribe,
} from "./persistence.ts";

import { createSessionRecordStore, type SessionRecordStore } from "./persistence-record.ts";
import { createWatchRegistry, type PersistenceWatchRegistry } from "./persistence-watch.ts";
import type {
	FetchPayloadReply,
	PayloadPush,
	PersistencePush,
	RpcReply,
	SessionAddress,
	SessionRef,
	SessionSnapshot,
} from "./types.ts";

type SessionFrame =
	| { kind: "replace"; session: SessionRef; document: unknown }
	| { kind: "patch"; session?: SessionRef; ops: unknown[] };

interface ObserveReply extends SessionSnapshot {
	observeId: string;
}

interface WatchReply {
	watchId: string;
	result: PayloadResult;
	reference?: EntryReference | null;
	/** The watched entry is still pending, so an available value keeps
	 * streaming rather than ending the watch. */
	live?: boolean;
}

/** The reply shapes are validated structurally rather than trusted. */
function errorOf(reply: RpcReply): string {
	return String((reply as unknown as { error?: unknown }).error ?? "request failed");
}

function waitForSessionFrame(
	client: BridgeClient,
	match: (session: SessionRef) => boolean,
	timeoutMs: number,
): Promise<SessionRef> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			release();
			reject(new Error("Timed out waiting for the session's initial sync"));
		}, timeoutMs);
		const release = client.addPushListener((msg) => {
			const frame = msg as unknown as SessionFrame;
			if ((frame.kind === "replace" || frame.kind === "patch") && frame.session && match(frame.session)) {
				clearTimeout(timer);
				release();
				resolve(frame.session);
			}
		});
	});
}

function sameIndex(left: readonly EntryReference[], right: readonly EntryReference[]): boolean {
	if (left === right) return true;
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		const a = left[i] as EntryReference;
		const b = right[i] as EntryReference;
		if (a.id !== b.id || a.state !== b.state) return false;
		if (a.state === "pending" && b.state === "pending" && a.revision !== b.revision) return false;
		if (a.state === "sealed" && b.state === "sealed" && a.ord !== b.ord) return false;
	}
	return true;
}

function revisionOf(reference: EntryReference): number {
	return reference.state === "pending" ? reference.revision : 0;
}

/** A reply may only fill the exact revision that was requested: same state, the
 * same ordinal and representation for a sealed entry, the same revision for a
 * pending one. */
function sameRevision(requested: EntryReference, reply: EntryReference): boolean {
	if (requested.id !== reply.id || requested.state !== reply.state) return false;
	if (requested.state === "sealed" && reply.state === "sealed") {
		return requested.ord === reply.ord && requested.representation === reply.representation;
	}
	if (requested.state === "pending" && reply.state === "pending") {
		return requested.revision === reply.revision;
	}
	return false;
}

/** One backing watch per `(session, entry, key)` for the whole persistence
 * instance: handles are independent owners of the same host watch. */
interface SessionWatchHub {
	readonly registry: PersistenceWatchRegistry;
	/** slot key -> host watch id */
	readonly watchIds: Map<string, string>;
	deliver(frame: PayloadPush): void;
}

class Handle implements SessionHandle {
	readonly address: SessionAddress;
	readonly ref: SessionRef;

	private readonly client: BridgeClient;
	private readonly hub: SessionWatchHub;
	private readonly store: SessionRecordStore | null;
	private index: readonly EntryReference[] = [];
	private metadata: SessionMetadata;
	private version = -1;
	private readonly listeners = new Set<(event: ObservationEvent) => void>();
	private readonly releasePush: () => void;
	private observeId: string | null = null;
	private observePending: Promise<void> | null = null;
	private released = false;
	/** Transactions that arrived before the observe reply was applied. */
	private readonly queuedTransactions: PersistencePush[] = [];
	/** Watches we opened, so release() can close them all. */
	private readonly openWatches = new Set<ReleaseWatch>();

	constructor(
		client: BridgeClient,
		address: SessionAddress,
		snapshot: SessionSnapshot,
		version: number,
		hub: SessionWatchHub,
		store: SessionRecordStore | null,
	) {
		this.client = client;
		this.address = address;
		this.ref = snapshot.session;
		this.index = snapshot.index;
		this.metadata = snapshot.metadata;
		this.version = version;
		this.hub = hub;
		this.store = store;
		this.releasePush = client.addPushListener((msg) => {
			const frame = msg as unknown as { kind?: string };
			if (frame.kind === "persistence") this.ingestPersistence(msg as unknown as PersistencePush);
		});
	}

	// ── Observation ───────────────────────────────────────────────────────

	snapshot(): ObservationSnapshot {
		return { metadata: this.metadata, index: this.index };
	}

	observe(listener: (event: ObservationEvent) => void): Unsubscribe {
		this.listeners.add(listener);
		if (this.version >= 0) listener({ type: "snapshot", snapshot: this.snapshot() });
		void this.ensureObserving().then(() => {
			// The reply was applied above; replay nothing, the listeners already
			// received the snapshot.
		});
		return () => this.listeners.delete(listener);
	}

	/** Register on the host and reconcile the snapshot it returns. Reentrant
	 * calls share one in-flight registration. */
	private ensureObserving(): Promise<void> {
		if (this.observePending) return this.observePending;
		this.observePending = (async () => {
			const reply = await this.client.observe(this.address.projectId, this.address.stem);
			if (!reply.ok) throw new Error(errorOf(reply));
			const body = reply as unknown as ObserveReply;
			this.observeId = body.observeId;
			// The host snapshot is newer than anything we had; a transaction at or
			// below its version is already included.
			if (body.version > this.version) {
				this.deliverIndex(body.index, body.metadata);
				this.version = body.version;
			}
			for (const queued of this.queuedTransactions.splice(0)) this.ingestPersistence(queued);
		})();
		return this.observePending;
	}

	private ingestPersistence(frame: PersistencePush): void {
		if (this.released) return;
		if (this.observeId === null) {
			// Delivered before the observe reply: replay after the snapshot so the
			// version rule can drop what the snapshot already includes.
			this.queuedTransactions.push(frame);
			return;
		}
		if (frame.observeId !== this.observeId) return;
		// A transaction computed at or before the applied state is stale.
		if (frame.version <= this.version) return;
		this.version = frame.version;
		// The index arrives before the descriptions that reference it, so apply it
		// first: an availability change may need to look up its sealed reference.
		const indexChange = frame.changes.find(
			(change): change is Extract<ObservationChange, { type: "index" }> => change.type === "index",
		);
		const metadataChange = frame.changes.find(
			(change): change is Extract<ObservationChange, { type: "metadata" }> => change.type === "metadata",
		);
		if (indexChange) this.deliverIndex(indexChange.index, metadataChange?.metadata ?? null);
		else if (metadataChange) this.deliverMetadata(metadataChange.metadata);

		for (const change of frame.changes) {
			if (change.type === "index" || change.type === "metadata") continue;
			if (change.type === "seal" && this.store) {
				void this.store.recordSeal(this.ref.sessionId, {
					reference: change.reference,
					description: change.description,
					values: change.values.map((value) => ({ key: value.key, value: value.value })),
					removedKeys: change.removedKeys,
				});
			} else if (
				change.type === "availability" &&
				this.store &&
				change.description !== null &&
				change.description.state === "available" &&
				change.description.description.state === "sealed"
			) {
				// An entry that arrived already sealed (a fast turn, a resumed entry)
				// carries its final description; its body is left for a later fetch.
				const reference = this.index.find(
					(candidate): candidate is SealedEntryReference =>
						candidate.id === change.entryId && candidate.state === "sealed",
				);
				if (reference) {
					void this.store.recordSeal(this.ref.sessionId, {
						reference,
						description: change.description.description,
						values: [],
						removedKeys: [],
					});
				}
			}
			for (const listener of [...this.listeners]) {
				try {
					listener(change);
				} catch {
					// Isolated.
				}
			}
		}
	}

	private deliverIndex(index: readonly EntryReference[], metadata: SessionMetadata | null): void {
		const indexChanged = !sameIndex(this.index, index);
		const metadataChanged = metadata !== null && metadata !== this.metadata;
		this.index = index;
		if (metadata !== null) this.metadata = metadata;
		for (const listener of [...this.listeners]) {
			try {
				if (indexChanged) listener({ type: "index", index });
				if (metadataChanged) listener({ type: "metadata", metadata: this.metadata });
			} catch {
				// A listener must never break delivery to the others.
			}
		}
	}

	private deliverMetadata(metadata: SessionMetadata): void {
		if (metadata === this.metadata) return;
		this.metadata = metadata;
		for (const listener of [...this.listeners]) {
			try {
				listener({ type: "metadata", metadata });
			} catch {
				// Isolated.
			}
		}
	}

	// ── Entries and payloads ──────────────────────────────────────────────

	async fetchEntries(references: readonly EntryReference[]): Promise<readonly EntrySnapshot[]> {
		// Cache-first: a sealed description is immutable and keyed by its
		// representation, so it is served locally when present.
		const local: EntrySnapshot[] = [];
		const missing: EntryReference[] = [];
		for (const reference of references) {
			const cached =
				this.store && reference.state === "sealed"
					? await this.store.readDescription(this.ref.sessionId, reference.id, reference.representation)
					: null;
			if (cached) local.push({ reference, description: cached });
			else missing.push(reference);
		}
		if (missing.length === 0) return local;

		const reply = await this.client.fetchEntries(
			missing.map((reference) => reference.id),
			this.ref,
		);
		if (!reply.ok) throw new Error(errorOf(reply));
		const entries = (reply as unknown as { entries?: EntrySnapshot[] }).entries ?? [];
		const accepted = entries.filter((snapshot) => {
			const requested = missing.find((reference) => reference.id === snapshot.reference.id);
			return requested !== undefined && sameRevision(requested, snapshot.reference);
		});
		if (this.store) {
			for (const snapshot of accepted) {
				if (snapshot.reference.state !== "sealed") continue;
				// Persist only a description that matches the entry the mirror
				// currently holds at that representation; an obsolete revision must not
				// fill a current record.
				const current = this.index.find((reference) => reference.id === snapshot.reference.id);
				if (
					current?.state !== "sealed" ||
					snapshot.reference.state !== "sealed" ||
					current.representation !== snapshot.reference.representation
				) {
					continue;
				}
				await this.store.recordDescription(this.ref.sessionId, snapshot.reference, snapshot.description);
			}
		}
		// A stale reply cannot fill a newer revision: anything whose requested
		// state/ordinal/representation no longer matches is dropped.
		return [...local, ...accepted];
	}

	async fetchPayload(reference: EntryReference, key?: PayloadKey): Promise<PayloadResult> {
		if (this.store && reference.state === "sealed" && key !== undefined) {
			const cached = await this.store.readPayload(this.ref.sessionId, reference.id, reference.representation, key);
			if (cached !== undefined) return { state: "available", revision: 0, value: cached };
		}
		const reply = await this.client.fetchPayload(reference.id, key, this.ref);
		if (!reply.ok) return { state: "failed", revision: revisionOf(reference), error: errorOf(reply) };
		const body = reply as unknown as FetchPayloadReply;
		const result = body.result ?? { state: "removed" };
		const authority = body.reference ?? null;
		// The reply is authoritative for the entry *now*. An entry that is gone is
		// removed; otherwise the returned reference, not the requested one, decides
		// the revision and the cache key.
		if (authority === null || authority.id !== reference.id) return { state: "removed" };
		if (authority.state === "pending") {
			// A superseded pending revision is delivered at its current revision; a
			// partial is never persisted.
			return result.state === "available" ? { ...result, revision: authority.revision } : result;
		}
		const finalResult = result.state === "available" ? { ...result, revision: 0 } : result;
		if (this.store && key !== undefined && finalResult.state === "available") {
			// Keyed by the returned representation, never the requested one: a
			// changed representation under an unchanged id cannot be filled.
			await this.store.putPayload(
				this.ref.sessionId,
				authority.id,
				authority.representation,
				key,
				finalResult.value,
			);
		}
		return finalResult;
	}

	watchPayload(
		reference: EntryReference,
		key: PayloadKey | undefined,
		listener: (result: PayloadResult) => void,
	): ReleaseWatch {
		const release = this.hub.registry.watch(reference.id, key, listener);
		const wrapped: ReleaseWatch = () => {
			this.openWatches.delete(wrapped);
			release();
		};
		this.openWatches.add(wrapped);
		return wrapped;
	}

	// ── Lifecycle ─────────────────────────────────────────────────────────

	/** Await queued persistence writes (tests, ordered shutdown). */
	async settled(): Promise<void> {
		await this.store?.flush();
	}

	release(): void {
		if (this.released) return;
		this.released = true;
		for (const close of [...this.openWatches]) close();
		this.openWatches.clear();
		if (this.observeId) void this.client.unobserve(this.observeId);
		this.observeId = null;
		this.listeners.clear();
		this.releasePush();
	}
}

export interface PersistenceClientOptions {
	/** Wait for the address-bearing initial sync when selecting. Default 10s. */
	openTimeoutMs?: number;
	/** Local record storage (ADR 17). Without it the client is memory-only. */
	storage?: PersistenceStorage;
	/** Durable-id lookup for a Session address. With storage, it lets the client
	 * read the local baseline *before* requesting the server snapshot, so a
	 * snapshot validated against an older storage state cannot overwrite a
	 * concurrent writer (ADR 17: the baseline precedes the validation). */
	addressIndex?: PersistenceAddressIndex;
}

/** How many times a storage conflict re-requests the server snapshot before the
 * handle is created with storage left suspended. */
const MAX_AUTHORIZE_ATTEMPTS = 2;

/**
 * The application's conversation-data boundary over one BridgeClient.
 * `fetchSession` reads without attaching; only `selectSession` changes the
 * attachment.
 */
export function createPersistenceClient(
	client: BridgeClient,
	options: PersistenceClientOptions = {},
): ConversationPersistence {
	let selected: Handle | null = null;
	let generation = 0;
	const hubs = new Map<string, SessionWatchHub>();
	const store = options.storage ? createSessionRecordStore({ storage: options.storage }) : null;

	/** One hub per session: every handle of that session joins the same host
	 * watches, so two owners share one initial fetch and the last release
	 * cancels. */
	const hubFor = (address: SessionAddress, sessionId: string): SessionWatchHub => {
		const existing = hubs.get(sessionId);
		if (existing) return existing;
		const watchIds = new Map<string, string>();
		const hub: SessionWatchHub = {
			watchIds,
			registry: createWatchRegistry({
				start: async (entryId, key) => {
					const reply = await client.watchPayload(address.projectId, address.stem, entryId, key);
					if (!reply.ok) {
						return {
							result: { state: "failed" as const, revision: 0, error: errorOf(reply) },
							live: false,
						};
					}
					const body = reply as unknown as WatchReply;
					watchIds.set(`${entryId}\u0000${key ?? ""}`, body.watchId);
					return { result: body.result, live: body.live === true };
				},
				stop: (entryId, key) => {
					const id = watchIds.get(`${entryId}\u0000${key ?? ""}`);
					if (!id) return;
					watchIds.delete(`${entryId}\u0000${key ?? ""}`);
					void client.unwatchPayload(id);
				},
			}),
			deliver(frame) {
				const id = watchIds.get(`${frame.entryId}\u0000${frame.key ?? ""}`);
				if (!id || id !== frame.watchId) return;
				hub.registry.deliver(frame.entryId, frame.key, frame.result, frame.terminal === true);
			},
		};
		hubs.set(sessionId, hub);
		return hub;
	};

	client.addPushListener((msg) => {
		const frame = msg as unknown as { kind?: string };
		if (frame.kind !== "payload") return;
		const push = msg as unknown as PayloadPush;
		hubs.get(push.session.sessionId)?.deliver(push);
	});
	const operations = new Set<string>();
	const admissions = new Map<string, CreationAdmission>();
	let operationCounter = 0;

	const open = async (address: SessionAddress): Promise<Handle> => {
		// The baseline is read before the validation request, so storage that moved
		// on while the snapshot was in flight is detected rather than adopted.
		const addressIndex = options.addressIndex;
		let baseline: IndexBaseline | null = null;
		if (store && addressIndex) {
			const known = await addressIndex.get(address);
			if (known) baseline = await store.baseline(known);
		}
		for (let attempt = 0; ; attempt++) {
			const reply = await client.fetchSession(address.projectId, address.stem);
			if (!reply.ok) throw new Error(errorOf(reply));
			const body = reply as unknown as SessionSnapshot;
			if (!store) {
				return new Handle(client, address, body, body.version, hubFor(address, body.session.sessionId), store);
			}
			// A remapped address must not be validated against another session's
			// baseline.
			if (baseline && baseline.head.sessionId !== body.session.sessionId) baseline = null;
			const outcome = await store.authorize(body.session.sessionId, body.index, baseline ?? undefined);
			if (outcome !== "conflict" || attempt + 1 >= MAX_AUTHORIZE_ATTEMPTS) {
				// Conflict after the bound leaves storage suspended; the handle's
				// in-memory view is still authoritative and readable.
				await addressIndex?.set(address, body.session.sessionId);
				return new Handle(client, address, body, body.version, hubFor(address, body.session.sessionId), store);
			}
			// Storage advanced after our validation baseline: reload the winning
			// baseline and obtain fresh server validation.
			baseline = await store.baseline(body.session.sessionId);
		}
	};

	return {
		async fetchSession(address) {
			return open(address);
		},

		selected() {
			return selected;
		},

		async selectSession(session) {
			const previous = selected;
			if (session === null) {
				selected = null;
				previous?.release();
				const reply = await client.detach();
				void reply;
				return { state: "detached", previous };
			}
			if (session.ref.projectId !== undefined) {
				// Attach the selected session so live patches carry its address. The
				// atomic switch (prepare-then-commit) is a later slice.
				const frame = waitForSessionFrame(
					client,
					(ref) => ref.sessionId === session.ref.sessionId,
					options.openTimeoutMs ?? 10_000,
				);
				const reply = await client.openSession(session.ref.projectId, session.ref.stem);
				if (!reply.ok) {
					return { state: "failed", error: errorOf(reply), previous };
				}
				try {
					await frame;
				} catch (error) {
					return {
						state: "failed",
						error: error instanceof Error ? error.message : String(error),
						previous,
					};
				}
			}
			selected = session as Handle;
			generation++;
			return { state: "selected", session, generation };
		},

		createSession(projectId: string, firstPrompt: FirstPrompt, createOptions?: CreateSessionOptions) {
			const operationId = `op-${++operationCounter}`;
			operations.add(operationId);
			const admission = (async (): Promise<CreationAdmission> => {
				const reply = await client.newSession(projectId, firstPrompt.text, {
					images: firstPrompt.images ? [...firstPrompt.images] : undefined,
					model: createOptions?.model,
					thinkingLevel: createOptions?.thinkingLevel,
				});
				if (!reply.ok) {
					const rejected: CreationAdmission = { state: "rejected", error: errorOf(reply) };
					admissions.set(operationId, rejected);
					return rejected;
				}
				const ref = (reply as unknown as { session?: SessionRef }).session;
				if (!ref) {
					const unknown: CreationAdmission = { state: "unknown", operationId, reason: "confirmation_lost" };
					admissions.set(operationId, unknown);
					return unknown;
				}
				// The admitted session is read through the ordinary read path, so its
				// handle does not depend on this connection's attachment.
				const handle = await open({ projectId, stem: ref.stem });
				const admitted: CreationAdmission = { state: "admitted", ref, session: handle };
				admissions.set(operationId, admitted);
				return admitted;
			})();
			return { operationId, admission };
		},

		async resolveCreation(operationId) {
			const admission = admissions.get(operationId);
			if (admission) return admission;
			if (operations.has(operationId)) return { state: "pending" };
			return { state: "unknown", operationId, reason: "receipt_missing" };
		},
	};
}
