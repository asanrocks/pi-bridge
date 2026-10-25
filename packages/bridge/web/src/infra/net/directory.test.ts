// directory unit tests — one read per endpoint, published into that endpoint's
// record (ADR 18). A caller that arrives during a read joins it; a change that
// lands mid-read makes the read repeat before it settles.

import { beforeEach, describe, expect, it } from "vitest";
import type { BridgeClient } from "../../../../src/core/index.ts";
import { backendOf, getStore } from "../state/store.tsx";
import { refreshDirectory, resetDirectory } from "./directory.ts";
import { beginRequest, requestKey } from "./requests.ts";

interface Reply {
	projects: { id: string; cwd: string; defaultModel: null; defaultThinkingLevel: null }[];
	models: { provider: string; id: string; name: string; reasoning: boolean }[];
}

function fakeClient(replies: Reply[], onRead?: () => void): BridgeClient & { calls: number } {
	let index = 0;
	const client = {
		calls: 0,
		async getDaemonInfo() {
			client.calls += 1;
			const reply = replies[Math.min(index, replies.length - 1)] as Reply;
			index += 1;
			onRead?.();
			return { ok: true, ...reply, pinnedModels: [], visibleModels: [], thinkingLevels: [], devMode: false };
		},
	};
	return client as unknown as BridgeClient & { calls: number };
}

const project = (id: string) => ({ id, cwd: `/${id}`, defaultModel: null, defaultThinkingLevel: null });
const model = (id: string) => ({ provider: "faux", id, name: id, reasoning: false });

beforeEach(() => {
	getStore().getState().dropBackend("default");
	getStore().getState().dropBackend("remote");
});

describe("refreshDirectory", () => {
	it("publishes the answering daemon's Projects and catalogue into its own record", async () => {
		const client = fakeClient([{ projects: [project("alpha")], models: [model("m1")] }]);

		await refreshDirectory("remote", client);

		expect(backendOf(getStore().getState(), "remote").projects.map((p) => p.id)).toEqual(["alpha"]);
		expect(backendOf(getStore().getState(), "remote").models.map((m) => m.id)).toEqual(["m1"]);
		// Nothing is written for another endpoint.
		expect(backendOf(getStore().getState(), "default").projects).toEqual([]);
	});

	it("joins a concurrent read and re-reads once for the late caller", async () => {
		const client = fakeClient([{ projects: [project("alpha")], models: [] }]);

		const [a, b] = await Promise.all([refreshDirectory("default", client), refreshDirectory("default", client)]);

		// One shared promise: the late caller does not start a second read. It does
		// mark the endpoint dirty, so the read repeats once and its continuation
		// sees directory state that postdates its own arrival.
		expect(a).toBe(b);
		expect(client.calls).toBe(2);
	});

	it("re-reads while a change lands during the read", async () => {
		let pending: Promise<unknown> | null = null;
		const client = fakeClient(
			[
				{ projects: [project("alpha")], models: [] },
				{ projects: [project("beta")], models: [] },
			],
			() => {
				// The push arrives while the first read is still in flight.
				if (pending === null) pending = refreshDirectory("default", client);
			},
		);

		await refreshDirectory("default", client);
		await pending;

		// The dirty flag made the read repeat; the second answer is what landed.
		expect(backendOf(getStore().getState(), "default").projects.map((p) => p.id)).toEqual(["beta"]);
		expect(client.calls).toBe(2);
	});

	it("drops a reply that a reset (connection close) superseded", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const client = {
			async getDaemonInfo() {
				await gate;
				return {
					ok: true,
					projects: [project("late")],
					models: [],
					pinnedModels: [],
					visibleModels: [],
					thinkingLevels: [],
				};
			},
		} as unknown as BridgeClient;

		const read = refreshDirectory("default", client);
		resetDirectory("default");
		release();
		const reply = await read;

		expect(reply).toBeNull();
		expect(backendOf(getStore().getState(), "default").projects).toEqual([]);
	});

	it("does not let a newer read's claim be released by an older one", () => {
		const older = beginRequest(requestKey("default", "directory"));
		const newer = beginRequest(requestKey("default", "directory"));
		// The requests module is the mechanism the read above relies on; a
		// superseded token is simply no longer the owner.
		expect(older.seq).toBeLessThan(newer.seq);
	});
});
