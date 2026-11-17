// ============================================================================
// Browser Session contract — the shapes callers compile against.
//
// The runtime half is trivial; the assertions are the API check. A result has
// exactly one outcome, and a committed attachment pairs its reference with its
// generation, so the old "ok plus optional error/superseded" and the split
// id/generation snapshot cannot be expressed again.
// ============================================================================

import { describe, expect, it } from "vitest";
import type { SessionRef } from "../../../../src/core/index.ts";
import { initFromEntries } from "../../../../src/core/index.ts";
import type { CommittedAttachment, SessionPublication, SessionResult, SessionSnapshot } from "./contract.ts";

const REF: SessionRef = { projectId: "proj", stem: "a", sessionId: "id-a" };

describe("SessionResult", () => {
	it("makes success, failure, and supersession exclusive", () => {
		const settled: SessionResult = { kind: "settled" };
		const failed: SessionResult = { kind: "failed", error: "refused" };
		const superseded: SessionResult = { kind: "superseded" };

		// @ts-expect-error a settled request carries no error
		const settledWithError: SessionResult = { kind: "settled", error: "refused" };
		// @ts-expect-error a failure must carry its displayable reason
		const failureWithoutError: SessionResult = { kind: "failed" };
		// @ts-expect-error a supersession is not a failure and carries no error
		const supersededWithError: SessionResult = { kind: "superseded", error: "refused" };
		// @ts-expect-error the old boolean/optional shape is gone
		const legacy: SessionResult = { ok: true };

		expect([
			settled.kind,
			failed.error,
			superseded.kind,
			settledWithError.kind,
			failureWithoutError.kind,
			supersededWithError.kind,
			"ok" in legacy,
		]).toEqual(["settled", "refused", "superseded", "settled", "failed", "superseded", true]);
	});
});

describe("committed attachment", () => {
	it("requires the reference and generation together", () => {
		const attachment: CommittedAttachment = { ref: REF, generation: 7 };
		// @ts-expect-error an attachment without its generation is not expressible
		const withoutGeneration: CommittedAttachment = { ref: REF };
		// @ts-expect-error an attachment without its reference is not expressible
		const withoutReference: CommittedAttachment = { generation: 7 };

		expect([attachment.ref.sessionId, attachment.generation, withoutGeneration.ref.sessionId]).toEqual([
			"id-a",
			7,
			"id-a",
		]);
		expect(withoutReference.generation).toBe(7);
	});

	it("keeps the snapshot free of split id/generation fields", () => {
		const snapshot: SessionSnapshot = {
			view: { kind: "session", projectId: "proj", stem: "a" },
			attachment: { ref: REF, generation: 7 },
			pending: null,
		};
		const split: SessionSnapshot = {
			view: { kind: "launcher" },
			attachment: null,
			// @ts-expect-error the durable id is not a separate snapshot field
			sessionId: "id-a",
			pending: null,
		};

		expect([snapshot.attachment?.ref.sessionId, "sessionId" in split]).toEqual(["id-a", true]);
	});
});

describe("SessionPublication", () => {
	it("requires a commit to carry its ref, document, and revision together", () => {
		const document = initFromEntries([]);
		const commit: SessionPublication = { kind: "commit", ref: REF, document, revision: 7 };

		// @ts-expect-error a commit without its document is not expressible
		const withoutDocument: SessionPublication = { kind: "commit", ref: REF, revision: 7 };
		// @ts-expect-error a commit without its revision is not expressible
		const withoutRevision: SessionPublication = { kind: "commit", ref: REF, document };
		// @ts-expect-error a commit without its ref is not expressible
		const withoutReference: SessionPublication = { kind: "commit", document, revision: 7 };

		expect([commit.kind, commit.revision, "document" in withoutDocument, "revision" in withoutRevision]).toEqual([
			"commit",
			7,
			false,
			false,
		]);
		expect("ref" in withoutReference).toBe(false);
	});
});
