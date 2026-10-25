// Draft restoration ownership: a completion may restore text only into the
// endpoint/Project/Session slot that started it, and only while that slot is
// still empty.

import { describe, expect, it } from "vitest";
import type { ComposerDraft } from "../state/store.ts";
import { canRestoreDraft, draftSlot } from "./draftSlot.ts";

function state(overrides: {
	endpoint?: string | null;
	project?: string | null;
	stem?: string | null;
	sessionId?: string | null;
	draft?: ComposerDraft;
}) {
	return {
		currentEndpointId: overrides.endpoint ?? "default",
		currentProjectId: overrides.project ?? "proj",
		currentStem: overrides.stem ?? null,
		activeSessionId: overrides.sessionId ?? null,
		draft: overrides.draft ?? { kind: "idle" as const },
	};
}

describe("draftSlot", () => {
	it("scopes a Project home slot by endpoint", () => {
		expect(draftSlot(state({ endpoint: "a", project: "proj" }))).toBe("a:proj:p");
		expect(draftSlot(state({ endpoint: "b", project: "proj" }))).toBe("b:proj:p");
	});

	it("scopes a Session slot by endpoint, Project, and durable id", () => {
		expect(draftSlot(state({ endpoint: "a", stem: "s", sessionId: "sid" }))).toBe("a:proj:s:sid");
		expect(canRestoreDraft(state({ endpoint: "a", stem: "s", sessionId: "sid" }), "a:proj:s:sid")).toBe(true);
	});
});

describe("canRestoreDraft", () => {
	const slot = "a:proj:p";

	it("restores into the originating empty slot", () => {
		expect(canRestoreDraft(state({ endpoint: "a" }), slot)).toBe(true);
	});

	it("does not restore over newer text in the same slot", () => {
		expect(canRestoreDraft(state({ endpoint: "a", draft: { kind: "compose", text: "newer" } }), slot)).toBe(false);
	});

	it("does not restore images the user attached after the send", () => {
		const draft: ComposerDraft = {
			kind: "compose",
			text: "",
			images: [{ type: "image", data: "abc", mimeType: "image/png" }],
		};
		expect(canRestoreDraft(state({ endpoint: "a", draft }), slot)).toBe(false);
	});

	it("does not restore into another endpoint's slot", () => {
		expect(canRestoreDraft(state({ endpoint: "b" }), slot)).toBe(false);
	});

	it("never restores into the launcher", () => {
		expect(canRestoreDraft(state({ project: null }), slot)).toBe(false);
	});
});
