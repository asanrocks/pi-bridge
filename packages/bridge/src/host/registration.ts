// ============================================================================
// Worker registration and the Project directory — Node-only, registry state.
//
// A Daemon serves Projects it does not own: each Worker registers the Projects
// it can execute, and the Daemon claims their public names atomically (ADR 18).
// A name is unique within one Daemon, so two Workers whose Projects are both
// `/work/foo` cannot both answer to `foo`; the derived name gets a suffix while
// an explicitly configured name fails registration instead of being renamed.
//
// Every accepted registration carries a fresh authorization: a per-daemon
// incarnation plus a generation. Delivery and cache eligibility are bound to
// it, so a name reused by a later registration cannot receive the previous
// owner's commands, replies, observations, or cached prefix. The generation
// alone would restart at 1 in a restarted daemon and falsely authorize a
// previous incarnation's cache, so the incarnation is part of the identity.
// Neither part is a public Project identity: they never appear in an address.
// ============================================================================

import { randomUUID } from "node:crypto";

/** One Project a Worker asks to serve, before its name is accepted. */
export interface AdvertisedProject {
	/** The name the Worker asks for: explicit configuration or a directory
	 * basename. */
	name: string;
	/** True when the user supplied the name; a conflict must fail rather than
	 * be renamed. */
	explicit: boolean;
}

/** A Worker's accepted registration. `generation` orders registrations inside
 * one daemon; `authorization` additionally names the daemon incarnation, so it
 * is the value clients stamp on cache baselines and the Daemon checks for
 * delivery. `projects` are the names it owns. */
export interface WorkerRegistration {
	workerId: string;
	generation: number;
	/** `${incarnation}:${generation}` — unique across daemon restarts. */
	authorization: string;
	projects: string[];
}

/** The authoritative directory snapshot and every later change to it. A
 * withdrawn registration is removed rather than marked unavailable: the client
 * keeps its last-known Projects and Mirrors, and no row can authorize work. */
export interface DirectorySnapshot {
	workers: WorkerRegistration[];
}

export interface WorkerRegistryOptions {
	/** This daemon process's identity. Default: a fresh UUID, so a restarted
	 * daemon can never authorize the previous incarnation's cache. */
	incarnation?: string;
	/** Names the Daemon reserves for its own surfaces (web asset roots). A
	 * Project under such a name would put its route behind the asset handler, so
	 * the claim is refused. This is not a collision to resolve: suffixing an
	 * automatic name would make the same configuration mean different things
	 * across Workers, and the user already has an escape hatch (`id=<path>`).
	 * The Daemon owns the list; the registry enforces it atomically. */
	reserved?: Iterable<string>;
}

/**
 * The Daemon's Worker registry. All operations are synchronous: atomic naming
 * and snapshot-plus-change delivery depend on no other registration happening
 * between the check and the commit.
 */
export class WorkerRegistry {
	private registrations = new Map<string, WorkerRegistration>();
	private nextGeneration = 1;
	private listeners = new Set<() => void>();
	/** This daemon process's identity. A restarted daemon gets a new one, so a
	 * generation number can never authorize another incarnation's cache. */
	private incarnation: string;
	/** Names the Daemon's own surfaces own; never claimable by a Worker. */
	private reserved: Set<string>;

	constructor(options: WorkerRegistryOptions = {}) {
		this.incarnation = options.incarnation ?? randomUUID();
		this.reserved = new Set(options.reserved ?? []);
	}

	/** Subscribe to directory changes. Returns an unsubscribe function. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** The current authoritative snapshot, in registration order. */
	snapshot(): DirectorySnapshot {
		return { workers: [...this.registrations.values()].map((reg) => ({ ...reg, projects: [...reg.projects] })) };
	}

	/** The live generation for a Worker, or null when it is not registered. */
	generationOf(workerId: string): number | null {
		return this.registrations.get(workerId)?.generation ?? null;
	}

	/** The registration for a Worker, or null. */
	registrationOf(workerId: string): WorkerRegistration | null {
		const registration = this.registrations.get(workerId);
		return registration ? { ...registration, projects: [...registration.projects] } : null;
	}

	/** True while `authorization` still names a live registration — the delivery
	 * test for an observation, including the daemon incarnation. */
	hasAuthorization(authorization: string): boolean {
		for (const registration of this.registrations.values()) {
			if (registration.authorization === authorization) return true;
		}
		return false;
	}

	/** True when `authorization` names the registration that currently owns
	 * `name`. A cursor captured under any other registration — including the
	 * same generation number in a previous daemon incarnation — is ineligible. */
	authorizes(name: string, authorization: string | undefined): boolean {
		if (authorization === undefined) return false;
		return this.ownerOf(name)?.authorization === authorization;
	}

	/** The Worker that owns a Project name, or null. */
	ownerOf(name: string): WorkerRegistration | null {
		for (const registration of this.registrations.values()) {
			if (registration.projects.includes(name)) return registration;
		}
		return null;
	}

	/**
	 * Claim a Worker's Project names atomically. Derived names take the first
	 * free `-2`, `-3`, … suffix; an explicit conflict fails the whole
	 * registration, so a Worker never publishes a partial set.
	 *
	 * `preferred` is used when a Worker re-registers after a Daemon restart: it
	 * asks for the names it previously held, and a name now owned by a live
	 * registration is a conflict rather than a silent rename.
	 */
	register(workerId: string, advertised: AdvertisedProject[], preferred?: string[]): WorkerRegistration {
		if (this.registrations.has(workerId)) {
			throw new Error(`Worker ${workerId} is already registered`);
		}
		const taken = new Set(this.ownedNames());
		const claimed: string[] = [];

		for (const [index, project] of advertised.entries()) {
			const wanted = preferred?.[index] ?? project.name;
			if (this.reserved.has(wanted)) {
				// Refused before any name is claimed, so the whole registration is
				// atomic on this failure too (see the class header).
				throw new Error(`Project name "${wanted}" is reserved (collides with a web asset path)`);
			}
			// A previously accepted name is a conflict when someone else took it;
			// a derived first-time name is a normal collision to suffix. The distinction
			// is per entry: a reconnecting Worker may advertise a Project it never had,
			// and that one is a first-time name like any other.
			const previouslyAccepted = preferred?.[index] !== undefined;
			const mustFail = project.explicit || previouslyAccepted;
			const chosen = mustFail
				? this.claimExact(wanted, taken, project, previouslyAccepted)
				: this.claimDerived(wanted, taken);
			claimed.push(chosen);
		}

		const generation = this.nextGeneration++;
		const registration: WorkerRegistration = {
			workerId,
			generation,
			authorization: `${this.incarnation}:${generation}`,
			projects: claimed,
		};
		this.registrations.set(workerId, registration);
		this.emitChange();
		return { ...registration, projects: [...registration.projects] };
	}

	/** Drop a registration. Its names become available to a later Worker, whose
	 * generation differs, so stale handles cannot follow the name. */
	unregister(workerId: string): void {
		if (!this.registrations.delete(workerId)) return;
		this.emitChange();
	}

	private ownedNames(): string[] {
		const names: string[] = [];
		for (const registration of this.registrations.values()) names.push(...registration.projects);
		return names;
	}

	private claimExact(
		name: string,
		taken: Set<string>,
		project: AdvertisedProject,
		previouslyAccepted: boolean,
	): string {
		if (taken.has(name)) {
			// `previouslyAccepted` is a name this Worker already published: renaming it
			// would break bookmarks and drafts, so a conflict is reported. An explicit
			// but first-time name is the user's own choice and is reported too.
			const why = previouslyAccepted ? "changed hands" : "is already claimed";
			const what = project.explicit ? "an explicit name" : "an accepted name";
			throw new Error(`Project name "${name}" ${why}; refusing to rename ${what}`);
		}
		taken.add(name);
		return name;
	}

	private claimDerived(name: string, taken: Set<string>): string {
		if (!taken.has(name)) {
			taken.add(name);
			return name;
		}
		for (let suffix = 2; ; suffix++) {
			const candidate = `${name}-${suffix}`;
			if (taken.has(candidate)) continue;
			taken.add(candidate);
			return candidate;
		}
	}

	private emitChange(): void {
		for (const listener of this.listeners) listener();
	}
}
