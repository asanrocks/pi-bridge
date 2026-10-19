// ADR 17 commit 8a: the payload watch registry. One backing watch serves every
// owner of a `(entryId, key)` slot; releasing one owner keeps the others; the
// last release cancels. A terminal result is delivered once and ends the
// watch, and a re-watch starts a fresh baseline.

import { describe, expect, it } from "vitest";
import type { PayloadKey, PayloadResult } from "../../src/core/index.ts";
import { createWatchRegistry, TOOL_RESULT_DETAILS_PAYLOAD_KEY } from "../../src/core/index.ts";

const KEY = TOOL_RESULT_DETAILS_PAYLOAD_KEY;
type Start = { entryId: string; key: PayloadKey | undefined };

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

function makeSource(live = true) {
	const starts: Start[] = [];
	const stops: Start[] = [];
	let pending = deferred<PayloadResult>();
	const source = {
		start(entryId: string, key: PayloadKey | undefined) {
			starts.push({ entryId, key });
			pending = deferred<PayloadResult>();
			return pending.promise.then((result) => ({ result, live }));
		},
		stop(entryId: string, key: PayloadKey | undefined) {
			stops.push({ entryId, key });
		},
	};
	return {
		source,
		starts,
		stops,
		resolve: (result: PayloadResult) => pending.resolve(result),
	};
}

describe("payload watch registry (ADR 17)", () => {
	it("shares one backing watch across owners", async () => {
		const s = makeSource();
		const registry = createWatchRegistry(s.source);
		const a: PayloadResult[] = [];
		const b: PayloadResult[] = [];
		registry.watch("e1", KEY, (r) => a.push(r));
		registry.watch("e1", KEY, (r) => b.push(r));

		expect(s.starts).toHaveLength(1);
		expect(registry.size()).toBe(1);

		s.resolve({ state: "available", revision: 1, value: { done: false } });
		await Promise.resolve();
		await Promise.resolve();
		expect(a).toEqual([{ state: "available", revision: 1, value: { done: false } }]);
		expect(b).toHaveLength(1);
	});

	it("keeps delivery until the last owner releases", () => {
		const s = makeSource();
		const registry = createWatchRegistry(s.source);
		const a: PayloadResult[] = [];
		const b: PayloadResult[] = [];
		const releaseA = registry.watch("e1", KEY, (r) => a.push(r));
		const releaseB = registry.watch("e1", KEY, (r) => b.push(r));

		releaseA();
		expect(s.stops).toHaveLength(0);
		registry.deliver("e1", KEY, { state: "available", revision: 2, value: 1 });
		expect(a).toHaveLength(0);
		expect(b).toHaveLength(1);

		releaseB();
		expect(s.stops).toHaveLength(1);
		// Late results after the last release are ignored.
		registry.deliver("e1", KEY, { state: "available", revision: 3, value: 2 });
		expect(b).toHaveLength(1);
		expect(registry.size()).toBe(0);
	});

	it("streams a live slot and ends on an explicit terminal result", async () => {
		const s = makeSource();
		const registry = createWatchRegistry(s.source);
		const seen: PayloadResult[] = [];
		registry.watch("e1", KEY, (r) => seen.push(r));
		// The backing watch resolves the initial value before live updates can
		// arrive (the server replies before it pushes).
		s.resolve({ state: "available", revision: 0, value: "start" });
		await Promise.resolve();
		await Promise.resolve();

		registry.deliver("e1", KEY, { state: "available", revision: 1, value: "interim" });
		registry.deliver("e1", KEY, { state: "available", revision: 2, value: "final" }, true);
		registry.deliver("e1", KEY, { state: "removed" });
		expect(seen.map((result) => result.state)).toEqual(["available", "available", "available"]);
		expect(registry.size()).toBe(0);
		expect(s.stops).toHaveLength(1);
	});

	it("ends a sealed (one-shot) watch on its first available value", async () => {
		const s = makeSource(false);
		const registry = createWatchRegistry(s.source);
		const seen: PayloadResult[] = [];
		registry.watch("e1", KEY, (r) => seen.push(r));
		s.resolve({ state: "available", revision: 0, value: "sealed" });
		await Promise.resolve();
		await Promise.resolve();
		expect(seen).toHaveLength(1);
		expect(registry.size()).toBe(0);
	});

	it("starts a fresh baseline when re-watched after a release", () => {
		const s = makeSource();
		const registry = createWatchRegistry(s.source);
		const release = registry.watch("e1", KEY, () => {});
		release();
		registry.watch("e1", KEY, () => {});
		expect(s.starts).toHaveLength(2);
		expect(s.stops).toHaveLength(1);
	});

	it("turns a start failure into a terminal failed result", async () => {
		const registry = createWatchRegistry({
			start: () => Promise.reject(new Error("boom")),
			stop: () => {},
		});
		const seen: PayloadResult[] = [];
		registry.watch("e1", KEY, (r) => seen.push(r));
		await Promise.resolve();
		await Promise.resolve();
		expect(seen[0]?.state).toBe("failed");
		expect(registry.size()).toBe(0);
	});

	it("releases every watch", () => {
		const s = makeSource();
		const registry = createWatchRegistry(s.source);
		registry.watch("e1", KEY, () => {});
		registry.watch("e2", undefined, () => {});
		expect(registry.size()).toBe(2);
		registry.releaseAll();
		expect(registry.size()).toBe(0);
		expect(s.stops).toHaveLength(2);
	});

	it("isolates a throwing listener from the other owners", () => {
		const s = makeSource();
		const registry = createWatchRegistry(s.source);
		const healthy: PayloadResult[] = [];
		registry.watch("e1", KEY, () => {
			throw new Error("boom");
		});
		registry.watch("e1", KEY, (r) => healthy.push(r));
		expect(() => registry.deliver("e1", KEY, { state: "available", revision: 1, value: 1 })).not.toThrow();
		expect(healthy).toHaveLength(1);
	});
});
