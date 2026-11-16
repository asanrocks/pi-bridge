// ============================================================================
// The Worker's observation table — one entry per Document sync, its lazy
// demand, and the release that ends it.
//
// An observation is two things held together: a counted capability on an
// Activation's actor (the liveness signal that keeps the Activation alive) and
// a handle on that actor's patch stream. Installing one is the only way to
// obtain either, and release is the only way to drop them, so nothing else in
// the Worker holds an observation and no observation outlives its record.
//
// The table is deliberately the one owner of the terminal frame too: a
// collected Activation's observations receive `closed` before their handles
// are released, in that order, because the actor has already flushed its final
// patches and a reader must learn the stream ended after reading them.
// ============================================================================

import { filterPatchForSocket, type PrefixCursor, type PullRequestItem } from "../core/index.ts";
import type { ActivationRecord } from "./activation-registry.ts";
import type { ConnectionHandle } from "./manager.ts";
import type { ObservationCapability, SessionCapability } from "./session-actor.ts";
import type {
	ObservationId,
	SessionTarget,
	WorkerObservation,
	WorkerObservationFrame,
	WorkerObservationSink,
	WorkerPulledValue,
} from "./worker-contract.ts";

/** One live observation: the record it counts against, its sink, the handles,
 * and the demand its pulls declared. */
interface ObservationEntry {
	id: ObservationId;
	record: ActivationRecord;
	target: SessionTarget;
	sink: WorkerObservationSink;
	capability: SessionCapability | null;
	observation: ObservationCapability | null;
	/** This observation's lazy demand: the paths it pulled while live. Live
	 * patches are filtered against it here, so a Connection never receives
	 * withheld content it did not ask for (and a remote Worker never ships it).
	 * An initial sync clears it: the frame is already the full state. */
	demand: Set<string>;
	released: boolean;
}

export interface InstallObservation {
	readonly record: ActivationRecord;
	readonly target: SessionTarget;
	readonly sink: WorkerObservationSink;
	readonly cursor: PrefixCursor | null;
}

export interface ObservationTable {
	/** Install one observation on a live record. The initial sync is delivered
	 * by `observe` during acquisition, so a caller never receives the
	 * observation without its baseline. */
	install(input: InstallObservation): WorkerObservation;
	/** End every observation of one record: the terminal frame first (the
	 * actor's close already flushed its final patches), then the releases. */
	endFor(record: ActivationRecord): void;
	/** End every observation without a terminal frame: the Worker is going
	 * away, so its sinks already fail on their next delivery. */
	endAll(): void;
	/** How many observations are live (diagnostics and tests). */
	size(): number;
}

export function createObservationTable(): ObservationTable {
	const entries = new Map<ObservationId, ObservationEntry>();
	let nextId = 0;

	/** Mark the entry released and drop both handles. Idempotent: an
	 * observation released during acquisition, by a close, and by the Worker's
	 * shutdown is one release. */
	const releaseEntry = async (entry: ObservationEntry): Promise<void> => {
		if (entry.released) return;
		entry.released = true;
		entries.delete(entry.id);
		await entry.observation?.release();
		await entry.capability?.release();
	};

	const install = ({ record, target, sink, cursor }: InstallObservation): WorkerObservation => {
		const entry: ObservationEntry = {
			id: String(++nextId),
			record,
			target,
			sink,
			capability: null,
			observation: null,
			demand: new Set(),
			released: false,
		};
		const deliver = (frame: WorkerObservationFrame): void => {
			if (entry.released) return;
			try {
				entry.sink(frame);
			} catch {
				// A throwing sink is a caller bug; it must not corrupt the actor.
			}
		};
		const handle: ConnectionHandle = {
			onPatch: (patch) => {
				// Filter at the observation, not at the socket: demand belongs to
				// the stream that declared it, so two observations of one Session
				// each receive exactly what they pulled.
				const ops = filterPatchForSocket([...patch.ops], entry.demand);
				if (ops.length > 0) deliver({ kind: "patch", ops });
			},
			onInitialSync: (frame) => {
				// An initial sync is the observation's full state, so it clears its
				// demand. Both forms are address-bearing: a replace carries its
				// Document, a cursor-validated delta carries the SessionRef its ops
				// apply to.
				entry.demand.clear();
				if (frame.kind === "replace") {
					deliver({ kind: "replace", session: frame.session, document: frame.document });
				} else {
					deliver({ kind: "patch", session: frame.session, ops: frame.ops });
				}
			},
		};

		// The capability is the Activation's liveness pin: it must not outlive an
		// install that failed to produce an observation, or the Activation would
		// never idle out.
		const capability = record.actor.capability();
		try {
			entry.capability = capability;
			entry.observation = capability.observe(handle, cursor);
		} catch (error) {
			void capability.release();
			throw error;
		}
		entries.set(entry.id, entry);

		return {
			id: entry.id,
			target,
			pull: async (requests: readonly PullRequestItem[]): Promise<WorkerPulledValue[]> => {
				const values = await capability.pull([...requests]);
				// A live value keeps streaming: register its path as this
				// observation's demand so later patches for it are delivered here.
				for (const value of values) if (value.live) entry.demand.add(value.fieldPath);
				return values;
			},
			release: () => releaseEntry(entry),
		};
	};

	return {
		install,
		endFor: (record) => {
			for (const entry of [...entries.values()]) {
				if (entry.record !== record) continue;
				if (!entry.released) {
					entry.released = true;
					entries.delete(entry.id);
					try {
						entry.sink({ kind: "closed", address: { projectId: record.ref.projectId, stem: record.ref.stem } });
					} catch {
						// A throwing sink cannot defeat the release below.
					}
				}
				void entry.observation?.release();
				void entry.capability?.release();
			}
		},
		endAll: () => {
			for (const entry of [...entries.values()]) {
				entry.released = true;
				entries.delete(entry.id);
				void entry.observation?.release();
				void entry.capability?.release();
			}
		},
		size: () => entries.size,
	};
}
