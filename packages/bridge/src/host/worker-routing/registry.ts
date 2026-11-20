// ============================================================================
// Worker routing — the accepted registration set and the Project table.
//
// The Daemon holds no Project configuration of its own: the table is the join of
// what the registrations advertised and what this Daemon accepted, and a Project
// id is served by exactly one registration. Claiming is atomic per registration
// — a conflict fails the whole claim — which is what keeps `/<projectId>`
// unambiguous however the Worker arrived (architecture.md §2).
// ============================================================================

import { compareQueueRows, FailureError, failure, type ProjectInfo, unknownProject } from "../../core/index.ts";
import type { WorkerHost } from "../worker/index.ts";
import type { WorkerRouting } from "./contract.ts";

export function createWorkerRouting(): WorkerRouting {
	/** Every accepted registration, in acceptance order. */
	let hosts: WorkerHost[] = [];
	/** The routing table: a Project id is served by exactly one registration. */
	const routes = new Map<string, WorkerHost>();

	/** The refusal these Projects would earn, or null when they are free. */
	const conflictOf = (projects: readonly ProjectInfo[]): string | null => {
		for (const project of projects) {
			if (routes.has(project.id)) {
				return `Project id "${project.id}" is already served by another Worker registration`;
			}
		}
		return null;
	};

	const claim = (host: WorkerHost): void => {
		// Check every Project before setting any: a partially claimed
		// registration would leave routes nothing would withdraw.
		const conflict = conflictOf(host.info.projects);
		if (conflict !== null) throw new Error(conflict);
		for (const project of host.info.projects) routes.set(project.id, host);
		hosts = [...hosts, host];
	};

	return {
		get hosts() {
			return hosts;
		},

		get projectIds() {
			return [...routes.keys()];
		},

		require(projectId) {
			const host = routes.get(projectId);
			if (host === undefined) throw new FailureError(unknownProject(projectId));
			return host;
		},

		forPath(path) {
			// Longest match wins, so a Project nested under another serves its own
			// files. A path outside every Project falls back to the first
			// registration: `readFile` on an unrelated directory keeps working when
			// one Worker is registered.
			let best: WorkerHost | undefined;
			let bestLength = -1;
			for (const host of hosts) {
				for (const project of host.info.projects) {
					const cwd = project.cwd;
					const contained = path === cwd || path.startsWith(cwd.endsWith("/") ? cwd : `${cwd}/`);
					if (contained && cwd.length > bestLength) {
						best = host;
						bestLength = cwd.length;
					}
				}
			}
			const fallback = best ?? hosts[0];
			if (fallback === undefined) throw new FailureError(failure("unavailable", "no worker is registered"));
			return fallback;
		},

		collision: conflictOf,
		claim,

		withdraw(host) {
			// Exactly this registration's Projects: the other Workers keep
			// serving, so a failure is scoped to the execution that failed.
			const withdrawn: string[] = [];
			for (const [projectId, routed] of [...routes]) {
				if (routed !== host) continue;
				routes.delete(projectId);
				withdrawn.push(projectId);
			}
			hosts = hosts.filter((worker) => worker !== host);
			return withdrawn;
		},

		listQueue() {
			if (hosts.length === 0) return Promise.resolve([]);
			return Promise.all(hosts.map((host) => host.service.listQueue())).then((answers) =>
				answers.flatMap((slice) => slice.sessions).sort(compareQueueRows),
			);
		},

		clear() {
			hosts = [];
			routes.clear();
		},
	};
}
