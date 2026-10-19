// ============================================================================
// persistenceRuntime — the browser's shared persistence adapters.
//
// One storage instance and one address index per tab, shared by the offline
// boot client and every connection's wire client, so the boot paint and later
// wire writes agree on one database. An unavailable or blocked IndexedDB
// degrades explicitly to the in-memory reference adapter: the conversation
// stays usable, and only durability across reloads is lost.
// ============================================================================

import type { PersistenceAddressIndex, PersistenceStorage } from "../../../../src/core/index.ts";
import { createMemoryPersistenceDatabase, createMemoryPersistenceStorage } from "../../../../src/core/index.ts";
import { lookupSessionId, rememberAddress } from "./addressIndex.ts";
import { createIndexedDbPersistenceStorage } from "./persistenceStorage.ts";

let storagePromise: Promise<PersistenceStorage> | null = null;

/** The tab's storage. Opens (or degrades) once; every client shares it. */
export function getSharedPersistenceStorage(): Promise<PersistenceStorage> {
	if (!storagePromise) {
		storagePromise = createIndexedDbPersistenceStorage().catch(() => {
			// Private mode, a blocked upgrade, quota: an explicit degradation —
			// the conversation stays readable and writable in memory.
			return createMemoryPersistenceStorage(createMemoryPersistenceDatabase());
		});
	}
	return storagePromise;
}

let addressIndex: PersistenceAddressIndex | null = null;

/** The address → durable-id index over the existing localStorage map. */
export function getSharedAddressIndex(): PersistenceAddressIndex {
	if (!addressIndex) {
		addressIndex = {
			async get(address) {
				return lookupSessionId(address.projectId, address.stem) ?? null;
			},
			async set(address, sessionId) {
				rememberAddress(address.projectId, address.stem, sessionId);
			},
		};
	}
	return addressIndex;
}
