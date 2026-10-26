// Folder-page ownership (ADR 18). A page is read asynchronously while the user
// may start a newer read of the same page, a push may state it anew, a reconnect
// may reset it, or the Worker that answered may be replaced. Only the newest
// owner may publish, and a retired registration's reply is not news. These use a
// fake client and the real store, so the assertions are about publication, not
// about RPC plumbing.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeClient, RpcReply, SessionInfo } from "../../../../src/core/index.ts";
import { backendOf, getStore } from "../state/store.tsx";
import { beginRequest, finishRequest, invalidateEndpointRequests, requestKey, resetRequests } from "./requests.ts";
import { loadFolderPage, loadMoreFolderPage, resetProjectPages, resetStalePageBindings } from "./sessionPages.ts";

function row(stem: string, timestamp = "2025-01-01T00:00:00.000Z"): SessionInfo {
	return {
		projectId: "proj",
		sessionId: `sess-${stem}`,
		stem,
		active: false,
		isStreaming: false,
		timestamp,
	};
}

/** A client whose `listSessions` replies settle on demand, and whose directory
 * binding can change under a request. */
function fakeClient(): {
	client: BridgeClient;
	reply: (index: number, payload: { ok?: boolean; error?: string; sessions?: SessionInfo[] }) => void;
	calls: () => number;
	setAuthorization: (value: string | null) => void;
} {
	const pending: Array<(reply: RpcReply) => void> = [];
	let authorization: string | null = "inc:1";
	let calls = 0;
	const client = {
		authorizationOf: () => authorization,
		listSessions: vi.fn(() => {
			calls += 1;
			return new Promise<RpcReply>((resolve) => pending.push(resolve));
		}),
	} as unknown as BridgeClient;
	return {
		client,
		reply: (index, payload) => {
			pending[index]?.({ id: String(index), ...payload } as unknown as RpcReply);
		},
		calls: () => calls,
		setAuthorization: (value) => {
			authorization = value;
		},
	};
}

function page(endpointId = "default", projectId = "proj") {
	return backendOf(getStore().getState(), endpointId).sessionPages[projectId];
}

/** A newer statement of the page, as the `sessions_changed` push makes: it takes
 * the page's request ownership before publishing. */
function pushPage(sessions: SessionInfo[], endpointId = "default", projectId = "proj"): void {
	const token = beginRequest(requestKey(endpointId, "folder", projectId));
	getStore().getState().setSessionPage(endpointId, projectId, sessions, false, null, "inc:1");
	finishRequest(token);
}

beforeEach(() => {
	resetRequests();
	getStore().getState().dropBackend("default");
	getStore().getState().dropBackend("other");
	getStore().getState().setCurrentEndpoint(null);
});

describe("folder page reads", () => {
	it("drops an in-flight append when a newer statement of the page lands", async () => {
		getStore()
			.getState()
			.setSessionPage("default", "proj", [row("a")], true, { sortTimeMs: 1, stem: "a" }, "inc:1");
		const { client, reply } = fakeClient();

		const more = loadMoreFolderPage("default", client, "proj");
		// A settle push states the page anew while the older read is in flight.
		pushPage([row("pushed")]);
		reply(0, { sessions: [row("stale-more")] });

		await expect(more).resolves.toMatchObject({ outcome: "superseded" });
		const current = page();
		if (current?.kind !== "ready") throw new Error("expected the pushed page");
		expect(current.sessions.map((s) => s.stem)).toEqual(["pushed"]);
	});

	it("does not let a stale failure replace a newer page", async () => {
		getStore()
			.getState()
			.setSessionPage("default", "proj", [row("a")], true, { sortTimeMs: 1, stem: "a" }, "inc:1");
		const { client, reply } = fakeClient();

		const more = loadMoreFolderPage("default", client, "proj");
		pushPage([row("current")]);
		reply(0, { ok: false, error: "old request failed" });

		await expect(more).resolves.toMatchObject({ outcome: "superseded" });
		const current = page();
		if (current?.kind !== "ready") throw new Error("a stale failure replaced the page");
		expect(current.sessions.map((s) => s.stem)).toEqual(["current"]);
	});

	it("records the registration that listed the page", async () => {
		const { client, reply } = fakeClient();
		const read = loadFolderPage("default", client, "proj");
		reply(0, { ok: true, sessions: [row("a")] });
		await read;

		const current = page();
		if (current?.kind !== "ready") throw new Error("expected a ready page");
		expect(current.authorization).toBe("inc:1");
	});

	it("drops a page whose listing registration no longer owns the Project", async () => {
		const { client, reply } = fakeClient();
		const read = loadFolderPage("default", client, "proj");
		reply(0, { ok: true, sessions: [row("from-old")] });
		await read;
		expect(page()?.kind).toBe("ready");

		// The row is addressed by (projectId, stem), so a close composed from it
		// would command whichever registration owns the Project now (ADR 18).
		const replacement = { authorizationOf: () => "inc:2" } as unknown as BridgeClient;
		resetStalePageBindings("default", replacement);
		expect(page()).toBeUndefined();
	});

	it("keeps a page whose listing registration still owns the Project", async () => {
		const { client, reply } = fakeClient();
		const read = loadFolderPage("default", client, "proj");
		reply(0, { ok: true, sessions: [row("a")] });
		await read;

		resetStalePageBindings("default", client);
		expect(page()?.kind).toBe("ready");
	});

	it("does not publish a reply composed against a retired registration", async () => {
		const { client, reply, setAuthorization } = fakeClient();
		const read = loadFolderPage("default", client, "proj");

		// The Worker serving the Project is replaced while the read is in flight.
		setAuthorization("inc:2");
		reply(0, { ok: true, sessions: [row("from-old-registration")] });

		await expect(read).resolves.toMatchObject({ outcome: "superseded" });
		expect(page()?.kind).not.toBe("ready");
	});

	it("does not publish after its endpoint's connection closed", async () => {
		const { client, reply } = fakeClient();
		const read = loadFolderPage("default", client, "proj");

		// The socket is gone: nothing it answered may reach the store.
		invalidateEndpointRequests("default");
		reply(0, { ok: true, sessions: [row("late")] });

		await expect(read).resolves.toMatchObject({ outcome: "superseded" });
		expect(page()?.kind).not.toBe("ready");
	});

	it("does not repopulate pages a reconnect reset", async () => {
		const { client, reply } = fakeClient();
		const read = loadFolderPage("default", client, "proj");

		// Reconnect: the old daemon's rows are gone, and this read must not bring
		// them back.
		resetProjectPages("default");
		reply(0, { ok: true, sessions: [row("pre-reconnect")] });

		await expect(read).resolves.toMatchObject({ outcome: "superseded" });
		expect(page()).toBeUndefined();
	});

	it("marks a failed first page as an error while it still owns the read", async () => {
		const { client, reply } = fakeClient();
		const read = loadFolderPage("default", client, "proj");
		reply(0, { ok: false, error: "no such project" });
		await expect(read).resolves.toMatchObject({ outcome: "failed", error: "no such project" });
		expect(page()).toEqual({ kind: "error" });
	});

	it("files a reply under the endpoint that asked, even after a switch", async () => {
		// The sidebar can read an endpoint's page and the tab then switch away. The
		// rows describe the daemon that answered, so they belong to its record and
		// never appear in the newly routed one (ADR 18).
		getStore().getState().setCurrentEndpoint("default");
		const { client, reply } = fakeClient();
		const read = loadFolderPage("default", client, "proj");

		getStore().getState().setCurrentEndpoint("other");
		reply(0, { ok: true, sessions: [row("from-default")] });
		await expect(read).resolves.toMatchObject({ outcome: "published" });

		const routed = page("other");
		const own = page("default");
		expect(routed).toBeUndefined();
		if (own?.kind !== "ready") throw new Error("the answering endpoint should hold its own page");
		expect(own.sessions.map((s) => s.stem)).toEqual(["from-default"]);
	});

	it("keeps two endpoints' pages for the same Project independent", async () => {
		const first = fakeClient();
		const second = fakeClient();
		const readA = loadFolderPage("default", first.client, "proj");
		const readB = loadFolderPage("other", second.client, "proj");
		first.reply(0, { ok: true, sessions: [row("a")] });
		second.reply(0, { ok: true, sessions: [row("b")] });
		await Promise.all([readA, readB]);

		const a = page("default");
		const b = page("other");
		if (a?.kind !== "ready" || b?.kind !== "ready") throw new Error("both endpoints should have pages");
		expect(a.sessions.map((s) => s.stem)).toEqual(["a"]);
		expect(b.sessions.map((s) => s.stem)).toEqual(["b"]);
	});

	it("drops a first page still loading under a replaced registration, so it can be read again", async () => {
		// A replacement arrives while the first page is in flight. Its reply belongs
		// to the retired registration and is dropped, so keeping `loading` would
		// leave the folder with a page nothing ever completes or retries.
		const { client, reply, calls, setAuthorization } = fakeClient();
		const read = loadFolderPage("default", client, "proj");
		expect(page()?.kind).toBe("loading");

		setAuthorization("inc:2");
		resetStalePageBindings("default", client);
		expect(page()).toBeUndefined();

		reply(0, { ok: true, sessions: [row("from-old-registration")] });
		await expect(read).resolves.toMatchObject({ outcome: "superseded" });
		// The stale read must not revive the page it no longer owns.
		expect(page()).toBeUndefined();

		// The current registration can list the Project again.
		const retry = loadFolderPage("default", client, "proj");
		expect(calls()).toBe(2);
		reply(1, { ok: true, sessions: [row("from-current")] });
		await expect(retry).resolves.toMatchObject({ outcome: "published" });
		const current = page();
		if (current?.kind !== "ready") throw new Error("expected the current registration's page");
		expect(current.sessions.map((s) => s.stem)).toEqual(["from-current"]);
	});

	it("keeps a loading page whose registration still owns the Project", async () => {
		const { client, reply } = fakeClient();
		const read = loadFolderPage("default", client, "proj");

		resetStalePageBindings("default", client);

		expect(page()?.kind).toBe("loading");
		// Let the read finish so the test leaves no pending request behind. Its
		// page is still the current registration's, so the reply publishes.
		reply(0, { ok: true, sessions: [] });
		await expect(read).resolves.toMatchObject({ outcome: "published" });
	});
});
