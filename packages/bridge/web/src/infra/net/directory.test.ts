// directory — one reader for both halves of `getDaemonInfo` (ADR 18). The
// Project directory is endpoint-global; the execution-backed catalogue belongs
// to the Project on screen. A caller asking for that catalogue while a read is
// already in flight must still get it read: joining the in-flight promise is
// only correct if the next pass takes over the newer scope.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeClient } from "../../../../src/core/index.ts";
import { backendOf, getStore, selectModels, selectProjects } from "../state/store.tsx";
import { refreshDirectory, resetDirectory } from "./directory.ts";

const project = (id: string) => ({ id, cwd: `/w/${id}`, defaultModel: null, defaultThinkingLevel: null });

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

afterEach(() => {
	resetDirectory("default");
	getStore().getState().setCurrentSession(null, null);
});

describe("directory reads", () => {
	it("reads the catalogue a caller requested during an unscoped read", async () => {
		const replies: Array<(reply: unknown) => void> = [];
		const getDaemonInfo = vi.fn(
			() =>
				new Promise((resolve) => {
					replies.push(resolve);
				}),
		);
		const client = { authorizationOf: () => null, getDaemonInfo } as unknown as BridgeClient;
		getStore().getState().setCurrentSession("foo", "s");

		// Initialization starts the union read; committing the address then asks
		// for `foo`'s catalogue while that read is still in flight.
		const initialization = refreshDirectory("default", client);
		const catalogue = refreshDirectory("default", client, "foo");
		expect(getDaemonInfo).toHaveBeenCalledTimes(1);

		replies[0]?.({ ok: true, projects: [project("foo")], models: [{ provider: "p", id: "union" }] });
		await vi.waitFor(() => expect(getDaemonInfo).toHaveBeenCalledTimes(2));
		// The repeat takes over the newer scope instead of replaying the union.
		expect(getDaemonInfo).toHaveBeenLastCalledWith("foo");
		replies[1]?.({
			ok: true,
			projects: [project("foo")],
			models: [{ provider: "p", id: "foo-model" }],
			thinkingLevels: ["off"],
			pinnedModels: [],
			visibleModels: [],
		});

		await Promise.all([initialization, catalogue]);
		expect(selectModels(getStore().getState()).map((model) => model.id)).toEqual(["foo-model"]);
	});

	it("keeps a Project's catalogue out of the view while another Project is on screen", async () => {
		const reply = deferred<unknown>();
		const client = { authorizationOf: () => null, getDaemonInfo: () => reply.promise } as unknown as BridgeClient;
		getStore().getState().setCurrentSession("bar", "s");
		getStore()
			.getState()
			.setCatalogue("default", "bar", {
				models: [{ provider: "p", id: "bar-model" } as never],
				thinkingLevels: [],
				pinnedModels: [],
				visibleModels: [],
			});

		const reading = refreshDirectory("default", client, "foo");
		// The tab opens another Project while `foo`'s read is in flight.
		getStore().getState().setCurrentSession("bar", "s");
		reply.resolve({ ok: true, projects: [project("foo"), project("bar")], models: [{ provider: "p", id: "foo" }] });
		await reading;

		// The directory always lands; the catalogue is the Project on screen's.
		expect(selectProjects(getStore().getState()).map((p) => p.id)).toEqual(["foo", "bar"]);
		expect(selectModels(getStore().getState()).map((model) => model.id)).toEqual(["bar-model"]);
	});

	it("does not leave the previous Project's catalogue on screen when the new one cannot be read", async () => {
		const getDaemonInfo = vi
			.fn()
			.mockResolvedValueOnce({
				ok: true,
				projects: [project("foo"), project("bar")],
				models: [{ provider: "p", id: "foo-model" }],
			})
			// `bar`'s scoped read is refused, and the unscoped fallback carries no
			// catalogue at all.
			.mockResolvedValueOnce({ ok: false, error: "Project is unavailable: bar" })
			.mockResolvedValueOnce({ ok: true, projects: [project("foo"), project("bar")], models: [] });
		const client = { authorizationOf: () => null, getDaemonInfo } as unknown as BridgeClient;
		getStore().getState().setCurrentSession("foo", null);
		await refreshDirectory("default", client, "foo");
		expect(selectModels(getStore().getState()).map((model) => model.id)).toEqual(["foo-model"]);

		getStore().getState().setCurrentSession("bar", null);
		await refreshDirectory("default", client, "bar");
		// `foo`'s models must not stand in for a Project whose Worker could not
		// be read: an empty picker is honest, another environment's is not.
		expect(selectModels(getStore().getState())).toEqual([]);
	});

	it("drops a read whose endpoint connection closed", async () => {
		const reply = deferred<unknown>();
		const client = { authorizationOf: () => null, getDaemonInfo: () => reply.promise } as unknown as BridgeClient;

		const reading = refreshDirectory("default", client);
		const before = backendOf(getStore().getState(), "default").projects;
		resetDirectory("default");
		reply.resolve({ ok: true, projects: [project("late")] });
		await reading;

		// Nothing the closed connection answered may publish.
		expect(backendOf(getStore().getState(), "default").projects).toBe(before);
	});

	it.each([
		{ endpoint: "default", scope: undefined, selected: "foo" },
		{ endpoint: "other", scope: "foo", selected: "foo" },
	])(
		"does not publish the catalogue for $endpoint/$scope into a different selected scope",
		async ({ endpoint, scope, selected }) => {
			const reply = deferred<unknown>();
			const client = { authorizationOf: () => null, getDaemonInfo: () => reply.promise } as unknown as BridgeClient;
			getStore().setState({ currentEndpointId: null });
			getStore().getState().setCurrentSession(selected, null);
			const before = backendOf(getStore().getState(), endpoint).catalogue;
			const reading = refreshDirectory(endpoint, client, scope);
			reply.resolve({ ok: true, projects: [project("foo")], models: [{ provider: "p", id: "wrong-scope" }] });
			await reading;
			expect(backendOf(getStore().getState(), endpoint).catalogue).toBe(before);
			resetDirectory(endpoint);
		},
	);

	it("does not restart a dirty read after its connection closed", async () => {
		const reply = deferred<unknown>();
		const getDaemonInfo = vi.fn(() => reply.promise);
		const client = { authorizationOf: () => null, getDaemonInfo } as unknown as BridgeClient;
		const first = refreshDirectory("default", client);
		const joined = refreshDirectory("default", client, "foo");
		resetDirectory("default");
		const before = backendOf(getStore().getState(), "default").projects;
		reply.resolve({ ok: true, projects: [project("late")] });
		await Promise.all([first, joined]);
		expect(getDaemonInfo).toHaveBeenCalledTimes(1);
		expect(backendOf(getStore().getState(), "default").projects).toBe(before);
	});

	it("publishes no catalogue for the launcher and none for a Project that is no longer on screen", async () => {
		const getDaemonInfo = vi
			.fn()
			.mockResolvedValueOnce({
				ok: true,
				projects: [project("foo")],
				models: [{ provider: "p", id: "foo-model" }],
			})
			.mockResolvedValueOnce({ ok: true, projects: [project("foo")], models: [] });
		const client = { authorizationOf: () => null, getDaemonInfo } as unknown as BridgeClient;
		getStore().setState({ currentEndpointId: null });
		getStore().getState().setCurrentSession("foo", null);
		await refreshDirectory("default", client, "foo");
		expect(selectModels(getStore().getState()).map((model) => model.id)).toEqual(["foo-model"]);

		// The launcher has no Project, so it has no catalogue: its own read carries
		// none, and `foo`'s is not borrowed for it.
		getStore().getState().setCurrentSession(null, null);
		await refreshDirectory("default", client);
		expect(getDaemonInfo).toHaveBeenLastCalledWith(undefined);
		expect(selectModels(getStore().getState())).toEqual([]);
	});

	it("does not let an unscoped read downgrade a Project-scoped pass", async () => {
		const replies: Array<(reply: unknown) => void> = [];
		const getDaemonInfo = vi.fn(
			() =>
				new Promise((resolve) => {
					replies.push(resolve);
				}),
		);
		const client = { authorizationOf: () => null, getDaemonInfo } as unknown as BridgeClient;
		getStore().getState().setCurrentSession("foo", null);

		// The Project on screen asks for its catalogue; a reconnect's unscoped read
		// joins that in-flight pass. Joining must not drop the scope, or the repeat
		// re-reads the union and the picker never receives `foo`'s models.
		const scoped = refreshDirectory("default", client, "foo");
		const unscoped = refreshDirectory("default", client);
		expect(getDaemonInfo).toHaveBeenCalledTimes(1);

		replies[0]?.({ ok: true, projects: [project("foo")], models: [{ provider: "p", id: "union" }] });
		await vi.waitFor(() => expect(getDaemonInfo).toHaveBeenCalledTimes(2));
		expect(getDaemonInfo).toHaveBeenLastCalledWith("foo");
		replies[1]?.({
			ok: true,
			projects: [project("foo")],
			models: [{ provider: "p", id: "foo-model" }],
			thinkingLevels: ["off"],
			pinnedModels: [],
			visibleModels: [],
		});

		await Promise.all([scoped, unscoped]);
		expect(selectModels(getStore().getState()).map((model) => model.id)).toEqual(["foo-model"]);
	});
});
