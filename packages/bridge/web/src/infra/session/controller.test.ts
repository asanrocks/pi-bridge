// ============================================================================
// Session controller — the component's own tests, through its public API.
//
// They pin the three facts the contract separates: the requested target (a
// pending transition), the displayed view (the last decision published to the
// port), and the committed attachment (the generation and durable id, which
// exist only once an address-bearing initial sync landed). Two controllers in
// one process are one test each: nothing is module-global.
// ============================================================================

import { describe, expect, it, vi } from "vitest";
import type { Document, JsonValue, PatchOp } from "../../../../src/core/document/contract.ts";
import { applyPatch, entryIdOf, getAtPath, setAtPath } from "../../../../src/core/document/index.ts";
import type {
	NewSessionReply,
	OpenSessionReply,
	PulledValue,
	PullReply,
	PullRequestItem,
	RpcReply,
	RpcReplyOutcomeFor,
	SessionRef,
} from "../../../../src/core/protocol/contract.ts";
import type { CacheEntryRecord, EntryCacheStore } from "../../../../src/core/replication/contract.ts";
import { seedDocument } from "../../../../src/core/replication/index.ts";
import {
	addressOf,
	createSessionController,
	type FlushScheduler,
	type LocalSeed,
	type SessionController,
	type SessionDeps,
	type SessionViewPort,
	type SessionWire,
} from "./index.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function emptyDocument(): Document {
	// The cache seeding path's own empty Document: the fixture describes one
	// without reaching the projection entry.
	return seedDocument([]);
}

/** The component reads and writes one cache: tests supply a store whose reads
 * they control and whose writes are inert (publication tests assert the plan
 * separately). */
function cacheStoreFor(
	load: (sessionId: string) => Promise<{ records: CacheEntryRecord[]; hint: null }>,
): () => Promise<EntryCacheStore> {
	return async () => ({
		loadSession: load,
		writeEntries: async () => {},
		replaceSession: async () => {},
	});
}

const REF: SessionRef = { projectId: "proj", sessionId: "id-a", stem: "a" };

/** The attachment a reply establishes: the ref and the generation the
 * initial-sync frame of the same attach carries
 * (`core/protocol.md §Attachment generations`). A fake wire answers with one so
 * a test exercises the same confirmation the server's reply performs. */
function attachedReply(ref: SessionRef = REF, generation = 1, operationId?: string): RpcReply {
	return {
		id: "",
		ok: true,
		session: ref,
		generation,
		...(operationId ? { operationId } : {}),
	} as unknown as RpcReply;
}

/** A recording implementation of the publication port: the controller's whole
 * outside world, so a test sees every decision without the store. */
interface RecordingPort extends SessionViewPort {
	writes: string[];
}

function recordingPort(): RecordingPort {
	const writes: string[] = [];
	let doc: Document = emptyDocument();
	return {
		writes,
		renderedDocumentEmpty: () => Object.keys(doc.entries).length === 0,
		renderedDocument: () => doc,
		projectUnavailable: () => false,
		publish(publication) {
			switch (publication.kind) {
				case "stage": {
					const staged = addressOf(publication.view);
					writes.push(`stage:${staged.projectId ?? ""}/${staged.stem ?? ""}:${publication.sessionId ?? ""}`);
					writes.push(`alias:${String(publication.alias !== null)}`);
					if (publication.route !== null) writes.push(`route:${publication.route.kind}`);
					return;
				}
				case "seed": {
					if (publication.ref !== null) {
						writes.push(`seed:${publication.ref.projectId}/${publication.ref.stem}:${publication.ref.sessionId}`);
					} else {
						writes.push("paint");
					}
					doc = publication.document;
					return;
				}
				case "commit": {
					doc = publication.document;
					writes.push(`commit:${publication.ref.projectId}/${publication.ref.stem}@${publication.revision}`);
					return;
				}
				case "rollback": {
					if (publication.document !== undefined) doc = publication.document;
					writes.push(`restore:${publication.view.kind}`);
					writes.push(`route:${publication.view.kind}`);
					return;
				}
				case "clear": {
					const destination = publication.destination;
					doc = emptyDocument();
					writes.push(`clear:${destination.kind === "project" ? destination.projectId : ""}`);
					writes.push(`route:${destination.kind}`);
					return;
				}
				case "replica": {
					doc = publication.document;
					writes.push(`publish@${publication.revision}`);
					return;
				}
			}
		},
		publishPullActivity: () => writes.push("pull-activity"),
	};
}

/** The replica a transport would apply frames to: the component's whole read
 * and write surface over it, which `SessionMirror` narrows in the contract. */
interface FakeReplica {
	document: Document;
	revision: number;
	generation: number | null;
	setGeneration(generation: number | null): void;
	applyReplace(document: Document): void;
	applyPatch(ops: PatchOp[]): void;
	admitsGeneration(generation: number): boolean;
	needsPull(items: PullRequestItem[]): PullRequestItem[];
	ingestPullResponse(values: readonly PulledValue[]): void;
}

function fakeReplica(): FakeReplica {
	const replica: FakeReplica = {
		document: emptyDocument(),
		revision: 0,
		generation: null,
		setGeneration(generation) {
			replica.generation = generation;
		},
		applyReplace(next) {
			replica.document = next;
			replica.revision++;
		},
		// The mirror's frame rule: a same-id entry-root replacement advances the
		// revision, which covers content the structural projection key cannot see.
		applyPatch(ops) {
			for (const op of ops) {
				if (op.op !== "add" && op.op !== "replace") continue;
				const entryId = entryIdOf(op.path);
				if (entryId !== null && replica.document.entries[entryId] !== undefined) replica.revision++;
			}
			replica.document = applyPatch(replica.document, ops);
		},
		admitsGeneration(generation) {
			return replica.generation !== null && generation === replica.generation;
		},
		needsPull(items) {
			return items.filter((item) => {
				const value = getAtPath(replica.document, item.fieldPath);
				return value === null || value === undefined;
			});
		},
		ingestPullResponse(values) {
			replica.document = values.reduce(
				(doc, value) => setAtPath(doc, value.fieldPath, value.value),
				replica.document,
			);
		},
	};
	return replica;
}

/** A wire stand-in: the replica plus the narrow operations selection uses.
 * Replies are settable per call so a test can hold a transition in flight, and
 * pulls stay held until the test answers them. Every member of `SessionWire`
 * exists — the component can reach nothing else — so a fixture cannot quietly
 * borrow the client's wider verb surface. */
function fakeWire(): {
	wire: SessionWire;
	mirror: FakeReplica;
	openCalls: string[];
	pullRequests(): PullRequestItem[][];
	heldPulls(): number;
	replyOpen(reply: RpcReply | Promise<RpcReply>): void;
	replyCreate(reply: RpcReply | Promise<RpcReply>): void;
	replyPull(values: PulledValue[], generation?: number): void;
	failPull(error?: string): void;
} {
	const mirror = fakeReplica();
	let nextOpen: RpcReply | Promise<RpcReply> = attachedReply();
	let nextCreate: RpcReply | Promise<RpcReply> = { ok: false, error: "unused" } as unknown as RpcReply;
	const openCalls: string[] = [];
	const held: Array<{
		requests: PullRequestItem[];
		resolve(reply: PullReply): void;
		reject(error: Error): void;
	}> = [];
	const ack = async () => ({ id: "", ok: true as const });
	const wire: SessionWire = {
		mirror,
		openSession: async (projectId, stem) => {
			openCalls.push(`${projectId}/${stem}`);
			return (await nextOpen) as unknown as OpenSessionReply;
		},
		newSession: async () => (await nextCreate) as unknown as NewSessionReply,
		detach: async () => ({ ok: true }) as RpcReplyOutcomeFor<"detach">,
		pull: (requests) =>
			new Promise<PullReply>((resolve, reject) => {
				held.push({ requests, resolve, reject });
			}),
		prompt: ack,
		abort: ack,
		discardSteer: ack,
		compact: async () => ({ id: "", ok: true as const, tokensBefore: 0 }),
		renameSession: ack,
		setLabel: ack,
		navigate: ack,
		recoverTurn: async () => ({ id: "", ok: true as const, action: "retry" as const }),
	};
	return {
		wire,
		mirror,
		openCalls,
		pullRequests: () => held.map((pull) => pull.requests),
		heldPulls: () => held.length,
		replyOpen(reply) {
			nextOpen = reply;
		},
		replyCreate(reply) {
			nextCreate = reply;
		},
		replyPull(values, generation = mirror.generation ?? 1) {
			for (const pull of held.splice(0, held.length)) {
				pull.resolve({ id: "", ok: true, values, generation });
			}
		},
		failPull(error = "pull failed") {
			for (const pull of held.splice(0, held.length)) pull.reject(new Error(error));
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

function deps(
	port: SessionViewPort,
	wire: SessionWire | null,
	scheduler: FlushScheduler = manualScheduler().scheduler,
): SessionDeps {
	return {
		wire: () => wire,
		port,
		initialSelection: () => ({ projectId: null, stem: null, sessionId: null, documentEmpty: true }),
		lookupSessionId: () => undefined,
		entryCache: cacheStoreFor(async () => ({ records: [], hint: null })),
		scheduler,
		resolveLatest: async () => null,
	};
}

/** The component's publication schedule, driven by hand. */
function manualScheduler(): {
	scheduler: FlushScheduler;
	frameRequested(): boolean;
	flushFrame(): void;
} {
	let frame: (() => void) | null = null;
	let requested = false;
	const scheduler: FlushScheduler = {
		hidden: () => false,
		onVisibilityChange: () => () => {},
		scheduleFrame(flush: () => void) {
			requested = true;
			frame = flush;
			return () => {
				frame = null;
			};
		},
	};
	return {
		scheduler,
		frameRequested: () => requested,
		flushFrame: () => {
			const f = frame;
			frame = null;
			f?.();
		},
	};
}

/** A recording cache store: the component's persistence consequences are
 * observable without IndexedDB. */
function recordingCache(
	load: (sessionId: string) => Promise<{ records: CacheEntryRecord[]; hint: null }> = async () => ({
		records: [],
		hint: null,
	}),
): {
	store: EntryCacheStore;
	writes: Array<{ sessionId: string; records: CacheEntryRecord[] }>;
	repairs: Array<{ sessionId: string; records: CacheEntryRecord[] }>;
} {
	const writes: Array<{ sessionId: string; records: CacheEntryRecord[] }> = [];
	const repairs: Array<{ sessionId: string; records: CacheEntryRecord[] }> = [];
	const store: EntryCacheStore = {
		loadSession: load,
		writeEntries: async (sessionId, records) => {
			writes.push({ sessionId, records });
		},
		replaceSession: async (sessionId, records) => {
			repairs.push({ sessionId, records });
		},
	};
	return { store, writes, repairs };
}

/** A document holding one sealed entry (the form a cache record carries). */
function sealedDocument(): Document {
	const record = cachedRecords()[0];
	if (record === undefined) throw new Error("fixture missing");
	return {
		status: emptyDocument().status,
		entries: { [record.entryId]: record.entry },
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
		const controller = createSessionController(deps(port, fakeWire().wire));

		expect(controller.phase).toBe("open");
		expect(controller.snapshot()).toEqual({
			view: { kind: "launcher" },
			attachment: null,
			pending: null,
		});

		await controller.close();
		expect(controller.phase).toBe("closed");
		await expect(controller.open({ projectId: "proj", stem: "a" })).resolves.toEqual({
			kind: "failed",
			failure: { kind: "unavailable", message: "navigation closed" },
		});
	});

	it("ignores a late RPC completion and frame once close began", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const held = deferred<RpcReply>();
		client.replyOpen(held.promise);
		const controller = createSessionController(deps(port, client.wire));

		const opened = controller.open({ projectId: REF.projectId, stem: REF.stem });
		await tick();
		const published = port.writes.length;
		const closing = controller.close();
		held.resolve({ ok: true, session: REF } as unknown as RpcReply);
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 9 });
		await closing;

		// The drain settles the caller but the closed instance publishes no
		// view, attachment, or document from the late completion.
		await expect(opened).resolves.toBeDefined();
		expect(port.writes.length).toBe(published);
		expect(controller.snapshot().attachment).toBeNull();
	});

	it("closing is idempotent and drains admitted effects", async () => {
		const port = recordingPort();
		const controller = createSessionController(deps(port, fakeWire().wire));
		const opened = controller.open({ projectId: "proj", stem: "a" });
		const closing = controller.close();
		expect(controller.close()).toBe(closing);
		await closing;
		await expect(opened).resolves.toBeDefined();
	});

	it("a closed controller publishes nothing and starts no new work", async () => {
		const port = recordingPort();
		const client = fakeWire();
		// Hold the prepare's cache read so the close lands mid-transition.
		const cacheRead = deferred<{ records: CacheEntryRecord[]; hint: null }>();
		const controller = createSessionController({
			...deps(port, client.wire),
			lookupSessionId: () => "id-a",
			entryCache: cacheStoreFor(() => cacheRead.promise),
		});

		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		const publishedBeforeClose = port.writes.length;
		const closing = controller.close();
		cacheRead.resolve({ records: cachedRecords(), hint: null });
		await closing;

		// The caller still settles, the drain proves the lifetime ended, and
		// nothing the drain decided reached the outside world.
		await expect(opened).resolves.toEqual({
			kind: "failed",
			failure: { kind: "unavailable", message: "navigation closed" },
		});
		expect(controller.phase).toBe("closed");
		expect(port.writes.length).toBe(publishedBeforeClose);
		expect(client.openCalls).toEqual([]);
	});
});

describe("session controller: requested, displayed, committed", () => {
	it("a pending open is a requested target, never a committed view", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const held = deferred<RpcReply>();
		client.replyOpen(held.promise);
		const controller = createSessionController(deps(port, client.wire));

		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		// The request is staged; the snapshot's view is still the committed one.
		expect(controller.snapshot()).toMatchObject({
			view: { kind: "launcher" },
			attachment: null,
			pending: { kind: "open", target: { projectId: "proj", stem: "a" }, committed: false },
		});
		expect(port.writes).toContain("stage:proj/a:");

		held.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await opened;
		await settle(controller);
		// The reply confirms the view the server pushed; without an
		// address-bearing frame there is no committed attachment yet.
		expect(controller.snapshot()).toMatchObject({
			view: { kind: "session", projectId: "proj", stem: "a" },
			attachment: null,
			pending: null,
		});
	});

	it("an address-bearing initial sync commits the attachment and its content", async () => {
		const port = recordingPort();
		const client = fakeWire();
		// Hold the reply so the server's push (the commit barrier) lands first,
		// which is the wire order the initial-sync rule depends on.
		const held = deferred<RpcReply>();
		client.replyOpen(held.promise);
		const controller = createSessionController(deps(port, client.wire));

		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 7 });
		await tick();
		held.resolve(attachedReply(REF, 7));
		await opened;
		await settle(controller);

		expect(controller.snapshot()).toMatchObject({
			view: { kind: "session", projectId: "proj", stem: "a" },
			attachment: { ref: REF, generation: 7 },
			pending: null,
		});
		expect(port.writes).toContain("commit:proj/a@0");
	});

	it("a creation is its own pending kind until its address exists", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const controller = createSessionController(deps(port, client.wire));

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
		const clientA = fakeWire();
		const clientB = fakeWire();
		const heldA = deferred<RpcReply>();
		clientA.replyOpen(heldA.promise);
		const a = createSessionController(deps(portA, clientA.wire));
		const b = createSessionController(deps(portB, clientB.wire));

		const openedA = a.open({ projectId: "proj", stem: "a" });
		await tick();
		// B never saw A's intent.
		expect(b.snapshot()).toEqual({
			view: { kind: "launcher" },
			attachment: null,
			pending: null,
		});
		expect(portB.writes).toEqual([]);

		// A's frame is not B's to commit.
		b.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 3 });
		await tick();
		expect(b.snapshot().view).toEqual({ kind: "launcher" });
		expect(b.snapshot().attachment).toBeNull();

		heldA.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await openedA;
		await settle(a);
		expect(a.snapshot().view).toEqual({ kind: "session", projectId: "proj", stem: "a" });
		expect(b.snapshot().view).toEqual({ kind: "launcher" });
	});

	it("a frame delivered to one controller cannot promote another's candidate", async () => {
		const portA = recordingPort();
		const portB = recordingPort();
		const clientA = fakeWire();
		const clientB = fakeWire();
		const heldA = deferred<RpcReply>();
		clientA.replyOpen(heldA.promise);
		const a = createSessionController({
			...deps(portA, clientA.wire),
			lookupSessionId: () => "id-a",
			entryCache: cacheStoreFor(async () => ({ records: cachedRecords(), hint: null })),
		});
		const b = createSessionController(deps(portB, clientB.wire));

		const openedA = a.open({ projectId: "proj", stem: "a" });
		await tick();
		// A seeded a candidate from its cache; B receiving the same address's
		// frame must not promote it into a view for B.
		b.observe({ kind: "initial_sync", ref: REF, ops: [], generation: 4 });
		await tick();
		expect(b.snapshot()).toMatchObject({ view: { kind: "launcher" }, attachment: null });

		heldA.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await openedA;
		await settle(a);
		expect(a.snapshot().view).toEqual({ kind: "session", projectId: "proj", stem: "a" });
	});

	it("creation intents are distinct per instance", async () => {
		const clientA = fakeWire();
		const clientB = fakeWire();
		const heldA = deferred<RpcReply>();
		const heldB = deferred<RpcReply>();
		clientA.replyCreate(heldA.promise);
		clientB.replyCreate(heldB.promise);
		const a = createSessionController(deps(recordingPort(), clientA.wire));
		const b = createSessionController(deps(recordingPort(), clientB.wire));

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

	it("two controllers keep independent cache bases", async () => {
		const clientA = fakeWire();
		const a = createSessionController(deps(recordingPort(), clientA.wire));
		const b = createSessionController(deps(recordingPort(), fakeWire().wire));

		// The committing publication installs A's base (the write-through input);
		// the other instance's stays null.
		const opening = a.open({ projectId: REF.projectId, stem: REF.stem });
		clientA.mirror.applyReplace(emptyDocument());
		a.observe({ kind: "initial_sync", generation: 1, ref: REF, ops: null });
		await opening;

		expect(a.currentCacheBase()?.sessionId).toBe(REF.sessionId);
		expect(b.currentCacheBase()).toBeNull();
	});
});

describe("session controller: local seed", () => {
	it("a superseded open already on the wire commits nothing when its successor fails", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const replies: Array<Promise<RpcReply>> = [];
		const openA = deferred<RpcReply>();
		const openB = deferred<RpcReply>();
		replies.push(openA.promise, openB.promise);
		Object.assign(fake.wire, { openSession: async () => replies.shift() ?? ({ ok: false } as RpcReply) });
		const controller = createSessionController(deps(port, fake.wire));

		const openedA = controller.open({ projectId: "proj", stem: "a" });
		await vi.waitFor(() => expect(replies).toHaveLength(1));
		const openedB = controller.open({ projectId: "proj", stem: "b" });
		await vi.waitFor(() => expect(replies).toHaveLength(0));

		// B fails; its rollback target is the view before either open (the
		// launcher), because A never committed.
		openB.resolve({ ok: false, error: "no such session" } as unknown as RpcReply);
		await openedB;
		await tick();

		// A's RPC was admitted (so its caller sees the RPC outcome, not
		// `superseded`), but its late success and frame cannot claim the view.
		openA.resolve({ ok: true, session: REF } as unknown as RpcReply);
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 11 });
		await openedA;
		await tick();

		expect(await openedA).toEqual({ kind: "settled" });
		expect(controller.snapshot()).toEqual({
			view: { kind: "launcher" },
			attachment: null,
			pending: null,
		});
		expect(port.writes.some((write) => write.startsWith("commit:proj/a"))).toBe(false);
	});

	it("a superseded initial sync persists nothing", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const cache = recordingCache();
		const openA = deferred<RpcReply>();
		const openB = deferred<RpcReply>();
		const replies: Array<Promise<RpcReply>> = [openA.promise, openB.promise];
		Object.assign(fake.wire, { openSession: async () => replies.shift() ?? ({ ok: false } as RpcReply) });
		const controller = createSessionController({
			...deps(port, fake.wire),
			entryCache: async () => cache.store,
		});

		const openedA = controller.open({ projectId: "proj", stem: "a" });
		await vi.waitFor(() => expect(replies).toHaveLength(1));
		const openedB = controller.open({ projectId: "proj", stem: "b" });
		await vi.waitFor(() => expect(replies).toHaveLength(0));

		// A's frame reaches the mirror, but the controller ignores it: B owns the
		// pending transition. An ignored frame must not touch A's cache or the
		// base the next write-through reads.
		fake.mirror.applyReplace(sealedDocument());
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 3 });
		await tick();

		expect(cache.repairs).toHaveLength(0);
		expect(cache.writes).toHaveLength(0);
		expect(controller.currentCacheBase()).toBeNull();
		expect(port.writes).not.toContain("pull-activity");

		openB.resolve({ ok: false, error: "no such session" } as unknown as RpcReply);
		openA.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await Promise.all([openedA, openedB]);
		await controller.close();
	});

	it("a late local seed cannot overwrite an authoritative commit", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const held = deferred<RpcReply>();
		fake.replyOpen(held.promise);
		const controller = createSessionController(deps(port, fake.wire));

		const opening = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		fake.mirror.applyReplace(emptyDocument());
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 2 });
		held.resolve(attachedReply(REF, 2));
		await opening;
		const writesBefore = port.writes.length;

		await controller.localSeed({
			projectId: "proj",
			stem: "a",
			sessionId: REF.sessionId,
			doc: sealedDocument(),
		});

		expect(port.writes.length).toBe(writesBefore);
		expect(controller.snapshot().attachment).toEqual({ ref: REF, generation: 2 });
		expect(controller.currentCacheBase()?.sessionId).toBe(REF.sessionId);
	});

	it("paints a cached document only while the wire has not claimed the view", async () => {
		const port = recordingPort();
		const controller = createSessionController(deps(port, fakeWire().wire));
		const seed: LocalSeed = { projectId: "proj", stem: "a", sessionId: "id-a", doc: emptyDocument() };

		await controller.localSeed(seed);
		expect(port.writes).toEqual(["seed:proj/a:id-a"]);
		await controller.close();
	});
});

describe("session controller: replica publication", () => {
	it("publishes a status operation synchronously, bypassing the schedule", () => {
		const port = recordingPort();
		const client = fakeWire();
		const sched = manualScheduler();
		const controller = createSessionController(deps(port, client.wire, sched.scheduler));
		const next = emptyDocument();
		client.mirror.document = next;
		client.mirror.revision = 3;

		controller.observe({
			kind: "live_patch",
			generation: 1,
			ops: [{ op: "replace", path: "/status/isStreaming", value: false }],
		});

		// No frame/timer yield: the store already holds the replica and its
		// revision. A hidden tab's timer would defer the turn-completion
		// transition past the resume flush.
		expect(port.writes).toContain("publish@3");
		expect(sched.frameRequested()).toBe(false);
	});

	it("defers ordinary content and publishes the replica's current document and revision", () => {
		const port = recordingPort();
		const client = fakeWire();
		const sched = manualScheduler();
		const controller = createSessionController(deps(port, client.wire, sched.scheduler));
		client.mirror.document = emptyDocument();
		client.mirror.revision = 0;

		controller.observe({
			kind: "live_patch",
			generation: 1,
			ops: [{ op: "append", path: "/entries/e1/content/0/text", value: "hi" }],
		});
		expect(port.writes.some((w) => w.startsWith("publish@"))).toBe(false);
		expect(sched.frameRequested()).toBe(true);

		// More frames land before the flush: the publication is the replica's
		// current root, never an older buffered one.
		const latest = sealedDocument();
		client.mirror.document = latest;
		client.mirror.revision = 4;
		sched.flushFrame();

		expect(port.writes).toContain("publish@4");
		expect(port.renderedDocument()).toBe(latest);
	});

	it("an initial sync is the barrier: buffered operations of the old attachment never publish", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const sched = manualScheduler();
		const held = deferred<RpcReply>();
		client.replyOpen(held.promise);
		const controller = createSessionController(deps(port, client.wire, sched.scheduler));

		const openedB = controller.open({ projectId: "proj", stem: "b" });
		await tick();
		// Content of the attachment being replaced is buffered.
		controller.observe({
			kind: "live_patch",
			generation: 1,
			ops: [{ op: "append", path: "/entries/e1/content/0/text", value: "old" }],
		});
		expect(sched.frameRequested()).toBe(true);

		client.mirror.document = sealedDocument();
		client.mirror.revision += 1;
		controller.observe({
			kind: "initial_sync",
			ref: { projectId: "proj", stem: "b", sessionId: "id-b" },
			ops: null,
			generation: 2,
		});
		expect(port.writes.some((w) => w.startsWith("commit:proj/b@"))).toBe(true);
		const afterCommit = port.writes.length;

		// The barrier dropped the old buffer and its frame: a later flush has
		// nothing to publish for the previous attachment.
		sched.flushFrame();
		expect(port.writes.length).toBe(afterCommit);

		held.resolve({ ok: true, session: { projectId: "proj", stem: "b", sessionId: "id-b" } } as unknown as RpcReply);
		await openedB;
		await controller.close();
	});

	it("closing drops a pending publication", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const sched = manualScheduler();
		const controller = createSessionController(deps(port, client.wire, sched.scheduler));
		controller.observe({
			kind: "live_patch",
			generation: 1,
			ops: [{ op: "append", path: "/entries/e1/content/0/text", value: "hi" }],
		});
		client.mirror.document = sealedDocument();
		client.mirror.revision = 2;
		await controller.close();
		sched.flushFrame();
		expect(port.writes.some((w) => w.startsWith("publish@"))).toBe(false);
	});

	it("interruptPublication drops the buffer without closing the instance", () => {
		const port = recordingPort();
		const client = fakeWire();
		const sched = manualScheduler();
		const controller = createSessionController(deps(port, client.wire, sched.scheduler));
		controller.observe({
			kind: "live_patch",
			generation: 1,
			ops: [{ op: "append", path: "/entries/e1/content/0/text", value: "hi" }],
		});
		controller.interruptPublication();
		client.mirror.document = sealedDocument();
		client.mirror.revision = 2;
		sched.flushFrame();
		expect(port.writes.some((w) => w.startsWith("publish@"))).toBe(false);
	});
});

describe("session controller: cache coordination", () => {
	it("plans a live flush's write-through against the cache base and advances it", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const sched = manualScheduler();
		const cache = recordingCache();
		const controller = createSessionController({
			...deps(port, client.wire, sched.scheduler),
			entryCache: async () => cache.store,
		});
		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		client.mirror.document = emptyDocument();
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 1 });
		opened.then((r) => expect(r.kind).toBe("settled"));
		// The replace repaired the cache and established the base.
		await tick();
		cache.writes.length = 0;

		const sealed = sealedDocument();
		client.mirror.document = sealed;
		client.mirror.revision = 1;
		controller.observe({
			kind: "live_patch",
			generation: 1,
			ops: [{ op: "add", path: "/entries/e0", value: sealed.entries.e0 as never }],
		});
		sched.flushFrame();
		await tick();

		// The delta between the repair's base and the published document is
		// what the cache receives, and the base advanced with the publication.
		expect(cache.writes).toHaveLength(1);
		expect(cache.writes[0]?.sessionId).toBe("id-a");
		expect(cache.writes[0]?.records.map((r) => r.entryId)).toEqual(["e0"]);
		expect(controller.currentCacheBase()).toEqual({ sessionId: "id-a", doc: sealed });
		await controller.close();
	});

	it("a replace repairs the whole session cache and re-registers pulls", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const cache = recordingCache();
		const controller = createSessionController({ ...deps(port, client.wire), entryCache: async () => cache.store });
		const held = deferred<RpcReply>();
		client.replyOpen(held.promise);
		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		const doc = sealedDocument();
		client.mirror.document = doc;
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 1 });
		await tick();

		expect(cache.repairs).toHaveLength(1);
		expect(cache.repairs[0]?.sessionId).toBe("id-a");
		expect(controller.currentCacheBase()).toEqual({ sessionId: "id-a", doc });
		expect(port.writes).toContain("pull-activity");
		held.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await opened;
		await controller.close();
	});

	it("a cache failure changes performance, not correctness", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const controller = createSessionController({
			...deps(port, client.wire),
			entryCache: async () => {
				throw new Error("cache unavailable");
			},
		});
		const held = deferred<RpcReply>();
		client.replyOpen(held.promise);
		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		client.mirror.document = sealedDocument();
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 1 });
		await tick();
		// The cache read failed, but the cache base (the replica's committed
		// prefix) still advanced; nothing surfaced as an error.
		expect(controller.currentCacheBase()?.sessionId).toBe("id-a");
		held.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await opened;
		await controller.close();
	});

	it("a closed controller persists nothing from a late cache read", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const cache = recordingCache();
		const held = deferred<EntryCacheStore>();
		const controller = createSessionController({ ...deps(port, client.wire), entryCache: () => held.promise });
		const reply = deferred<RpcReply>();
		client.replyOpen(reply.promise);
		const opened = controller.open({ projectId: "proj", stem: "a" });
		await tick();
		client.mirror.document = sealedDocument();
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 1 });

		// Close drains admitted work, so the held reply must settle for the drain
		// to finish; the cache read lands after the instance is closed.
		const closing = controller.close();
		reply.resolve({ ok: true, session: REF } as unknown as RpcReply);
		await closing;
		await opened;
		held.resolve(cache.store);
		await tick();

		expect(cache.repairs).toHaveLength(0);
		expect(cache.writes).toHaveLength(0);
	});
});

describe("session controller: publication belongs to its socket", () => {
	it("a patch buffered from a replaced client never publishes the successor's replica", () => {
		const port = recordingPort();
		const first = fakeWire();
		const second = fakeWire();
		let current = first.wire;
		const sched = manualScheduler();
		const controller = createSessionController({ ...deps(port, null, sched.scheduler), wire: () => current });
		controller.observe({
			kind: "live_patch",
			generation: 1,
			ops: [{ op: "append", path: "/entries/e1/content/0/text", value: "old" }],
		});

		// The reconnect lands before the flush: the successor's mirror is not
		// this buffer's to publish.
		current = second.wire;
		second.mirror.document = sealedDocument();
		second.mirror.revision = 2;
		sched.flushFrame();
		expect(port.writes.some((w) => w.startsWith("publish@"))).toBe(false);
	});

	it("an ending socket's interrupt does not clear the successor's buffer", () => {
		const port = recordingPort();
		const first = fakeWire();
		const second = fakeWire();
		let current = first.wire;
		const sched = manualScheduler();
		const controller = createSessionController({ ...deps(port, null, sched.scheduler), wire: () => current });
		controller.observe({
			kind: "live_patch",
			generation: 1,
			ops: [{ op: "append", path: "/entries/e1/content/0/text", value: "old" }],
		});

		current = second.wire;
		const successor = sealedDocument();
		second.mirror.document = successor;
		second.mirror.revision = 5;
		controller.observe({
			kind: "live_patch",
			generation: 2,
			ops: [{ op: "replace", path: "/status/name", value: "new" }],
		});
		// The successor's status patch flushes synchronously; the ending
		// socket's teardown arrives after and must not touch it.
		controller.interruptPublication(first.wire);
		expect(port.writes).toContain("publish@5");
		expect(port.renderedDocument()).toBe(successor);
	});
});

// ---------------------------------------------------------------------------
// Lazy pulls — the component is the sole fetcher.
// ---------------------------------------------------------------------------

const THINKING_PATH = (id: string) => `/entries/${id}/content/0/thinking`;

function thinkingDocument(entryId: string): Document {
	return {
		status: emptyDocument().status,
		entries: {
			[entryId]: {
				kind: "message",
				id: entryId,
				parentId: null,
				timestamp: "2026-01-01T00:00:00Z",
				isSealed: true,
				ord: 0,
				role: "assistant",
				content: [{ type: "thinking", thinking: null }],
			},
		},
	};
}

function sealedThinkingEntry(entryId: string, thinking: string): Document["entries"][string] {
	return {
		kind: "message",
		id: entryId,
		parentId: null,
		timestamp: "2026-01-01T00:00:01Z",
		role: "assistant",
		isSealed: true,
		ord: 0,
		content: [{ type: "thinking", thinking }],
	} as Document["entries"][string];
}

function thinkingOf(doc: Document, entryId: string): string | null | undefined {
	const entry = doc.entries[entryId];
	if (entry === undefined || entry.kind !== "message") return undefined;
	const block = entry.content[0];
	return block !== undefined && block.type === "thinking" ? block.thinking : undefined;
}

/** One microtask flush: the drain is scheduled with `queueMicrotask`. */
function microtask(): Promise<void> {
	return new Promise((resolve) => queueMicrotask(resolve));
}

describe("session controller: lazy pulls", () => {
	it("batches declarations into one pull and publishes the ingested values once", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const { wire, mirror } = fake;
		mirror.setGeneration(1);
		mirror.applyReplace(thinkingDocument("a1"));
		const controller = createSessionController(deps(port, wire));

		controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
		controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
		await microtask();
		// Two declarations before the drain are one request; the duplicate is
		// filtered by planPull.
		expect(fake.pullRequests()).toHaveLength(1);
		expect(fake.pullRequests()[0]).toHaveLength(1);

		// A declaration of an in-flight path sends nothing new.
		controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
		await microtask();
		expect(fake.pullRequests()).toHaveLength(1);

		const writesBefore = port.writes.length;
		fake.replyPull([{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: "the thought" }]);
		await tick();

		expect(thinkingOf(mirror.document, "a1")).toBe("the thought");
		expect(port.writes.slice(writesBefore)).toContain(`publish@${mirror.revision}`);
		expect(port.writes.slice(writesBefore)).toContain("pull-activity");
		await controller.close();
	});

	it("drops a reply from a socket a reconnect replaced", async () => {
		const port = recordingPort();
		const first = fakeWire();
		const second = fakeWire();
		first.mirror.setGeneration(1);
		first.mirror.applyReplace(thinkingDocument("a1"));
		second.mirror.setGeneration(1);
		const successor = thinkingDocument("b1");
		second.mirror.applyReplace(successor);
		let current: SessionWire = first.wire;
		const controller = createSessionController({ ...deps(port, null), wire: () => current });

		controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
		await microtask();
		current = second.wire;
		const writesBefore = port.writes.length;
		first.replyPull([{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: "stale" }]);
		await tick();

		expect(first.mirror.document.entries.a1).toBeDefined();
		expect(thinkingOf(first.mirror.document, "a1")).toBeNull();
		expect(port.writes.length).toBe(writesBefore);
		expect(port.renderedDocument()).not.toBe(successor);
		await controller.close();
	});

	it("does not fabricate replaced entries in the successor mirror", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const { wire, mirror } = fake;
		mirror.setGeneration(1);
		mirror.applyReplace(thinkingDocument("a1"));
		const controller = createSessionController(deps(port, wire));

		controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
		await microtask();
		// The session switches while the pull is in flight: the mirror is
		// replaced wholesale, so a1 is gone.
		mirror.applyReplace(thinkingDocument("b1"));
		fake.replyPull([{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: "stale" }]);
		await tick();

		// Writing it would auto-create the path and fabricate a1 in the
		// successor document.
		expect(mirror.document.entries.a1).toBeUndefined();
		expect(mirror.document.entries.b1).toBeDefined();
		await controller.close();
	});

	it("drops a reply for an entry that sealed while the pull was in flight", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const { wire, mirror } = fake;
		mirror.setGeneration(1);
		mirror.applyReplace(thinkingDocument("a1"));
		const controller = createSessionController(deps(port, wire));

		controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
		await microtask();
		mirror.applyPatch([
			{ op: "replace", path: "/entries/a1", value: sealedThinkingEntry("a1", "persisted") as unknown as JsonValue },
		]);
		fake.replyPull([{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: "streamed before the seal" }]);
		await tick();

		expect(thinkingOf(mirror.document, "a1")).toBe("persisted");
		await controller.close();
	});

	it("does not overwrite a field a later patch already filled", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const { wire, mirror } = fake;
		mirror.setGeneration(1);
		mirror.applyReplace(thinkingDocument("a1"));
		const controller = createSessionController(deps(port, wire));

		controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
		await microtask();
		mirror.applyPatch([{ op: "replace", path: THINKING_PATH("a1"), value: "newer" }]);
		fake.replyPull([{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: "older" }]);
		await tick();

		expect(thinkingOf(mirror.document, "a1")).toBe("newer");
		await controller.close();
	});

	it("drops a reply whose generation the mirror advanced past", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const { wire, mirror } = fake;
		mirror.setGeneration(1);
		mirror.applyReplace(thinkingDocument("a1"));
		const controller = createSessionController(deps(port, wire));

		// The socket reattached while the pull was in flight.
		mirror.setGeneration(2);
		controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
		await microtask();
		fake.replyPull([{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: "stale" }], 1);
		await tick();

		expect(thinkingOf(mirror.document, "a1")).toBeNull();
		await controller.close();
	});

	it("retries a not-yet-filled read through the render cadence, and close cancels the retry", async () => {
		vi.useFakeTimers();
		try {
			const port = recordingPort();
			const fake = fakeWire();
			const { wire, mirror } = fake;
			mirror.setGeneration(1);
			mirror.applyReplace(thinkingDocument("a1"));
			const controller = createSessionController(deps(port, wire));

			controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
			await vi.advanceTimersByTimeAsync(0);
			fake.replyPull([{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: null }]);
			await vi.advanceTimersByTimeAsync(0);
			const before = port.writes.filter((w) => w === "pull-activity").length;

			// The null reply schedules the one-second backoff; the bump makes
			// visible actions declare their demand again.
			await vi.advanceTimersByTimeAsync(1_000);
			expect(port.writes.filter((w) => w === "pull-activity").length).toBe(before + 1);

			// Closing owns the timer: a scheduled retry never fires.
			controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
			await vi.advanceTimersByTimeAsync(0);
			fake.replyPull([{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: null }]);
			await vi.advanceTimersByTimeAsync(0);
			const beforeClose = port.writes.filter((w) => w === "pull-activity").length;
			await controller.close();
			await vi.advanceTimersByTimeAsync(2_000);
			expect(port.writes.filter((w) => w === "pull-activity").length).toBe(beforeClose);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a closed controller accepts no new demand", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const { wire, mirror } = fake;
		mirror.setGeneration(1);
		mirror.applyReplace(thinkingDocument("a1"));
		const controller = createSessionController(deps(port, wire));
		await controller.close();

		controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
		await microtask();
		expect(fake.heldPulls()).toBe(0);
	});
});

describe("session controller: mixed pull replies", () => {
	it("publishes the filled values while keeping an unavailable field on its backoff", async () => {
		vi.useFakeTimers();
		try {
			const port = recordingPort();
			const fake = fakeWire();
			const { wire, mirror } = fake;
			mirror.setGeneration(1);
			const doc = thinkingDocument("a1");
			doc.entries.a2 = thinkingDocument("a2").entries.a2 as Document["entries"][string];
			mirror.applyReplace(doc);
			const controller = createSessionController(deps(port, wire));

			controller.demandPulls([
				{ entryId: "a1", fieldPath: THINKING_PATH("a1") },
				{ entryId: "a2", fieldPath: THINKING_PATH("a2") },
			]);
			await vi.advanceTimersByTimeAsync(0);
			expect(fake.pullRequests()).toHaveLength(1);
			expect(fake.pullRequests()[0]).toHaveLength(2);

			// One field is available, the other is still streaming.
			fake.replyPull([
				{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: "ready" },
				{ entryId: "a2", fieldPath: THINKING_PATH("a2"), value: null },
			]);
			await vi.advanceTimersByTimeAsync(0);

			// The filled value is published immediately...
			expect(thinkingOf(mirror.document, "a1")).toBe("ready");
			expect(port.writes).toContain(`publish@${mirror.revision}`);
			// ...but a render triggered by that publication cannot redeclare the
			// unavailable field before the backoff: it is still in flight from
			// the component's point of view.
			controller.demandPulls([{ entryId: "a2", fieldPath: THINKING_PATH("a2") }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(fake.heldPulls()).toBe(0);

			// The backoff releases it and bumps the projection; the next render
			// redeclares it and one pull goes out.
			const bumps = port.writes.filter((w) => w === "pull-activity").length;
			await vi.advanceTimersByTimeAsync(1_000);
			expect(port.writes.filter((w) => w === "pull-activity").length).toBe(bumps + 1);

			controller.demandPulls([{ entryId: "a2", fieldPath: THINKING_PATH("a2") }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(fake.pullRequests()).toHaveLength(1);
			fake.replyPull([{ entryId: "a2", fieldPath: THINKING_PATH("a2"), value: "later" }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(thinkingOf(mirror.document, "a2")).toBe("later");
			await controller.close();
		} finally {
			vi.useRealTimers();
		}
	});

	it("a field the reply omits is treated as unavailable and retried", async () => {
		vi.useFakeTimers();
		try {
			const port = recordingPort();
			const fake = fakeWire();
			const { wire, mirror } = fake;
			mirror.setGeneration(1);
			mirror.applyReplace(thinkingDocument("a1"));
			const controller = createSessionController(deps(port, wire));

			controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
			await vi.advanceTimersByTimeAsync(0);
			fake.replyPull([]);
			await vi.advanceTimersByTimeAsync(0);

			// Still loaded: no immediate redeclare, and no publication.
			controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(fake.heldPulls()).toBe(0);
			expect(port.writes.some((w) => w.startsWith("publish@"))).toBe(false);

			await vi.advanceTimersByTimeAsync(1_000);
			controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(fake.heldPulls()).toBe(1);
			await controller.close();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("session controller: failed pull requests", () => {
	it("holds the failed paths on the backoff instead of letting a render re-request them", async () => {
		vi.useFakeTimers();
		try {
			const port = recordingPort();
			const fake = fakeWire();
			const { wire, mirror } = fake;
			mirror.setGeneration(1);
			mirror.applyReplace(thinkingDocument("a1"));
			const controller = createSessionController(deps(port, wire));

			controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(fake.heldPulls()).toBe(1);
			fake.failPull();
			await vi.advanceTimersByTimeAsync(0);

			// The field is still unavailable and now waits out the backoff: a
			// render before the timer fires declares it again and sends nothing.
			controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(fake.heldPulls()).toBe(0);
			expect(port.writes.some((w) => w.startsWith("publish@"))).toBe(false);

			// The backoff releases it; the next declaration goes out.
			await vi.advanceTimersByTimeAsync(1_000);
			controller.demandPulls([{ entryId: "a1", fieldPath: THINKING_PATH("a1") }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(fake.heldPulls()).toBe(1);
			fake.replyPull([{ entryId: "a1", fieldPath: THINKING_PATH("a1"), value: "after retry" }]);
			await vi.advanceTimersByTimeAsync(0);
			expect(thinkingOf(mirror.document, "a1")).toBe("after retry");
			await controller.close();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("session controller: one intent owns the view", () => {
	it("cancelling an opening admits no RPC and settles its caller once", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const cacheRead = deferred<{ records: CacheEntryRecord[]; hint: null }>();
		const controller = createSessionController({
			...deps(port, fake.wire),
			// A known address is what makes the prepare await the cache read.
			lookupSessionId: () => REF.sessionId,
			entryCache: async () => ({
				loadSession: () => cacheRead.promise,
				writeEntries: async () => {},
				replaceSession: async () => {},
			}),
		});

		const opened = controller.open({ projectId: REF.projectId, stem: REF.stem });
		await tick();
		// The runtime ends for the target while its cache read is still in flight:
		// the intent is cancelled and its caller settles at cancel time.
		controller.observe({ kind: "session_closed", projectId: REF.projectId, stem: REF.stem, generation: 1 });
		expect(await opened).toEqual({
			kind: "failed",
			failure: { kind: "unknown_session", message: "session closed" },
		});

		// The prepare lands afterwards. It admits nothing (no RPC, no publish) and
		// its own settlement is the no-op a second resolve would be: the caller
		// keeps the outcome it was given.
		cacheRead.resolve({ records: [], hint: null });
		await tick();
		expect(fake.openCalls).toEqual([]);
		expect(controller.snapshot()).toEqual({
			view: { kind: "project", projectId: REF.projectId },
			attachment: null,
			pending: null,
		});
		await controller.close();
	});

	it("holds the slot for a departure, so its commands close until it settles", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const detach = deferred<RpcReply>();
		Object.assign(fake.wire, { detach: async () => detach.promise });
		const controller = createSessionController(deps(port, fake.wire));

		const held = deferred<RpcReply>();
		fake.replyOpen(held.promise);
		const opening = controller.open({ projectId: REF.projectId, stem: REF.stem });
		await tick();
		fake.mirror.applyReplace(emptyDocument());
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 4 });
		held.resolve(attachedReply(REF, 4));
		await opening;
		expect(controller.sessionCommands()).not.toBeNull();

		// The detach is on the wire: the socket is no longer reliably attached to
		// the Session on screen, so a command would address the wrong one.
		const leaving = controller.showProject(REF.projectId);
		await tick();
		expect(controller.sessionCommands()).toBeNull();

		detach.resolve({ ok: true } as unknown as RpcReply);
		await leaving;
		expect(controller.snapshot().view).toEqual({ kind: "project", projectId: REF.projectId });
		expect(controller.sessionCommands()).toBeNull();
		await controller.close();
	});

	it("a lookup supersedes a creation: no pending target, no settlement, no commit", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const created = deferred<RpcReply>();
		fake.replyCreate(created.promise);
		const controller = createSessionController({
			...deps(port, fake.wire),
			resolveLatest: async () => null,
		});

		const creating = controller.create(REF.projectId, "first prompt");
		await tick();
		expect(controller.snapshot().pending).toMatchObject({ kind: "create" });

		// A lookup takes the slot: it requests no Session, so nothing is pending,
		// and the creation it replaced is no longer current.
		const lookup = controller.latest();
		await tick();
		expect(controller.snapshot().pending).toBeNull();
		await lookup;

		// The creation RPC still completes, and its caller learns the RPC's own
		// outcome — the lookup did not settle it.
		created.resolve({ ok: true, session: REF } as unknown as RpcReply);
		expect(await creating).toEqual({ kind: "settled" });

		// Its late frame names an address nothing admitted: it selects nothing.
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 9 });
		await tick();
		expect(controller.snapshot()).toEqual({ view: { kind: "launcher" }, attachment: null, pending: null });
		expect(port.writes.some((write) => write.startsWith("commit:"))).toBe(false);
		await controller.close();
	});
});

describe("session controller: the publication record", () => {
	it("stages the selection it installs: a re-stage keeps the id, another address drops it", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		const controller = createSessionController(deps(port, fake.wire));

		const opening = controller.open({ projectId: REF.projectId, stem: REF.stem });
		await tick();
		fake.mirror.applyReplace(emptyDocument());
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 2 });
		await opening;

		// Re-navigating the address already shown keeps its durable id: the
		// decision says so, so the store never has to infer it.
		const again = controller.open({ projectId: REF.projectId, stem: REF.stem });
		await tick();
		expect(port.writes).toContain(`stage:${REF.projectId}/${REF.stem}:${REF.sessionId}`);
		await again;

		// Another address has no identity yet.
		const other = controller.open({ projectId: REF.projectId, stem: "b" });
		await tick();
		expect(port.writes).toContain(`stage:${REF.projectId}/b:`);
		await other;

		await controller.close();
	});
});

describe("session controller: commands of the committed attachment", () => {
	it("drops the target on disconnect and on the committed attachment's close", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		let current: SessionWire | null = fake.wire;
		const controller = createSessionController({
			...deps(port, fake.wire),
			wire: () => current,
		});

		const held = deferred<RpcReply>();
		fake.replyOpen(held.promise);
		const opening = controller.open({ projectId: REF.projectId, stem: REF.stem });
		await tick();
		// Requested, not committed: there is no attachment to address yet.
		expect(controller.snapshot().attachment).toBeNull();
		expect(controller.sessionCommands()).toBeNull();

		fake.mirror.applyReplace(emptyDocument());
		controller.observe({ kind: "initial_sync", ref: REF, ops: null, generation: 3 });
		held.resolve(attachedReply(REF, 3));
		await opening;
		expect(controller.snapshot().attachment).toEqual({ ref: REF, generation: 3 });
		expect(controller.sessionCommands()).not.toBeNull();

		// The transport vanished: the attachment is still committed, but no
		// socket can carry its commands.
		current = null;
		expect(controller.snapshot().attachment).toEqual({ ref: REF, generation: 3 });
		expect(controller.sessionCommands()).toBeNull();

		// A reconnect restores the verbs for the same committed attachment.
		current = fake.wire;
		expect(controller.sessionCommands()).not.toBeNull();

		// The host ended that attachment: the view and its attachment go
		// together, so no command can address the dead observation.
		controller.observe({ kind: "session_closed", projectId: REF.projectId, stem: REF.stem, generation: 3 });
		await tick();
		expect(controller.snapshot().attachment).toBeNull();
		expect(controller.snapshot().view).toEqual({ kind: "project", projectId: REF.projectId });
		expect(controller.sessionCommands()).toBeNull();
		await controller.close();
	});

	it("has no target while the view is provisional, and addresses the committed attachment afterwards", async () => {
		const port = recordingPort();
		const fake = fakeWire();
		fake.mirror.setGeneration(1);
		const prompt = vi.spyOn(fake.wire, "prompt");
		const controller = createSessionController(deps(port, fake.wire));

		// No Session is on screen: there is no attachment to address.
		expect(controller.sessionCommands()).toBeNull();

		const opening = controller.open({ projectId: REF.projectId, stem: REF.stem });
		// Staged, not committed: the displayed target is a request, and a
		// command would reach whatever the socket is still attached to.
		expect(controller.snapshot().pending).not.toBeNull();
		expect(controller.sessionCommands()).toBeNull();

		fake.mirror.applyReplace(emptyDocument());
		controller.observe({ kind: "initial_sync", generation: 1, ref: REF, ops: null });
		await opening;

		// The address-bearing sync committed this attachment and the reply
		// settled the transition: commands now name it.
		expect(controller.snapshot().pending).toBeNull();
		expect(controller.snapshot().attachment?.ref.sessionId).toBe(REF.sessionId);
		const commands = controller.sessionCommands();
		expect(commands).not.toBeNull();
		await commands?.prompt("hi");
		expect(prompt).toHaveBeenCalledWith("hi", undefined, undefined, undefined);

		await controller.close();
		// Closed: the terminal state admits nothing.
		expect(controller.sessionCommands()).toBeNull();
	});
});

describe("session controller: attachment identity", () => {
	/** The frame the daemon emits for one attach: address-bearing, naming the
	 * generation that attach minted. */
	const sync = (generation: number) => ({ kind: "initial_sync", ref: REF, ops: null, generation }) as const;

	it("commits the same attachment whichever of the frame and its reply lands first", async () => {
		// The frame is the only installer and the reply confirms by generation, so
		// the two orderings the mailbox can see converge on one attachment.
		const orders = ["frame-first", "reply-first"] as const;
		const committed = new Map<string, { ref: SessionRef; generation: number } | null>();
		const commits = new Map<string, string[]>();

		for (const order of orders) {
			const port = recordingPort();
			const client = fakeWire();
			const held = deferred<RpcReply>();
			client.replyOpen(held.promise);
			const controller = createSessionController(deps(port, client.wire));

			const opened = controller.open({ projectId: REF.projectId, stem: REF.stem });
			await tick();
			if (order === "frame-first") {
				controller.observe(sync(5));
				await tick();
				held.resolve(attachedReply(REF, 5));
			} else {
				held.resolve(attachedReply(REF, 5));
				await tick();
				controller.observe(sync(5));
			}
			await opened;
			await settle(controller);

			committed.set(order, controller.snapshot().attachment);
			commits.set(
				order,
				port.writes.filter((write) => write.startsWith("commit:")),
			);
			await controller.close();
		}

		expect(committed.get("frame-first")).toEqual({ ref: REF, generation: 5 });
		expect(committed.get("reply-first")).toEqual({ ref: REF, generation: 5 });
		// Both orderings publish the commit once, and it is the frame's write:
		// the reply never publishes content.
		expect(commits.get("frame-first")).toHaveLength(1);
		expect(commits.get("reply-first")).toHaveLength(1);
	});

	it("a reply naming an attachment no frame installed claims nothing", async () => {
		// A settled reply whose generation the client never received is a protocol
		// violation: the mirror still holds another attachment's document, so the
		// view is a provisional address and publishes no commit.
		const port = recordingPort();
		const client = fakeWire();
		const held = deferred<RpcReply>();
		client.replyOpen(held.promise);
		const controller = createSessionController(deps(port, client.wire));

		const opened = controller.open({ projectId: REF.projectId, stem: REF.stem });
		await tick();
		held.resolve(attachedReply(REF, 5));
		await opened;
		await settle(controller);

		expect(controller.snapshot()).toMatchObject({
			view: { kind: "session", projectId: REF.projectId, stem: REF.stem },
			attachment: null,
			pending: null,
		});
		expect(port.writes.some((write) => write.startsWith("commit:"))).toBe(false);
		expect(controller.sessionCommands()).toBeNull();
	});

	it("a frame from a replaced attachment never installs over the committed one", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const controller = createSessionController(deps(port, client.wire));
		const opened = controller.open({ projectId: REF.projectId, stem: REF.stem });
		await tick();
		controller.observe(sync(6));
		await tick();
		client.replyOpen(attachedReply(REF, 6));
		await opened;
		await settle(controller);

		// Same address, older attachment: the generation decides, not the address.
		controller.observe(sync(5));
		await tick();
		expect(controller.snapshot().attachment).toEqual({ ref: REF, generation: 6 });

		// The committed generation still re-asserts.
		controller.observe(sync(6));
		await tick();
		expect(controller.snapshot().attachment).toEqual({ ref: REF, generation: 6 });
	});

	it("a close of a replaced attachment does not end the committed view", async () => {
		const port = recordingPort();
		const client = fakeWire();
		const controller = createSessionController(deps(port, client.wire));
		const opened = controller.open({ projectId: REF.projectId, stem: REF.stem });
		await tick();
		controller.observe(sync(2));
		await tick();
		client.replyOpen(attachedReply(REF, 2));
		await opened;
		await settle(controller);

		controller.observe({ kind: "session_closed", projectId: REF.projectId, stem: REF.stem, generation: 1 });
		await tick();
		expect(controller.snapshot().attachment).toEqual({ ref: REF, generation: 2 });

		controller.observe({ kind: "session_closed", projectId: REF.projectId, stem: REF.stem, generation: 2 });
		await tick();
		expect(controller.snapshot().attachment).toBeNull();
		expect(controller.snapshot().view).toEqual({ kind: "project", projectId: REF.projectId });
	});
});
