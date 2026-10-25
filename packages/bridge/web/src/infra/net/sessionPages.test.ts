// sessionPages unit tests — one owner per (endpoint, Project) page (ADR 18).
// A first page and a load-more may be in flight together; only the newest read
// may publish, and a failure never replaces a page a newer read published.

import { beforeEach, describe, expect, it } from "vitest";
import type { BridgeClient, RpcReply, SessionInfo } from "../../../../src/core/index.ts";
import { backendOf, getStore } from "../state/store.tsx";
import { loadFolderPage, loadMoreFolderPage, resetProjectPages } from "./sessionPages.ts";

function row(stem: string): SessionInfo {
	return {
		projectId: "proj",
		sessionId: `sid-${stem}`,
		stem,
		active: false,
		isStreaming: false,
		timestamp: new Date(0).toISOString(),
	};
}

/** A client whose replies are resolved by the test, in call order. */
function controlledClient() {
	const pending: Array<{ resolve: (reply: RpcReply) => void; reject: (err: Error) => void; cursor: unknown }> = [];
	const client = {
		listSessions(_projectId: string, _max?: number, cursor?: unknown) {
			return new Promise<RpcReply>((resolve, reject) => pending.push({ resolve, reject, cursor }));
		},
	};
	return { client: client as unknown as BridgeClient, pending };
}

const ok = (sessions: SessionInfo[], hasMore = false, nextCursor: unknown = null): RpcReply =>
	({ ok: true, sessions, hasMore, nextCursor }) as unknown as RpcReply;

beforeEach(() => {
	getStore().getState().dropBackend("default");
	getStore().getState().dropBackend("remote");
});

describe("loadFolderPage", () => {
	it("publishes a ready page into the addressed endpoint's record", async () => {
		const { client, pending } = controlledClient();
		const read = loadFolderPage("remote", client, "proj");
		pending[0]?.resolve(ok([row("a")], true, { sortTimeMs: 1, stem: "a" }));

		expect((await read).outcome).toBe("published");
		const page = backendOf(getStore().getState(), "remote").sessionPages.proj;
		expect(page).toMatchObject({ kind: "ready", hasMore: true });
		expect(backendOf(getStore().getState(), "default").sessionPages.proj).toBeUndefined();
	});

	it("skips a page that is already loading or ready", async () => {
		const { client, pending } = controlledClient();
		const first = loadFolderPage("default", client, "proj");
		expect((await loadFolderPage("default", client, "proj")).outcome).toBe("skipped");
		pending[0]?.resolve(ok([]));
		await first;
		expect((await loadFolderPage("default", client, "proj")).outcome).toBe("skipped");
	});

	it("drops a reply that a newer read superseded", async () => {
		const { client, pending } = controlledClient();
		const older = loadFolderPage("default", client, "proj");
		// A second read for the same page is only skipped while the first is
		// loading; a `sessions_changed` push or a reconnect reset re-begins it.
		resetProjectPages("default");
		const newer = loadFolderPage("default", client, "proj");

		pending[1]?.resolve(ok([row("new")]));
		expect((await newer).outcome).toBe("published");
		pending[0]?.resolve(ok([row("old")]));
		expect((await older).outcome).toBe("superseded");

		const page = backendOf(getStore().getState(), "default").sessionPages.proj;
		expect(page?.kind).toBe("ready");
		if (page?.kind !== "ready") return;
		expect(page.sessions.map((s) => s.stem)).toEqual(["new"]);
	});

	it("marks a first-page failure as an error", async () => {
		const { client, pending } = controlledClient();
		const read = loadFolderPage("default", client, "proj");
		pending[0]?.reject(new Error("boom"));

		const result = await read;
		expect(result.outcome).toBe("failed");
		expect(backendOf(getStore().getState(), "default").sessionPages.proj).toEqual({ kind: "error" });
	});
});

describe("loadMoreFolderPage", () => {
	it("appends the next page under the ready page's cursor and keeps its owner", async () => {
		const { client, pending } = controlledClient();
		const first = loadFolderPage("default", client, "proj");
		pending[0]?.resolve(ok([row("a")], true, { sortTimeMs: 2, stem: "a" }));
		await first;

		const more = loadMoreFolderPage("default", client, "proj");
		expect(pending[1]?.cursor).toEqual({ sortTimeMs: 2, stem: "a" });
		pending[1]?.resolve(ok([row("b")], false));
		expect((await more).outcome).toBe("published");

		const page = backendOf(getStore().getState(), "default").sessionPages.proj;
		if (page?.kind !== "ready") throw new Error("expected a ready page");
		expect(page.sessions.map((s) => s.stem).sort()).toEqual(["a", "b"]);
		expect(page.hasMore).toBe(false);
	});

	it("skips load-more without a ready page", async () => {
		const { client } = controlledClient();
		expect((await loadMoreFolderPage("default", client, "proj")).outcome).toBe("skipped");
	});
});
