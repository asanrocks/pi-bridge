// viewPort — the adapter behind the browser Session component's publication
// decisions (ADR 19). These tests pin one subscription-visible store write per
// decision: a commit carries address, id, document, and authority together; a
// seed installs a cache-first restore without a split address/id paint; a
// rollback republishes the restored view; a clear retains the Project it lands
// on. The route and the alias URL stay adapter effects.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Document, SessionRef } from "../../../../src/core/index.ts";
import { initFromEntries } from "../../../../src/core/index.ts";
import { getStore } from "../state/store.tsx";
import { createNavigationViewPort } from "./viewPort.ts";

const REF: SessionRef = { projectId: "proj", sessionId: "s1", stem: "a" };

const g = globalThis as unknown as { window?: unknown };
let replaceState: ReturnType<typeof vi.fn>;

function emptyDocument(): Document {
	return initFromEntries([]);
}

function oneEntryDocument(): Document {
	const doc = emptyDocument();
	doc.entries.e1 = {
		kind: "message",
		id: "e1",
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		role: "user",
		content: [{ type: "text", text: "hello" }],
	} as Document["entries"][string];
	return doc;
}

interface Publication {
	projectId: string | null;
	stem: string | null;
	sessionId: string | null;
	entryCount: number;
	authority: string;
	viaAlias: boolean;
}

function publication(): Publication {
	const s = getStore().getState();
	return {
		projectId: s.currentProjectId,
		stem: s.currentStem,
		sessionId: s.activeSessionId,
		entryCount: Object.keys(s.document.entries).length,
		authority: s.docAuthority,
		viaAlias: s.addressViaAlias,
	};
}

/** Record every store notification for the duration of one publication. */
function record(publish: () => void): Publication[] {
	const seen: Publication[] = [];
	const unsub = getStore().subscribe(() => seen.push(publication()));
	publish();
	unsub();
	return seen;
}

beforeEach(() => {
	replaceState = vi.fn();
	g.window = { location: { pathname: "/" }, history: { replaceState } };
	getStore().setState({
		currentProjectId: null,
		currentStem: null,
		activeSessionId: null,
		document: emptyDocument(),
		renderLeafId: null,
		addressViaAlias: false,
	});
});

afterEach(() => {
	delete g.window;
});

describe("viewPort", () => {
	it("a commit publishes address, id, document, and authority in one store write", () => {
		const port = createNavigationViewPort();
		const doc = oneEntryDocument();
		const seen = record(() => port.publish({ kind: "commit", ref: REF, document: doc, revision: 7 }));

		expect(seen).toEqual([
			{ projectId: "proj", stem: "a", sessionId: "s1", entryCount: 1, authority: "authoritative", viaAlias: false },
		]);
		expect(replaceState).toHaveBeenCalledWith(null, "", "/proj/a");
	});

	it("a seed installs the cache-first address, id, and document together", () => {
		const port = createNavigationViewPort();
		const doc = oneEntryDocument();
		const seen = record(() => port.publish({ kind: "seed", ref: REF, document: doc }));

		// One notification: no subscriber can pair the address with the previous
		// id or the previous document.
		expect(seen).toEqual([
			{ projectId: "proj", stem: "a", sessionId: "s1", entryCount: 1, authority: "seeded", viaAlias: false },
		]);
		expect(replaceState).not.toHaveBeenCalled();
	});

	it("a ref-less seed paints the staged view's document only", () => {
		const port = createNavigationViewPort();
		port.publish({
			kind: "stage",
			view: { kind: "session", projectId: "proj", stem: "a" },
			viaAlias: false,
			route: null,
		});
		const doc = oneEntryDocument();
		const seen = record(() => port.publish({ kind: "seed", ref: null, document: doc }));

		expect(seen).toEqual([
			{ projectId: "proj", stem: "a", sessionId: null, entryCount: 1, authority: "seeded", viaAlias: false },
		]);
	});

	it("a stage publishes address and alias stance in one store write", () => {
		const port = createNavigationViewPort();
		const seen = record(() =>
			port.publish({
				kind: "stage",
				view: { kind: "session", projectId: "proj", stem: "next" },
				viaAlias: true,
				route: { kind: "alias", alias: "latest", projectId: "proj" },
			}),
		);

		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ projectId: "proj", stem: "next", viaAlias: true, authority: "staged" });
		expect(replaceState).toHaveBeenCalledWith(null, "", "/proj/@latest");
	});

	it("a rollback republishes the view's address, id, document, and route together", () => {
		const port = createNavigationViewPort();
		port.publish({
			kind: "stage",
			view: { kind: "session", projectId: "proj", stem: "next" },
			viaAlias: false,
			route: null,
		});
		const doc = oneEntryDocument();
		const seen = record(() =>
			port.publish({
				kind: "rollback",
				view: { kind: "session", projectId: "proj", stem: "a" },
				attachment: { ref: REF, generation: 4 },
				document: doc,
			}),
		);

		expect(seen).toEqual([
			{ projectId: "proj", stem: "a", sessionId: "s1", entryCount: 1, authority: "authoritative", viaAlias: false },
		]);
		expect(replaceState).toHaveBeenLastCalledWith(null, "", "/proj/a");
	});

	it("a rollback to a Project home drops the session identity", () => {
		const port = createNavigationViewPort();
		port.publish({ kind: "seed", ref: REF, document: oneEntryDocument() });
		const seen = record(() =>
			port.publish({
				kind: "rollback",
				view: { kind: "project", projectId: "other" },
				attachment: null,
				document: emptyDocument(),
			}),
		);

		expect(seen).toEqual([
			{
				projectId: "other",
				stem: null,
				sessionId: null,
				entryCount: 0,
				authority: "authoritative",
				viaAlias: false,
			},
		]);
		expect(replaceState).toHaveBeenLastCalledWith(null, "", "/other");
	});

	it("a clear retains the Project it lands on and drops the session state", () => {
		const port = createNavigationViewPort();
		port.publish({ kind: "commit", ref: REF, document: emptyDocument(), revision: 1 });
		const seen = record(() =>
			port.publish({
				kind: "clear",
				view: { kind: "project", projectId: "proj" },
				route: { kind: "project", projectId: "proj" },
			}),
		);

		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ projectId: "proj", stem: null, sessionId: null, viaAlias: false });
		expect(getStore().getState().renderLeafId).toBeNull();
		expect(replaceState).toHaveBeenLastCalledWith(null, "", "/proj");
	});

	it("a null-stem stage is the Project home", () => {
		const port = createNavigationViewPort();
		port.publish({
			kind: "stage",
			view: { kind: "project", projectId: "proj" },
			viaAlias: false,
			route: null,
		});
		expect(publication()).toMatchObject({ projectId: "proj", stem: null, sessionId: null });
	});

	it("the alias flag keeps the URL in alias form across a commit", () => {
		const port = createNavigationViewPort();
		port.publish({
			kind: "stage",
			view: { kind: "session", projectId: "proj", stem: "a" },
			viaAlias: true,
			route: { kind: "alias", alias: "latest", projectId: "proj" },
		});
		replaceState.mockClear();

		port.publish({ kind: "commit", ref: REF, document: emptyDocument(), revision: 1 });

		expect(publication()).toMatchObject({ projectId: "proj", stem: "a", sessionId: "s1" });
		// The URL keeps the alias form (ADR 13): no route write happened.
		expect(replaceState).not.toHaveBeenCalled();
	});
});
