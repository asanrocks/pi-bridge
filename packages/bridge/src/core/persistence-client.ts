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
// Selection is atomic: the host prepares the target while the current
// attachment stays live, commits on the address-bearing barrier that carries
// the operation id, and a cancel that races the attempt either prevents the
// swap or detaches the committed target. The creation-receipt lifecycle is a
// later slice.
// ============================================================================

import type { BridgeClient } from "./client.ts";
import type {
	ConversationPersistence,
	CreateSessionOptions,
	CreationAdmission,
	DescriptionAvailability,
	EntryReference,
	EntrySnapshot,
	FirstPrompt,
	IndexBaseline,
	LocalSessionView,
	ObservationChange,
	ObservationEvent,
	ObservationSnapshot,
	PayloadKey,
	PayloadResult,
	PersistenceAddressIndex,
	PersistenceStorage,
	ReleaseWatch,
	SealedEntryReference,
	SelectionState,
	SessionHandle,
	SessionMetadata,
	Unsubscribe,
} from "./persistence.ts";
import { payloadSlot } from "./persistence.ts";
import { requiredPayloadKeys } from "./persistence-derive.ts";
import { createSessionRecordStore, type SessionRecordStore } from "./persistence-record.ts";
import { createWatchRegistry, type PersistenceWatchRegistry } from "./persistence-watch.ts";
import type {
	CreationReceipt,
	FetchPayloadReply,
	PayloadPush,
	PersistencePush,
	RpcReply,
	SelectionReply,
	SessionAddress,
	SessionRef,
	SessionSnapshot,
} from "./types.ts";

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
	private _released = false;
	private suspended = false;
	/** Transactions that arrived before the observe reply was applied. */
	private readonly queuedTransactions: PersistencePush[] = [];
	/** Watches we opened, so release()/suspend() can close them all. */
	private readonly openWatches = new Set<ReleaseWatch>();
	/** Demand retained across a suspension: re-acquired on resume, which starts
	 * a fresh baseline even with a cached partial (ADR 17). */
	private readonly suspendedWatches = new Map<
		string,
		{ reference: EntryReference; key: PayloadKey | undefined; listener: (result: PayloadResult) => void }
	>();
	private readonly onReleased: () => void;

	constructor(
		client: BridgeClient,
		address: SessionAddress,
		snapshot: SessionSnapshot,
		version: number,
		hub: SessionWatchHub,
		store: SessionRecordStore | null,
		onReleased: () => void,
	) {
		this.client = client;
		this.address = address;
		this.ref = snapshot.session;
		this.index = snapshot.index;
		this.metadata = snapshot.metadata;
		this.version = version;
		this.hub = hub;
		this.store = store;
		this.onReleased = onReleased;
		this.releasePush = client.addPushListener((msg) => {
			const frame = msg as unknown as { kind?: string };
			if (frame.kind === "persistence") this.ingestPersistence(msg as unknown as PersistencePush);
		});
	}

	// ── Observation ───────────────────────────────────────────────────────

	snapshot(): ObservationSnapshot {
		return { metadata: this.metadata, index: this.index };
	}

	async localView(): Promise<LocalSessionView> {
		this.ensureActive();
		const descriptions = new Map<string, DescriptionAvailability>();
		const payloads = new Map<string, PayloadResult>();
		for (const reference of this.index) {
			if (reference.state !== "sealed" || !this.store) {
				descriptions.set(reference.id, { state: "loading" });
				continue;
			}
			const description = await this.store.readDescription(
				this.ref.sessionId,
				reference.id,
				reference.representation,
			);
			if (!description) {
				descriptions.set(reference.id, { state: "loading" });
				continue;
			}
			descriptions.set(reference.id, { state: "available", description });
			for (const key of requiredPayloadKeys(description)) {
				const value = await this.store.readPayload(this.ref.sessionId, reference.id, reference.representation, key);
				if (value !== undefined) {
					payloads.set(payloadSlot(reference.id, key), { state: "available", revision: 0, value });
				}
			}
		}
		// A cached view never claims current coverage (ADR 17).
		return { metadata: { ...this.metadata, freshness: "cached" }, index: this.index, descriptions, payloads };
	}

	observe(listener: (event: ObservationEvent) => void): Unsubscribe {
		this.ensureActive();
		this.listeners.add(listener);
		if (this.version >= 0) listener({ type: "snapshot", snapshot: this.snapshot() });
		void this.ensureObserving().catch(() => {
			// Offline or the transport dropped: the cached snapshot stands, and the
			// metadata no longer claims current coverage.
			this.metadata = { ...this.metadata, freshness: "disconnected" };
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
			// A registration boundary is authoritative even when the version did not
			// advance (a resume after suspension): adopt it, and keep the version
			// rule only for later transactions.
			this.deliverIndex(body.index, body.metadata);
			if (this.store) void this.store.putMetadataHint(this.metadata);
			if (body.version > this.version) this.version = body.version;
			for (const queued of this.queuedTransactions.splice(0)) this.ingestPersistence(queued);
		})();
		return this.observePending;
	}

	private ingestPersistence(frame: PersistencePush): void {
		if (this._released || this.suspended) return;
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
		if (metadata !== null) {
			this.metadata = metadata;
			// Index changes are seal-driven, so the hint is written at a bounded
			// rate rather than per streaming token.
			if (this.store) void this.store.putMetadataHint(metadata);
		}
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
		this.ensureActive();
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
		this.ensureActive();
		if (this.store && reference.state === "sealed" && key !== undefined) {
			const cached = await this.store.readPayload(this.ref.sessionId, reference.id, reference.representation, key);
			if (cached !== undefined) return { state: "available", revision: 0, value: cached };
		}
		let reply: RpcReply;
		try {
			reply = await this.client.fetchPayload(reference.id, key, this.ref);
		} catch (error) {
			// Offline (a cached handle): report the retrieval failure rather than
			// throwing, and never serve a fabricated body.
			return {
				state: "failed",
				revision: revisionOf(reference),
				error: error instanceof Error ? error.message : String(error),
			};
		}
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
		this.ensureActive();
		// While suspended the demand is retained but not live: no host watch is
		// held for a session that is not selected (ADR 17).
		const slot = `${reference.id}\u0000${key ?? ""}`;
		if (this.suspended) {
			const demand = { reference, key, listener };
			this.suspendedWatches.set(slot, demand);
			return () => {
				this.suspendedWatches.delete(slot);
			};
		}
		return this.acquireWatch(slot, reference, key, listener);
	}

	/** Start (or restart) one host watch and track it for release/suspension. */
	private acquireWatch(
		slot: string,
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
		void slot;
		return wrapped;
	}

	private ensureActive(): void {
		if (this._released) throw new Error("Session handle was released");
	}

	/** Stop live delivery without releasing the handle (ADR 17): demand stays
	 * recorded, server watches and observation are dropped, queued and later
	 * frames are ignored, and the metadata becomes explicitly suspended. */
	suspend(): void {
		if (this._released || this.suspended) return;
		this.suspended = true;
		this.dropLiveDemand();
		this.metadata = { ...this.metadata, freshness: "suspended" };
	}

	/** Release live demand for a transport loss without changing the reason:
	 * the handle stays selected but no longer claims current data. */
	markDisconnected(): void {
		if (this._released) return;
		this.suspended = true;
		this.dropLiveDemand();
		this.metadata = { ...this.metadata, freshness: "disconnected" };
	}

	private dropLiveDemand(): void {
		for (const close of [...this.openWatches]) close();
		this.openWatches.clear();
		if (this.observeId) void this.client.unobserve(this.observeId);
		this.observeId = null;
		this.observePending = null;
		this.queuedTransactions.length = 0;
	}

	/** Resume under a fresh generation: re-register observation (whose snapshot
	 * replaces anything missed) and re-acquire retained demand, which starts a
	 * new baseline even for a cached partial. */
	async resume(): Promise<void> {
		if (this._released || !this.suspended) return;
		this.suspended = false;
		const retained = [...this.suspendedWatches];
		this.suspendedWatches.clear();
		await this.ensureObserving();
		for (const [slot, demand] of retained) {
			if (this._released) return;
			this.acquireWatch(slot, demand.reference, demand.key, demand.listener);
		}
	}

	// ── Lifecycle ─────────────────────────────────────────────────────────

	/** Await queued persistence writes (tests, ordered shutdown). */
	async settled(): Promise<void> {
		await this.store?.flush();
	}

	get released(): boolean {
		return this._released;
	}

	release(): void {
		if (this._released) return;
		this._released = true;
		this.suspendedWatches.clear();
		for (const close of [...this.openWatches]) close();
		this.openWatches.clear();
		if (this.observeId) void this.client.unobserve(this.observeId);
		this.observeId = null;
		this.listeners.clear();
		this.releasePush();
		this.onReleased();
	}
}

export interface PersistenceClientOptions {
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

	// ── Selection state (ADR 17) ──────────────────────────────────────────
	let selectionId: string | null = null;
	let selectionState: SelectionState = { state: "none" };
	let selectionCounter = 0;
	/** Serializes selection attempts: one swap in flight at a time. */
	let selectionQueue: Promise<unknown> = Promise.resolve();
	/** The operation whose address-bearing barrier we are waiting for. Only one
	 * attempt is in flight, so one slot suffices. */
	let pendingBarrier: { operationId: string; seen: () => void } | null = null;
	/** The handle the in-flight attempt targets, so releasing it can cancel the
	 * attempt before the host commits the swap. */
	let inFlightSelection: { operationId: string; target: Handle } | null = null;

	const makeHandle = (address: SessionAddress, body: SessionSnapshot, sessionId: string): Handle => {
		// Handle identity, not the durable id: two handles of one session are
		// distinct owners, and releasing one must not act for the other.
		const handle: Handle = new Handle(client, address, body, body.version, hubFor(address, sessionId), store, () => {
			if (inFlightSelection !== null && inFlightSelection.target === handle) {
				// Released while its selection was in flight: cancel the attempt. The
				// host serializes this with commitment, so it either prevents the swap
				// or detaches the committed target (never a newer selection).
				void client.cancelSelection(inFlightSelection.operationId);
			}
			// Releasing the selected handle detaches without cancelling the run.
			if (selected === handle) {
				selected = null;
				selectionId = null;
				selectionState = { state: "none" };
				void client.detach();
			}
		});
		return handle;
	};

	const serialize = <T>(task: () => Promise<T>): Promise<T> => {
		const run = selectionQueue.then(task, task);
		selectionQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	const activeSelection = (handle: Handle): SelectionState =>
		selectionId === null ? { state: "none" } : { state: "active", session: handle, generation, selectionId };

	// The barrier: the address-bearing initial-sync frame naming our operation.
	client.addPushListener((msg) => {
		const frame = msg as unknown as { kind?: string; selectionId?: string };
		if (frame.kind !== "replace" && frame.kind !== "patch") return;
		if (frame.selectionId === undefined) return;
		if (pendingBarrier?.operationId === frame.selectionId) pendingBarrier.seen();
	});

	// A transport loss ends live coverage. A lost in-flight selection becomes
	// unconfirmed: the host may have committed while the answer was in flight.
	client.addDisconnectListener(() => {
		if (selectionState.state === "active") {
			selected?.markDisconnected();
			return;
		}
		if (pendingBarrier && selectionState.state === "none") {
			selectionState = { state: "unconfirmed", operationId: pendingBarrier.operationId, previous: selected };
		}
	});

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
			if (!store) return makeHandle(address, body, body.session.sessionId);
			void store.putMetadataHint(body.metadata);
			// A remapped address must not be validated against another session's
			// baseline.
			if (baseline && baseline.head.sessionId !== body.session.sessionId) baseline = null;
			const outcome = await store.authorize(body.session.sessionId, body.index, baseline ?? undefined);
			if (outcome !== "conflict" || attempt + 1 >= MAX_AUTHORIZE_ATTEMPTS) {
				// Conflict after the bound leaves storage suspended; the handle's
				// in-memory view is still authoritative and readable.
				await addressIndex?.set(address, body.session.sessionId);
				return makeHandle(address, body, body.session.sessionId);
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

		async restoreSession(address) {
			const addressIndex = options.addressIndex;
			if (!store || !addressIndex) return null;
			let sessionId: string | null = null;
			try {
				sessionId = await addressIndex.get(address);
			} catch {
				return null;
			}
			if (!sessionId) return null;
			let stored: Awaited<ReturnType<SessionRecordStore["restore"]>> = null;
			try {
				stored = await store.restore(sessionId);
			} catch {
				return null;
			}
			if (!stored || stored.references.length === 0) return null;
			let hint = null;
			try {
				hint = await store.readMetadataHint(sessionId);
			} catch {
				hint = null;
			}
			// Without a metadata hint there is no renderable Document; the wire
			// path is the only way to get one.
			if (!hint) return null;
			const body: SessionSnapshot = {
				session: { projectId: address.projectId, sessionId, stem: address.stem },
				metadata: { ...hint, freshness: "cached" },
				index: [...stored.references],
				version: 0,
			};
			return makeHandle(address, body, sessionId);
		},

		selected() {
			return selected;
		},

		selection() {
			return selectionState;
		},

		resolveSelection() {
			// Only an explicit reconciliation clears uncertainty; a missing
			// acknowledgement is never silently treated as success.
			if (selectionState.state !== "unconfirmed") return;
			selectionState = selected ? activeSelection(selected) : { state: "none" };
		},

		selectSession(session) {
			return serialize(async () => {
				if (selectionState.state === "unconfirmed") {
					return {
						state: "unconfirmed" as const,
						error: "Selection outcome is unconfirmed; resolve it first",
						previous: selectionState.previous,
					};
				}
				const previous = selected;
				if (session === null) {
					// Detach without cancelling the run: retained handles stay readable
					// but suspended.
					previous?.suspend();
					selected = null;
					selectionId = null;
					selectionState = { state: "none" };
					await client.detach();
					return { state: "detached" as const, previous };
				}
				if (previous === (session as Handle) && selectionState.state === "active") {
					return { state: "selected" as const, session, generation };
				}
				const operationId = `select-${++selectionCounter}`;
				let barrierSeen = false;
				pendingBarrier = {
					operationId,
					seen: () => {
						barrierSeen = true;
					},
				};
				inFlightSelection = { operationId, target: session as Handle };
				// The client commits only on its own barrier; a reply without one is
				// an unconfirmed outcome, never an implicit selection.
				const restorePrevious = (): void => {
					selectionState =
						previous === null || selectionId === null
							? { state: "none" }
							: { state: "active", session: previous, generation, selectionId };
				};
				let reply: RpcReply;
				try {
					reply = await client.selectSession(session.address.projectId, session.address.stem, operationId);
				} catch (error) {
					pendingBarrier = null;
					selectionState = { state: "unconfirmed", operationId, previous };
					return {
						state: "unconfirmed" as const,
						error: error instanceof Error ? error.message : String(error),
						previous,
					};
				}
				pendingBarrier = null;
				inFlightSelection = null;
				if (!reply.ok) {
					selectionState = { state: "unconfirmed", operationId, previous };
					return { state: "unconfirmed" as const, error: errorOf(reply), previous };
				}
				const outcome = (reply as unknown as SelectionReply).outcome;
				if (outcome.state === "cancelled") {
					if (outcome.stage === "after_commit") {
						// A committed target was detached: nothing is selected and the
						// previous attachment is stale, never automatically restored.
						previous?.suspend();
						selected = null;
						selectionId = null;
						selectionState = { state: "none" };
					} else {
						restorePrevious();
					}
					return { state: "cancelled" as const, stage: outcome.stage, previous };
				}
				if (outcome.state === "stale") {
					restorePrevious();
					return { state: "failed" as const, error: "Selection was superseded", previous };
				}
				// Committed. The barrier carries the seed; without it the client
				// cannot claim a current view.
				if (!barrierSeen) {
					selectionState = { state: "unconfirmed", operationId, previous };
					return {
						state: "unconfirmed" as const,
						error: "Selection committed without its initial sync",
						previous,
					};
				}
				if (session.released) {
					// Released while the swap was committing: detach the target and
					// select nothing (the ADR's after-commit outcome).
					const cleared = await client.cancelSelection(operationId);
					void cleared;
					previous?.suspend();
					selected = null;
					selectionId = null;
					selectionState = { state: "none" };
					return { state: "cancelled" as const, stage: "after_commit", previous };
				}
				await previous?.suspend();
				await session.resume();
				selected = session as Handle;
				generation++;
				selectionId = operationId;
				selectionState = { state: "active", session, generation, selectionId };
				return { state: "selected" as const, session, generation };
			});
		},

		createSession(projectId: string, firstPrompt: FirstPrompt, createOptions?: CreateSessionOptions) {
			const operationId = `creation-${++operationCounter}`;
			operations.add(operationId);
			const admission = (async (): Promise<CreationAdmission> => {
				let reply: RpcReply;
				try {
					reply = await client.newSession(projectId, firstPrompt.text, {
						images: firstPrompt.images ? [...firstPrompt.images] : undefined,
						model: createOptions?.model,
						thinkingLevel: createOptions?.thinkingLevel,
						operationId,
					});
				} catch {
					// The request may still have been admitted; the retained receipt
					// resolves the uncertainty. Never a rejection.
					return { state: "unknown", operationId, reason: "transport" };
				}
				if (!reply.ok) {
					const rejected: CreationAdmission = { state: "rejected", error: errorOf(reply) };
					admissions.set(operationId, rejected);
					return rejected;
				}
				const ref = (reply as unknown as { session?: SessionRef }).session;
				if (!ref) {
					// The admission reply itself was lost; a later receipt confirms it.
					return { state: "unknown", operationId, reason: "confirmation_lost" };
				}
				// Admission is established. Reading the handle is a separate, fallible
				// step and must never relabel an admitted prompt as rejected.
				let handle: SessionHandle | null = null;
				try {
					handle = await open({ projectId, stem: ref.stem });
				} catch {
					handle = null;
				}
				const admitted: CreationAdmission = { state: "admitted", ref, session: handle };
				admissions.set(operationId, admitted);
				return admitted;
			})();
			return { operationId, admission };
		},

		async resolveCreation(operationId) {
			const local = admissions.get(operationId);
			if (local) return local;
			// Ask the host: receipts live for the daemon lifetime, so a connection
			// that lost the reply can still confirm the outcome.
			let reply: RpcReply;
			try {
				reply = await client.resolveCreation(operationId);
			} catch {
				return { state: "unknown", operationId, reason: "transport" };
			}
			if (reply.ok) {
				const receipt = (reply as unknown as { receipt?: CreationReceipt | null }).receipt ?? null;
				if (receipt !== null) {
					if (receipt.state === "pending") return { state: "pending" };
					if (receipt.state === "rejected") {
						const rejected: CreationAdmission = { state: "rejected", error: receipt.error };
						admissions.set(operationId, rejected);
						return rejected;
					}
					let handle: SessionHandle | null = null;
					try {
						handle = await open({ projectId: receipt.session.projectId, stem: receipt.session.stem });
					} catch {
						handle = null;
					}
					const admitted: CreationAdmission = { state: "admitted", ref: receipt.session, session: handle };
					admissions.set(operationId, admitted);
					return admitted;
				}
			}
			if (operations.has(operationId)) return { state: "pending" };
			return { state: "unknown", operationId, reason: "receipt_missing" };
		},
	};
}
