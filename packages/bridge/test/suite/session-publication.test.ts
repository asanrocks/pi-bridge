// ============================================================================
// Session publication — the Document half of the Session runtime, without pi.
//
// The owner is exercised through its injected source: a fake entry list and a
// fake status sample. The cases pin the two rules the module exists for — one
// event is one patch, and the entry list (not an event payload) installs
// entries — plus the publication decisions the Manager delegates: attach, the
// settle boundary, and the fan-out.
// ============================================================================

import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { Document, InitialSyncFrame, Patch, PrefixCursor, SessionRef } from "../../src/core/index.ts";
import type { SessionObserver } from "../../src/host/session-runtime/index.ts";
import { createSessionPublication } from "./runtime-stub.ts";

const REF: SessionRef = { projectId: "p", sessionId: "s", stem: "a" };

function entry(id: string, type = "message"): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2024-01-01T00:00:00Z",
		message: { role: "user", content: "hello", timestamp: 0 },
		...(type === "message" ? {} : { type }),
	} as SessionEntry;
}

/** One fake source: the entry list and the status sample the Manager adapts
 * from pi. Tests move both directly. */
function createSource(initial: SessionEntry[] = []) {
	let entries = initial;
	let version = 1;
	let model = { provider: "p", modelId: "m" };
	let thinkingLevel = "off";
	let contextUsage: null | { tokens: number; contextWindow: number; percent: number; estimated: boolean } = null;
	let statusSamples = 0;
	return {
		source: {
			readEntries(from: number) {
				return {
					entries: entries.slice(from),
					next: entries.length,
					leafId: entries[entries.length - 1]?.id ?? null,
					version,
				};
			},
			status(usage: boolean) {
				statusSamples += 1;
				return { model, thinkingLevel, contextUsage: usage ? contextUsage : undefined };
			},
		},
		setEntries(next: SessionEntry[]) {
			entries = next;
		},
		rewriteEntries(next: SessionEntry[]) {
			entries = next;
			version += 1;
		},
		setModel(provider: string, modelId: string) {
			model = { provider, modelId };
		},
		setThinkingLevel(level: string) {
			thinkingLevel = level;
		},
		setContextUsage(usage: typeof contextUsage) {
			contextUsage = usage;
		},
		statusSamples: () => statusSamples,
	};
}

function recorder(): { handle: SessionObserver; patches: Patch[]; frames: InitialSyncFrame[] } {
	const patches: Patch[] = [];
	const frames: InitialSyncFrame[] = [];
	return {
		patches,
		frames,
		handle: {
			onPatch: (patch) => patches.push(patch),
			onInitialSync: (frame) => frames.push(frame),
		},
	};
}

describe("session publication", () => {
	it("publishes one patch per event, projection and derived operations together", () => {
		const { source } = createSource();
		const publication = createSessionPublication({ source });
		const observer = recorder();
		publication.addConnection(observer.handle, REF);

		const event: SessionLifecycleEventFixture = {
			type: "message_start",
			entryId: "u1",
			message: { role: "user", content: "question", timestamp: 0 },
		};
		publication.foldEvent(event, (install) => {
			install([{ op: "replace", path: "/status/isStreaming", value: true }]);
		});

		expect(observer.patches).toHaveLength(1);
		const patch = observer.patches[0];
		// Both halves land in the one patch, and both are in the held root: a
		// mirror that applies the patch matches the host Document.
		expect(patch.ops.some((op) => op.path.startsWith("/entries/u1"))).toBe(true);
		expect(patch.ops).toContainEqual({ op: "replace", path: "/status/isStreaming", value: true });
		expect(publication.document.status.isStreaming).toBe(true);
		expect(publication.document.entries.u1).toBeDefined();
	});

	it("installs entries from the entry list, never from an event payload", () => {
		const fake = createSource();
		const publication = createSessionPublication({ source: fake.source });

		// The event names an item in flight; only the refresh installs entries.
		publication.foldEvent({
			type: "message_start",
			entryId: "u1",
			message: { role: "user", content: "question", timestamp: 0 },
		});
		expect(publication.document.entries.u1).toBeDefined();
		expect(Object.keys(publication.document.entries)).toHaveLength(1);

		// The authoritative list is the source of truth for the persisted set.
		fake.setEntries([entry("u1"), entry("u2")]);
		publication.refresh();
		expect(Object.keys(publication.document.entries).sort()).toEqual(["u1", "u2"]);
	});

	it("publishes only what changed on a refresh", () => {
		const fake = createSource([entry("u1")]);
		const publication = createSessionPublication({ source: fake.source });
		const observer = recorder();
		publication.addConnection(observer.handle, REF);
		observer.patches.length = 0;

		// Nothing moved: an idle refresh publishes nothing.
		expect(publication.refresh()).toBeNull();
		expect(observer.patches).toHaveLength(0);

		fake.setModel("p2", "m2");
		const patch = publication.refresh();
		expect(patch?.ops).toEqual([{ op: "replace", path: "/status/model", value: { provider: "p2", modelId: "m2" } }]);
		expect(observer.patches).toHaveLength(1);
	});

	it("publishes nothing for an empty operation list", () => {
		const { source } = createSource();
		const publication = createSessionPublication({ source });
		const observer = recorder();
		publication.addConnection(observer.handle, REF);
		observer.patches.length = 0;

		publication.publish([]);
		expect(observer.patches).toHaveLength(0);
	});

	it("adds an anchor's state without publishing it", () => {
		const { source } = createSource();
		const publication = createSessionPublication({ source });
		const observer = recorder();
		publication.addConnection(observer.handle, REF);
		observer.patches.length = 0;

		publication.install([{ op: "replace", path: "/status/inFlightTools", value: { call1: 12 } }]);
		expect(observer.patches).toHaveLength(0);
		expect(publication.document.status.inFlightTools).toEqual({ call1: 12 });
	});

	it("attaches after a refresh so the new handle gets exactly one initial sync", () => {
		const fake = createSource([entry("u1")]);
		const publication = createSessionPublication({ source: fake.source });
		const existing = recorder();
		publication.addConnection(existing.handle, REF);
		existing.patches.length = 0;
		existing.frames.length = 0;

		// A discovery the refresh consumes belongs to the attached clients: the
		// read position advances, so nothing would ever resend it.
		fake.setEntries([entry("u1"), entry("u2")]);
		const joining = recorder();
		publication.addConnection(joining.handle, REF);

		expect(existing.patches).toHaveLength(1);
		expect(existing.patches[0].ops.some((op) => op.path.startsWith("/entries/u2"))).toBe(true);
		expect(joining.patches).toHaveLength(0);
		expect(joining.frames).toHaveLength(1);
		expect(joining.frames[0].kind).toBe("replace");
		expect(joining.frames[0].session).toEqual(REF);
	});

	it("seeds an initial-sync delta when the cursor validates", () => {
		const fake = createSource([entry("u1")]);
		const publication = createSessionPublication({ source: fake.source });
		fake.setEntries([entry("u1"), entry("u2")]);
		const cursor: PrefixCursor = { sessionId: "s", entryCount: 1, lastKnownId: "u1" };

		const joining = recorder();
		publication.addConnection(joining.handle, REF, cursor);

		expect(joining.frames).toHaveLength(1);
		expect(joining.frames[0].kind).toBe("patch");
	});

	it("drops live forms and re-derives the recovery kind at a settle boundary", () => {
		const { source } = createSource();
		const publication = createSessionPublication({ source });

		// A live form pi never persisted: the naming event has no authoritative entry.
		publication.foldEvent({
			type: "message_start",
			entryId: "ghost",
			message: { role: "user", content: "never persisted", timestamp: 0 },
		});
		expect(publication.document.entries.ghost).toBeDefined();

		const observer = recorder();
		publication.addConnection(observer.handle, REF);
		publication.refresh({ settle: true });

		expect(publication.document.entries.ghost).toBeUndefined();
		// A tail with no recoverable shape reports null, not a stale kind.
		expect(publication.document.status.recoverableTurn ?? null).toBeNull();
	});

	it("relays settlements to subscribers, and stops on unsubscribe", () => {
		const { source } = createSource();
		const publication = createSessionPublication({ source });
		const seen: string[] = [];
		const unsubscribe = publication.onSettled((settlement) =>
			seen.push(settlement.boundary === "execution" ? `execution:${settlement.outcome}` : "turn"),
		);

		publication.notifySettled({ boundary: "turn" });
		publication.notifySettled({ boundary: "execution", outcome: "aborted" });
		unsubscribe();
		publication.notifySettled({ boundary: "turn" });

		expect(seen).toEqual(["turn", "execution:aborted"]);
	});

	it("detaches a handle without disturbing the others", () => {
		const fake = createSource();
		const publication = createSessionPublication({ source: fake.source });
		const staying = recorder();
		const leaving = recorder();
		publication.addConnection(staying.handle, REF);
		publication.addConnection(leaving.handle, REF);
		publication.removeConnection(leaving.handle);
		staying.patches.length = 0;
		leaving.patches.length = 0;

		fake.setModel("p2", "m2");
		publication.refresh();

		expect(staying.patches).toHaveLength(1);
		expect(leaving.patches).toHaveLength(0);
	});

	it("keeps the Document readable through the owner", () => {
		const { source } = createSource([entry("u1")]);
		const publication = createSessionPublication({ source });
		const document: Document = publication.document;
		expect(document.status.model).toEqual({ provider: "p", modelId: "m" });
		expect(document.entries.u1).toBeDefined();
	});
});

/** The event shape the projection accepts: pi's event plus the reserved
 * identity. A content event without it is dropped rather than addressed under
 * an invented id. */
type SessionLifecycleEventFixture = AgentSessionEvent & { entryId?: string };
