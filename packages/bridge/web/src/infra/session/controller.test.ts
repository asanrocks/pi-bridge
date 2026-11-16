// ============================================================================
// Session controller — the component's own tests, through its public API.
//
// They pin the three facts the contract separates: the requested target (a
// pending transition), the displayed view (the last decision published to the
// port), and the committed attachment (the generation and durable id, which
// exist only once an address-bearing initial sync landed). Two controllers in
// one process are one test each: nothing is module-global.
// ============================================================================

import { describe, expect, it } from "vitest";
import type { BridgeClient, CacheEntryRecord, Document, RpcReply, SessionRef } from "../../../../src/core/index.ts";
import { initFromEntries } from "../../../../src/core/index.ts";
import {
	createSessionController,
	type LocalSeed,
	type PublishedAddress,
	type SessionController,
	type SessionDeps,
	type SessionRoute,
	type SessionView,
	type SessionViewPort,
} from "./index.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function emptyDocument(): Document {
	return initFromEntries([]);
}

const REF: SessionRef = { projectId: "proj", sessionId: "id-a", stem: "a" };

/** A recording implementation of the publication port: the controller's whole
 * outside world, so a test sees every decision without the store. */
interface RecordingPort extends SessionViewPort {
	writes: string[];
}

function recordingPort(): RecordingPort {
	const writes: string[] = [];
	let address: PublishedAddress = { projectId: null, stem: null };
	let sessionId: string | null = null;
	let doc: Document = emptyDocument();
	return {
		writes,
		renderedAddress: () => address,
		renderedSessionId: () => sessionId,
		renderedDocumentEmpty: () => Object.keys(doc.entries).length === 0,
		renderedDocument: () => doc,
		projectUnavailable: () => false,
		setAddressViaAlias: (viaAlias) => writes.push(`alias:${String(viaAlias)}`),
		stageAddress: (projectId, stem) => {
			address = { projectId, stem };
			writes.push(`stage:${projectId ?? ""}/${stem ?? ""}`);
		},
		commitObservation: (ref, committed, revision) => {
			address = { projectId: ref.projectId, stem: ref.stem };
			sessionId = ref.sessionId;
			doc = committed;
			writes.push(`commit:${ref.projectId}/${ref.stem}@${revision}`);
		},
		commitAddress: (projectId, stem, committed) => {
			address = { projectId, stem };
			sessionId = committed;
			writes.push(`commit-address:${projectId ?? ""}/${stem ?? ""}`);
		},
		publishSessionId: (committed) => {
			sessionId = committed;
			writes.push(`session-id:${committed ?? ""}`);
		},
		paintLocalDocument: (painted) => {
			doc = painted;
			writes.push("paint");
		},
		restoreView: (view: SessionView, committed) => {
			address =
				view.kind === "session" ? { projectId: view.projectId, stem: view.stem } : { projectId: null, stem: null };
			sessionId = committed;
			writes.push(`restore:${view.kind}`);
		},
		clearSession: (retained) => {
			address = { projectId: retained ?? null, stem: null };
			sessionId = null;
			writes.push(`clear:${retained ?? ""}`);
		},
		writeRoute: (route: SessionRoute) => writes.push(`route:${route.kind}`),
	};
}

/** A client stand-in: the mirror plus the RPCs selection needs. Replies are
 * settable per call so a test can hold a transition in flight. */
function fakeClient(): {
	client: BridgeClient;
	mirror: { document: Document; revision: number; applyReplace(doc: Document): void };
	openCalls: string[];
	replyOpen(reply: RpcReply | Promise<RpcReply>): void;
	replyCreate(reply: RpcReply | Promise<RpcReply>): void;
} {
	const mirror = {
		document: emptyDocument(),
		revision: 0,
		applyReplace(next: Document) {
			mirror.document = next;
			mirror.revision++;
		},
	};
	let nextOpen: RpcReply | Promise<RpcReply> = {
		ok: true,
		session: REF,
	} as unknown as RpcReply;
	let nextCreate: RpcReply | Promise<RpcReply> = { ok: false, error: "unused" } as unknown as RpcReply;
	const openCalls: string[] = [];
	const client = {
		mirror,
		openSession: async (projectId: string, stem: string) => {
			openCalls.push(`${projectId}/${stem}`);
			return nextOpen;
		},
		newSession: async () => nextCreate,
		detach: async () => ({ ok: true }) as unknown as RpcReply,
	} as unknown as BridgeClient;
	return {
		client,
		mirror,
		openCalls,
		replyOpen(reply) {
			nextOpen = reply;
		},
		replyCreate(reply) {
			nextCreate = reply;
		},
	};
}

/** One cached entry: a prefix a prepare effect turns into a candidate. */
function cachedRecords(): CacheEntryRecord[] {
	return [
		{
			sessionId: "id-a",
			ord: 0,
			entryId: "e0",
			entry: {
				kind: "message",
				id: "e0",
				parentId: null,
				timestamp: "2024-01-01T00:00:00Z",
				ord: 0,
				isSealed: true,
				role: "user",
				content: [{ type: "text", text: "seed" }],
			},
		},
	];
}

function deps(port: SessionViewPort, client: BridgeClient | null): SessionDeps {
	return {
		getClient: () => client,
		port,
		lookupSessionId: () => undefined,
		loadSession: async () => ({ records: [], hint: null }),
		resolveLatest: async () => null,
	};
}

/** A promise a test resolves by hand (a held RPC reply or cache read). */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/** One microtask-drain tick: lets effect completions queue and apply. */
function tick(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

async function settle(controller: SessionController): Promise<void> {
	await tick();
	expect(controller.phase).toBe("open");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("session controller: lifetime", () => {
	it("constructs and closes with injected dependencies", async () => {
		const port = recordingPort();
		const controller = createSessionController(deps(port, fakeClient().client));

		expect(controller.phase).toBe("open");
		expect(controller.snapshot()).toEqual({
			view: { kind: "launcher" },
			sessionId: null,
			generation: null,
			pending: null,
		});

		await controller.close();
		expect(controller.phase).toBe("closed");
		await expect(controller.open({ projectId: "proj", stem: "a" })).resolves.toMatchObject({
			ok: false,
			error: "navigation closed",
		});
	});

	it("closing is idempotent and drains admitted effects", async () => {
		const port = recordingPort();
		const controller = createSessionController(deps(port, fakeClient().client));
		const opened = controller.open({ projectId: "proj", stem: "a" });
		const closing = controller.close();
		expect(controller.close()).toBe(closing);
		await closing;
		await expect(opened).resolves.toBeDefined();
	});

	it("a closed controller publishes nothing and starts no new work", async () => {
		const port = recordingPort();
		const client = fakeClient();
		// Hold the prepare's cache read so the close lands mid-transition.
		const cacheRead = deferred<{ records: CacheEntryRecord[]; hint: null }>();
		const controller = createSessionController({
			...deps(port, client.client),
			lookupSessionId: () => "id-a",
			loadSession: () => cacheRead.promise,
		});

		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		const publishedBeforeClose = port.writes.length;
		const closing = controller.close();
		cacheRead.resolve({ records: cachedRecords(), hint: null });
		await closing;

		// The caller still settles, the drain proves the lifetime ended, and
		// nothing the drain decided reached the outside world.
		await expect(opened).resolves.toMatchObject({ ok: false, error: "navigation closed" });
		expect(controller.phase).toBe("closed");
		expect(port.writes.length).toBe(publishedBeforeClose);
		expect(client.openCalls).toEqual([]);
	});
});

describe("session controller: requested, displayed, committed", () => {
	it("a pending open is a requested target, never a committed view", async () => {
		const port = recordingPort();
		const client = fakeClient();
		const held = deferred<RpcReply>();
		client.replyOpen(held.promise);
		const controller = createSessionController(deps(port, client.client));

		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		// The request is staged; the snapshot's view is still the committed one.
		expect(controller.snapshot()).toMatchObject({
			view: { kind: "launcher" },
			sessionId: null,
			generation: null,
			pending: { kind: "open", target: { projectId: "proj", stem: "a" }, committed: false },
		});
		expect(port.writes).toContain("stage:proj/a");

		held.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await opened;
		await settle(controller);
		// The reply confirms the view the server pushed.
		expect(controller.snapshot()).toMatchObject({
			view: { kind: "session", projectId: "proj", stem: "a" },
			sessionId: "id-a",
			pending: null,
		});
	});

	it("an address-bearing initial sync commits the attachment and its content", async () => {
		const port = recordingPort();
		const client = fakeClient();
		// Hold the reply so the server's push (the commit barrier) lands first,
		// which is the wire order the initial-sync rule depends on.
		const held = deferred<RpcReply>();
		client.replyOpen(held.promise);
		const controller = createSessionController(deps(port, client.client));

		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 7 });
		await tick();
		held.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await opened;
		await settle(controller);

		expect(controller.snapshot()).toMatchObject({
			view: { kind: "session", projectId: "proj", stem: "a" },
			sessionId: "id-a",
			generation: 7,
			pending: null,
		});
		expect(port.writes).toContain("commit:proj/a@0");
	});

	it("a creation is its own pending kind until its address exists", async () => {
		const port = recordingPort();
		const client = fakeClient();
		const controller = createSessionController(deps(port, client.client));

		const held = deferred<RpcReply>();
		client.replyCreate(held.promise);
		const created = controller.create("proj", "first prompt");
		await tick();
		const snapshot = controller.snapshot();
		expect(snapshot.pending).toMatchObject({ kind: "create", projectId: "proj" });
		expect(snapshot.view).toEqual({ kind: "launcher" });

		held.resolve({ ok: false, error: "refused" } as unknown as RpcReply);
		await created;
		await settle(controller);
		expect(controller.snapshot().pending).toBeNull();
	});
});

describe("session controller: instance isolation", () => {
	it("two controllers keep independent views and pending transitions", async () => {
		const portA = recordingPort();
		const portB = recordingPort();
		const clientA = fakeClient();
		const clientB = fakeClient();
		const heldA = deferred<RpcReply>();
		clientA.replyOpen(heldA.promise);
		const a = createSessionController(deps(portA, clientA.client));
		const b = createSessionController(deps(portB, clientB.client));

		const openedA = a.open({ projectId: "proj", stem: "a" });
		await tick();
		// B never saw A's intent.
		expect(b.snapshot()).toEqual({
			view: { kind: "launcher" },
			sessionId: null,
			generation: null,
			pending: null,
		});
		expect(portB.writes).toEqual([]);

		// A's frame is not B's to commit.
		b.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 3 });
		await tick();
		expect(b.snapshot().view).toEqual({ kind: "launcher" });
		expect(b.snapshot().generation).toBeNull();

		heldA.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await openedA;
		await settle(a);
		expect(a.snapshot().view).toEqual({ kind: "session", projectId: "proj", stem: "a" });
		expect(b.snapshot().view).toEqual({ kind: "launcher" });
	});

	it("a frame delivered to one controller cannot promote another's candidate", async () => {
		const portA = recordingPort();
		const portB = recordingPort();
		const clientA = fakeClient();
		const clientB = fakeClient();
		const heldA = deferred<RpcReply>();
		clientA.replyOpen(heldA.promise);
		const a = createSessionController({
			...deps(portA, clientA.client),
			lookupSessionId: () => "id-a",
			loadSession: async () => ({ records: cachedRecords(), hint: null }),
		});
		const b = createSessionController(deps(portB, clientB.client));

		const openedA = a.open({ projectId: "proj", stem: "a" });
		await tick();
		// A seeded a candidate from its cache; B receiving the same address's
		// frame must not promote it into a view for B.
		b.observe({ kind: "initial_sync", ref: REF, ops: [], generation: 4 });
		await tick();
		expect(b.snapshot()).toMatchObject({ view: { kind: "launcher" }, generation: null });

		heldA.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await openedA;
		await settle(a);
		expect(a.snapshot().view).toEqual({ kind: "session", projectId: "proj", stem: "a" });
	});

	it("creation intents are distinct per instance", async () => {
		const clientA = fakeClient();
		const clientB = fakeClient();
		const heldA = deferred<RpcReply>();
		const heldB = deferred<RpcReply>();
		clientA.replyCreate(heldA.promise);
		clientB.replyCreate(heldB.promise);
		const a = createSessionController(deps(recordingPort(), clientA.client));
		const b = createSessionController(deps(recordingPort(), clientB.client));

		const createdA = a.create("proj", "a");
		const createdB = b.create("proj", "b");
		await tick();
		const idA = a.snapshot().pending;
		const idB = b.snapshot().pending;
		expect(idA).toMatchObject({ kind: "create" });
		expect(idB).toMatchObject({ kind: "create" });
		if (idA?.kind !== "create" || idB?.kind !== "create") throw new Error("expected creations");
		expect(idA.operationId).not.toBe(idB.operationId);

		heldA.resolve({ ok: false, error: "refused" } as unknown as RpcReply);
		heldB.resolve({ ok: false, error: "refused" } as unknown as RpcReply);
		await Promise.all([createdA, createdB]);
	});

	it("two controllers keep independent cache bases", () => {
		const a = createSessionController(deps(recordingPort(), fakeClient().client));
		const b = createSessionController(deps(recordingPort(), fakeClient().client));
		const doc = emptyDocument();

		a.advanceCacheBase("id-a", doc);
		expect(a.currentCacheBase()).toEqual({ sessionId: "id-a", doc });
		expect(b.currentCacheBase()).toBeNull();
	});
});

describe("session controller: local seed", () => {
	it("paints a cached document only while the wire has not claimed the view", async () => {
		const port = recordingPort();
		const controller = createSessionController(deps(port, fakeClient().client));
		const seed: LocalSeed = { projectId: "proj", stem: "a", sessionId: "id-a", doc: emptyDocument() };

		await controller.localSeed(seed);
		expect(port.writes).toEqual(["stage:proj/a", "session-id:id-a", "paint"]);
		await controller.close();
	});
});
