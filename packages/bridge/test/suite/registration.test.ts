// Worker registration and the Project directory (ADR 18): atomic naming,
// explicit-conflict refusal, generations, and name reuse. Pure registry
// behaviour; the delivery side is exercised in daemon-activations.test.ts.

import { describe, expect, it } from "vitest";
import { WorkerRegistry } from "../../src/host/registration.ts";

const derived = (name: string) => ({ name, explicit: false });
const explicit = (name: string) => ({ name, explicit: true });

describe("WorkerRegistry", () => {
	it("gives two derived Projects with the same name distinct accepted names", () => {
		const registry = new WorkerRegistry();
		const first = registry.register("w1", [derived("foo")]);
		const second = registry.register("w2", [derived("foo")]);

		expect(first.projects).toEqual(["foo"]);
		expect(second.projects).toEqual(["foo-2"]);
		expect(second.generation).toBeGreaterThan(first.generation);
		// The address the client uses is the accepted name.
		expect(registry.ownerOf("foo")?.workerId).toBe("w1");
		expect(registry.ownerOf("foo-2")?.workerId).toBe("w2");
	});

	it("suffixes past an occupied cluster", () => {
		const registry = new WorkerRegistry();
		registry.register("w1", [derived("foo")]);
		registry.register("w2", [derived("foo")]);
		expect(registry.register("w3", [derived("foo")]).projects).toEqual(["foo-3"]);
	});

	it("refuses an explicit name conflict instead of renaming it", () => {
		const registry = new WorkerRegistry();
		registry.register("w1", [explicit("foo")]);
		expect(() => registry.register("w2", [explicit("foo")])).toThrow(/already claimed/);
		// A refused registration claims nothing and creates no generation.
		expect(registry.generationOf("w2")).toBeNull();
		expect(registry.ownerOf("foo")?.workerId).toBe("w1");
	});

	it("publishes a multi-Project set atomically or not at all", () => {
		const registry = new WorkerRegistry();
		registry.register("w1", [explicit("bar")]);
		// The middle name conflicts: neither the first nor the third may land.
		expect(() => registry.register("w2", [explicit("a"), explicit("bar"), explicit("c")])).toThrow(/bar/);
		expect(registry.ownerOf("a")).toBeNull();
		expect(registry.ownerOf("c")).toBeNull();
		expect(registry.snapshot().workers).toHaveLength(1);
	});

	it("resolves an automatic conflict inside one registration", () => {
		const registry = new WorkerRegistry();
		// Two Projects deriving the same name in one registration are still two
		// Projects and need two addresses.
		const registration = registry.register("w1", [derived("foo"), derived("foo")]);
		expect(registration.projects).toEqual(["foo", "foo-2"]);
	});

	it("frees a name on unregister and gives a replacement a new generation", () => {
		const registry = new WorkerRegistry();
		const first = registry.register("w1", [derived("foo")]);
		registry.unregister("w1");
		expect(registry.ownerOf("foo")).toBeNull();

		const second = registry.register("w2", [derived("foo")]);
		expect(second.projects).toEqual(["foo"]);
		expect(second.generation).not.toBe(first.generation);
		// The name row is the registration, not a retained unavailable placeholder:
		// a withdrawn Worker is simply gone from the directory.
		expect(registry.snapshot().workers).toEqual([
			{ workerId: "w2", generation: second.generation, authorization: expect.any(String), projects: ["foo"] },
		]);
	});

	it("reports a conflict when a reconnecting Worker asks for a taken name", () => {
		const registry = new WorkerRegistry();
		registry.register("w1", [derived("foo")]);
		registry.unregister("w1");
		registry.register("other", [derived("foo")]);

		// w1 reconnects and asks for the name it published before: it now
		// belongs to a live registration, so this is a conflict — not a silent
		// rename onto `foo-2`.
		expect(() => registry.register("w1", [derived("foo")], ["foo"])).toThrow(/changed hands/);
	});

	it("accepts previously held names when they are still free", () => {
		const registry = new WorkerRegistry();
		const first = registry.register("w1", [derived("foo")]);
		registry.unregister("w1");
		const again = registry.register("w1", [derived("something-else")], ["foo"]);
		expect(again.projects).toEqual(["foo"]);
		expect(again.generation).not.toBe(first.generation);
	});

	it("suffixes a Project a reconnecting Worker advertises for the first time", () => {
		const registry = new WorkerRegistry();
		registry.register("w1", [derived("foo")]);
		registry.register("w2", [derived("bar")]);
		registry.unregister("w2");
		// The process reconnects under a new registration and now serves a second
		// Project whose basename another Worker already owns. Only the name it
		// actually published before is held to an exact claim; the new one is a
		// first-time derived name.
		const again = registry.register("w2-reconnect", [derived("bar"), derived("foo")], ["bar"]);
		expect(again.projects).toEqual(["bar", "foo-2"]);
		// The suffix is per registration: `foo` itself still belongs to w1.
		expect(registry.ownerOf("foo")?.workerId).toBe("w1");
		expect(registry.ownerOf("foo-2")?.workerId).toBe("w2-reconnect");
	});

	it("refuses a second registration for a live Worker id", () => {
		const registry = new WorkerRegistry();
		registry.register("w1", [derived("foo")]);
		expect(() => registry.register("w1", [derived("bar")])).toThrow(/already registered/);
	});

	it("authorizes a cursor only for the registration that owns the Project", () => {
		const registry = new WorkerRegistry();
		const first = registry.register("w1", [derived("foo")]);
		expect(registry.authorizes("foo", first.authorization)).toBe(true);
		expect(registry.authorizes("foo", undefined)).toBe(false);
		expect(registry.authorizes("foo", String(first.generation))).toBe(false);
		expect(registry.authorizes("bar", first.authorization)).toBe(false);

		// A replacement registration under the same name does not inherit it.
		registry.unregister("w1");
		const second = registry.register("w2", [derived("foo")]);
		expect(registry.authorizes("foo", first.authorization)).toBe(false);
		expect(registry.authorizes("foo", second.authorization)).toBe(true);
	});

	it("never authorizes a previous daemon incarnation's cache", () => {
		// A restarted daemon starts its generations at 1 again. Without the
		// incarnation in the authorization, the replacement would accept a
		// baseline that a copied Session file made equal-id but divergent.
		const restarted = new WorkerRegistry({ incarnation: "incarnation-b" });
		const first = new WorkerRegistry({ incarnation: "incarnation-a" }).register("local", [derived("foo")]);
		const replacement = restarted.register("local", [derived("foo")]);

		expect(replacement.generation).toBe(first.generation);
		expect(restarted.authorizes("foo", first.authorization)).toBe(false);
		expect(restarted.authorizes("foo", replacement.authorization)).toBe(true);
	});

	it("notifies listeners on register and unregister only when state changed", () => {
		const registry = new WorkerRegistry();
		let changes = 0;
		registry.onChange(() => {
			changes++;
		});

		registry.register("w1", [derived("foo")]);
		expect(changes).toBe(1);
		registry.unregister("nobody");
		expect(changes).toBe(1);
		registry.unregister("w1");
		expect(changes).toBe(2);
	});
});
