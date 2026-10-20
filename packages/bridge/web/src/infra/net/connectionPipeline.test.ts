// connectionPipeline — registry push ingestion. Conversation frames
// (replace/patch/persistence/payload) are the persistence client's (ADR 17):
// the pipeline must not write conversation state, and the registry pushes
// update only their own store fields.

import { afterEach, describe, expect, it } from "vitest";
import type { BridgeClient, ServerPushMessage } from "../../../../src/core/index.ts";
import { getStore } from "../state/store.tsx";
import { type ConnectionPipeline, createConnectionPipeline } from "./connectionPipeline.ts";

function fakeClient(): BridgeClient {
	return {} as BridgeClient;
}

describe("connectionPipeline registry pushes", () => {
	let pipeline: ConnectionPipeline | null = null;

	afterEach(() => {
		pipeline?.cleanup();
		pipeline = null;
	});

	it("applies the global active snapshot", () => {
		pipeline = createConnectionPipeline(fakeClient());
		const sessions = [
			{ projectId: "p", sessionId: "s1", stem: "a", active: true, isStreaming: false, timestamp: "2026-01-01" },
		];
		pipeline.onPush({ kind: "active_sessions_changed", sessions } as unknown as ServerPushMessage);
		expect(getStore().getState().activeSessions).toEqual(sessions);
	});

	it("refreshes a cached folder page but never loads an uncached one", () => {
		pipeline = createConnectionPipeline(fakeClient());
		const store = getStore();
		store.getState().beginSessionPage("p");
		const sessions = [
			{ projectId: "p", sessionId: "s1", stem: "a", active: false, isStreaming: false, timestamp: "2026-01-01" },
		];

		// An uncached (loading) folder is left to its in-flight fetch.
		pipeline.onPush({
			kind: "sessions_changed",
			projectId: "p",
			sessions,
			hasMore: false,
		} as unknown as ServerPushMessage);
		expect(store.getState().sessionPages.p?.kind).toBe("loading");

		// A cached folder is refreshed in place.
		store.getState().setSessionPage("p", [], false, null);
		pipeline.onPush({
			kind: "sessions_changed",
			projectId: "p",
			sessions,
			hasMore: false,
		} as unknown as ServerPushMessage);
		const page = store.getState().sessionPages.p;
		expect(page?.kind).toBe("ready");
		if (page?.kind === "ready") expect(page.sessions).toEqual(sessions);
	});

	it("ignores a selection barrier — persistence owns it", () => {
		pipeline = createConnectionPipeline(fakeClient());
		const store = getStore();
		const before = store.getState().document;
		const beforeActive = store.getState().activeSessions;
		// A selection barrier commits a session's attachment: the pipeline must
		// not commit its address, id, or document.
		pipeline.onPush({
			kind: "selection",
			session: { projectId: "p", sessionId: "s9", stem: "other" },
			selectionId: "select-1",
		} as unknown as ServerPushMessage);
		expect(store.getState().document).toBe(before);
		expect(store.getState().activeSessionId).toBeNull();
		expect(store.getState().activeSessions).toBe(beforeActive);
	});

	it("freezes after cleanup", () => {
		pipeline = createConnectionPipeline(fakeClient());
		const before = getStore().getState().activeSessions;
		pipeline.cleanup();
		pipeline.onPush({
			kind: "active_sessions_changed",
			sessions: [],
		} as unknown as ServerPushMessage);
		// A superseded connection never writes: the previous value stands.
		expect(getStore().getState().activeSessions).toBe(before);
	});
});
