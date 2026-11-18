// ============================================================================
// Session lifecycle — the Worker-level verbs that act on a Session by address
// rather than by `SessionTarget`.
//
// Three verbs address a Session as (projectId, stem) because they change what
// the address *is*, not what its runtime is doing: `closeSession` ends the
// Activation, `trashSession` ends it and moves the file out of discovery, and
// `setSessionLocation` writes the durable placement (ending the runtime for
// Archive, because archived history is not being worked on).
//
// The ordering here is the contract, so it lives in one place. Every verb first
// waits out a creation in flight for the address, because acting on the
// registered state alone could report "not active" — or move the file — while a
// Manager for that address is still being constructed. A Trash stops before it
// moves, because disposal finalizes an in-flight turn, which can create or
// advance the file; the subtree is re-read after the stop for the same reason.
// Placement is written last and durably, so a refused move leaves the store
// untouched and a retry re-attempts it.
//
// The Worker supplies the Project resolver and the registry and listings seams;
// this module never sees an observation sink, a Manager, or a runtime it did not
// collect.
// ============================================================================

import type { SessionAddress, SessionLocation } from "../../core/index.ts";
import type { SessionListings } from "../listings/index.ts";
import type { ProjectConfig } from "../storage/contract.ts";
import {
	containedSessionFile,
	normalizeStem,
	resolveStemPath,
	subtreeStemsUnder,
	trashStemFile,
} from "../storage/index.ts";
import type { ActivationRegistry } from "./activation-registry.ts";
import type { WorkerLifecycle, WorkerQueries } from "./contract.ts";

/** The address-addressed half of the Worker contract: the two lifetime verbs and
 * the placement a move publishes. Named from the capabilities so the surface and
 * the wire-facing service cannot drift. */
export type SessionLifecycleService = Pick<WorkerLifecycle, "closeSession" | "trashSession"> &
	Pick<WorkerQueries, "setSessionLocation">;

/** What the lifecycle verbs need: the Project resolver, the address index (so a
 * creation in flight is waited out and a live Activation is collected), and the
 * listings seams a stop, a Trash, and a move publish through. */
export interface SessionLifecycleDeps {
	/** Resolve a configured Project or throw (`Unknown project: <id>`). */
	readonly project: (projectId: string) => ProjectConfig;
	/** The registry operations an address verb owns: waiting out a creation,
	 * and collecting the Activation it ends. */
	readonly registry: Pick<ActivationRegistry, "awaitSettled" | "collect">;
	/** Live stems for one Project. The Trash subtree spans live Activations and
	 * durable files, and a child that never flushed exists only in the first. */
	readonly liveStems: (projectId: string) => readonly string[];
	/** The durable stems a Project's storage holds (the Trash subtree). */
	readonly durableStems: SessionListings["durableStems"];
	/** A stop reports the runtime it ended. */
	readonly note: SessionListings["note"];
	/** A user move: durable-or-fail, and the row's publication belongs to the
	 * listings component. */
	readonly place: SessionListings["place"];
	/** The trashed addresses leave discovery and the queue together. */
	readonly prune: SessionListings["prune"];
}

export interface SessionLifecycle {
	/** The verbs the Worker composes into its service. */
	readonly service: SessionLifecycleService;
}

export function createSessionLifecycle(deps: SessionLifecycleDeps): SessionLifecycle {
	/** A Session exists at this stem: a live activation (any phase — the caller
	 * may need to wait out a collection), else a contained durable file. False
	 * when neither exists — the stem names no Session this Worker serves. */
	const sessionExistsAt = async (project: ProjectConfig, stem: string): Promise<boolean> => {
		const record = await deps.registry.awaitSettled(project.id, stem);
		if (record) return true;
		return containedSessionFile(project, resolveStemPath(project, stem)) !== null;
	};

	/** The addresses a Trash takes: the stem's live and durable subtree.
	 * Re-evaluated per use, because the stop phase can create a file that the
	 * move phase must then find. */
	const trashSubtree = (project: ProjectConfig, stem: string): string[] =>
		subtreeStemsUnder([...deps.liveStems(project.id), ...deps.durableStems(project.id)], stem);

	return {
		service: {
			closeSession: async (address) => {
				const project = deps.project(address.projectId);
				const stem = normalizeStem(address.stem);
				const record = await deps.registry.awaitSettled(project.id, stem);
				if (record) {
					// Disposal aborts and finalizes the in-flight turn; the placement is
					// untouched, because a stop says nothing about where a Session
					// belongs. The finalized execution reports as aborted, which every
					// client can read for itself.
					await deps.registry.collect(record);
				} else if (!(await sessionExistsAt(project, stem))) {
					throw new Error(`No such session: ${stem}`);
				}
				deps.note({ kind: "closed", address: { projectId: project.id, stem } });
			},

			trashSession: async (address) => {
				const project = deps.project(address.projectId);
				// Rejects the trash prefix itself, so a trashed stem can never be
				// re-addressed.
				const stem = normalizeStem(address.stem);
				// Children are stored under their spawner's stem, so a trash takes the
				// subtree: a child left behind would keep a parent address that no longer
				// resolves, and would keep running with no one to report to.
				// Stop first, unconditionally: disposal finalizes an in-flight turn,
				// which can create or advance the file, so the move must follow it.
				for (const target of trashSubtree(project, stem)) {
					const record = await deps.registry.awaitSettled(project.id, target);
					if (record) await deps.registry.collect(record);
				}
				// Re-read after the stop: a finalized turn may have created its file.
				const durable = deps.durableStems(project.id);
				// The addressed Session must have a file to move. A descendant may not — a
				// child whose first turn never flushed has no file, but its runtime is gone
				// and its placement is all that is left to drop — and that is not a failure.
				if (!durable.has(stem)) throw new Error(`Session has no file to trash: ${stem}`);
				const pruned: SessionAddress[] = [];
				for (const target of trashSubtree(project, stem)) {
					// A Session that never flushed has no file to move: its runtime is gone
					// and the placement is all that is left to drop.
					if (durable.has(target)) trashStemFile(project, target);
					// The trashed Sessions leave discovery and the queue together: the move
					// takes the file out of the Project's namespace and the prune drops the
					// placement record keyed by the stem it was addressed at.
					pruned.push({ projectId: project.id, stem: target });
				}
				deps.prune(pruned);
			},

			setSessionLocation: async (address: SessionAddress, location: SessionLocation): Promise<void> => {
				const project = deps.project(address.projectId);
				const stem = normalizeStem(address.stem);
				// Archived history is not being worked on, so the move ends the
				// runtime first — disposal flushes the turn, which is also what makes
				// the existence probe below see an unflushed Session's file.
				if (location === "archive") {
					const record = await deps.registry.awaitSettled(project.id, stem);
					if (record) await deps.registry.collect(record);
				}
				if (!(await sessionExistsAt(project, stem))) throw new Error(`No such session: ${stem}`);
				// Durable-or-fail: a failed write leaves the store untouched, so a retry
				// re-attempts it instead of reporting a move that never landed. The
				// component publishes the row's move and the history notice.
				deps.place({ projectId: project.id, stem }, location);
			},
		},
	};
}
