// ============================================================================
// Shared-memory persistence storage (ADR 17) — browser-safe.
//
// The reference adapter for the PersistenceStorage contract. All state lives in
// one MemoryPersistenceDatabase, so two `createMemoryPersistenceStorage`
// handles over the same database behave exactly like two browser tabs: index
// writes are compare-and-set on a never-reused token, and a losing writer sees
// the winner without changing anything.
//
// The IndexedDB adapter (later slice) implements the same contract; nothing
// here depends on the DOM or Node.
// ============================================================================

import type {
	EntryDescription,
	IndexHead,
	IndexMutation,
	IndexWriteResult,
	PayloadKey,
	PayloadValueRecord,
	PersistenceAddressIndex,
	PersistenceStorage,
	PrefixFingerprint,
	RepresentationFingerprint,
	SealedEntryReference,
	SessionMetadata,
} from "./persistence.ts";
import type { JsonValue, SessionAddress } from "./types.ts";

interface Stored {
	head: IndexHead;
	references: SealedEntryReference[];
}

export interface MemoryPersistenceDatabase {
	readonly indexes: Map<string, Stored>;
	/** Metadata hints by session id (ADR 17): mutable, network-free reads. */
	readonly metadata: Map<string, SessionMetadata>;
	readonly descriptions: Map<string, EntryDescription>;
	/** JSON null is a loaded value, so payload presence is tracked separately. */
	readonly payloads: Map<string, JsonValue>;
	/** Monotonic token source; a token is never reused. */
	tokens: number;
}

export function createMemoryPersistenceDatabase(): MemoryPersistenceDatabase {
	return { indexes: new Map(), metadata: new Map(), descriptions: new Map(), payloads: new Map(), tokens: 0 };
}

/** Reference address-index adapter: the browser's localStorage map, without
 * the DOM. It carries no conversation data, only which durable id a URL
 * address resolved to, so a cold client can read local records first. */
export function createMemoryAddressIndex(): PersistenceAddressIndex {
	const addresses = new Map<string, string>();
	const keyOf = (address: SessionAddress): string => `${address.projectId}\u0000${address.stem}`;
	return {
		async get(address) {
			return addresses.get(keyOf(address)) ?? null;
		},
		async set(address, sessionId) {
			addresses.set(keyOf(address), sessionId);
		},
	};
}

function descriptionKey(sessionId: string, entryId: string, representation: RepresentationFingerprint): string {
	return `${sessionId}\u0000${entryId}\u0000${representation}`;
}

function payloadKey(
	sessionId: string,
	entryId: string,
	representation: RepresentationFingerprint,
	key: PayloadKey,
): string {
	return `${sessionId}\u0000${entryId}\u0000${representation}\u0000${key}`;
}

function headOf(sessionId: string, token: string, references: readonly SealedEntryReference[]): IndexHead {
	const last = references[references.length - 1];
	return {
		sessionId,
		token,
		count: references.length,
		prefix: last ? (last.prefix as PrefixFingerprint) : null,
		present: true,
	};
}

/** Apply a mutation to a stored index, or return a problem string. */
function applyMutation(
	sessionId: string,
	token: string,
	references: readonly SealedEntryReference[],
	mutation: IndexMutation,
): { stored: Stored } | { problem: string } {
	if (mutation.kind === "delete") {
		return { stored: { head: { sessionId, token, count: 0, prefix: null, present: false }, references: [] } };
	}
	if (mutation.kind === "replace") {
		const next = [...mutation.references];
		return { stored: { head: headOf(sessionId, token, next), references: next } };
	}
	if (mutation.kind === "truncate") {
		if (mutation.count < 0 || mutation.count > references.length) {
			return { problem: `truncate ${mutation.count} outside 0..${references.length}` };
		}
		const next = references.slice(0, mutation.count);
		return { stored: { head: headOf(sessionId, token, next), references: next } };
	}
	// append: strictly contiguous, matching ordinals and the stored prefix head.
	const next = [...references];
	for (const reference of mutation.references) {
		const expected = next.length;
		if (reference.ord !== expected) {
			return { problem: `append out of order: ord ${reference.ord} at position ${expected}` };
		}
		const previous = next[next.length - 1];
		if (previous && reference.parentId !== null && reference.ord !== previous.ord + 1) {
			return { problem: `append gap after ord ${previous.ord}` };
		}
		next.push(reference);
	}
	return { stored: { head: headOf(sessionId, token, next), references: next } };
}

export function createMemoryPersistenceStorage(db: MemoryPersistenceDatabase): PersistenceStorage {
	const freshToken = (): string => {
		db.tokens++;
		return `t${db.tokens}`;
	};

	return {
		async readIndex(sessionId) {
			const stored = db.indexes.get(sessionId);
			if (!stored) return null;
			return { head: { ...stored.head }, references: [...stored.references] };
		},

		async writeIndex(expected, mutation) {
			const current = db.indexes.get(expected.sessionId);
			const currentHead: IndexHead = current
				? current.head
				: { sessionId: expected.sessionId, token: "", count: 0, prefix: null, present: false };
			// Every field participates: a stale writer holding an old count/prefix
			// still loses even if it somehow saw the current token.
			const matches =
				currentHead.token === expected.token &&
				currentHead.present === expected.present &&
				currentHead.count === expected.count &&
				currentHead.prefix === expected.prefix;
			if (!matches) {
				return {
					state: "conflict",
					winning: current ? { head: { ...current.head }, references: [...current.references] } : null,
				} satisfies IndexWriteResult;
			}
			const base = current ? current.references : [];
			const applied = applyMutation(expected.sessionId, freshToken(), base, mutation);
			if ("problem" in applied) throw new Error(applied.problem);
			db.indexes.set(expected.sessionId, applied.stored);
			return { state: "committed", head: { ...applied.stored.head } } satisfies IndexWriteResult;
		},

		async readMetadata(sessionId) {
			return db.metadata.get(sessionId) ?? null;
		},
		async putMetadata(metadata) {
			db.metadata.set(metadata.ref.sessionId, metadata);
		},

		async readDescriptions(queries) {
			const found: EntryDescription[] = [];
			for (const query of queries) {
				const description = db.descriptions.get(
					descriptionKey(query.sessionId, query.entryId, query.representation),
				);
				if (description !== undefined) found.push(description);
			}
			return found;
		},
		async putDescriptions(records) {
			for (const record of records) {
				db.descriptions.set(
					descriptionKey(record.sessionId, record.entryId, record.representation),
					record.description,
				);
			}
		},

		async readPayloads(queries) {
			const found: PayloadValueRecord[] = [];
			for (const query of queries) {
				const value = db.payloads.get(payloadKey(query.sessionId, query.entryId, query.representation, query.key));
				if (value !== undefined) found.push({ ...query, value });
			}
			return found;
		},
		async putPayloads(records) {
			for (const record of records) {
				db.payloads.set(
					payloadKey(record.sessionId, record.entryId, record.representation, record.key),
					record.value,
				);
			}
		},

		async readDescription(sessionId, entryId, representation) {
			return db.descriptions.get(descriptionKey(sessionId, entryId, representation)) ?? null;
		},
		async putDescription(record) {
			db.descriptions.set(
				descriptionKey(record.sessionId, record.entryId, record.representation),
				record.description,
			);
		},

		async readPayload(sessionId, entryId, representation, key) {
			return db.payloads.get(payloadKey(sessionId, entryId, representation, key));
		},
		async putPayload(record) {
			db.payloads.set(payloadKey(record.sessionId, record.entryId, record.representation, record.key), record.value);
		},
		async deletePayload(sessionId, entryId, representation, key) {
			db.payloads.delete(payloadKey(sessionId, entryId, representation, key));
		},
	};
}
