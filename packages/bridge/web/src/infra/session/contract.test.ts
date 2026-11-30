// ============================================================================
// Browser Session contract — the shapes callers compile against.
//
// The runtime half is trivial; the assertions are the API check. A result has
// exactly one outcome, a failure carries the crossing's own `{ kind, message }`
// value rather than a rewrite of it, and a committed attachment pairs its
// reference with its generation — so the old "ok plus optional error", the
// re-worded refusal, and the split id/generation snapshot cannot be expressed
// again.
// ============================================================================

import { describe, expect, it } from "vitest";
import type { SessionRef } from "../../../../src/core/protocol/contract.ts";
import { seedDocument } from "../../../../src/core/replication/index.ts";
import type {
	CommittedAttachment,
	SessionDeps,
	SessionMirror,
	SessionPublication,
	SessionResult,
	SessionSnapshot,
	SessionWire,
} from "./contract.ts";

const REF: SessionRef = { projectId: "proj", stem: "a", sessionId: "id-a" };

describe("SessionResult", () => {
	it("makes success, failure, and supersession exclusive", () => {
		const settled: SessionResult = { kind: "settled" };
		const failed: SessionResult = {
			kind: "failed",
			failure: { kind: "unknown_session", message: "refused" },
		};
		const superseded: SessionResult = { kind: "superseded" };

		// @ts-expect-error a settled request carries no failure
		const settledWithFailure: SessionResult = { kind: "settled", failure: { kind: "internal", message: "x" } };
		// @ts-expect-error a failure must carry the crossing's value
		const failureWithoutFailure: SessionResult = { kind: "failed" };
		// @ts-expect-error a failure's reason is a value, not bare words
		const failureWithWords: SessionResult = { kind: "failed", failure: { message: "refused" } };
		// @ts-expect-error a supersession is not a failure and carries no failure
		const supersededWithFailure: SessionResult = { kind: "superseded", failure: { kind: "internal", message: "x" } };
		// @ts-expect-error the old boolean/optional shape is gone
		const legacy: SessionResult = { ok: true };

		expect([
			settled.kind,
			failed.failure.message,
			failed.failure.kind,
			superseded.kind,
			settledWithFailure.kind,
			failureWithoutFailure.kind,
			failureWithWords.kind,
			supersededWithFailure.kind,
			"ok" in legacy,
		]).toEqual([
			"settled",
			"refused",
			"unknown_session",
			"superseded",
			"settled",
			"failed",
			"failed",
			"superseded",
			true,
		]);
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
		const document = seedDocument([]);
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

	it("ties a clear's view and URL to one destination", () => {
		const clear: SessionPublication = { kind: "clear", destination: { kind: "project", projectId: "proj" } };
		const split: SessionPublication = {
			kind: "clear",
			// @ts-expect-error a clear has no separate view and route to disagree
			view: { kind: "project", projectId: "proj" },
			route: { kind: "project", projectId: "other" },
		};

		expect([clear.destination.kind, split.kind]).toEqual(["project", "clear"]);
	});

	it("keeps a rollback's attachment address-free", () => {
		const rollback: SessionPublication = {
			kind: "rollback",
			view: { kind: "session", projectId: "proj", stem: "a" },
			attachment: { sessionId: "id-a", generation: 4 },
		};
		const withRef: SessionPublication = {
			kind: "rollback",
			view: { kind: "session", projectId: "proj", stem: "a" },
			// @ts-expect-error the restored view names the address; the attachment has none
			attachment: { ref: REF, generation: 4 },
		};

		const refCarried = withRef.kind === "rollback" && withRef.attachment !== null && "ref" in withRef.attachment;
		expect([rollback.kind, rollback.attachment?.sessionId, refCarried]).toEqual(["rollback", "id-a", true]);
	});

	it("ties a stage's alias stance to its view and route", () => {
		const staged: SessionPublication = {
			kind: "stage",
			sessionId: null,
			view: { kind: "session", projectId: "proj", stem: "a" },
			alias: null,
			route: { kind: "session", projectId: "proj", stem: "a" },
		};
		const aliasWithoutAliasRoute: SessionPublication = {
			kind: "stage",
			sessionId: null,
			view: { kind: "session", projectId: "proj", stem: "a" },
			alias: { projectId: "proj" },
			// @ts-expect-error an alias stance cannot ride a session route
			route: { kind: "session", projectId: "proj", stem: "a" },
		};
		const projectAlias: SessionPublication = {
			kind: "stage",
			sessionId: null,
			// @ts-expect-error a Project home is not addressed through an alias
			view: { kind: "project", projectId: "proj" },
			alias: { projectId: "proj" },
			route: null,
		};

		expect([staged.kind, aliasWithoutAliasRoute.kind, projectAlias.kind]).toEqual(["stage", "stage", "stage"]);
	});
});

describe("the injected wire seam", () => {
	it("names only the operations the component may issue", () => {
		// The assertions are the compile check: the correlated protocol client
		// satisfies this surface structurally, while its listing, queue,
		// repository, dictation, and socket members are not part of the
		// component's authority. A `@ts-expect-error` that stops firing is the
		// failure this test exists for, so each negative also runs harmlessly.
		const wire = {} as SessionWire;
		// @ts-expect-error the component holds no listing verb
		void wire.listSessions;
		// @ts-expect-error nor the daemon aggregate
		void wire.getDaemonInfo;
		// @ts-expect-error nor the transport behind the client
		void wire.transport;

		const replica = {} as SessionMirror;
		// @ts-expect-error the transport applies frames; the component cannot
		void replica.applyFrame;
		// @ts-expect-error nor does it apply raw operations behind the mirror's back
		void replica.applyPatch;

		const deps = {} as SessionDeps;
		// @ts-expect-error the dependency is the narrow wire, never the client
		void deps.getClient;

		// A bare RPC bag is not a wire: the seam requires its replica and every
		// operation, so a fixture cannot satisfy it with a subset.
		// @ts-expect-error the replica and the attachment operations are required
		const bare: SessionWire = {};

		expect([wire, replica, deps, bare]).toEqual([{}, {}, {}, {}]);
	});
});
