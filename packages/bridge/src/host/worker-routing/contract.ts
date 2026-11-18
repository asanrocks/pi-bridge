// ============================================================================
// Worker routing contract — the accepted registration set and the Project table.
//
// A Daemon routes through `WorkerService` only; which registration serves a
// Project, and which registration owns an absolutely addressed path, is state
// one owner keeps (architecture.md §2). Claiming is all-or-nothing per
// registration, so `/<projectId>` is never ambiguous however the Worker
// arrived.
//
// The set is also what an aggregate read and the queue query iterate, so those
// reads live here rather than in the Daemon: they describe the registrations,
// not the socket that accepted them.
// ============================================================================

import type { ProjectInfo, SessionInfo } from "../../core/index.ts";
import type { WorkerHost } from "../worker/index.ts";

export interface WorkerRouting {
	/** Every accepted registration, in acceptance order. */
	readonly hosts: readonly WorkerHost[];
	/** Every routed Project id, in acceptance order (diagnostics). */
	readonly projectIds: readonly string[];

	/** The registration serving one Project, or undefined when none does. */
	route(projectId: string): WorkerHost | undefined;
	/** The registration serving one Project; throws for an unroutable address. */
	require(projectId: string): WorkerHost;
	/** The registration to ask for an absolutely addressed read: the one whose
	 * Project cwd contains the path (longest match), else the first. */
	forPath(path: string): WorkerHost;

	/** The refusal a registration's Projects would earn, or null when they are
	 * free. Checked before a dial-in link is adopted, so a refused Worker is
	 * closed rather than routed. */
	collision(projects: readonly ProjectInfo[]): string | null;
	/** Claim every Project of one registration; throws on a collision. */
	claim(host: WorkerHost): void;
	/** Withdraw one registration's routes. Returns the Project ids it owned. */
	withdraw(host: WorkerHost): string[];

	/** The global queue as the registrations report it now, in the shared total
	 * order. A query: publication diffs this against what browsers hold. */
	listQueue(): Promise<SessionInfo[]>;

	/** Drop every registration. The Daemon is draining and owns their disposal;
	 * this only forgets the set. */
	clear(): void;
}
