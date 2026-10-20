// ============================================================================
// IndexedDB persistence storage (ADR 17) — browser infrastructure.
//
// The browser implementation of the PersistenceStorage contract: sealed index
// references, immutable descriptions, and immutable payloads in one database.
//
// Every index mutation runs in a single readwrite transaction over the head and
// the reference records. The compare-and-set check, the mutation, and the fresh
// head commit together, so an aborted transaction publishes neither a new head
// nor partial membership, and two tabs cannot both win. A token is a fresh
// random value per commit and is never reused.
//
// Degraded behavior is explicit: a database that cannot open, a blocked upgrade,
// or a failing transaction rejects the operation, and the record store turns
// that into a readable memory-only session rather than a crash.
// ============================================================================

import type {
	EntryDescription,
	IndexHead,
	IndexMutation,
	IndexWriteResult,
	JsonValue,
	PayloadKey,
	PayloadQuery,
	PayloadValueRecord,
	PersistenceStorage,
	PrefixFingerprint,
	RepresentationFingerprint,
	SealedEntryReference,
	SessionMetadata,
} from "../../../../src/core/index.ts";

const DB_NAME = "pi-bridge-records";
const DB_VERSION = 2;
const HEADS = "heads";
const INDEX = "index";
const DESCRIPTIONS = "descriptions";
const PAYLOADS = "payloads";
const METADATA = "metadata";

interface IndexRecord {
	sessionId: string;
	ord: number;
	reference: SealedEntryReference;
}

interface DescriptionRow {
	sessionId: string;
	entryId: string;
	representation: RepresentationFingerprint;
	description: EntryDescription;
}

interface PayloadRow {
	sessionId: string;
	entryId: string;
	representation: RepresentationFingerprint;
	key: PayloadKey;
	value: unknown;
}

export interface IndexedDbStorageOptions {
	readonly databaseName?: string;
	/** Injected for tests; defaults to the global `indexedDB`. */
	readonly indexedDB?: IDBFactory;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
	});
}

function done(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
		tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
	});
}

function freshToken(): string {
	const uuid = globalThis.crypto?.randomUUID?.();
	return uuid ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const fail = (error: Error): void => {
			if (settled) return;
			settled = true;
			reject(error);
		};
		let open: IDBOpenDBRequest;
		try {
			open = factory.open(name, DB_VERSION);
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)));
			return;
		}
		open.onupgradeneeded = () => {
			const db = open.result;
			if (!db.objectStoreNames.contains(HEADS)) db.createObjectStore(HEADS, { keyPath: "sessionId" });
			if (!db.objectStoreNames.contains(INDEX)) db.createObjectStore(INDEX, { keyPath: ["sessionId", "ord"] });
			if (!db.objectStoreNames.contains(DESCRIPTIONS)) {
				db.createObjectStore(DESCRIPTIONS, { keyPath: ["sessionId", "entryId", "representation"] });
			}
			if (!db.objectStoreNames.contains(PAYLOADS)) {
				db.createObjectStore(PAYLOADS, { keyPath: ["sessionId", "entryId", "representation", "key"] });
			}
			if (!db.objectStoreNames.contains(METADATA)) db.createObjectStore(METADATA, { keyPath: "sessionId" });
		};
		open.onblocked = () => fail(new Error("IndexedDB upgrade blocked by another open connection"));
		open.onerror = () => fail(open.error ?? new Error("IndexedDB open failed"));
		open.onsuccess = () => {
			if (settled) {
				open.result.close();
				return;
			}
			settled = true;
			resolve(open.result);
		};
	});
}

function rangeFor(sessionId: string): IDBKeyRange {
	return IDBKeyRange.bound([sessionId], [sessionId, Number.MAX_SAFE_INTEGER]);
}

function absentHead(sessionId: string): IndexHead {
	return { sessionId, token: "", count: 0, prefix: null, present: false };
}

export async function createIndexedDbPersistenceStorage(
	options: IndexedDbStorageOptions = {},
): Promise<PersistenceStorage> {
	const factory = options.indexedDB ?? globalThis.indexedDB;
	const name = options.databaseName ?? DB_NAME;
	if (!factory) throw new Error("IndexedDB is unavailable");
	// Opening eagerly makes an unavailable or blocked database fail once, at
	// creation, instead of on every operation.
	const db = await openDatabase(factory, name);

	return {
		async readIndex(sessionId) {
			const tx = db.transaction([HEADS, INDEX], "readonly");
			const head = (await request(tx.objectStore(HEADS).get(sessionId))) as IndexHead | undefined;
			if (!head) {
				await done(tx);
				return null;
			}
			const rows = (await request(tx.objectStore(INDEX).getAll(rangeFor(sessionId)))) as IndexRecord[];
			await done(tx);
			rows.sort((a, b) => a.ord - b.ord);
			return {
				head,
				references: rows.slice(0, head.count).map((row) => row.reference),
			};
		},

		async writeIndex(expected, mutation) {
			const tx = db.transaction([HEADS, INDEX], "readwrite");
			const heads = tx.objectStore(HEADS);
			const index = tx.objectStore(INDEX);
			const current = (await request(heads.get(expected.sessionId))) as IndexHead | undefined;
			const head = current ?? absentHead(expected.sessionId);
			const matches =
				head.token === expected.token &&
				head.present === expected.present &&
				head.count === expected.count &&
				head.prefix === expected.prefix;
			if (!matches) {
				const rows = (await request(index.getAll(rangeFor(expected.sessionId)))) as IndexRecord[];
				await done(tx);
				rows.sort((a, b) => a.ord - b.ord);
				return {
					state: "conflict",
					winning: current
						? { head: current, references: rows.slice(0, current.count).map((row) => row.reference) }
						: null,
				} satisfies IndexWriteResult;
			}

			try {
				const persisted = await applyMutation(index, expected.sessionId, mutation);
				const nextHead: IndexHead = {
					sessionId: expected.sessionId,
					token: freshToken(),
					count: persisted.references.length,
					prefix: (persisted.references[persisted.references.length - 1]?.prefix ??
						null) as PrefixFingerprint | null,
					present: mutation.kind !== "delete",
				};
				await request(heads.put(nextHead));
				await done(tx);
				return { state: "committed", head: nextHead } satisfies IndexWriteResult;
			} catch (error) {
				try {
					tx.abort();
				} catch {
					// Already finished or aborted.
				}
				throw error;
			}
		},

		async readMetadata(sessionId) {
			const tx = db.transaction(METADATA, "readonly");
			const row = (await request(tx.objectStore(METADATA).get(sessionId))) as
				| { sessionId: string; metadata: SessionMetadata }
				| undefined;
			await done(tx);
			return row?.metadata ?? null;
		},

		async putMetadata(metadata) {
			const tx = db.transaction(METADATA, "readwrite");
			await request(tx.objectStore(METADATA).put({ sessionId: metadata.ref.sessionId, metadata }));
			await done(tx);
		},

		// Batch lookups share one transaction: a cold load reads every stored
		// description in one round trip rather than one per entry.
		async readDescriptions(queries) {
			if (queries.length === 0) return [];
			const tx = db.transaction(DESCRIPTIONS, "readonly");
			const store = tx.objectStore(DESCRIPTIONS);
			const rows = (await Promise.all(
				queries.map(async (query) => {
					const row = (await request(store.get([query.sessionId, query.entryId, query.representation]))) as
						| DescriptionRow
						| undefined;
					return row;
				}),
			)) as Array<DescriptionRow | undefined>;
			await done(tx);
			return rows.flatMap((row) => (row ? [row.description] : []));
		},

		async putDescriptions(records) {
			if (records.length === 0) return;
			const tx = db.transaction(DESCRIPTIONS, "readwrite");
			const store = tx.objectStore(DESCRIPTIONS);
			for (const record of records) {
				await request(
					store.put({
						sessionId: record.sessionId,
						entryId: record.entryId,
						representation: record.representation,
						description: record.description,
					} satisfies DescriptionRow),
				);
			}
			await done(tx);
		},

		async readPayloads(queries) {
			if (queries.length === 0) return [];
			const tx = db.transaction(PAYLOADS, "readonly");
			const store = tx.objectStore(PAYLOADS);
			const rows = (await Promise.all(
				queries.map(
					async (query) =>
						(await request(store.get([query.sessionId, query.entryId, query.representation, query.key]))) as
							| PayloadRow
							| undefined,
				),
			)) as Array<PayloadRow | undefined>;
			await done(tx);
			const found: PayloadValueRecord[] = [];
			for (let i = 0; i < queries.length; i++) {
				const row = rows[i];
				if (!row) continue;
				found.push({ ...(queries[i] as PayloadQuery), value: row.value as JsonValue });
			}
			return found;
		},

		async putPayloads(records) {
			if (records.length === 0) return;
			const tx = db.transaction(PAYLOADS, "readwrite");
			const store = tx.objectStore(PAYLOADS);
			for (const record of records) {
				await request(
					store.put({
						sessionId: record.sessionId,
						entryId: record.entryId,
						representation: record.representation,
						key: record.key,
						value: record.value,
					} satisfies PayloadRow),
				);
			}
			await done(tx);
		},

		async readDescription(sessionId, entryId, representation) {
			const tx = db.transaction(DESCRIPTIONS, "readonly");
			const row = (await request(tx.objectStore(DESCRIPTIONS).get([sessionId, entryId, representation]))) as
				| DescriptionRow
				| undefined;
			await done(tx);
			return row?.description ?? null;
		},

		async putDescription(record) {
			const tx = db.transaction(DESCRIPTIONS, "readwrite");
			await request(
				tx.objectStore(DESCRIPTIONS).put({
					sessionId: record.sessionId,
					entryId: record.entryId,
					representation: record.representation,
					description: record.description,
				} satisfies DescriptionRow),
			);
			await done(tx);
		},

		async readPayload(sessionId, entryId, representation, key) {
			const tx = db.transaction(PAYLOADS, "readonly");
			const row = (await request(tx.objectStore(PAYLOADS).get([sessionId, entryId, representation, key]))) as
				| PayloadRow
				| undefined;
			await done(tx);
			// `undefined` means absent; a stored JSON null is a loaded value.
			return row ? (row.value as never) : undefined;
		},

		async putPayload(record) {
			const tx = db.transaction(PAYLOADS, "readwrite");
			await request(
				tx.objectStore(PAYLOADS).put({
					sessionId: record.sessionId,
					entryId: record.entryId,
					representation: record.representation,
					key: record.key,
					value: record.value,
				} satisfies PayloadRow),
			);
			await done(tx);
		},

		async deletePayload(sessionId, entryId, representation, key) {
			const tx = db.transaction(PAYLOADS, "readwrite");
			await request(tx.objectStore(PAYLOADS).delete([sessionId, entryId, representation, key]));
			await done(tx);
		},
	};
}

/** Apply one mutation to the index store inside the caller's transaction. */
async function applyMutation(
	store: IDBObjectStore,
	sessionId: string,
	mutation: IndexMutation,
): Promise<{ references: SealedEntryReference[] }> {
	if (mutation.kind === "delete" || mutation.kind === "replace") {
		await request(store.delete(rangeFor(sessionId)));
		if (mutation.kind === "delete") return { references: [] };
		for (const reference of mutation.references) {
			await request(store.put({ sessionId, ord: reference.ord, reference } satisfies IndexRecord));
		}
		return { references: [...mutation.references] };
	}

	const rows = (await request(store.getAll(rangeFor(sessionId)))) as IndexRecord[];
	rows.sort((a, b) => a.ord - b.ord);
	const existing = rows.slice(0, rows.length).map((row) => row.reference);

	if (mutation.kind === "truncate") {
		if (mutation.count < 0 || mutation.count > existing.length) {
			throw new Error(`truncate ${mutation.count} outside 0..${existing.length}`);
		}
		for (const row of rows) {
			if (row.ord >= mutation.count) await request(store.delete([sessionId, row.ord]));
		}
		return { references: existing.slice(0, mutation.count) };
	}

	// append: strictly contiguous by ordinal.
	const next = [...existing];
	for (const reference of mutation.references) {
		if (reference.ord !== next.length) {
			throw new Error(`append out of order: ord ${reference.ord} at position ${next.length}`);
		}
		await request(store.put({ sessionId, ord: reference.ord, reference } satisfies IndexRecord));
		next.push(reference);
	}
	return { references: next };
}
