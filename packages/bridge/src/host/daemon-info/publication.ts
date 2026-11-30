// ============================================================================
// Daemon info publication — merges registrations and coalesces their frame.
//
// A registration joins, withdraws, or replaces the pinned scope; each is a
// trigger, never a value. The aggregate is re-read and re-stated whole, because
// a worker's pinned list is resolved against the catalogue it sits beside and a
// partial frame could show one without the other.
//
// Two pieces of state make that safe: the revision, minted once per read so a
// higher revision always names the later read, and the serialization tail, so
// overlapping reads cannot resolve out of order and install an older snapshot
// under a higher revision. A trigger that lands while a read runs repeats the
// loop instead of starting a second frame.
// ============================================================================

import type { DaemonInfo } from "../../core/index.ts";
import type { DaemonInfoPublication, DaemonInfoPublicationOptions, RegistrationInfo } from "./contract.ts";

export function createDaemonInfoPublication(options: DaemonInfoPublicationOptions): DaemonInfoPublication {
	let revision = 0;
	/** Serializes aggregate reads: overlapping reads could resolve out of order
	 * and install an older snapshot under a higher revision. */
	let tail: Promise<unknown> = Promise.resolve();
	/** A registration or the pinned scope moved; the next iteration must
	 * re-read. Coalesces every trigger that lands before that read starts. */
	let scheduled = false;
	let publishing: Promise<void> | null = null;
	let disposed = false;

	/** One report over every registration: the picker and Project list describe
	 * a Daemon, not a registration, so the rows are merged and deduped by
	 * identity. A registration that cannot answer — it died between the
	 * withdrawal and this read — contributes nothing instead of failing the
	 * frame: the broadcast must reach the Connections that already exist. */
	const aggregate = async (): Promise<RegistrationInfo> => {
		const answers = await Promise.all(options.sources().map((source) => source.info().catch(() => null)));
		const infos = answers.filter((info): info is RegistrationInfo => info !== null);
		const models = new Map<string, RegistrationInfo["models"][number]>();
		const pinned = new Map<string, RegistrationInfo["pinnedModels"][number]>();
		const thinkingLevels = new Set<string>();
		for (const info of infos) {
			for (const model of info.models) models.set(`${model.provider}/${model.id}`, model);
			for (const entry of info.pinnedModels) pinned.set(`${entry.provider}/${entry.id}`, entry);
			for (const level of info.thinkingLevels) thinkingLevels.add(level);
		}
		return {
			projects: infos.flatMap((info) => info.projects),
			models: [...models.values()],
			pinnedModels: [...pinned.values()],
			visibleModels: [...new Set(infos.flatMap((info) => info.visibleModels))],
			thinkingLevels: [...thinkingLevels],
		};
	};

	const read = (): Promise<DaemonInfo> => {
		const next = tail.then(async (): Promise<DaemonInfo> => {
			revision += 1;
			const minted = revision;
			const info = await aggregate();
			return { revision: minted, build: options.build, ...info };
		});
		tail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	};

	const schedule = (): void => {
		if (disposed) return;
		scheduled = true;
		if (publishing !== null) return;
		publishing = (async () => {
			try {
				while (scheduled && !disposed) {
					scheduled = false;
					const info = await read();
					if (disposed) return;
					options.broadcast({ kind: "daemon_info_changed", ...info });
				}
			} catch (error) {
				console.error(`Daemon: publishing the daemon aggregate failed: ${String(error)}`);
			} finally {
				publishing = null;
			}
		})();
	};

	return {
		read,
		schedule,
		dispose() {
			disposed = true;
			scheduled = false;
		},
	};
}
