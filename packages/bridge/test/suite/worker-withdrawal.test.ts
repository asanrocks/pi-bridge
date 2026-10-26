// A poisoned Worker is withdrawn from the directory (ADR 18).
//
// Poison retains the claims a teardown could not prove safe, so the Worker can
// never serve again. Leaving its registration in place advertises Projects whose
// every open answers "Worker is disposed", so the Daemon drops the registration
// on the Worker's `unavailable` event instead: its names leave the directory, its
// observations end, and a replacement process can claim the names.

import { describe, expect, it } from "vitest";
import { Daemon } from "../../src/host/index.ts";
import type { WorkerEvent, WorkerInfo, WorkerLink } from "../../src/host/worker-link.ts";

/** A registered link whose only behavior under test is event delivery. */
function stubLink(): { link: WorkerLink; emit: (event: WorkerEvent) => void } {
	let listener: ((event: WorkerEvent) => void) | null = null;
	const info: WorkerInfo = { projects: [], models: [], pinnedModels: [], visibleModels: [], thinkingLevels: [] };
	const link = {
		onEvent: (next: (event: WorkerEvent) => void) => {
			listener = next;
			return () => {
				listener = null;
			};
		},
		dispose: async () => {},
		info: async () => info,
	} as unknown as WorkerLink;
	return {
		link,
		emit: (event) => listener?.(event),
	};
}

describe("poisoned Worker withdrawal", () => {
	it("drops the registration when the Worker reports it can no longer serve", async () => {
		// No HTTP listener and no local Worker: the registry, the slot, and the
		// event delivery are the whole subject.
		const daemon = new Daemon();
		const registration = daemon.directory.register("w1", [{ name: "proj", explicit: true }]);
		const { link, emit } = stubLink();
		daemon.serveWorkerLink("w1", link, []);
		expect(daemon.directory.ownerOf("proj")?.workerId).toBe("w1");

		emit({ kind: "unavailable", reason: "dispose failed" });

		// The names are released rather than left owned by a Worker that refuses
		// every operation, so a successor process can claim them.
		expect(daemon.directory.ownerOf("proj")).toBeNull();
		expect(daemon.directory.snapshot().workers).toEqual([]);
		expect(daemon.directory.hasAuthorization(registration.authorization)).toBe(false);
		await daemon.dispose();
	});

	it("keeps other Workers' registrations when one is withdrawn", async () => {
		const daemon = new Daemon();
		daemon.directory.register("w1", [{ name: "first", explicit: true }]);
		daemon.directory.register("w2", [{ name: "second", explicit: true }]);
		const first = stubLink();
		const second = stubLink();
		daemon.serveWorkerLink("w1", first.link, []);
		daemon.serveWorkerLink("w2", second.link, []);

		first.emit({ kind: "unavailable", reason: "dispose failed" });

		expect(daemon.directory.ownerOf("first")).toBeNull();
		expect(daemon.directory.ownerOf("second")?.workerId).toBe("w2");
		await daemon.dispose();
	});
});
