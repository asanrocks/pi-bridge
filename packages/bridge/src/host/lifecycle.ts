// ============================================================================
// Lifecycle — ownership closure for host owners (ADR 18).
//
// Two runtime state machines enforce one rule: reserve before acquire, drain
// before release. A Scope is one owner's admission boundary; a Slot is one
// reserved resource. The record is installed synchronously in the scope before
// a factory can produce an effect, and teardown requests a stop, waits for
// every admitted acquisition and cleanup, and only then releases claims.
//
// These are host owners only: a claim is a storage lock, a durable Session-id
// reservation, or an address reservation. The browser keeps its own local
// observation records because it holds no host claim; see docs/web/architecture.md.
//
// What the library cannot do is discover work that bypasses it: a promise
// started outside a slot is invisible to drain. Adapter tests establish that
// every effect of an owner enters through this module.
// ============================================================================

export type ScopeState = "open" | "draining" | "released" | "poisoned";
export type SlotState = "reserved" | "acquiring" | "live" | "released" | "poisoned";
export type SlotOutcome = "released" | "poisoned";

/**
 * A resource whose release has safety meaning. The scope holds it; release is
 * reached through the returned handle so a poisoned owner cannot drop it.
 */
export interface Claim {
	readonly name: string;
	release(): void | Promise<void>;
}

/** The only path to releasing one held claim. */
export interface ClaimHandle {
	readonly name: string;
	/** Release through the owning scope. Resolves false when the scope is
	 * poisoned (the claim is retained) or the handle was already released. */
	release(): Promise<boolean>;
}

export interface SlotOptions<T> {
	/** Requests teardown as soon as the slot is released, even while the
	 * acquisition is still in flight. Used when waiting for acquisition could
	 * delay the stop the cleanup needs. */
	stop?: () => void | Promise<void>;
	/** Releases the acquired resource exactly once: on release while live, or
	 * on the value a late acquisition produced after an earlier release. A
	 * failure poisons the slot and its scope. */
	dispose: (resource: T) => void | Promise<void>;
	/** Domain bookkeeping once the slot is terminal, e.g. removing a routing
	 * record. Runs before `settled` resolves and cannot change the outcome. */
	onSettled?: (outcome: SlotOutcome) => void;
}

/** One reserved resource. Created only by a scope. */
export interface Slot<T> {
	readonly name: string;
	readonly state: SlotState;
	/** The acquired value while the slot is live. */
	readonly value: T | undefined;
	/** Acquisition result. Rejects when acquisition fails, or when the slot is
	 * released before acquisition settles. Resolving does not mean the resource
	 * has finished: release still runs cleanup. */
	readonly ready: Promise<T>;
	/** Terminal outcome of acquisition and cleanup. */
	readonly settled: Promise<SlotOutcome>;
	/** The cleanup failure, while `state` is `poisoned`. */
	readonly error: Error | null;
	/**
	 * Begin acquisition. Admits the work under the owning scope before invoking
	 * the factory, so the scope can drain it. `onAcquired` runs synchronously
	 * when acquisition settles and the slot is still wanted; a throw from it
	 * disposes the resource.
	 *
	 * A failed acquisition first runs the slot's `stop`, because a peer whose
	 * request failed (a timeout) may have produced effects anyway.
	 */
	start(factory: () => T | Promise<T>, onAcquired?: (value: T) => void): void;
	/** End the slot. Idempotent, and valid in every state. A reserved slot never
	 * invokes its factory; an acquiring slot disposes the value its factory
	 * later produces. */
	release(): void;
}

export interface DrainReport {
	readonly label: string;
	readonly reason: string;
	readonly state: "released" | "poisoned";
	/** Acquisition-independent failures: stop or cleanup failures, and claim
	 * releases that could not be verified. */
	readonly errors: Error[];
	readonly releasedClaims: string[];
	/** Claims kept because the owner is poisoned or a release was uncertain. */
	readonly retainedClaims: string[];
}

function toError(reason: unknown): Error {
	if (reason instanceof Error) return reason;
	return new Error(String(reason));
}

function isThenable(value: unknown): value is Promise<unknown> {
	return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

class SlotImpl<T> implements Slot<T> {
	readonly name: string;
	#scope: LifecycleScope;
	#options: SlotOptions<T>;
	#state: SlotState = "reserved";
	#value: T | undefined;
	#hasValue = false;
	#released = false;
	#error: Error | null = null;
	#stop: Promise<void> | null = null;
	#ready: Promise<T>;
	#resolveReady!: (value: T) => void;
	#rejectReady!: (error: Error) => void;
	#settled: Promise<SlotOutcome>;
	#resolveSettled!: (outcome: SlotOutcome) => void;
	#finished = false;
	#disposing = false;

	constructor(scope: LifecycleScope, name: string, options: SlotOptions<T>) {
		this.name = name;
		this.#scope = scope;
		this.#options = options;
		this.#ready = new Promise<T>((resolve, reject) => {
			this.#resolveReady = resolve;
			this.#rejectReady = reject;
		});
		this.#settled = new Promise<SlotOutcome>((resolve) => {
			this.#resolveSettled = resolve;
		});
		// A caller that never awaits `ready` must not turn a cancelled acquisition
		// into an unhandled rejection.
		void this.#ready.catch(() => {});
	}

	get state(): SlotState {
		return this.#state;
	}

	get value(): T | undefined {
		return this.#hasValue ? this.#value : undefined;
	}

	get ready(): Promise<T> {
		return this.#ready;
	}

	get settled(): Promise<SlotOutcome> {
		return this.#settled;
	}

	get error(): Error | null {
		return this.#error;
	}

	start(factory: () => T | Promise<T>, onAcquired?: (value: T) => void): void {
		if (this.#state !== "reserved") throw new Error(`Lifecycle slot ${this.name} has already started`);
		this.#scope.assertAccepting();
		this.#state = "acquiring";
		let produced: T | Promise<T>;
		try {
			produced = factory();
		} catch (err) {
			this.#failAcquisition(toError(err));
			return;
		}
		this.#acquire(produced, onAcquired);
	}

	#acquire(produced: T | Promise<T>, onAcquired?: (value: T) => void): void {
		// A synchronous result settles synchronously, so a reservation released right
		// after `start` sees a live resource instead of deferring cleanup by a turn.
		if (isThenable(produced)) {
			void produced.then(
				(value) => this.#acquired(value as T, onAcquired),
				(err: unknown) => this.#failAcquisition(toError(err)),
			);
			return;
		}
		this.#acquired(produced as T, onAcquired);
	}

	/**
	 * Acquisition failed. A caller release accepted in that window still keeps the
	 * slot from the caller, and a requested stop must finish before the slot
	 * settles: a remote request that failed may have produced effects whose cleanup
	 * is still running.
	 *
	 * A slot with a `stop` therefore requests one even when nothing was delivered,
	 * which is what lets a timed-out acquisition reach the peer.
	 */
	#failAcquisition(error: Error): void {
		if (this.#finished || this.#state !== "acquiring") return;
		// The acquisition's own failure explains the outcome; a release in that window
		// only decides that the slot is not handed to the caller.
		if (this.#options.stop === undefined) {
			this.#finish("released", error);
			return;
		}
		void this.#requestStop().then(() => {
			if (this.#finished) return;
			this.#rejectReady(error);
			this.#finish(this.#error === null ? "released" : "poisoned", this.#error ?? undefined);
		});
	}

	release(): void {
		if (this.#released) return;
		this.#released = true;
		switch (this.#state) {
			case "reserved":
				// Never started: the factory must not run, and there is no resource.
				this.#finish("released", new Error(`${this.name} was released before it started`));
				return;
			case "acquiring":
				// Request the stop now; the value a late acquisition produces is only
				// cleaned up, never handed to the caller.
				void this.#requestStop();
				return;
			case "live": {
				const value = this.#value as T;
				this.#state = "released";
				void this.#dispose(value);
				return;
			}
			default:
				return;
		}
	}

	#acquired(value: T, onAcquired?: (value: T) => void): void {
		// A release during acquisition wins even though the factory succeeded.
		if (this.#released) {
			this.#value = value;
			this.#hasValue = true;
			this.#state = "released";
			void this.#dispose(value, new Error(`${this.name} was released during acquisition`));
			return;
		}
		this.#value = value;
		this.#hasValue = true;
		this.#state = "live";
		try {
			onAcquired?.(value);
		} catch (err) {
			// The caller could not adopt the resource, so the slot disposes it rather
			// than leaving an unowned effect behind.
			this.#released = true;
			this.#state = "released";
			void this.#dispose(value, toError(err));
			return;
		}
		this.#resolveReady(value);
	}

	async #requestStop(): Promise<void> {
		if (this.#options.stop === undefined) return;
		if (this.#stop === null) {
			let stopping: void | Promise<void>;
			try {
				// Request the stop synchronously: a child whose teardown unblocks another
				// child must not wait behind an acquisition continuation.
				stopping = this.#options.stop();
			} catch (err) {
				this.#error ??= toError(err);
				this.#scope.poison(err);
				return;
			}
			this.#stop = Promise.resolve(stopping).then(
				() => undefined,
				(err: unknown) => {
					this.#error ??= toError(err);
					this.#scope.poison(err);
				},
			);
		}
		await this.#stop;
	}

	#dispose(value: T, rejectReady?: Error): void {
		if (this.#disposing) return;
		this.#disposing = true;
		// A stop with no awaiting phase must still defer disposal until it settles;
		// otherwise the resource is released as soon as the stop is requested.
		if (this.#options.stop === undefined) {
			this.#invokeDispose(value, rejectReady);
			return;
		}
		void this.#requestStop().then(() => this.#invokeDispose(value, rejectReady));
	}

	/** Invoke the domain cleanup once and settle the slot. Synchronous cleanup
	 * completes synchronously, which matters for a release that a caller observes
	 * immediately (a superseded view, a socket close). */
	#invokeDispose(value: T, rejectReady?: Error): void {
		let failure: Error | null = this.#error;
		const finish = (err?: unknown): void => {
			if (err !== undefined) {
				failure ??= toError(err);
				this.#scope.poison(err);
			}
			if (rejectReady !== undefined) this.#rejectReady(rejectReady);
			this.#finish(failure === null ? "released" : "poisoned", failure ?? undefined);
		};
		try {
			const result = this.#options.dispose(value);
			if (isThenable(result)) {
				void result.then(
					() => finish(),
					(err: unknown) => finish(err),
				);
			} else {
				finish();
			}
		} catch (err) {
			finish(err);
		}
	}

	/** Terminal transition. Runs at most once, and always settles `settled`. */
	#finish(outcome: SlotOutcome, error?: Error): void {
		if (this.#finished) return;
		this.#finished = true;
		this.#state = outcome;
		if (error !== undefined) {
			this.#error ??= error;
		}
		if (this.#error !== null) this.#rejectReady(this.#error);
		try {
			this.#options.onSettled?.(outcome);
		} catch (settleError) {
			// Bookkeeping is not a resource: it cannot change the slot's outcome, and
			// a failure here must not leave `settled` unresolved for drain.
			this.#error ??= toError(settleError);
			this.#scope.poison(settleError);
		}
		this.#resolveSettled(outcome);
		if (outcome === "released") {
			// The resource is gone: stop retaining it, and stop tracking the slot, so a
			// long-lived owner does not accumulate every Activation or lease it ever
			// released. A poisoned slot stays tracked for diagnostics.
			this.#value = undefined;
			this.#hasValue = false;
			this.#scope.forget(this as unknown as SlotImpl<never>);
		}
	}
}

/**
 * One owner's admission and teardown boundary. Every effect it admits must be a
 * slot or a held claim; `drain` is then the proof of closure.
 */
export class LifecycleScope {
	readonly label: string;
	#state: ScopeState = "open";
	#faulted = false;
	#poisonError: Error | null = null;
	#slots = new Set<SlotImpl<never>>();
	#claims = new Map<string, Claim>();
	/** Releases a caller started and drain must join: a claim whose release is in
	 * flight is neither released nor retained until its outcome is known. */
	#claimReleases = new Map<string, Promise<boolean>>();
	/** Failed claim releases. Recorded where the failure happens, so a release that
	 * settles before drain looks for it is still reported. */
	#claimFailures: Error[] = [];
	#drain: Promise<DrainReport> | null = null;

	constructor(label: string) {
		this.label = label;
	}

	get state(): ScopeState {
		return this.#state;
	}

	/** True while the scope admits new work. */
	get accepting(): boolean {
		return this.#state === "open" && !this.#faulted;
	}

	/** The failure that poisoned this owner, if any. */
	get poisonError(): Error | null {
		return this.#poisonError;
	}

	/** Counts for the quiescence oracle: slots still tracked (a successfully
	 * released slot is forgotten), held claims, and claim releases in flight. */
	get tracking(): { slots: number; claims: number; releasingClaims: number } {
		return { slots: this.#slots.size, claims: this.#claims.size, releasingClaims: this.#claimReleases.size };
	}

	/** @internal A slot that settled successfully is no longer owned: drop it so
	 * draining does not accumulate terminal slots for the owner's whole lifetime. */
	forget(slot: SlotImpl<never>): void {
		this.#slots.delete(slot);
	}

	/** Reserve one resource. The slot joins the scope before any effect starts. */
	reserve<T>(name: string, options: SlotOptions<T>): Slot<T> {
		this.assertAccepting();
		const slot = new SlotImpl<T>(this, name, options);
		this.#slots.add(slot as unknown as SlotImpl<never>);
		return slot;
	}

	/** Hold a claim whose release must wait for closure. */
	hold(claim: Claim): ClaimHandle {
		this.assertAccepting();
		if (this.#claims.has(claim.name) || this.#claimReleases.has(claim.name)) {
			throw new Error(`Lifecycle claim ${claim.name} is already held`);
		}
		this.#claims.set(claim.name, claim);
		return { name: claim.name, release: () => this.#releaseClaim(claim) };
	}

	/**
	 * Release one held claim through its owner. The claim stays accounted for while
	 * the release is in flight, so a concurrent drain joins that outcome instead of
	 * reporting closure beside a pending or failed release.
	 */
	#releaseClaim(claim: Claim): Promise<boolean> {
		// A poisoned owner retains its claims: releasing one could expose storage or
		// an identity to a successor while effects may still run.
		if (this.#state === "poisoned" || this.#faulted) return Promise.resolve(false);
		const inFlight = this.#claimReleases.get(claim.name);
		if (inFlight !== undefined) return inFlight;
		if (this.#claims.get(claim.name) !== claim) return Promise.resolve(false);
		this.#claims.delete(claim.name);
		// The in-flight record is installed before the callback runs, because the
		// callback can finish or re-enter synchronously: a release that throws
		// immediately would settle before a later `set` installed its entry (leaving
		// a permanently pending record that makes drain wait forever), and a release
		// that calls `drain()` would let that drain read closure beside itself. The
		// scope obeys the rule it enforces (ADR 18).
		let settleRelease!: (released: boolean) => void;
		const releasing = new Promise<boolean>((resolve) => {
			settleRelease = resolve;
		});
		this.#claimReleases.set(claim.name, releasing);
		void (async (): Promise<void> => {
			let released = false;
			try {
				await claim.release();
				released = true;
			} catch (err) {
				// An uncertain release is retained, and the owner is poisoned: a successor
				// cannot be authorized beside a claim that may still be held. The failure is
				// recorded here because this entry leaves `#claimReleases` before drain can
				// observe its outcome.
				this.#claims.set(claim.name, claim);
				this.#claimFailures.push(toError(err));
				this.poison(err);
			} finally {
				// Settle after leaving the in-flight set: a drain that joins this promise
				// must find the claim either released or back in the held set.
				this.#claimReleases.delete(claim.name);
				settleRelease(released);
			}
		})();
		return releasing;
	}

	/** Stop admitting work and retain claims. Drain still runs the owned work. */
	poison(reason: unknown): void {
		if (this.#state === "released") return;
		this.#faulted = true;
		this.#poisonError ??= toError(reason);
		if (this.#state === "open") this.#state = "poisoned";
	}

	/** Stop admission, request every stop, wait for all admitted work, then
	 * release claims. Idempotent: every caller shares one report.
	 *
	 * The scope is itself an owner, so its terminal record obeys the same rule as
	 * its children's: the report is published before the body can request a stop.
	 * A `stop` that calls `drain` (a child requesting its owner's teardown) then
	 * observes this promise instead of starting a second run. */
	drain(reason = "drained"): Promise<DrainReport> {
		if (this.#drain !== null) return this.#drain;
		let settle!: (report: DrainReport) => void;
		let fail!: (reason: unknown) => void;
		const report = new Promise<DrainReport>((resolve, reject) => {
			settle = resolve;
			fail = reject;
		});
		// Published before `#runDrain` runs, which requests stops synchronously.
		this.#drain = report;
		void this.#runDrain(reason).then(settle, fail);
		return report;
	}

	assertAccepting(): void {
		if (this.accepting) return;
		if (this.#state === "draining") throw new Error(`${this.label} is draining`);
		throw new Error(`${this.label} is disposed`);
	}

	async #runDrain(reason: string): Promise<DrainReport> {
		if (this.#state === "open") this.#state = "draining";
		const slots = [...this.#slots];
		// Request every stop before awaiting settlement: a child whose teardown is
		// what lets another child finish must not be left waiting.
		for (const slot of slots) slot.release();
		const errors: Error[] = [];
		for (const slot of slots) {
			const outcome = await slot.settled;
			if (outcome === "poisoned") errors.push(slot.error ?? new Error(`${slot.name} failed to clean up`));
		}
		const releasedClaims: string[] = [];
		const retainedClaims: string[] = [];
		// A release can begin while this loop awaits another one (a Session closing
		// during shutdown), so the claim set is drained to a fixpoint rather than
		// from two snapshots. A failed release re-enters `#claims` before its entry
		// leaves `#claimReleases`, so a claim that is in neither map has drained.
		for (;;) {
			if (this.#claimReleases.size > 0) {
				const inFlight = [...this.#claimReleases.entries()];
				const results = await Promise.all(inFlight.map(([, release]) => release));
				inFlight.forEach(([name], index) => {
					if (results[index]) releasedClaims.push(name);
				});
				continue;
			}
			// A fault means cleanup could not prove execution stopped: start no new
			// release, because a successor must not be authorized beside it.
			if (this.#faulted || errors.length > 0 || this.#claimFailures.length > 0) break;
			const next = this.#claims.entries().next();
			if (next.done === true) break;
			const [name, claim] = next.value;
			if (await this.#releaseClaim(claim)) {
				releasedClaims.push(name);
				continue;
			}
			break;
		}
		errors.push(...this.#claimFailures);
		this.#claimFailures = [];
		const faulty = this.#faulted || errors.length > 0;
		if (faulty) retainedClaims.push(...this.#claims.keys());
		const poisoned = this.#faulted || errors.length > 0;
		if (poisoned) {
			this.#poisonError ??= errors[0] ?? new Error(reason);
			this.#state = "poisoned";
		} else {
			this.#state = "released";
		}
		return {
			label: this.label,
			reason,
			state: poisoned ? "poisoned" : "released",
			errors,
			releasedClaims,
			retainedClaims,
		};
	}
}
