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
	DescriptionRecord,
	EntryDescription,
	EntryReference,
	IndexHead,
	IndexMutation,
	PayloadKey,
	PayloadRecord,
	PersistenceStorage,
	SealedEntryReference,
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

export type SealOutcome = "committed" | "conflict" | "skipped" | "failed";

export interface SessionRecordStore {
	/** The persisted index, or null when nothing was stored. */
	restore(sessionId: string): Promise<RestoredSession | null>;
	/** Reconcile the stored index with a server-validated snapshot and grant a
	 * write authorization boundary. */
	authorize(sessionId: string, index: readonly EntryReference[]): Promise<void>;
	/** Persist one sealed entry. Only final values are stored; a suspended store
	 * drops the write and keeps its in-memory values readable. A storage error
	 * is reported, never thrown, and never advances the persisted head. */
	recordSeal(sessionId: string, seal: SealRecord): Promise<SealOutcome>;

	readDescription(
		sessionId: string,
		entryId: string,
		representation: SealedEntryReference["representation"],
	): Promise<EntryDescription | null>;
	/** Persist one fetched final description (a sealed entry's metadata). */
	recordDescription(sessionId: string, reference: SealedEntryReference, description: EntryDescription): Promise<void>;
	readPayload(
		sessionId: string,
		entryId: string,
		representation: SealedEntryReference["representation"],
		key: PayloadKey,
	): Promise<JsonValue | undefined>;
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
			state = { received: [], persisted: null, authorized: false, suspended: false };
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

	const authorizeInner = async (
		sessionId: string,
		state: SessionState,
		received: SealedEntryReference[],
	): Promise<void> => {
		state.received = received;
		const stored = await storage.readIndex(sessionId);

		if (!stored || !stored.head.present) {
			state.persisted = stored ? stored.head : absentIndexHead(sessionId);
			if (received.length === 0) {
				state.authorized = true;
				state.suspended = false;
				return;
			}
			counters.indexRepairs++;
			const outcome = await writeIndex(state, sessionId, { kind: "replace", references: received });
			state.authorized = true;
			state.suspended = outcome === "conflict";
			return;
		}

		// The stored prefix must still describe the same content. A mismatch
		// (changed content under an unchanged id, a truncated file) repairs
		// membership; matching immutable records are keyed by representation,
		// so they survive on their own.
		const storedRefs = stored.references.slice(0, stored.head.count);
		let keep = 0;
		while (keep < storedRefs.length) {
			const storedRef = storedRefs[keep] as SealedEntryReference;
			const serverRef = received[keep];
			if (
				!serverRef ||
				serverRef.id !== storedRef.id ||
				serverRef.ord !== storedRef.ord ||
				serverRef.representation !== storedRef.representation
			) {
				break;
			}
			keep++;
		}

		if (keep === storedRefs.length && keep <= received.length) {
			state.persisted = stored.head;
			state.authorized = true;
			state.suspended = false;
			return;
		}

		counters.indexRepairs++;
		const target = keep === 0 ? received : received.slice(0, Math.max(keep, received.length));
		const outcome = await writeIndex(state, sessionId, { kind: "replace", references: target });
		state.authorized = true;
		state.suspended = outcome === "conflict";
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

		authorize(sessionId, index) {
			return enqueue(sessionId, async () => {
				const state = stateOf(sessionId);
				try {
					await authorizeInner(sessionId, state, sealedOf(index));
				} catch {
					// Memory-only: reads still work, no index write is authorized.
					state.authorized = false;
					state.suspended = true;
					counters.failedWrites++;
				}
			});
		},

		recordSeal(sessionId, seal) {
			return enqueue(sessionId, async (): Promise<SealOutcome> => {
				const state = stateOf(sessionId);
				if (!state.authorized || state.suspended) {
					counters.skipped++;
					return "skipped";
				}
				const reference = seal.reference;
				// A seal is server-authoritative, so it extends the validated history
				// the next gap repair (if any) builds on.
				state.received = state.received.slice(0, reference.ord);
				state.received[reference.ord] = reference;
				const persisted = state.persisted ?? absentIndexHead(sessionId);
				let mutation: IndexMutation;
				if (reference.ord < persisted.count) {
					// Already part of the validated persisted prefix (bootstrap, or a
					// repeat availability): nothing to write.
					counters.skipped++;
					return "skipped";
				}
				if (reference.ord === persisted.count) {
					// Consecutive seals extend the authorization the last write returned.
					mutation = { kind: "append", references: [reference] };
				} else {
					// A gap (a resumed session, or a skipped write) is reconciled by
					// replacing with the server-validated prefix through this entry.
					mutation = { kind: "replace", references: state.received.slice(0, reference.ord + 1) };
					counters.indexRepairs++;
				}
				try {
					const outcome = await writeIndex(state, sessionId, mutation);
					if (outcome === "conflict") return "conflict";

					// Immutable records are inserted only after the index commit, and only
					// for the final layout: a pending value is never promoted.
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
					counters.seals++;
					return "committed";
				} catch {
					// A storage failure leaves the authoritative in-memory view intact;
					// the head was not advanced, so the cursor did not move either.
					counters.failedWrites++;
					return "failed";
				}
			});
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

		async recordDescription(sessionId, reference, description) {
			await storage.putDescription({
				sessionId,
				entryId: reference.id,
				representation: reference.representation,
				description,
			} satisfies DescriptionRecord);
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
