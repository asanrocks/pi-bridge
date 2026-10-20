// ============================================================================
// Conversation publisher (ADR 17) — the host's explicit lifecycle.
//
// Owns the authoritative persistence view of one Activation: sealed references
// with content revisions, pending references with monotonic revisions, and the
// ordered observation transactions derived from them. Fingerprints are computed
// once per sealed entry and the prefix chain is extended, never rehashed, so a
// long session costs one hash per new entry rather than one per read.
//
// Delivery is deferred: `update` only marks the view dirty, and a drain
// computes the diff against what was actually delivered. A burst that starts,
// updates, and seals an entry before delivery therefore emits one coherent
// transaction, and a paused publisher computes nothing until released.
// ============================================================================

import type {
	Entry,
	EntryReference,
	EntrySnapshot,
	IndexDeltaObservation,
	IndexObservation,
	IndexOp,
	JsonValue,
	ObservationChange,
	PayloadDelta,
	PayloadKey,
	PayloadResult,
	PayloadValue,
	PrefixFingerprint,
	RepresentationFingerprint,
	RepresentationVersion,
	SealedEntryReference,
	SessionMetadata,
} from "../core/index.ts";
import {
	canonicalJson,
	descriptionOf,
	payloadAt,
	payloadKeysOf,
	pendingReference,
	prefixFingerprint,
	REPRESENTATION_VERSION,
	representationFingerprint,
	sealedReference,
} from "../core/index.ts";
import { resolvePayload } from "./persistence.ts";

/** One coherent delivery: every change belongs to the same drained state.
 * `version` names the publisher state the changes were computed from, so a
 * client that applied a newer snapshot can drop the transaction. */
export interface PersistenceTransaction {
	readonly version: number;
	readonly changes: readonly ObservationChange[];
}

/** One stated revision and the reference it belongs to. Read together so a
 * client can validate a payload reply against what it asked for. */
export interface PayloadReply {
	readonly result: PayloadResult;
	/** The authoritative reference now, or null when the entry is gone. */
	readonly reference: EntryReference | null;
}

/** Work actually performed, so a test can tell deferred computation from a
 * merely delayed queue of already-computed frames. */
export interface PersistenceStats {
	/** Representation hashes computed (one per newly sealed representation). */
	representationHashes: number;
	/** Prefix-chain links computed (one per newly sealed entry). */
	prefixLinks: number;
	/** Times the cached chain was discarded and rebuilt from an earlier point. */
	prefixRecomputations: number;
	/** Computed transactions delivered to at least one subscriber. */
	transactions: number;
	/** Changes included in delivered transactions. */
	changes: number;
	/** JSON bytes handed to subscribers (an approximation of copied bytes). */
	emittedBytes: number;
}

export interface ConversationPublisher {
	/** Record the canonical entries after a Document change. Cheap: marks the
	 * view dirty and schedules delivery; computes nothing yet. */
	update(entries: readonly Entry[]): void;
	/** Supply the session's mutable current values (ADR 17 metadata): the
	 * source is read at drain time and diffed against what was delivered, so a
	 * status-only change (streaming flip, steer queue, in-flight anchors)
	 * publishes one metadata change without re-deriving the index. Null (no
	 * source, or the ref not yet assigned) publishes nothing. */
	setMetadataSource(source: (() => SessionMetadata | null) | null): void;
	/** Mark the view dirty without new entries — a metadata-only change (leaf
	 * move, recovery kind). Cheap like `update`; nothing is computed yet. */
	refreshMetadata(): void;
	/** Terminal ids that will never seal (ADR 17 abandonment). */
	abandon(entryIds: readonly string[]): void;
	/** The source store failed; pending entries end here. */
	fail(error: string): void;
	/** Record a payload value handed to a subscriber, so a seal can publish its
	 * authoritative replacement or removal. Returns the incremental delivery
	 * for this value when it is cheaper than the value itself, or null when the
	 * whole value must be sent (a new baseline, or a change that is not a
	 * prefix/suffix edit). */
	recordDelivered(entryId: string, key: PayloadKey, value: JsonValue): PayloadDelta | null;

	subscribe(listener: (transaction: PersistenceTransaction) => void): () => void;
	/** Stop computing until released (a stalled subscriber). Updates still mark
	 * the view dirty; nothing is hashed or diffed meanwhile. */
	hold(): void;
	release(): void;
	/** Compute and deliver any pending changes. Idempotent and reentrant-safe. */
	drain(): Promise<void>;
	/** One coherent snapshot: the complete index and the version it describes. */
	snapshot(): Promise<{ version: number; index: readonly EntryReference[] }>;

	/** The complete current index (sealed references in file order, then
	 * pending references). */
	references(): Promise<readonly EntryReference[]>;
	/** Descriptions for the requested ids (all when omitted). */
	snapshots(entryIds?: readonly string[]): Promise<readonly EntrySnapshot[]>;
	/** One stated revision; never subscribes. The reference is read in the same
	 * step, so a caller validating a reply cannot observe a torn entry state. */
	payload(entryId: string, key?: PayloadKey): Promise<PayloadReply>;
	stats(): PersistenceStats;
}

interface PendingState {
	readonly entry: Entry;
	readonly revision: number;
}

interface Chain {
	readonly refs: readonly SealedEntryReference[];
	/** The exact entry object each reference was derived from, so a content
	 * change under an unchanged id/ordinal is detected rather than reused. */
	readonly entries: readonly Entry[];
}

const EMPTY_CHAIN: Chain = { refs: [], entries: [] };

export interface ConversationPublisherOptions {
	readonly sessionId: string;
	readonly version?: RepresentationVersion;
	/** Schedule delivery after `update`. Default: one coalescing timer per
	 * `coalesceMs`. Passing `null` leaves scheduling to `drain()`
	 * (deterministic tests). */
	readonly schedule?: ((drain: () => Promise<void>) => void) | null;
	/** Delivery window in milliseconds: a burst of updates produces one
	 * transaction per window instead of one per update. Terminal changes
	 * (failure, abandonment) bypass it. Default `DEFAULT_COALESCE_MS`. */
	readonly coalesceMs?: number;
	/** A previously derived chain to adopt for entries that still line up by id
	 * and position, so a reopened session is not re-hashed from scratch. Only
	 * pass a chain validated against the same durable history (see
	 * `host/fingerprint-cache.ts`). */
	readonly seedChain?: readonly SealedEntryReference[];
	/** Called after a drain that changed the sealed chain. */
	readonly onChain?: (refs: readonly SealedEntryReference[]) => void;
}

/** Delivery cadence: fine enough to stream smoothly, coarse enough that a
 * token cadence does not become a frame cadence. */
export const DEFAULT_COALESCE_MS = 16;

export function createConversationPublisher(options: ConversationPublisherOptions): ConversationPublisher {
	const sessionId = options.sessionId;
	const representationVersion = options.version ?? REPRESENTATION_VERSION;
	const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
	/** At most one pending timer: a burst updates the view and schedules nothing
	 * more until the window closes. */
	let timer: ReturnType<typeof setTimeout> | null = null;
	const schedule =
		options.schedule === null
			? null
			: (options.schedule ??
				((drain) => {
					if (timer !== null) return;
					timer = setTimeout(() => {
						timer = null;
						void drain();
					}, coalesceMs);
				}));

	// ── Current view ──────────────────────────────────────────────────────
	let entries: readonly Entry[] = [];
	let chain: Chain = EMPTY_CHAIN;
	const fingerprints = new WeakMap<
		Entry,
		{ version: RepresentationVersion; fingerprint: RepresentationFingerprint }
	>();
	let pending = new Map<string, PendingState>();
	let currentIndex: readonly EntryReference[] = [];
	let currentSealed = new Map<string, SealedEntryReference>();
	let currentPending = new Map<string, PendingState>();

	// ── Delivered baseline ────────────────────────────────────────────────
	let deliveredIndex: readonly EntryReference[] | null = null;
	/** Canonical JSON of the last delivered metadata, or null before the first. */
	let deliveredMetadata: string | null = null;
	/** The session's mutable current values, read at drain time (ADR 17). */
	let metadataSource: (() => SessionMetadata | null) | null = null;
	/** Sealed description revision emitted per entry id. */
	let deliveredSealed = new Map<string, RepresentationFingerprint>();
	/** Pending entry object whose description was emitted. */
	let deliveredPending = new Map<string, Entry>();
	/** Shape of each pending description actually emitted, without the fields
	 * that only travel with the reference (`revision`) or that change on every
	 * streamed token (`preview`, `hasText`). A growing body must not resend a
	 * description per token: decoding needs the layout and the fields, and a
	 * text block's appearance is itself a layout change. */
	let deliveredPendingShapes = new Map<string, string>();
	/** Payload values handed to subscribers, per entry id and key, stored as
	 * canonical JSON: an in-place upstream mutation after hand-off can neither
	 * rewrite the retained baseline nor suppress a needed seal replacement
	 * (ADR 17 snapshot ownership). */
	const deliveredValues = new Map<string, Map<PayloadKey, string>>();

	// ── Delivery control ──────────────────────────────────────────────────
	const subscribers = new Set<(transaction: PersistenceTransaction) => void>();
	/** Monotonic state version. Bumped by every recorded change; a transaction
	 * names the version it was computed from. */
	let version = 0;
	let dirty = false;
	let more = false;
	let holdDepth = 0;
	let inFlight: Promise<void> | null = null;
	const abandoned = new Set<string>();
	let failure: string | null = null;
	let failureDelivered = false;
	/** Adopted on the first chain build: the seed is matched against the actual
	 * entries (id and position) and dropped where it stops lining up. */
	let pendingSeed: readonly SealedEntryReference[] | null = options.seedChain ?? null;
	const counters: PersistenceStats = {
		representationHashes: 0,
		prefixLinks: 0,
		prefixRecomputations: 0,
		transactions: 0,
		changes: 0,
		emittedBytes: 0,
	};

	const markDirty = (): void => {
		version++;
		dirty = true;
		more = true;
		if (holdDepth === 0 && schedule) schedule(drain);
	};

	// ── Derivation ────────────────────────────────────────────────────────

	async function fingerprintOf(entry: Entry): Promise<RepresentationFingerprint> {
		const cached = fingerprints.get(entry);
		if (cached && cached.version === representationVersion) return cached.fingerprint;
		const fingerprint = await representationFingerprint(entry, representationVersion);
		counters.representationHashes++;
		fingerprints.set(entry, { version: representationVersion, fingerprint });
		return fingerprint;
	}

	/** Extend the cached chain with any newly sealed entries. The cached prefix
	 * is reused when ids and ordinals still line up; a rewritten history
	 * truncates to the first divergence and re-extends from there. */
	async function buildChain(sealedEntries: readonly Entry[]): Promise<Chain> {
		if (pendingSeed !== null) {
			const seed = pendingSeed;
			pendingSeed = null;
			const refs: SealedEntryReference[] = [];
			const entries: Entry[] = [];
			for (let i = 0; i < Math.min(seed.length, sealedEntries.length); i++) {
				const known = seed[i] as SealedEntryReference;
				const entry = sealedEntries[i] as Entry;
				if (known.id !== entry.id || known.ord !== entry.ord) break;
				refs.push(known);
				entries.push(entry);
			}
			chain = { refs, entries };
		}
		let keep = 0;
		const cached = chain.refs;
		const cachedEntries = chain.entries;
		while (keep < cached.length && keep < sealedEntries.length) {
			const known = cached[keep] as SealedEntryReference;
			const entry = sealedEntries[keep] as Entry;
			if (known.id !== entry.id || known.ord !== entry.ord) break;
			// Identity, not just id: a reconcile may replace an entry object with a
			// different value under the same position.
			if (cachedEntries[keep] !== entry) break;
			keep++;
		}
		if (keep < cached.length) counters.prefixRecomputations++;
		const refs: SealedEntryReference[] = cached.slice(0, keep);
		const keptEntries: Entry[] = cachedEntries.slice(0, keep);
		let head: PrefixFingerprint | null = keep > 0 ? (refs[keep - 1] as SealedEntryReference).prefix : null;
		for (let i = keep; i < sealedEntries.length; i++) {
			const entry = sealedEntries[i] as Entry;
			const ord = entry.ord as number;
			const representation = await fingerprintOf(entry);
			head = await prefixFingerprint(sessionId, head, ord, entry.id, representation, representationVersion);
			counters.prefixLinks++;
			refs.push(sealedReference(entry, ord, representation, head));
			keptEntries.push(entry);
		}
		chain = { refs, entries: keptEntries };
		return chain;
	}

	function pendingRevisions(entriesWithoutOrd: readonly Entry[]): Map<string, PendingState> {
		const next = new Map<string, PendingState>();
		for (const entry of entriesWithoutOrd) {
			const previous = pending.get(entry.id);
			// Identity is the change signal: a streamed update replaces the
			// entry object, while an unchanged entry keeps its revision.
			const revision =
				previous === undefined ? 0 : previous.entry === entry ? previous.revision : previous.revision + 1;
			next.set(entry.id, { entry, revision });
		}
		return next;
	}

	function sameIndex(left: readonly EntryReference[] | null, right: readonly EntryReference[]): boolean {
		if (left === null || left.length !== right.length) return false;
		for (let i = 0; i < right.length; i++) {
			const a = left[i] as EntryReference;
			const b = right[i] as EntryReference;
			if (a.id !== b.id) return false;
			if (a.state !== b.state) return false;
			if (a.state === "sealed" && b.state === "sealed" && (a.ord !== b.ord || a.prefix !== b.prefix)) return false;
			if (a.state === "pending" && b.state === "pending" && a.revision !== b.revision) return false;
		}
		return true;
	}

	/** True when two sealed references are the same immutable value. Compared
	 * field by field: re-encoding two indexes to compare them would cost the
	 * bytes this delta exists to avoid. */
	function sameReference(left: EntryReference, right: EntryReference): boolean {
		return (
			left.id === right.id &&
			left.kind === right.kind &&
			left.role === right.role &&
			left.parentId === right.parentId &&
			left.timestamp === right.timestamp &&
			left.state === right.state &&
			(left.state !== "sealed" ||
				(right.state === "sealed" &&
					left.ord === right.ord &&
					left.representation === right.representation &&
					left.prefix === right.prefix)) &&
			(left.state !== "pending" || (right.state === "pending" && left.revision === right.revision))
		);
	}

	/** Everything about a pending reference except its revision. */
	function samePendingBase(left: EntryReference, right: EntryReference): boolean {
		const { revision: _left, ...rest } = left as Extract<EntryReference, { state: "pending" }>;
		const { revision: _right, ...other } = right as Extract<EntryReference, { state: "pending" }>;
		return canonicalJson(rest as unknown as JsonValue) === canonicalJson(other as unknown as JsonValue);
	}

	/** Express `next` as steps from `previous`, or null when the change needs
	 * the complete index. A delta is only produced when the sealed prefix is
	 * unchanged and the pending region only appended, so applying the steps
	 * yields exactly `next`. */
	function indexOpsFor(
		previous: readonly EntryReference[],
		next: readonly EntryReference[],
	): readonly IndexOp[] | null {
		const previousSealed = previous.filter((reference) => reference.state === "sealed");
		const nextSealed = next.filter((reference) => reference.state === "sealed");
		const previousPending = previous.filter((reference) => reference.state === "pending");
		const nextPending = next.filter((reference) => reference.state === "pending");
		if (nextSealed.length < previousSealed.length) return null;
		for (let i = 0; i < previousSealed.length; i++) {
			const known = previousSealed[i] as EntryReference;
			const current = nextSealed[i] as EntryReference;
			if (!sameReference(known, current)) return null;
		}
		const previousById = new Map(previous.map((reference) => [reference.id, reference]));
		const nextById = new Map(next.map((reference) => [reference.id, reference]));

		const ops: IndexOp[] = [];
		for (const reference of previous) {
			if (nextById.has(reference.id)) continue;
			ops.push({ type: "remove", entryId: reference.id });
		}
		for (const reference of next) {
			const known = previousById.get(reference.id);
			if (known === undefined) {
				ops.push({ type: "add", reference });
				continue;
			}
			if (sameReference(known, reference)) continue;
			if (samePendingBase(known, reference) && reference.state === "pending" && known.state === "pending") {
				ops.push({ type: "revision", entryId: reference.id, revision: reference.revision });
				continue;
			}
			ops.push({ type: "replace", reference });
		}
		// Pending order is not semantic, but the client's array must still match
		// ours: a surviving pending entry may not be reordered behind a new one.
		const survivingPending = nextPending.filter((reference) => previousById.has(reference.id));
		const previousSurviving = previousPending.filter((reference) => nextById.get(reference.id)?.state === "pending");
		if (survivingPending.length !== previousSurviving.length) return null;
		for (let i = 0; i < survivingPending.length; i++) {
			if ((survivingPending[i] as EntryReference).id !== (previousSurviving[i] as EntryReference).id) return null;
		}
		return ops;
	}

	/** One delivered index change: the complete array when a delta cannot
	 * express it, otherwise the steps from what was already delivered. */
	function indexChange(index: readonly EntryReference[]): IndexObservation | IndexDeltaObservation {
		const ops = deliveredIndex === null ? null : indexOpsFor(deliveredIndex, index);
		return ops === null ? { type: "index", index } : { type: "index_delta", ops };
	}

	/** Authoritative replacement values and removals for one sealed entry. */
	function sealPayloads(entry: Entry, entryId: string): { values: PayloadValue[]; removedKeys: PayloadKey[] } {
		const handed = deliveredValues.get(entryId);
		deliveredValues.delete(entryId);
		if (!handed || handed.size === 0) return { values: [], removedKeys: [] };
		const finalKeys = new Set(payloadKeysOf(entry));
		const values: PayloadValue[] = [];
		const removedKeys: PayloadKey[] = [];
		for (const [key, handedJson] of handed) {
			if (!finalKeys.has(key)) {
				removedKeys.push(key);
				continue;
			}
			const final = payloadAt(entry, key);
			if (final === undefined) {
				removedKeys.push(key);
				continue;
			}
			if (canonicalJson(final) === handedJson) continue;
			values.push({ entryId, key, value: final });
		}
		return { values, removedKeys };
	}

	/** The splice that turns `previous` into `next`, or null when sending the
	 * whole value is no better. Both sides are canonical JSON, so the client
	 * reconstructs an exactly parseable value. */
	function valueSplice(previous: string, next: string, revision: number): PayloadDelta | null {
		let prefix = 0;
		const shortest = Math.min(previous.length, next.length);
		while (prefix < shortest && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
		let suffix = 0;
		while (
			suffix < shortest - prefix &&
			previous.charCodeAt(previous.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
		) {
			suffix++;
		}
		const remove = previous.length - prefix - suffix;
		const insert = next.slice(prefix, next.length - suffix);
		// A splice near the size of the value (a rewritten block) is not an
		// incremental delivery: send the value once instead of a same-size frame.
		if (insert.length + remove >= next.length) return null;
		return { revision, base: previous.length, at: prefix, remove, insert, length: next.length };
	}

	/** The stable part of a pending description: what a client must re-derive
	 * layout and fields, excluding the reference's revision and the per-token
	 * `preview`/`hasText` sugar read from sealed descriptions. */
	function pendingShape(description: ReturnType<typeof descriptionOf>): string {
		const { preview: _preview, hasText: _hasText, revision: _revision, ...rest } = description;
		return canonicalJson(rest as unknown as JsonValue);
	}

	async function compute(view: readonly Entry[]): Promise<readonly ObservationChange[]> {
		const changes: ObservationChange[] = [];
		if (failure !== null && !failureDelivered) {
			failureDelivered = true;
			changes.push({ type: "source_failure", error: failure });
			deliveredValues.clear();
		}

		const sealedBefore = currentIndex.filter((reference) => reference.state === "sealed").length;
		const sealedEntries: Entry[] = [];
		const unsealed: Entry[] = [];
		for (const entry of view) {
			if (entry.ord === undefined) unsealed.push(entry);
			else sealedEntries.push(entry);
		}
		sealedEntries.sort((a, b) => (a.ord as number) - (b.ord as number));

		const built = await buildChain(sealedEntries);
		const nextPending = pendingRevisions(unsealed);
		pending = nextPending;

		const index: EntryReference[] = [
			...built.refs,
			...unsealed.map((entry) => pendingReference(entry, (nextPending.get(entry.id) as PendingState).revision)),
		];
		const previousSealed = currentSealed;
		const previousPending = currentPending;
		const deliveredSealedBefore = deliveredSealed;
		const deliveredPendingBefore = deliveredPending;
		const sealed = new Map(built.refs.map((reference) => [reference.id, reference]));
		const sealedEntriesById = new Map(sealedEntries.map((entry) => [entry.id, entry]));
		const pendingEntriesById = new Map(unsealed.map((entry) => [entry.id, entry]));
		currentIndex = index;
		currentSealed = sealed;
		currentPending = nextPending;

		// Abandonment ends exposed pending ids that will never seal. The set is
		// consumed per id: a drain that computed against a stale view (an
		// abandonment landing while a drain was in flight) emits nothing for an
		// id still present in that view, so the id must survive for the next
		// drain — clearing unconditionally would silently drop the abandonment.
		const gone = [...abandoned].filter((id) => !pendingEntriesById.has(id) && !sealed.has(id));
		for (const id of gone) {
			abandoned.delete(id);
			deliveredValues.delete(id);
		}

		if (!sameIndex(deliveredIndex, index)) {
			changes.push(indexChange(index));
			deliveredIndex = index;
		}

		// Metadata is derived, not event-driven: read the source at drain time
		// and deliver only a real value change. A status-only change therefore
		// costs one canonical-JSON comparison, and a burst that flips streaming
		// on and off before delivery collapses to the final value.
		const metadata = metadataSource?.() ?? null;
		if (metadata !== null) {
			const encodedMetadata = canonicalJson(metadata as unknown as JsonValue);
			if (encodedMetadata !== deliveredMetadata) {
				changes.push({ type: "metadata", metadata });
				deliveredMetadata = encodedMetadata;
			}
		}

		// A pending entry that seals emits one seal transaction instead of an
		// availability change: final layout, replacements, and removals together.
		const sealedBySeal = new Set<string>();
		for (const reference of built.refs) {
			const entry = sealedEntriesById.get(reference.id);
			if (!entry) continue;
			if (deliveredPendingBefore.has(reference.id)) {
				sealedBySeal.add(reference.id);
				const { values, removedKeys } = sealPayloads(entry, reference.id);
				changes.push({
					type: "seal",
					reference,
					description: descriptionOf(entry, "sealed", 0, reference.representation),
					values,
					removedKeys,
				});
			} else if (deliveredSealedBefore.get(reference.id) !== reference.representation) {
				changes.push({
					type: "availability",
					entryId: reference.id,
					description: {
						state: "available",
						description: descriptionOf(entry, "sealed", 0, reference.representation),
					},
				});
			}
		}

		const pendingShapes = new Map<string, string>();
		for (const entry of unsealed) {
			const state = nextPending.get(entry.id) as PendingState;
			const description = descriptionOf(entry, "pending", state.revision, null);
			const shape = pendingShape(description);
			pendingShapes.set(entry.id, shape);
			if (deliveredPendingBefore.get(entry.id) === entry) continue;
			if (sealedBySeal.has(entry.id)) continue;
			if (deliveredPendingShapes.get(entry.id) === shape) {
				// Content-only progress: watches re-read, the index delta carries the
				// revision, and the description is unchanged.
				changes.push({ type: "pending", entryId: entry.id });
				continue;
			}
			changes.push({
				type: "availability",
				entryId: entry.id,
				description: { state: "available", description },
			});
		}
		deliveredPendingShapes = pendingShapes;

		// Descriptions that ended without a seal (store failure, history rewrite).
		for (const id of previousPending.keys()) {
			if (sealed.has(id) || pendingEntriesById.has(id) || gone.includes(id)) continue;
			if (!deliveredPendingBefore.has(id)) continue;
			changes.push({ type: "availability", entryId: id, description: null });
		}
		for (const id of previousSealed.keys()) {
			if (sealed.has(id)) continue;
			if (!deliveredSealedBefore.has(id)) continue;
			changes.push({ type: "availability", entryId: id, description: null });
		}

		const sealedGrew = built.refs.length !== sealedBefore;
		deliveredSealed = new Map(built.refs.map((reference) => [reference.id, reference.representation]));
		deliveredPending = new Map(unsealed.map((entry) => [entry.id, entry]));
		if (sealedGrew) options.onChain?.(built.refs);

		if (gone.length > 0) changes.push({ type: "abandoned", entryIds: gone });
		return changes;
	}

	async function runOnce(): Promise<void> {
		if (!dirty && abandoned.size === 0 && !(failure !== null && !failureDelivered)) return;
		// Capture the view and its version together: a later `update` during the
		// awaits below belongs to the next transaction, not this one.
		const at = version;
		const view = entries;
		dirty = false;
		more = false;
		const changes = await compute(view);
		if (changes.length === 0) return;
		const transaction: PersistenceTransaction = { version: at, changes };
		counters.transactions++;
		counters.changes += changes.length;
		counters.emittedBytes += JSON.stringify(changes).length;
		for (const listener of [...subscribers]) {
			try {
				listener(transaction);
			} catch {
				// A subscriber must never break the publisher or other subscribers.
			}
		}
	}

	async function drain(): Promise<void> {
		if (inFlight) {
			await inFlight;
			if (more) return drain();
			return;
		}
		if (holdDepth > 0) return;
		inFlight = (async () => {
			try {
				do {
					more = false;
					await runOnce();
				} while (more && holdDepth === 0);
			} finally {
				inFlight = null;
			}
		})();
		await inFlight;
	}

	async function ensureCurrent(): Promise<void> {
		await drain();
	}

	return {
		update(next) {
			entries = next;
			markDirty();
		},

		setMetadataSource(source) {
			metadataSource = source;
		},

		refreshMetadata() {
			markDirty();
		},

		abandon(entryIds) {
			if (entryIds.length === 0) return;
			for (const id of entryIds) abandoned.add(id);
			markDirty();
			// A terminal outcome is not a stream update: deliver it now.
			void drain();
		},

		fail(error) {
			failure = error;
			markDirty();
			void drain();
		},

		recordDelivered(entryId, key, value) {
			const encoded = canonicalJson(value);
			let slot = deliveredValues.get(entryId);
			if (!slot) {
				slot = new Map();
				deliveredValues.set(entryId, slot);
			}
			const previous = slot.get(key);
			slot.set(key, encoded);
			if (previous === undefined) return null;
			const reference = currentIndex.find((candidate) => candidate.id === entryId);
			const revision = reference?.state === "pending" ? reference.revision : 0;
			return valueSplice(previous, encoded, revision);
		},

		subscribe(listener) {
			subscribers.add(listener);
			return () => subscribers.delete(listener);
		},

		hold() {
			holdDepth++;
		},

		release() {
			if (holdDepth > 0) holdDepth--;
			if (holdDepth === 0) void drain();
		},

		drain,

		async snapshot() {
			await drain();
			// Read the version and the index together, after the drain settled.
			return { version, index: currentIndex };
		},

		async references() {
			await ensureCurrent();
			return currentIndex;
		},

		async snapshots(entryIds) {
			await ensureCurrent();
			const wanted = entryIds ? new Set(entryIds) : null;
			const byId = new Map(entries.map((entry) => [entry.id, entry]));
			const out: EntrySnapshot[] = [];
			for (const reference of currentIndex) {
				if (wanted && !wanted.has(reference.id)) continue;
				if (reference.state === "sealed") {
					const entry = byId.get(reference.id);
					if (!entry) continue;
					out.push({
						reference,
						description: descriptionOf(entry, "sealed", 0, reference.representation),
					});
				} else {
					const state = currentPending.get(reference.id);
					if (!state) continue;
					out.push({
						reference,
						description: descriptionOf(state.entry, "pending", reference.revision, null),
					});
				}
			}
			return out;
		},

		async payload(entryId, key) {
			await ensureCurrent();
			const entry = entries.find((candidate) => candidate.id === entryId);
			if (!entry) return { result: { state: "removed" }, reference: null };
			const reference = currentIndex.find((candidate) => candidate.id === entryId) ?? null;
			const revision = reference && reference.state === "pending" ? reference.revision : 0;
			const result = resolvePayload(entry, key);
			return {
				reference,
				result: result.state === "available" ? { ...result, revision } : result,
			};
		},

		stats() {
			return { ...counters };
		},
	};
}

/**
 * Map a Document field path used by the lazy `pull` verb to the payload slot it
 * delivers — moved to core (`payloadKeyOfFieldPath`); re-exported here for the
 * host's existing consumers.
 */
export { payloadKeyOfFieldPath } from "../core/index.ts";
