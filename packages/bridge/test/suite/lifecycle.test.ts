// Ownership closure contract (ADR 18): reservations exist before a factory can
// produce an effect, teardown drains admitted work before releasing claims, and
// a cleanup failure poisons the owner instead of exposing its claims.

import { describe, expect, it } from "vitest";
import { type Claim, type DrainReport, LifecycleScope } from "../../src/host/lifecycle.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Let queued continuations run. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("LifecycleScope and slots", () => {
	it("waits for an admitted factory even when drain starts before it settles", async () => {
		const scope = new LifecycleScope("test");
		const gate = deferred<string>();
		const events: string[] = [];
		const slot = scope.reserve<string>("work", {
			dispose: () => {
				events.push("dispose");
			},
			onSettled: (outcome) => events.push(`settled:${outcome}`),
		});

		let draining = false;
		let drained: Promise<void> | null = null;
		slot.start(() => {
			// The slot joined the scope before this factory ran, so a drain started from
			// inside the factory (a link closing during synchronous delivery) must wait
			// for the factory rather than assuming the owner is idle.
			expect(slot.state).toBe("acquiring");
			drained = scope.drain("test").then(() => {
				draining = true;
			});
			return gate.promise;
		});
		await settle();
		expect(scope.state).toBe("draining");
		expect(draining).toBe(false);
		expect(events).toEqual([]);

		gate.resolve("value");
		await expect(slot.ready).rejects.toThrow(/released during acquisition/);
		await expect(slot.settled).resolves.toBe("released");
		if (drained === null) throw new Error("drain was not started");
		await drained;
		expect(events).toEqual(["dispose", "settled:released"]);
	});

	it("cleans up a value produced after an early release and rejects readiness", async () => {
		const scope = new LifecycleScope("test");
		const gate = deferred<string>();
		const disposed: string[] = [];
		const slot = scope.reserve<string>("late", {
			dispose: (value) => {
				disposed.push(value);
			},
		});
		slot.start(() => gate.promise);
		slot.release();
		slot.release();

		gate.resolve("lease");
		await expect(slot.ready).rejects.toThrow(/released during acquisition/);
		await expect(slot.settled).resolves.toBe("released");
		expect(disposed).toEqual(["lease"]);
		expect(scope.state).toBe("open");
	});

	it("never invokes a factory reserved after the scope began draining", async () => {
		const scope = new LifecycleScope("test");
		const slot = scope.reserve("reserved", { dispose: () => {} });
		slot.release();
		let started = false;
		expect(() =>
			slot.start(() => {
				started = true;
				return "value";
			}),
		).toThrow(/already started|disposed/);
		await expect(slot.settled).resolves.toBe("released");
		expect(started).toBe(false);

		const draining = scope.drain("test");
		await expect(Promise.resolve().then(() => scope.reserve("too-late", { dispose: () => {} }))).rejects.toThrow(
			/disposed/,
		);
		await draining;
		await expect(Promise.resolve().then(() => scope.reserve("later", { dispose: () => {} }))).rejects.toThrow(
			/disposed/,
		);
	});

	it("runs a stop before disposal and waits for late acquisition during drain", async () => {
		const scope = new LifecycleScope("test");
		const gate = deferred<string>();
		const events: string[] = [];
		const slot = scope.reserve<string>("observing", {
			stop: async () => {
				events.push("stop");
			},
			dispose: () => {
				events.push("dispose");
			},
		});
		slot.start(() => gate.promise);
		const drained = scope.drain("link closed");
		expect(events).toEqual(["stop"]);

		gate.resolve("lease");
		const report = await drained;
		expect(report.state).toBe("released");
		expect(events).toEqual(["stop", "dispose"]);
	});

	it("poisons on cleanup failure, retains claims, and still cleans up siblings", async () => {
		const scope = new LifecycleScope("test");
		const claims: Claim[] = [
			{ name: "storage", release: () => {} },
			{ name: "session-id", release: () => {} },
		];
		const handles = claims.map((claim) => scope.hold(claim));
		const cleaned: string[] = [];
		const failing = scope.reserve("failing", {
			dispose: () => {
				cleaned.push("failing");
				throw new Error("dispose failed");
			},
		});
		failing.start(() => "failing resource");
		const healthy = scope.reserve("healthy", {
			dispose: () => {
				cleaned.push("healthy");
			},
		});
		healthy.start(() => "healthy resource");
		await Promise.all([failing.ready, healthy.ready]);

		const report = await scope.drain("Worker disposed");
		expect(cleaned.sort()).toEqual(["failing", "healthy"]);
		expect(report.state).toBe("poisoned");
		expect(report.errors.map((error) => error.message)).toContain("dispose failed");
		expect(report.retainedClaims.sort()).toEqual(["session-id", "storage"]);
		expect(report.releasedClaims).toEqual([]);
		expect(scope.state).toBe("poisoned");
		await expect(handles[0].release()).resolves.toBe(false);
		await expect(handles[1].release()).resolves.toBe(false);
	});

	it("keeps an acquisition failure recoverable", async () => {
		const scope = new LifecycleScope("test");
		const slot = scope.reserve("missing", { dispose: () => {} });
		slot.start(() => Promise.reject(new Error("no such session")));
		await expect(slot.ready).rejects.toThrow("no such session");
		await expect(slot.settled).resolves.toBe("released");
		expect(scope.state).toBe("open");

		const report = await scope.drain();
		expect(report.state).toBe("released");
		expect(report.errors).toEqual([]);
	});

	it("shares one drain, releases claims once, and refuses admission afterwards", async () => {
		const scope = new LifecycleScope("test");
		const released: string[] = [];
		scope.hold({
			name: "storage",
			release: () => {
				released.push("storage");
			},
		});
		const slot = scope.reserve("live", { dispose: () => {} });
		slot.start(() => "value");
		await slot.ready;

		const [first, second] = [scope.drain("first"), scope.drain("second")];
		expect(first).toBe(second);
		const report = await first;
		expect(report.reason).toBe("first");
		expect(report.releasedClaims).toEqual(["storage"]);
		expect(released).toEqual(["storage"]);
		expect(scope.state).toBe("released");
		expect(() => scope.reserve("after", { dispose: () => {} })).toThrow(/disposed/);
	});

	it("retains only unreleased claims when a later release fails", async () => {
		const scope = new LifecycleScope("test");
		const released: string[] = [];
		scope.hold({
			name: "first",
			release: () => {
				released.push("first");
			},
		});
		scope.hold({
			name: "second",
			release: () => {
				throw new Error("release failed");
			},
		});
		scope.hold({
			name: "third",
			release: () => {
				released.push("third");
			},
		});

		const report = await scope.drain("startup rollback");
		expect(report.state).toBe("poisoned");
		expect(report.releasedClaims).toEqual(["first"]);
		expect(report.retainedClaims.sort()).toEqual(["second", "third"]);
		expect(released).toEqual(["first"]);
		expect(report.errors.map((error) => error.message)).toContain("release failed");
	});

	it("disposes a resource whose adoption failed instead of leaving it unowned", async () => {
		const scope = new LifecycleScope("test");
		const disposed: string[] = [];
		const slot = scope.reserve<string>("adopt", {
			dispose: (value: string) => {
				disposed.push(value);
			},
		});
		slot.start(
			() => "value",
			() => {
				throw new Error("adoption refused");
			},
		);
		await expect(slot.ready).rejects.toThrow("adoption refused");
		await expect(slot.settled).resolves.toBe("released");
		expect(disposed).toEqual(["value"]);
		expect(scope.state).toBe("open");
	});

	it("refuses admission after an explicit poison and still drains owned work", async () => {
		const scope = new LifecycleScope("test");
		const slot = scope.reserve("running", { dispose: () => {} });
		slot.start(() => "value");
		await slot.ready;

		scope.poison(new Error("manager teardown failed"));
		expect(scope.state).toBe("poisoned");
		expect(scope.accepting).toBe(false);
		expect(() => scope.hold({ name: "late", release: () => {} })).toThrow(/disposed/);

		const report = await scope.drain("shutdown");
		expect(report.state).toBe("poisoned");
		expect(report.reason).toBe("shutdown");
	});

	it("reflects a cleanup failure immediately, before drain is requested", async () => {
		const scope = new LifecycleScope("test");
		const slot = scope.reserve("failing", {
			dispose: () => {
				throw new Error("dispose failed");
			},
		});
		slot.start(() => "value");
		await slot.ready;
		slot.release();
		await settle();
		expect(slot.state).toBe("poisoned");
		expect(scope.state).toBe("poisoned");
		expect(scope.accepting).toBe(false);
	});

	it("runs teardown requests before waiting, so one stop can unblock another child", async () => {
		const scope = new LifecycleScope("test");
		const command = deferred<void>();
		let managerStopped = false;
		scope.reserve("command", {
			dispose: async () => {
				await command.promise;
			},
		});
		const manager = scope.reserve("manager", {
			dispose: () => {
				managerStopped = true;
				command.resolve();
			},
		});
		manager.start(() => "runtime");
		const report = await scope.drain("shutdown");
		expect(managerStopped).toBe(true);
		expect(report.state).toBe("released");
	});

	it("joins a stop requested before an acquisition fails instead of settling early", async () => {
		// A rejected acquisition is not proof that its effects stopped. If release
		// already requested a stop — a remote cancellation frame, say — settlement
		// has to wait for it, or drain releases claims beside unfinished cleanup.
		const scope = new LifecycleScope("test");
		const stopping = deferred<void>();
		let storageReleased = false;
		scope.hold({
			name: "storage",
			release: () => {
				storageReleased = true;
			},
		});
		const slot = scope.reserve<string>("pending", {
			stop: () => stopping.promise,
			dispose: () => {},
		});
		slot.start(() => Promise.reject(new Error("acquisition failed")));
		const draining = scope.drain("shutdown");
		await settle();
		expect(storageReleased).toBe(false);

		stopping.resolve();
		const report = await draining;
		expect(report.state).toBe("released");
		expect(storageReleased).toBe(true);
	});

	it("requests a stop when acquisition fails without a prior release", async () => {
		// A request that failed may still have produced effects on the other side
		// (a timed-out `observeSession`). The slot must therefore run its stop
		// before becoming terminal, instead of leaving the peer's work unreleased.
		const scope = new LifecycleScope("test");
		const stops: string[] = [];
		const slot = scope.reserve<string>("observation", {
			stop: () => {
				stops.push("stop");
			},
			dispose: () => {},
		});
		slot.start(() => Promise.reject(new Error("Worker link request timed out")));
		await expect(slot.ready).rejects.toThrow(/timed out/);
		await expect(slot.settled).resolves.toBe("released");
		expect(stops).toEqual(["stop"]);
		expect(scope.state).toBe("open");
	});

	it("poisons the owner when the stop requested by a failed acquisition fails", async () => {
		const scope = new LifecycleScope("test");
		const slot = scope.reserve<string>("observation", {
			stop: () => {
				throw new Error("release frame failed");
			},
			dispose: () => {},
		});
		slot.start(() => Promise.reject(new Error("acquisition failed")));
		await expect(slot.settled).resolves.toBe("poisoned");
		expect(scope.state).toBe("poisoned");
	});

	it("forgets a released slot and keeps a poisoned one tracked", async () => {
		// A long-lived owner must not accumulate every Activation or lease it ever
		// released. The slot, its value, and its readiness promise are the retention
		// path, so a successful release stops being tracked while a poisoned slot
		// stays for diagnosis.
		const scope = new LifecycleScope("test");
		const released = scope.reserve("released", { dispose: () => {} });
		released.start(() => "resource");
		await released.ready;
		expect(scope.tracking.slots).toBe(1);
		released.release();
		await released.settled;
		expect(scope.tracking.slots).toBe(0);
		expect(released.value).toBeUndefined();

		const poisoned = scope.reserve("poisoned", {
			dispose: () => {
				throw new Error("dispose failed");
			},
		});
		poisoned.start(() => "resource");
		await poisoned.ready;
		poisoned.release();
		await poisoned.settled;
		expect(scope.tracking.slots).toBe(1);
	});

	it("accounts for a release that fails synchronously before drain starts", async () => {
		// A release callback can throw before its in-flight record exists. The record
		// is published first, so the failure is retained and reported instead of
		// leaving an entry that never settles and makes drain wait forever.
		const scope = new LifecycleScope("test");
		const handle = scope.hold({
			name: "storage",
			release: () => {
				throw new Error("release failed");
			},
		});
		await expect(handle.release()).resolves.toBe(false);
		expect(scope.tracking).toEqual({ slots: 0, claims: 1, releasingClaims: 0 });

		const report = await scope.drain("shutdown");
		expect(report.state).toBe("poisoned");
		expect(report.retainedClaims).toEqual(["storage"]);
		expect(report.errors.map((error) => error.message)).toContain("release failed");
		expect(scope.tracking).toEqual({ slots: 0, claims: 1, releasingClaims: 0 });
	});

	it("does not report closure to a release that starts drain from its own callback", async () => {
		// The release can be the teardown trigger. Its in-flight record exists before
		// the callback runs, so the nested drain joins that release instead of reading
		// an empty held and in-flight set and reporting closure beside it.
		const scope = new LifecycleScope("test");
		const gate = deferred<void>();
		let nested: Promise<DrainReport> | null = null;
		const handle = scope.hold({
			name: "storage",
			release: () => {
				nested = scope.drain("from release");
				return gate.promise;
			},
		});
		const releasing = handle.release();
		await settle();
		if (nested === null) throw new Error("drain was not started");
		const inner: Promise<DrainReport> = nested;

		let closed = false;
		void inner.then(() => {
			closed = true;
		});
		await settle();
		expect(closed).toBe(false);
		expect(scope.state).toBe("draining");

		gate.resolve();
		await expect(releasing).resolves.toBe(true);
		const report = await inner;
		expect(report.state).toBe("released");
		expect(report.releasedClaims).toEqual(["storage"]);
		expect(report.retainedClaims).toEqual([]);
	});

	it("waits for a claim release that was already in flight", async () => {
		// Draining beside a caller-initiated release would report closure while the
		// claim may still be held. The report must name it as released and include
		// its outcome.
		const scope = new LifecycleScope("test");
		const releasing = deferred<void>();
		let released = false;
		const handle = scope.hold({
			name: "storage",
			release: async () => {
				await releasing.promise;
				released = true;
			},
		});
		const release = handle.release();
		const draining = scope.drain("shutdown");
		await settle();
		expect(released).toBe(false);
		releasing.resolve();
		const report = await draining;
		expect(released).toBe(true);
		expect(report.state).toBe("released");
		expect(report.releasedClaims).toEqual(["storage"]);
		expect(report.retainedClaims).toEqual([]);
		await expect(release).resolves.toBe(true);
	});

	it("retains a claim whose in-flight release fails during drain", async () => {
		const scope = new LifecycleScope("test");
		const releasing = deferred<void>();
		const release = scope
			.hold({
				name: "storage",
				release: async () => {
					await releasing.promise;
					throw new Error("release failed");
				},
			})
			.release();
		const draining = scope.drain("shutdown");
		await settle();
		releasing.resolve();
		const report = await draining;
		expect(report.state).toBe("poisoned");
		expect(report.releasedClaims).toEqual([]);
		expect(report.retainedClaims).toEqual(["storage"]);
		expect(report.errors.map((error) => error.message)).toContain("release failed");
		await expect(release).resolves.toBe(false);
	});

	it("shares one drain with a child that requests teardown from its stop", async () => {
		// A child may request its owner's drain (the ADR allows it). The scope is
		// itself an owner, so its report has to be published before the body
		// requests stops; otherwise the child starts a second run and both reports
		// account for the same claims.
		const scope = new LifecycleScope("test");
		const releases: string[] = [];
		scope.hold({
			name: "storage",
			release: () => {
				releases.push("storage");
			},
		});
		let inner: Promise<DrainReport> | undefined;
		const slot = scope.reserve("live", {
			stop: () => {
				inner = scope.drain("from child");
			},
			dispose: () => {},
		});
		slot.start(() => "resource");

		const outer = scope.drain("from owner");
		expect(inner).toBe(outer);
		const report = await outer;
		await inner;
		expect(releases).toEqual(["storage"]);
		expect(report).toMatchObject({ state: "released", releasedClaims: ["storage"], retainedClaims: [] });
		expect(scope.tracking).toEqual({ slots: 0, claims: 0, releasingClaims: 0 });
	});

	it("drains a claim release begun while it joins an earlier one", async () => {
		// Session teardown releases its Session-id claim concurrently with the Worker
		// drain. A release that starts while the drain awaits an earlier one is in
		// flight but absent from `#claims`, so a report taken from two snapshots
		// claims closure beside an undrained claim.
		const scope = new LifecycleScope("test");
		const storageGate = deferred<void>();
		const sessionIdGate = deferred<void>();
		const storage = scope.hold({ name: "storage", release: () => storageGate.promise });
		const sessionId = scope.hold({ name: "session-id", release: () => sessionIdGate.promise });
		const storageRelease = storage.release();
		const draining = scope.drain("shutdown");
		await settle();

		const sessionIdRelease = sessionId.release();
		await settle();
		// Both releases are in flight: the drain is joining the first while the second
		// begins, which is the window a two-snapshot report misses.
		expect(scope.tracking.releasingClaims).toBe(2);

		storageGate.resolve();
		sessionIdGate.reject(new Error("session-id release failed"));
		await expect(storageRelease).resolves.toBe(true);
		await expect(sessionIdRelease).resolves.toBe(false);

		const report = await draining;
		expect(report.state).toBe("poisoned");
		expect(report.releasedClaims).toEqual(["storage"]);
		expect(report.retainedClaims).toEqual(["session-id"]);
		expect(report.errors.map((error) => error.message)).toContain("session-id release failed");
		// The retained claim stays accounted for, so nothing reports it as closure.
		expect(scope.tracking).toEqual({ slots: 0, claims: 1, releasingClaims: 0 });
	});

	it("reports a claim release that starts during the join as released", async () => {
		const scope = new LifecycleScope("test");
		const storageGate = deferred<void>();
		const sessionIdGate = deferred<void>();
		const storage = scope.hold({ name: "storage", release: () => storageGate.promise });
		const sessionId = scope.hold({ name: "session-id", release: () => sessionIdGate.promise });
		const storageRelease = storage.release();
		const draining = scope.drain("shutdown");
		await settle();

		const sessionIdRelease = sessionId.release();
		await settle();
		storageGate.resolve();
		await settle();
		sessionIdGate.resolve();

		await expect(storageRelease).resolves.toBe(true);
		await expect(sessionIdRelease).resolves.toBe(true);
		const report = await draining;
		expect(report.state).toBe("released");
		expect(report.releasedClaims.sort()).toEqual(["session-id", "storage"]);
		expect(report.retainedClaims).toEqual([]);
		expect(scope.tracking).toEqual({ slots: 0, claims: 0, releasingClaims: 0 });
	});
});
