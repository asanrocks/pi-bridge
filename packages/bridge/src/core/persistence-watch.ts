// ============================================================================
// Payload watch registry (ADR 17) — browser-safe.
//
// Owns per-`(entryId, key)` payload demand for one persistence instance. One
// backing watch serves every listener; releasing one owner leaves the others
// active; the last release cancels the backing demand and late results are
// ignored. A terminal result (available/failed/removed) is delivered once and
// ends the watch.
// ============================================================================

import type { PayloadKey, PayloadResult, ReleaseWatch } from "./persistence.ts";
import { isPayloadTerminal } from "./persistence.ts";

export type PayloadListener = (result: PayloadResult) => void;

/** The initial result of a backing watch. `live` is true while the entry is
 * pending: an available value keeps streaming, and only a terminal outcome ends
 * the watch. A sealed entry is one-shot (`live: false`). */
export interface WatchStart {
	readonly result: PayloadResult;
	readonly live: boolean;
}

/** The registry's backing demand. `start` resolves the initial result once;
 * `stop` cancels delivery (a later result for the same key is ignored). */
export interface WatchSource {
	start(entryId: string, key: PayloadKey | undefined): Promise<WatchStart>;
	stop(entryId: string, key: PayloadKey | undefined): void;
}

export interface PersistenceWatchRegistry {
	/** Join or create the watch for one payload slot. Each call returns its own
	 * idempotent release. */
	watch(entryId: string, key: PayloadKey | undefined, listener: PayloadListener): ReleaseWatch;
	/** Deliver a live result to every owner of the slot. Ignored once terminal
	 * or after the last owner released. `terminal` marks the final delivery of a
	 * slot that was live (a seal publishes an available final value, which is
	 * terminal for a pending entry even though availability alone is not). */
	deliver(entryId: string, key: PayloadKey | undefined, result: PayloadResult, terminal?: boolean): void;
	/** Number of live backing watches (test/introspection seam). */
	size(): number;
	/** Release every watch. */
	releaseAll(): void;
}

interface WatchEntry {
	listeners: Set<PayloadListener>;
	terminal: boolean;
	/** True while the entry is pending and updates may continue. */
	live: boolean;
}

function watchKey(entryId: string, key: PayloadKey | undefined): string {
	return `${entryId}\u0000${key ?? ""}`;
}

export function createWatchRegistry(source: WatchSource): PersistenceWatchRegistry {
	const watches = new Map<string, WatchEntry>();

	const stop = (id: string, entryId: string, key: PayloadKey | undefined): void => {
		watches.delete(id);
		source.stop(entryId, key);
	};

	const finish = (id: string, entryId: string, key: PayloadKey | undefined, entry: WatchEntry): void => {
		entry.terminal = true;
		watches.delete(id);
		source.stop(entryId, key);
	};

	const fanout = (
		id: string,
		entryId: string,
		key: PayloadKey | undefined,
		entry: WatchEntry,
		result: PayloadResult,
		terminalOverride?: boolean,
	): void => {
		if (entry.terminal || watches.get(id) !== entry) return;
		// An available value ends a sealed (one-shot) watch but not a live one.
		const terminal = terminalOverride ?? (result.state === "available" ? !entry.live : isPayloadTerminal(result));
		if (terminal) entry.terminal = true;
		for (const listener of [...entry.listeners]) {
			try {
				listener(result);
			} catch {
				// A throwing owner must never break delivery to the others.
			}
		}
		if (terminal) finish(id, entryId, key, entry);
	};

	const registry: PersistenceWatchRegistry = {
		watch(entryId, key, listener) {
			const id = watchKey(entryId, key);
			let entry = watches.get(id);
			if (!entry) {
				entry = { listeners: new Set(), terminal: false, live: false };
				watches.set(id, entry);
				const created = entry;
				void Promise.resolve(source.start(entryId, key)).then(
					(started) => {
						created.live = started.live;
						fanout(id, entryId, key, created, started.result);
					},
					(error: unknown) =>
						fanout(id, entryId, key, created, {
							state: "failed",
							revision: 0,
							error: error instanceof Error ? error.message : String(error),
						}),
				);
			}
			entry.listeners.add(listener);

			let released = false;
			return () => {
				if (released) return;
				released = true;
				const current = watches.get(id);
				if (current !== entry) return;
				current.listeners.delete(listener);
				if (current.listeners.size === 0) stop(id, entryId, key);
			};
		},

		deliver(entryId, key, result, terminal) {
			const id = watchKey(entryId, key);
			const entry = watches.get(id);
			if (!entry) return;
			fanout(id, entryId, key, entry, result, terminal);
		},

		size() {
			return watches.size;
		},

		releaseAll() {
			for (const [id, entry] of [...watches]) {
				const [entryId, key] = splitWatchKey(id);
				entry.terminal = true;
				watches.delete(id);
				source.stop(entryId, key);
			}
		},
	};
	return registry;
}

function splitWatchKey(id: string): [string, PayloadKey | undefined] {
	const split = id.indexOf("\u0000");
	const entryId = split >= 0 ? id.slice(0, split) : id;
	const raw = split >= 0 ? id.slice(split + 1) : "";
	return [entryId, raw === "" ? undefined : (raw as PayloadKey)];
}
