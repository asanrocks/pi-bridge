// ============================================================================
// Session record store (ADR 17) — browser-safe.
//
// The single owner of a session's *persisted* conversation records: the sealed
// index, final descriptions, and immutable payloads. It sits between the
// portable client and a `PersistenceStorage`, serializes writes per session,
// and never lets a storage failure corrupt the authoritative in-memory view.
//
// Write authorization is explicit. `authorize` runs once per server-validated
// snapshot: it reconciles the stored index with the history the server just
// confirmed, repairs stale membership, and establishes the baseline the next
// append builds on. A successful write extends that authorization; a conflict
// suspends index writes until the next `authorize`, and an old queued seal is
// never rebased onto a reloaded token.
// ============================================================================

import type {
	AuthorizeOutcome,
	DescriptionRecord,
	EntryDescription,
	EntryReference,
	IndexBaseline,
	IndexHead,
	IndexMutation,
	PayloadKey,
	PayloadRecord,
	PayloadValueRecord,
	PersistenceStorage,
	SealedEntryReference,
	SessionMetadata,
} from "./persistence.ts";
import { absentIndexHead } from "./persistence.ts";
import type { JsonValue, PrefixCursor } from "./types.ts";

export interface RecordStoreStats {
	/** Successful index writes (bootstrap, append, or repair). */
	indexWrites: number;
	/** Bootstrap/repair replacements. */
	indexRepairs: number;
	/** Conditional-write conflicts. */
	conflicts: number;
	/** Seals persisted. */
	seals: number;
	/** Seals whose index reference was already persisted; only their final
	 * descriptions/payloads were written. */
	redundantSeals: number;
	/** Seals buffered while no write was authorized (bootstrap or conflict). */
	bufferedSeals: number;
	/** Seals dropped because index writes were suspended. */
	skipped: number;
	/** Writes that raised a storage error (the head did not advance). */
	failedWrites: number;
	/** Descriptions served from storage / fetched over the wire. */
	cachedDescriptions: number;
	networkDescriptions: number;
	/** Payloads served from storage / fetched over the wire. */
	cachedPayloads: number;
	networkPayloads: number;
}

export interface RestoredSession {
	readonly head: IndexHead;
	readonly references: readonly SealedEntryReference[];
	/** A resumable cursor when the stored prefix is non-empty. */
	readonly cursor: PrefixCursor | null;
}

export interface SealRecord {
	readonly reference: SealedEntryReference;
	readonly description: EntryDescription;
	/** Authoritative replacements for keys handed to a subscriber while pending. */
	readonly values: readonly { readonly key: PayloadKey; readonly value: JsonValue }[];
	/** Keys the final layout no longer contains. */
	readonly removedKeys: readonly PayloadKey[];
}

export type SealOutcome = "committed" | "redundant" | "buffered" | "conflict" | "skipped" | "failed";

export interface SessionRecordStore {
	/** The persisted index, or null when nothing was stored. */
	restore(sessionId: string): Promise<RestoredSession | null>;
	/** Read the current storage state. Callers take this *before* requesting a
	 * server snapshot, so authorization can reject a snapshot that a later
	 * writer has already superseded. */
	baseline(sessionId: string): Promise<IndexBaseline>;
	/** Reconcile the stored index with a server-validated snapshot and grant a
	 * write authorization boundary. Passing the pre-query `baseline` makes the
	 * reconciliation conditional on storage being unchanged since that read. */
	authorize(sessionId: string, index: readonly EntryReference[], baseline?: IndexBaseline): Promise<AuthorizeOutcome>;
	/** Persist one sealed entry. Only final values are stored; a suspended store
	 * drops the write and keeps its in-memory values readable. A storage error
	 * is reported, never thrown, and never advances the persisted head. */
	recordSeal(sessionId: string, seal: SealRecord): Promise<SealOutcome>;

	readDescription(
		sessionId: string,
		entryId: string,
		representation: SealedEntryReference["representation"],
	): Promise<EntryDescription | null>;
	/** Batch variant: one storage round trip for a whole read set. */
	readDescriptions(
		sessionId: string,
		references: readonly SealedEntryReference[],
	): Promise<readonly EntryDescription[]>;
	/** Batch variant of `recordDescription`. */
	recordDescriptions(
		sessionId: string,
		entries: readonly { readonly reference: SealedEntryReference; readonly description: EntryDescription }[],
	): Promise<void>;
	/** Persist one fetched final description (a sealed entry's metadata). */
	recordDescription(sessionId: string, reference: SealedEntryReference, description: EntryDescription): Promise<void>;
	readPayload(
		sessionId: string,
		entryId: string,
		representation: SealedEntryReference["representation"],
		key: PayloadKey,
	): Promise<JsonValue | undefined>;
	/** Batch variant: every stored value of the requested slots, keyed by
	 * `(entryId, representation, key)`. */
	readPayloads(
		sessionId: string,
		requests: readonly { readonly reference: SealedEntryReference; readonly key: PayloadKey }[],
	): Promise<readonly PayloadValueRecord[]>;
	/** Batch variant of `putPayload` (one storage round trip). */
	putPayloads(
		sessionId: string,
		entries: readonly {
			readonly reference: SealedEntryReference;
			readonly key: PayloadKey;
			readonly value: JsonValue;
		}[],
	): Promise<void>;
	/** Persist one authoritative final payload (a sealed entry's value). */
	putPayload(
		sessionId: string,
		entryId: string,
		representation: SealedEntryReference["representation"],
		key: PayloadKey,
		value: JsonValue,
	): Promise<void>;

	head(sessionId: string): IndexHead | null;
	isSuspended(sessionId: string): boolean;
	/** Metadata is a hint (ADR 17): best-effort, network-free reads, never part
	 * of the index. A storage error is swallowed, not propagated. */
	readMetadataHint(sessionId: string): Promise<SessionMetadata | null>;
	putMetadataHint(metadata: SessionMetadata): Promise<void>;

	/** Await every queued write (tests and ordered shutdown). */
	flush(): Promise<void>;
	stats(): RecordStoreStats;
}

export interface SessionRecordStoreOptions {
	readonly storage: PersistenceStorage;
}

interface SessionState {
	/** Server-validated sealed history at the last authorization boundary. */
	received: SealedEntryReference[];
	/** Head of the persisted chain (null before the first read/write). */
	persisted: IndexHead | null;
	authorized: boolean;
	suspended: boolean;
	/** Seals received before authorization, or during a conflict, awaiting a
	 * validated chain to extend. Never written while unauthorized. */
	pendingSeals: SealRecord[];
}

export function createSessionRecordStore(options: SessionRecordStoreOptions): SessionRecordStore {
	const { storage } = options;
	const sessions = new Map<string, SessionState>();
	/** Per-session write chain: bootstrap and seals never interleave. */
	const chains = new Map<string, Promise<void>>();
	const counters: RecordStoreStats = {
		indexWrites: 0,
		indexRepairs: 0,
		conflicts: 0,
		seals: 0,
		redundantSeals: 0,
		bufferedSeals: 0,
		skipped: 0,
		failedWrites: 0,
		cachedDescriptions: 0,
		networkDescriptions: 0,
		cachedPayloads: 0,
		networkPayloads: 0,
	};

	const stateOf = (sessionId: string): SessionState => {
		let state = sessions.get(sessionId);
		if (!state) {
			state = { received: [], persisted: null, authorized: false, suspended: false, pendingSeals: [] };
			sessions.set(sessionId, state);
		}
		return state;
	};

	/** Serialize per session; a failed task does not poison the chain. */
	const enqueue = <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
		const previous = chains.get(sessionId) ?? Promise.resolve();
		const next = previous.then(task, task);
		chains.set(
			sessionId,
			next.then(
				() => undefined,
				() => undefined,
			),
		);
		return next;
	};

	const sealedOf = (index: readonly EntryReference[]): SealedEntryReference[] =>
		index.filter((reference): reference is SealedEntryReference => reference.state === "sealed");

	const writeIndex = async (
		state: SessionState,
		sessionId: string,
		mutation: IndexMutation,
	): Promise<"committed" | "conflict"> => {
		const expected = state.persisted ?? absentIndexHead(sessionId);
		const result = await storage.writeIndex(expected, mutation);
		if (result.state === "committed") {
			state.persisted = result.head;
			counters.indexWrites++;
			state.suspended = false;
			return "committed";
		}
		// The losing writer changes nothing and does not retry against the winner.
		counters.conflicts++;
		state.suspended = true;
		state.persisted = result.winning?.head ?? absentIndexHead(sessionId);
		return "conflict";
	};

	/** Same head identity: every CAS field participates, so a read that missed
	 * any advance does not authorize a write. */
	const sameHead = (left: IndexHead, right: IndexHead): boolean =>
		left.token === right.token &&
		left.present === right.present &&
		left.count === right.count &&
		left.prefix === right.prefix;

	const headOfStored = (stored: Awaited<ReturnType<PersistenceStorage["readIndex"]>>, sessionId: string): IndexHead =>
		stored ? stored.head : absentIndexHead(sessionId);

	const authorizeInner = async (
		sessionId: string,
		state: SessionState,
		received: SealedEntryReference[],
		baseline: IndexBaseline | undefined,
	): Promise<AuthorizeOutcome> => {
		state.received = received;
		const stored = await storage.readIndex(sessionId);

		// The snapshot was validated against `baseline`. If storage moved on since
		// that read, adopting the snapshot under the new head would overwrite the
		// winner's history (or resurrect a deleted index). Change nothing and let
		// the caller obtain fresh validation.
		if (baseline && !sameHead(baseline.head, headOfStored(stored, sessionId))) {
			counters.conflicts++;
			state.persisted = headOfStored(stored, sessionId);
			state.authorized = false;
			state.suspended = true;
			return "conflict";
		}

		if (!stored || !stored.head.present) {
			state.persisted = stored ? stored.head : absentIndexHead(sessionId);
			if (received.length === 0) {
				state.authorized = true;
				state.suspended = false;
				return "authorized";
			}
			counters.indexRepairs++;
			const outcome = await writeIndex(state, sessionId, { kind: "replace", references: received });
			state.authorized = true;
			state.suspended = outcome === "conflict";
			return state.suspended ? "conflict" : "authorized";
		}

		// The stored prefix must still describe the same content. A mismatch
		// (changed content under an unchanged id, a truncated file) repairs
		// membership; matching immutable records are keyed by representation,
		// so they survive on their own.
		const storedRefs = stored.references.slice(0, stored.head.count);
		const compared = Math.min(storedRefs.length, received.length);
		let keep = 0;
		while (keep < compared) {
			const storedRef = storedRefs[keep] as SealedEntryReference;
			const serverRef = received[keep] as SealedEntryReference;
			if (
				serverRef.id !== storedRef.id ||
				serverRef.ord !== storedRef.ord ||
				serverRef.representation !== storedRef.representation
			) {
				break;
			}
			keep++;
		}

		if (keep === compared) {
			// Every compared reference agrees. A confirmed history shorter than
			// storage is a stale snapshot (another writer appended after this
			// validation request): truncating it here would destroy newer records,
			// so leave storage untouched and revalidate.
			if (received.length < storedRefs.length) {
				counters.conflicts++;
				state.persisted = stored.head;
				state.authorized = false;
				state.suspended = true;
				return "conflict";
			}
			state.persisted = stored.head;
			state.authorized = true;
			state.suspended = false;
			return "authorized";
		}

		counters.indexRepairs++;
		const target = keep === 0 ? received : received.slice(0, Math.max(keep, received.length));
		const outcome = await writeIndex(state, sessionId, { kind: "replace", references: target });
		state.authorized = true;
		state.suspended = outcome === "conflict";
		return state.suspended ? "conflict" : "authorized";
	};

	/** Write the final immutable records a seal carries. Index membership is the
	 * caller's concern; descriptions and payloads are keyed by the final
	 * representation, so they can be filled independently of it. */
	const writeFinalRecords = async (sessionId: string, seal: SealRecord): Promise<void> => {
		const reference = seal.reference;
		await storage.putDescription({
			sessionId,
			entryId: reference.id,
			representation: reference.representation,
			description: seal.description,
		} satisfies DescriptionRecord);
		for (const value of seal.values) {
			await storage.putPayload({
				sessionId,
				entryId: reference.id,
				representation: reference.representation,
				key: value.key,
				value: value.value,
			} satisfies PayloadRecord);
		}
		for (const key of seal.removedKeys) {
			await storage.deletePayload(sessionId, reference.id, reference.representation, key);
		}
	};

	/** Persist one seal against an authorized chain. Assumes the session is
	 * authorized and not suspended. */
	const sealInner = async (sessionId: string, state: SessionState, seal: SealRecord): Promise<SealOutcome> => {
		const reference = seal.reference;
		const persisted = state.persisted ?? absentIndexHead(sessionId);
		// What the confirmed history held at this ordinal before the seal, so a
		// repeated availability is not mistaken for a content rewrite.
		const prior = state.received[reference.ord];
		// A seal is server-authoritative, so it extends the validated history
		// the next gap repair (if any) builds on.
		state.received = state.received.slice(0, reference.ord);
		state.received[reference.ord] = reference;

		let mutation: IndexMutation | null;
		if (reference.ord < persisted.count) {
			const sameReference =
				prior !== undefined && prior.id === reference.id && prior.representation === reference.representation;
			// Already part of the validated persisted prefix (bootstrap, or a
			// repeat availability). The index needs no write, but the final
			// description/payloads still must be filled.
			mutation = sameReference ? null : { kind: "replace", references: state.received.slice(0, reference.ord + 1) };
			if (mutation) counters.indexRepairs++;
		} else if (reference.ord === persisted.count) {
			// Consecutive seals extend the authorization the last write returned.
			mutation = { kind: "append", references: [reference] };
		} else {
			// A gap (a resumed session, or a buffered write) is reconciled by
			// replacing with the server-validated prefix through this entry.
			mutation = { kind: "replace", references: state.received.slice(0, reference.ord + 1) };
			counters.indexRepairs++;
		}

		try {
			if (mutation) {
				const outcome = await writeIndex(state, sessionId, mutation);
				if (outcome === "conflict") return "conflict";
			}

			// Immutable records are inserted only after the index commit, and only
			// for the final layout: a pending value is never promoted.
			await writeFinalRecords(sessionId, seal);
			if (mutation) counters.seals++;
			else counters.redundantSeals++;
			return mutation ? "committed" : "redundant";
		} catch {
			// A storage failure leaves the authoritative in-memory view intact;
			// the head was not advanced, so the cursor did not move either.
			counters.failedWrites++;
			return "failed";
		}
	};

	return {
		async restore(sessionId) {
			const stored = await storage.readIndex(sessionId);
			if (!stored || !stored.head.present || stored.references.length === 0) return null;
			const head = stored.head;
			const count = Math.min(head.count, stored.references.length);
			const references = stored.references.slice(0, count);
			const last = references[references.length - 1];
			return {
				head: { ...head, count },
				references,
				cursor: last ? { sessionId, lastKnownId: last.id, entryCount: count } : null,
			};
		},

		authorize(sessionId, index, baseline) {
			return enqueue(sessionId, async (): Promise<AuthorizeOutcome> => {
				const state = stateOf(sessionId);
				let outcome: AuthorizeOutcome;
				try {
					outcome = await authorizeInner(sessionId, state, sealedOf(index), baseline);
				} catch {
					// Memory-only: reads still work, no index write is authorized.
					state.authorized = false;
					state.suspended = true;
					counters.failedWrites++;
					outcome = "failed";
				}
				// Seals that arrived before the first authorization (a resumed session
				// whose live turn started during bootstrap) were buffered; replay them
				// against the newly validated chain, in arrival order. A conflicted
				// authorization instead drops them: their ordinals may be stale, and the
				// next server snapshot re-supplies the content anyway.
				const buffered = state.pendingSeals.splice(0);
				if (outcome === "authorized") {
					for (const seal of buffered) await sealInner(sessionId, state, seal);
				} else if (buffered.length > 0) {
					counters.skipped += buffered.length;
				}
				return outcome;
			});
		},

		baseline(sessionId) {
			return enqueue(sessionId, async (): Promise<IndexBaseline> => {
				const stored = await storage.readIndex(sessionId);
				const head = headOfStored(stored, sessionId);
				const count = Math.min(head.count, stored?.references.length ?? 0);
				return { head, references: stored ? stored.references.slice(0, count) : [] };
			});
		},

		recordSeal(sessionId, seal) {
			return enqueue(sessionId, async (): Promise<SealOutcome> => {
				const state = stateOf(sessionId);
				if (!state.authorized || state.suspended) {
					// No validated chain to extend yet (a bootstrap still in flight) or a
					// conflict under revalidation: keep the final records for replay.
					state.pendingSeals.push(seal);
					counters.bufferedSeals++;
					return "buffered";
				}
				return sealInner(sessionId, state, seal);
			});
		},

		async readMetadataHint(sessionId) {
			return storage.readMetadata(sessionId);
		},

		async putMetadataHint(metadata) {
			try {
				await storage.putMetadata(metadata);
			} catch {
				// Hints are best-effort; authoritative state is the server snapshot.
			}
		},

		async readDescription(sessionId, entryId, representation) {
			const description = await storage.readDescription(sessionId, entryId, representation);
			if (description) counters.cachedDescriptions++;
			else counters.networkDescriptions++;
			return description;
		},

		async readPayload(sessionId, entryId, representation, key) {
			const value = await storage.readPayload(sessionId, entryId, representation, key);
			if (value === undefined) counters.networkPayloads++;
			else counters.cachedPayloads++;
			return value;
		},

		async readDescriptions(sessionId, references) {
			const found = await storage.readDescriptions(
				references.map((reference) => ({
					sessionId,
					entryId: reference.id,
					representation: reference.representation,
				})),
			);
			counters.cachedDescriptions += found.length;
			counters.networkDescriptions += references.length - found.length;
			return found;
		},

		async recordDescriptions(sessionId, entries) {
			await storage.putDescriptions(
				entries.map((entry) => ({
					sessionId,
					entryId: entry.reference.id,
					representation: entry.reference.representation,
					description: entry.description,
				})),
			);
		},

		async readPayloads(sessionId, requests) {
			const found = await storage.readPayloads(
				requests.map((request) => ({
					sessionId,
					entryId: request.reference.id,
					representation: request.reference.representation,
					key: request.key,
				})),
			);
			counters.cachedPayloads += found.length;
			counters.networkPayloads += requests.length - found.length;
			return found;
		},

		async recordDescription(sessionId, reference, description) {
			await storage.putDescription({
				sessionId,
				entryId: reference.id,
				representation: reference.representation,
				description,
			} satisfies DescriptionRecord);
		},

		async putPayloads(sessionId, entries) {
			if (entries.length === 0) return;
			await storage.putPayloads(
				entries.map((entry) => ({
					sessionId,
					entryId: entry.reference.id,
					representation: entry.reference.representation,
					key: entry.key,
					value: entry.value,
				})),
			);
		},

		async putPayload(sessionId, entryId, representation, key, value) {
			await storage.putPayload({ sessionId, entryId, representation, key, value } satisfies PayloadRecord);
		},

		head(sessionId) {
			return stateOf(sessionId).persisted;
		},

		isSuspended(sessionId) {
			return stateOf(sessionId).suspended;
		},

		async flush() {
			// Draining until idle also covers a write that enqueued another one.
			for (let pass = 0; pass < 8; pass++) {
				const pending = [...chains.values()];
				if (pending.length === 0) return;
				await Promise.all(pending);
				if ([...chains.values()].every((chain) => pending.includes(chain))) return;
			}
		},

		stats() {
			return { ...counters };
		},
	};
}
