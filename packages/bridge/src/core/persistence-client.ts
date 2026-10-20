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
// swap or detaches the committed target. A lost outcome is reconciled only
// against server evidence (`currentSelection`), never a local guess.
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
	IndexDeltaObservation,
	IndexObservation,
	LocalSessionView,
	ObservationChange,
	ObservationEvent,
	ObservationSnapshot,
	PayloadKey,
	PayloadReply,
	PayloadRequest,
	PayloadResult,
	PersistenceAddressIndex,
	PersistenceStorage,
	ReleaseWatch,
	SealedEntryReference,
	SelectionReservation,
	SelectionResult,
	SelectionState,
	SessionHandle,
	SessionMetadata,
	Unsubscribe,
} from "./persistence.ts";
import { applyIndexOps, payloadSlot } from "./persistence.ts";
import { canonicalJson, requiredPayloadKeys } from "./persistence-derive.ts";
import { createSessionRecordStore, type SessionRecordStore } from "./persistence-record.ts";
import { createWatchRegistry, type PersistenceWatchRegistry } from "./persistence-watch.ts";
import type {
	CreationReceipt,
	CurrentSelectionReply,
	FetchPayloadReply,
	JsonValue,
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

/** One watched slot's live owners: each owner holds its own registry release,
 * so releasing one leaves the others' delivery intact (ADR 17). */
interface OpenWatchSlot {
	readonly reference: EntryReference;
	readonly key: PayloadKey | undefined;
	readonly owners: Map<(result: PayloadResult) => void, ReleaseWatch>;
}

/** Demand retained across a suspension: re-acquired on resume, which starts a
 * fresh baseline even with a cached partial. */
interface RetainedWatch {
	readonly reference: EntryReference;
	readonly key: PayloadKey | undefined;
	readonly listeners: Set<(result: PayloadResult) => void>;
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

function slotKey(entryId: string, key?: PayloadKey): string {
	return `${entryId}\u0000${key ?? ""}`;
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
	/** Live watches we own, by slot: each owner holds its own release. */
	private readonly openWatches = new Map<string, OpenWatchSlot>();
	/** Demand retained across a suspension (ADR 17): re-acquired on resume under
	 * a new baseline; an entry sealed meanwhile resolves directly to its final
	 * value or removal. */
	private readonly suspendedWatches = new Map<string, RetainedWatch>();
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
		if (this.version >= 0) {
			try {
				listener({ type: "snapshot", snapshot: this.snapshot() });
			} catch {
				// A throwing listener is reported, never propagated.
			}
		}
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
			this.deliverIndex({ type: "index", index: body.index }, body.metadata);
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
			(change): change is IndexObservation | IndexDeltaObservation =>
				change.type === "index" || change.type === "index_delta",
		);
		const metadataChange = frame.changes.find(
			(change): change is Extract<ObservationChange, { type: "metadata" }> => change.type === "metadata",
		);
		if (indexChange) this.deliverIndex(indexChange, metadataChange?.metadata ?? null);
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

	private deliverIndex(change: IndexObservation | IndexDeltaObservation, metadata: SessionMetadata | null): void {
		// A delta and its full result are interchangeable: the incremental path
		// only exists so a pending revision does not resend the whole history.
		const index = change.type === "index" ? change.index : applyIndexOps(this.index, change.ops);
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
		// representation, so it is served locally when present. One batch read
		// for the whole set — a cold load must not pay a round trip per entry.
		const sealed = references.filter((reference): reference is SealedEntryReference => reference.state === "sealed");
		const cached =
			this.store && sealed.length > 0 ? await this.store.readDescriptions(this.ref.sessionId, sealed) : [];
		const bySlot = new Map(
			cached.map((description) => [`${description.id}\u0000${description.representation ?? ""}`, description]),
		);
		const local: EntrySnapshot[] = [];
		const missing: EntryReference[] = [];
		for (const reference of references) {
			const description =
				reference.state === "sealed" ? bySlot.get(`${reference.id}\u0000${reference.representation}`) : undefined;
			if (description) local.push({ reference, description });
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
			const persistable = accepted.flatMap((snapshot) => {
				if (snapshot.reference.state !== "sealed") return [];
				// Persist only a description that matches the entry the mirror
				// currently holds at that representation; an obsolete revision must not
				// fill a current record.
				const current = this.index.find((reference) => reference.id === snapshot.reference.id);
				if (current?.state !== "sealed" || current.representation !== snapshot.reference.representation) {
					return [];
				}
				return [{ reference: snapshot.reference, description: snapshot.description }];
			});
			if (persistable.length > 0) await this.store.recordDescriptions(this.ref.sessionId, persistable);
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

	async fetchPayloads(requests: readonly PayloadRequest[]): Promise<readonly PayloadReply[]> {
		this.ensureActive();
		if (requests.length === 0) return [];
		const sessionId = this.ref.sessionId;
		const replies: PayloadReply[] = [];
		const remote: PayloadRequest[] = [];
		// Cache-first in one batch: a sealed value is immutable and keyed by its
		// representation, so it is served without a request.
		const sealed = requests.filter(
			(request): request is PayloadRequest & { reference: SealedEntryReference } =>
				request.reference.state === "sealed",
		);
		const stored =
			this.store && sealed.length > 0
				? await this.store.readPayloads(
						sessionId,
						sealed.map((request) => ({ reference: request.reference, key: request.key })),
					)
				: [];
		const bySlot = new Map(
			stored.map((record) => [`${record.entryId}\u0000${record.representation}\u0000${record.key}`, record.value]),
		);
		for (const request of requests) {
			if (request.reference.state !== "sealed") {
				remote.push(request);
				continue;
			}
			const value = bySlot.get(
				`${request.reference.id}\u0000${request.reference.representation}\u0000${request.key}`,
			);
			if (value === undefined) remote.push(request);
			else
				replies.push({
					entryId: request.reference.id,
					key: request.key,
					result: { state: "available", revision: 0, value },
				});
		}
		if (remote.length > 0) {
			const reply = await this.client.fetchPayloads(
				remote.map((request) => ({ entryId: request.reference.id, key: request.key })),
				this.ref,
			);
			if (!reply.ok) throw new Error(errorOf(reply));
			const results =
				(
					reply as unknown as {
						results?: Array<{
							entryId: string;
							key?: PayloadKey;
							result: PayloadResult;
							reference?: EntryReference | null;
						}>;
					}
				).results ?? [];
			const persist: Array<{ reference: SealedEntryReference; key: PayloadKey; value: JsonValue }> = [];
			for (const item of results) {
				const requested = remote.find(
					(request) => request.reference.id === item.entryId && request.key === item.key,
				);
				if (!requested) continue;
				const authority = item.reference ?? null;
				// The reply is authoritative for the entry now: a gone entry is
				// removed, and the returned reference decides the revision.
				if (authority === null || authority.id !== requested.reference.id) {
					replies.push({ entryId: item.entryId, key: requested.key, result: { state: "removed" } });
					continue;
				}
				const result = item.result;
				if (authority.state === "pending") {
					replies.push({
						entryId: item.entryId,
						key: requested.key,
						result: result.state === "available" ? { ...result, revision: authority.revision } : result,
					});
					continue;
				}
				const finalResult = result.state === "available" ? { ...result, revision: 0 } : result;
				if (finalResult.state === "available") {
					persist.push({ reference: authority, key: requested.key, value: finalResult.value });
				}
				replies.push({ entryId: item.entryId, key: requested.key, result: finalResult });
			}
			if (this.store && persist.length > 0) await this.store.putPayloads(sessionId, persist);
		}
		return replies;
	}

	watchPayload(
		reference: EntryReference,
		key: PayloadKey | undefined,
		listener: (result: PayloadResult) => void,
	): ReleaseWatch {
		this.ensureActive();
		const slot = `${reference.id}\u0000${key ?? ""}`;
		// While suspended the demand is retained but not live: no host watch is
		// held for a session that is not selected (ADR 17).
		if (this.suspended) {
			let demand = this.suspendedWatches.get(slot);
			if (!demand) {
				demand = { reference, key, listeners: new Set() };
				this.suspendedWatches.set(slot, demand);
			}
			demand.listeners.add(listener);
			return () => {
				demand.listeners.delete(listener);
				if (demand.listeners.size === 0) this.suspendedWatches.delete(slot);
			};
		}
		return this.acquireWatch(slot, reference, key, listener);
	}

	/** Start (or join) one host watch for this owner and track it for
	 * release/suspension. The returned release follows the demand's current
	 * home: the retained set while suspended, the live registry release after a
	 * resume — so one acquisition is always released by one call. */
	private acquireWatch(
		slot: string,
		reference: EntryReference,
		key: PayloadKey | undefined,
		listener: (result: PayloadResult) => void,
	): ReleaseWatch {
		let open = this.openWatches.get(slot);
		if (!open) {
			open = { reference, key, owners: new Map() };
			this.openWatches.set(slot, open);
		}
		const release = this.hub.registry.watch(reference.id, key, listener);
		open.owners.set(listener, release);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const demand = this.suspendedWatches.get(slot);
			if (demand) {
				demand.listeners.delete(listener);
				if (demand.listeners.size === 0) this.suspendedWatches.delete(slot);
				return;
			}
			const current = this.openWatches.get(slot);
			if (!current || !current.owners.has(listener)) return;
			const live = current.owners.get(listener);
			current.owners.delete(listener);
			if (current.owners.size === 0) this.openWatches.delete(slot);
			live?.();
		};
	}

	private ensureActive(): void {
		if (this._released) throw new Error("Session handle was released");
	}

	/** Stop live delivery without releasing the handle (ADR 17): the demand is
	 * retained for resume, server watches and observation are dropped, queued
	 * and later frames are ignored, and the metadata becomes explicitly
	 * suspended. */
	suspend(): void {
		if (this._released || this.suspended) return;
		this.suspended = true;
		this.retainDemand();
		this.stopLiveDemand();
		this.metadata = { ...this.metadata, freshness: "suspended" };
	}

	/** A transport loss ends this client's ability to resume: the caller
	 * replaces the closed transport with a new persistence instance, so
	 * retained demand would have no consumer. The handle stays readable. */
	markDisconnected(): void {
		if (this._released) return;
		this.suspended = true;
		this.stopLiveDemand();
		this.metadata = { ...this.metadata, freshness: "disconnected" };
	}

	/** Record every live watch as retained demand, then stop it. */
	private retainDemand(): void {
		for (const [slot, open] of this.openWatches) {
			const demand = this.suspendedWatches.get(slot);
			if (demand) {
				for (const listener of open.owners.keys()) demand.listeners.add(listener);
			} else {
				this.suspendedWatches.set(slot, {
					reference: open.reference,
					key: open.key,
					listeners: new Set(open.owners.keys()),
				});
			}
		}
	}

	private stopLiveDemand(): void {
		for (const open of this.openWatches.values()) {
			for (const release of open.owners.values()) release();
		}
		this.openWatches.clear();
		if (this.observeId) void this.client.unobserve(this.observeId);
		this.observeId = null;
		this.observePending = null;
		this.queuedTransactions.length = 0;
	}

	/** Resume under a fresh generation: re-register observation (whose snapshot
	 * replaces anything missed) and re-acquire retained demand, which starts a
	 * new baseline even for a cached partial. An entry sealed while coverage
	 * was suspended resolves directly to its final value or removal. */
	async resume(): Promise<void> {
		if (this._released || !this.suspended) return;
		this.suspended = false;
		const retained = [...this.suspendedWatches];
		this.suspendedWatches.clear();
		await this.ensureObserving().catch(() => {
			// Offline at resume: the retained snapshot stands and the metadata no
			// longer claims current coverage; re-acquisition reports its own
			// failures per slot.
			this.metadata = { ...this.metadata, freshness: "disconnected" };
		});
		for (const [slot, demand] of retained) {
			if (this._released) return;
			const current = this.index.find((reference) => reference.id === demand.reference.id);
			if (!current) {
				for (const listener of [...demand.listeners]) {
					try {
						listener({ state: "removed" });
					} catch {
						// Isolated.
					}
				}
				continue;
			}
			if (current.state === "sealed") {
				const result = await this.fetchPayload(current, demand.key);
				for (const listener of [...demand.listeners]) {
					try {
						listener(result);
					} catch {
						// Isolated.
					}
				}
				continue;
			}
			for (const listener of demand.listeners) this.acquireWatch(slot, current, demand.key, listener);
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
		for (const open of this.openWatches.values()) {
			for (const release of open.owners.values()) release();
		}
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
		/** Canonical JSON of the last value delivered per slot: the base a
		 * splice applies to (ADR 17 incremental payload delivery). */
		const baselines = new Map<string, string>();
		const hub: SessionWatchHub = {
			watchIds,
			registry: createWatchRegistry({
				start: async (entryId, key) => {
					const slot = slotKey(entryId, key);
					// A fresh boundary, even over a cached partial: the delta chain
					// restarts from whatever this reply carries.
					baselines.delete(slot);
					const reply = await client.watchPayload(address.projectId, address.stem, entryId, key);
					if (!reply.ok) {
						return {
							result: { state: "failed" as const, revision: 0, error: errorOf(reply) },
							live: false,
						};
					}
					const body = reply as unknown as WatchReply;
					watchIds.set(slot, body.watchId);
					if (body.result.state === "available") baselines.set(slot, canonicalJson(body.result.value));
					return { result: body.result, live: body.live === true };
				},
				stop: (entryId, key) => {
					const slot = slotKey(entryId, key);
					baselines.delete(slot);
					const id = watchIds.get(slot);
					if (!id) return;
					watchIds.delete(slot);
					void client.unwatchPayload(id);
				},
			}),
			deliver(frame) {
				const slot = slotKey(frame.entryId, frame.key);
				const id = watchIds.get(slot);
				if (!id || id !== frame.watchId) return;
				if (frame.delta) {
					// Reconstruct against the value this owner already holds. A base
					// mismatch (a dropped or reordered frame) is dropped rather than
					// producing a wrong body: the slot's terminal delivery still
					// carries its final value.
					const previous = baselines.get(slot);
					const delta = frame.delta;
					if (previous === undefined || previous.length !== delta.base) return;
					const next = previous.slice(0, delta.at) + delta.insert + previous.slice(delta.at + delta.remove);
					if (next.length !== delta.length) return;
					let value: JsonValue;
					try {
						value = JSON.parse(next) as JsonValue;
					} catch {
						return;
					}
					if (!frame.terminal) baselines.set(slot, next);
					hub.registry.deliver(
						frame.entryId,
						frame.key,
						{ state: "available", revision: delta.revision, value },
						frame.terminal === true,
					);
					return;
				}
				const result = frame.result;
				if (!result) return;
				if (result.state === "available") baselines.set(slot, canonicalJson(result.value));
				if (frame.terminal === true || result.state !== "available") baselines.delete(slot);
				hub.registry.deliver(frame.entryId, frame.key, result, frame.terminal === true);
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

	/** Live handles per session: selection ownership belongs to the persistence
	 * instance, so releasing the selected handle promotes another owner of the
	 * same session instead of detaching it (ADR 17). */
	const handlesBySession = new Map<string, Set<Handle>>();

	/** Creation operation ids must be unique across instances, tabs, and
	 * reloads: the daemon keys receipts by this id for its whole lifetime, so an
	 * instance-local counter would collide with another client's operation. */
	const uniqueOperationId = (): string => {
		const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
		if (cryptoApi?.randomUUID) return `creation-${cryptoApi.randomUUID()}`;
		return `creation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
	};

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
			// Releasing the selected handle preserves the session's other owners:
			// a surviving owner inherits the unchanged attachment (its selection
			// identity and command binding stand), and only the last owner detaches —
			// without cancelling the run (ADR 17).
			const owners = handlesBySession.get(sessionId);
			owners?.delete(handle);
			if (selected === handle) {
				const successor = owners?.values().next().value ?? null;
				if (successor && !successor.released) {
					selected = successor;
					// A suspended successor resumes under a fresh boundary; observation
					// is session-scoped, so it needs no re-attachment.
					void successor.resume();
				} else {
					selected = null;
					selectionId = null;
					selectionState = { state: "none" };
					void client.detach();
				}
			}
		});
		const sessionOwners = handlesBySession.get(sessionId);
		if (sessionOwners) sessionOwners.add(handle);
		else handlesBySession.set(sessionId, new Set([handle]));
		return handle;
	};

	/** The serialized selection task (ADR 17): `selectSession` runs it at the
	 * queue tail; a reservation runs the same body at its reserved position. */
	const selectionAttempt =
		(session: SessionHandle | null): (() => Promise<SelectionResult>) =>
		async () => {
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
				const sawBarrier = barrierSeen;
				pendingBarrier = null;
				inFlightSelection = null;
				if (sawBarrier) {
					// The barrier already committed the swap; a lost reply does not
					// make the outcome unknown.
					return adoptCommitted(operationId, previous, session as Handle);
				}
				selectionState = { state: "unconfirmed", operationId, previous, target: session as Handle };
				return {
					state: "unconfirmed" as const,
					error: error instanceof Error ? error.message : String(error),
					previous,
				};
			}
			pendingBarrier = null;
			inFlightSelection = null;
			if (!reply.ok) {
				// The host answered: the attempt never committed, so the previous
				// selection stands. A definitive error is not an unknown outcome.
				restorePrevious();
				return { state: "failed" as const, error: errorOf(reply), previous };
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
				selectionState = { state: "unconfirmed", operationId, previous, target: session as Handle };
				return {
					state: "unconfirmed" as const,
					error: "Selection committed without its initial sync",
					previous,
				};
			}
			// Committed with its barrier: adopt the target.
			return adoptCommitted(operationId, previous, session as Handle);
		};

	const serialize = <T>(task: () => Promise<T>): Promise<T> => {
		const run = selectionQueue.then(task, task);
		selectionQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	/** Reserve the next selection-queue position (ADR 17): the position holds
	 * the queue — later selections wait behind it — until it is filled with a
	 * selection task or cancelled. Create-and-select reserves at initiation so
	 * a navigation issued during admission cannot overtake the creation's
	 * selection; a pre-admission rejection or unknown outcome cancels it. */
	const reserveSelection = (): SelectionReservation => {
		let openGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		let filled: (() => Promise<SelectionResult>) | null = null;
		let settled = false;
		const occupy = (): Promise<SelectionResult | undefined> => gate.then(() => (filled ? filled() : undefined));
		const entry = selectionQueue.then(occupy, occupy);
		selectionQueue = entry.then(
			() => undefined,
			() => undefined,
		);
		return {
			select(session) {
				if (settled) return Promise.reject(new Error("Selection reservation was already settled"));
				settled = true;
				filled = selectionAttempt(session);
				openGate();
				return entry as Promise<SelectionResult>;
			},
			cancel() {
				if (settled) return;
				settled = true;
				openGate();
			},
		};
	};

	// The barrier: the selection push naming our operation (ADR 17).
	client.addPushListener((msg) => {
		const frame = msg as unknown as { kind?: string; selectionId?: string | null };
		if (frame.kind !== "selection") return;
		if (frame.selectionId === undefined || frame.selectionId === null) return;
		if (pendingBarrier?.operationId === frame.selectionId) {
			pendingBarrier.seen();
			return;
		}
		if (selectionState.state === "unconfirmed" && selectionState.operationId === frame.selectionId) {
			// The barrier naming our attempt is itself server evidence of
			// commitment (ADR 17): the fence clears on it, never on a local guess.
			const { previous, target } = selectionState;
			void adoptCommitted(frame.selectionId, previous as Handle | null, target as Handle | null).catch(() => {
				// A failed adoption leaves the fence standing for resolveSelection.
			});
		}
	});

	/** Commit an outcome whose evidence has arrived — the barrier, or a
	 * `currentSelection` reply naming our operation: suspend the previous
	 * handle, resume the target under a fresh boundary, and publish the new
	 * active selection. A released target is undone (after-commit cancel). */
	const adoptCommitted = async (
		operationId: string,
		previous: Handle | null,
		target: Handle | null,
	): Promise<SelectionResult> => {
		if (!target || target.released) {
			await client.cancelSelection(operationId);
			previous?.suspend();
			selected = null;
			selectionId = null;
			selectionState = { state: "none" };
			return { state: "cancelled", stage: "after_commit", previous };
		}
		previous?.suspend();
		await target.resume();
		selected = target;
		generation++;
		selectionId = operationId;
		selectionState = { state: "active", session: target, generation, selectionId };
		return { state: "selected", session: target, generation };
	};

	// A transport loss ends live coverage. A lost in-flight selection becomes
	// unconfirmed: the host may have committed while the answer was in flight.
	client.addDisconnectListener(() => {
		if (pendingBarrier) {
			// An attempt was in flight when the transport dropped: its outcome is
			// unknown, and the previously selected handle stays readable but stale.
			const previous = selected;
			selectionState = {
				state: "unconfirmed",
				operationId: pendingBarrier.operationId,
				previous,
				target: inFlightSelection?.target ?? null,
			};
			previous?.markDisconnected();
			return;
		}
		if (selectionState.state === "active") selected?.markDisconnected();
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
			return serialize(async (): Promise<SelectionResult | null> => {
				if (selectionState.state !== "unconfirmed") return null;
				const unconfirmed = selectionState;
				// Server evidence: what actually owns the attachment. A transport that
				// cannot answer leaves the fence standing — never a local guess.
				let reply: RpcReply;
				try {
					reply = await client.currentSelection();
				} catch (error) {
					return {
						state: "unconfirmed" as const,
						error: error instanceof Error ? error.message : String(error),
						previous: unconfirmed.previous,
					};
				}
				const stateNow = selectionState as SelectionState;
				if (stateNow.state !== "unconfirmed") {
					// The barrier naming our attempt arrived while the query was in
					// flight and already cleared the fence.
					return stateNow.state === "active"
						? {
								state: "selected" as const,
								session: stateNow.session,
								generation: stateNow.generation,
							}
						: null;
				}
				if (!reply.ok) {
					return { state: "unconfirmed" as const, error: errorOf(reply), previous: unconfirmed.previous };
				}
				const body = reply as unknown as CurrentSelectionReply;
				const owner = body.selectionId ?? null;
				const attached = body.session ?? null;
				if (owner === unconfirmed.operationId) {
					// Our attempt committed. Adopt the target on this evidence.
					return adoptCommitted(
						unconfirmed.operationId,
						unconfirmed.previous as Handle | null,
						unconfirmed.target as Handle | null,
					);
				}
				if ((body.pending ?? []).includes(unconfirmed.operationId)) {
					// The host is still preparing our attempt: the outcome is genuinely
					// unknown, and only its barrier (or a later reconciliation) may clear
					// the fence.
					return {
						state: "unconfirmed" as const,
						error: "Selection attempt is still in flight",
						previous: unconfirmed.previous,
					};
				}
				// The attempt did not commit. Reconcile to what the host holds: the
				// previous selection when its attachment survived, else nothing.
				const previous = unconfirmed.previous as Handle | null;
				if (
					previous &&
					!previous.released &&
					attached !== null &&
					attached.sessionId === previous.ref.sessionId &&
					owner !== null
				) {
					selected = previous;
					selectionId = owner;
					selectionState = { state: "active", session: previous, generation, selectionId: owner };
					// Refresh under a fresh boundary: the handle was marked disconnected.
					void previous.resume();
					return { state: "selected" as const, session: previous, generation };
				}
				previous?.suspend();
				selected = null;
				selectionId = null;
				selectionState = { state: "none" };
				return { state: "detached" as const, previous };
			});
		},

		selectSession(session) {
			return serialize(selectionAttempt(session));
		},

		reserveSelection,

		createSession(projectId: string, firstPrompt: FirstPrompt, createOptions?: CreateSessionOptions) {
			const operationId = uniqueOperationId();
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
