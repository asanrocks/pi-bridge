// Typed reply decoding: the client reads a verb's result as a value, so the
// shape is checked once at the boundary. A reply outside its contract is a bug
// in this repository (the daemon and the client ship together), and it must
// surface as a failure rather than as a bag the caller re-interprets.

import { describe, expect, it } from "vitest";
import {
	decodeAckReply,
	decodeAsrCredentialsReply,
	decodeCompactReply,
	decodeDaemonInfoReply,
	decodeGitBaseReply,
	decodeGitDiffReply,
	decodeGitHistoryReply,
	decodeGitRefsReply,
	decodeGitShowReply,
	decodeListDirectoryReply,
	decodeListFilesReply,
	decodeListQueueReply,
	decodeListSessionsReply,
	decodeNewSessionReply,
	decodeOpenSessionReply,
	decodePullReply,
	decodeReadFileReply,
	decodeRecoverTurnReply,
	decodeTextPolishReply,
	type RpcReply,
} from "../../src/core/index.ts";

function reply(fields: Record<string, unknown>): RpcReply {
	return { id: "r1", ok: true, ...fields } as RpcReply;
}

describe("decodePullReply", () => {
	it("reads the values and the attachment generation", () => {
		const decoded = decodePullReply(
			reply({
				values: [{ entryId: "e1", fieldPath: "/entries/e1/details", value: { code: "x" } }],
				generation: 7,
			}),
		);
		expect(decoded.generation).toBe(7);
		expect(decoded.values).toEqual([{ entryId: "e1", fieldPath: "/entries/e1/details", value: { code: "x" } }]);
		expect(decoded.ok).toBe(true);
	});

	it("keeps an explicit null value: an unfilled field, not an absent one", () => {
		const decoded = decodePullReply(
			reply({ values: [{ entryId: "e1", fieldPath: "/entries/e1/sections", value: null }], generation: 1 }),
		);
		expect(decoded.values[0].value).toBeNull();
	});

	it("fails a reply with no attachment generation", () => {
		expect(() => decodePullReply(reply({ values: [] }))).toThrow(/no generation/);
	});

	it("fails a reply with no values array", () => {
		expect(() => decodePullReply(reply({ generation: 1 }))).toThrow(/no values/);
	});

	it("fails a value that is not an object", () => {
		expect(() => decodePullReply(reply({ values: ["nope"], generation: 1 }))).toThrow(/values\[0\]/);
	});

	it("fails a value that names no field", () => {
		expect(() => decodePullReply(reply({ values: [{ entryId: 1 }], generation: 1 }))).toThrow(
			/values\[0\]\.fieldPath/,
		);
	});

	it("surfaces the daemon's reason for a refused pull", () => {
		expect(() =>
			decodePullReply({
				id: "r1",
				ok: false,
				failure: { kind: "unknown_session", message: "no session attached" },
			}),
		).toThrow("no session attached");
	});
});

describe("decodeOpenSessionReply", () => {
	const ref = { projectId: "proj", sessionId: "s1", stem: "a" };

	it("reads the address an open attached to", () => {
		expect(decodeOpenSessionReply(reply({ session: ref, generation: 3 }))).toEqual({
			id: "r1",
			ok: true,
			session: ref,
			generation: 3,
		});
	});

	it("reads a refusal as the host stated it", () => {
		expect(
			decodeOpenSessionReply({
				id: "r1",
				ok: false,
				failure: { kind: "unknown_session", message: "no such session" },
			}),
		).toEqual({ id: "r1", ok: false, failure: { kind: "unknown_session", message: "no such session" } });
	});

	it("fails a success with no address", () => {
		expect(() => decodeOpenSessionReply(reply({ session: null, generation: 3 }))).toThrow(/malformed session/);
	});

	it("fails a success with an incomplete address", () => {
		expect(() => decodeOpenSessionReply(reply({ session: { projectId: "proj", stem: "a" }, generation: 3 }))).toThrow(
			/session\.sessionId/,
		);
	});
});

describe("decodeNewSessionReply", () => {
	const ref = { projectId: "proj", sessionId: "s1", stem: "a" };

	it("reads the address and the operation id it attributed", () => {
		expect(decodeNewSessionReply(reply({ session: ref, generation: 2, operationId: "op-1" }))).toEqual({
			id: "r1",
			ok: true,
			session: ref,
			generation: 2,
			operationId: "op-1",
		});
	});

	it("requires an operation id: the selection owner matches on it", () => {
		expect(() => decodeNewSessionReply(reply({ session: ref, generation: 2 }))).toThrow(/operation id/);
		expect(() => decodeNewSessionReply(reply({ session: ref, generation: 2, operationId: "" }))).toThrow(
			/operation id/,
		);
		expect(() => decodeNewSessionReply(reply({ session: ref, generation: 2, operationId: 7 }))).toThrow(
			/operation id/,
		);
	});

	it("reads a refusal without demanding the operation id", () => {
		expect(decodeNewSessionReply({ id: "r1", ok: false, failure: { kind: "internal", message: "refused" } })).toEqual(
			{ id: "r1", ok: false, failure: { kind: "internal", message: "refused" } },
		);
	});
});

// ---------------------------------------------------------------------------
// The rest of the verb set: every reply the browser reads as a value is
// decoded here, so a call site never re-asserts a shape.
// ---------------------------------------------------------------------------

describe("decodeAckReply", () => {
	it("reads an acknowledgement and keeps no refusal's payload", () => {
		expect(decodeAckReply(reply({}))).toEqual({ id: "r1", ok: true });
	});

	it("reads the host's reason for a refused acknowledgement", () => {
		expect(
			decodeAckReply({
				id: "r1",
				ok: false,
				failure: { kind: "unknown_session", message: "no session attached" },
			}),
		).toEqual({ id: "r1", ok: false, failure: { kind: "unknown_session", message: "no session attached" } });
	});
});

describe("decodeListSessionsReply", () => {
	const row = { projectId: "p", sessionId: "s1", stem: "a", location: "inbox", timestamp: "t" };

	it("reads the page, hasMore, and the cursor that names the next one", () => {
		const decoded = decodeListSessionsReply(
			reply({ sessions: [row], hasMore: true, nextCursor: { sortTimeMs: 5, stem: "a" } }),
		);
		expect(decoded).toMatchObject({ ok: true, sessions: [row], hasMore: true });
		expect(decoded.ok && decoded.nextCursor).toEqual({ sortTimeMs: 5, stem: "a" });
	});

	it("reads an empty page", () => {
		const decoded = decodeListSessionsReply(reply({ sessions: [] }));
		expect(decoded).toMatchObject({ ok: true, sessions: [], hasMore: false });
	});

	it("returns the host's refusal instead of a page", () => {
		expect(
			decodeListSessionsReply({
				id: "r1",
				ok: false,
				failure: { kind: "unknown_project", message: "no such project" },
			}),
		).toEqual({ id: "r1", ok: false, failure: { kind: "unknown_project", message: "no such project" } });
	});

	it("fails a page with no rows array", () => {
		expect(() => decodeListSessionsReply(reply({}))).toThrow(/no sessions/);
	});

	it("fails a row that names no address: the client keys its cache on it", () => {
		expect(() => decodeListSessionsReply(reply({ sessions: [{ projectId: "p", stem: "a" }] }))).toThrow(
			/sessions\[0\]\.sessionId/,
		);
	});

	it("reads absent hasMore as no further page, and a non-boolean as a violation", () => {
		const absent = decodeListSessionsReply(reply({ sessions: [] }));
		expect(absent.ok && absent.hasMore).toBe(false);
		expect(() => decodeListSessionsReply(reply({ sessions: [], hasMore: "yes" }))).toThrow(/malformed hasMore/);
	});

	it("fails a malformed cursor", () => {
		expect(() => decodeListSessionsReply(reply({ sessions: [], nextCursor: { stem: "a" } }))).toThrow(
			/nextCursor\.sortTimeMs/,
		);
	});
});

describe("nested record validation", () => {
	// A row's own fields are what the views key on, so they are validated to the
	// same depth as the reply's scalars: a bad location, clock, or activity line
	// must not reach the sidebar's grouping, sorting, or status rendering.
	const row = {
		projectId: "p",
		sessionId: "s1",
		stem: "a",
		location: "inbox",
		timestamp: "2024-01-01T00:00:00.000Z",
	};

	it("reads every declared row field, optional ones included", () => {
		const decoded = decodeListSessionsReply(
			reply({
				sessions: [
					{
						...row,
						name: "n",
						firstMessageText: "first",
						lastMessageText: "last",
						lastAgentText: "agent",
						lastActivityAt: "t4",
						lastUserActivity: "t2",
						lastAgentActivity: "t3",
						placedAt: "t1",
						messageCount: 7,
						activity: { kind: "tool", name: "Bash", startedAt: "t5" },
					},
				],
			}),
		);
		expect(decoded.ok && decoded.sessions[0]).toEqual({
			...row,
			name: "n",
			firstMessageText: "first",
			lastMessageText: "last",
			lastAgentText: "agent",
			lastActivityAt: "t4",
			lastUserActivity: "t2",
			lastAgentActivity: "t3",
			placedAt: "t1",
			messageCount: 7,
			activity: { kind: "tool", name: "Bash", startedAt: "t5" },
		});
	});

	it("refuses a field the protocol does not declare", () => {
		// The reply is the declared shape or it is a repository bug: a renderer
		// keying on a foreign field is exactly what this check removes.
		expect(() => decodeListSessionsReply(reply({ sessions: [{ ...row, surprise: 1 }] }))).toThrow(
			/undeclared sessions\[0\]\.surprise/,
		);
	});

	it("fails a row with no location, clock, or known location", () => {
		expect(() => decodeListSessionsReply(reply({ sessions: [{ ...row, location: "pinned" }] }))).toThrow(
			/sessions\[0\]\.location/,
		);
		expect(() => decodeListSessionsReply(reply({ sessions: [{ ...row, location: undefined }] }))).toThrow(
			/sessions\[0\]\.location/,
		);
		expect(() => decodeListSessionsReply(reply({ sessions: [{ ...row, timestamp: 5 }] }))).toThrow(
			/sessions\[0\]\.timestamp/,
		);
	});

	it("fails a malformed optional field rather than treating it as absent", () => {
		expect(() => decodeListSessionsReply(reply({ sessions: [{ ...row, messageCount: "7" }] }))).toThrow(
			/sessions\[0\]\.messageCount/,
		);
		expect(() => decodeListSessionsReply(reply({ sessions: [{ ...row, name: 7 }] }))).toThrow(/sessions\[0\]\.name/);
	});

	it("fails an activity line the status renderer cannot draw", () => {
		expect(() =>
			decodeListSessionsReply(reply({ sessions: [{ ...row, activity: { kind: "tool", name: "Bash" } }] })),
		).toThrow(/startedAt/);
		expect(() => decodeListSessionsReply(reply({ sessions: [{ ...row, activity: { kind: "thinking" } }] }))).toThrow(
			/sessions\[0\]\.activity/,
		);
		expect(decodeListQueueReply(reply({ sessions: [{ ...row, activity: { kind: "responding" } }] }))).toMatchObject({
			ok: true,
		});
	});
});

describe("decodeDaemonInfoReply elements", () => {
	const info = {
		revision: 3,
		build: { version: "1", commit: "c", date: "d" },
		projects: [{ id: "p", cwd: "/p", defaultModel: { provider: "x", modelId: "m" }, defaultThinkingLevel: "high" }],
		models: [
			{
				provider: "x",
				id: "m",
				name: "Model",
				reasoning: true,
				providerName: "X",
				supportedThinkingLevels: ["off", "high"],
				contextWindow: 1000,
			},
		],
		pinnedModels: [{ provider: "x", id: "m", name: "Model", thinkingLevel: "high" }],
		visibleModels: ["x/m"],
		thinkingLevels: ["off", "high"],
		devMode: true,
	};

	it("reads the aggregate with its catalogue intact", () => {
		const decoded = decodeDaemonInfoReply(reply(info));
		expect(decoded.ok && decoded.projects).toEqual(info.projects);
		expect(decoded.ok && decoded.models).toEqual(info.models);
		expect(decoded.ok && decoded.pinnedModels).toEqual(info.pinnedModels);
		expect(decoded.ok && decoded.visibleModels).toEqual(["x/m"]);
	});

	it("reads a Project with no default model or level", () => {
		const decoded = decodeDaemonInfoReply(
			reply({ ...info, projects: [{ id: "p", cwd: "/p", defaultModel: null, defaultThinkingLevel: null }] }),
		);
		expect(decoded.ok && decoded.projects[0]).toEqual({
			id: "p",
			cwd: "/p",
			defaultModel: null,
			defaultThinkingLevel: null,
		});
	});

	it("fails a malformed build stamp: absence is tolerated, a broken stamp is not", () => {
		expect(() => decodeDaemonInfoReply(reply({ ...info, build: { version: "1" } }))).toThrow(/build\.commit/);
		expect(decodeDaemonInfoReply(reply({ ...info, build: undefined }))).toMatchObject({ ok: true });
	});

	it("fails a Project, model, or pin whose declared fields do not hold", () => {
		expect(() =>
			decodeDaemonInfoReply(reply({ ...info, projects: [{ id: "p", cwd: "/p", defaultModel: null }] })),
		).toThrow(/projects\[0\]\.defaultThinkingLevel/);
		expect(() =>
			decodeDaemonInfoReply(
				reply({
					...info,
					projects: [{ id: "p", cwd: "/p", defaultModel: { provider: "x" }, defaultThinkingLevel: null }],
				}),
			),
		).toThrow(/projects\[0\]\.defaultModel\.modelId/);
		expect(() => decodeDaemonInfoReply(reply({ ...info, models: [{ provider: "x", id: "m", name: "M" }] }))).toThrow(
			/reasoning/,
		);
		expect(() =>
			decodeDaemonInfoReply(reply({ ...info, models: [{ ...info.models[0], contextWindow: "1k" }] })),
		).toThrow(/malformed models\[0\]\.contextWindow/);
		expect(() => decodeDaemonInfoReply(reply({ ...info, pinnedModels: [{ provider: "x", id: "m" }] }))).toThrow(
			/name/,
		);
	});

	it("fails a catalogue key or level list with a non-string element", () => {
		expect(() => decodeDaemonInfoReply(reply({ ...info, visibleModels: [7] }))).toThrow(/visibleModels\[0\]/);
		expect(() => decodeDaemonInfoReply(reply({ ...info, thinkingLevels: [null] }))).toThrow(/thinkingLevels\[0\]/);
	});
});

describe("decodeGitDiffReply rows", () => {
	const status = "modified";
	const file = { path: "a.ts", status, additions: 1, deletions: 2, binary: false };
	const head = { oid: "a".repeat(40), branch: "main" };

	it("reads the declared row fields, renames and untracked flags included", () => {
		const decoded = decodeGitDiffReply(
			reply({ files: [{ ...file, oldPath: "b.ts", untracked: true }], head, untrackedOmitted: 2 }),
		);
		expect(decoded.ok && decoded.files[0]).toEqual({ ...file, oldPath: "b.ts", untracked: true });
		expect(decoded.ok && decoded.untrackedOmitted).toBe(2);
	});

	it("fails a status outside the review's vocabulary", () => {
		expect(() => decodeGitDiffReply(reply({ files: [{ ...file, status: "moved" }], head }))).toThrow(
			/files\[0\]\.status/,
		);
	});

	it("fails a rename without a readable old path, or a non-boolean untracked flag", () => {
		expect(() => decodeGitDiffReply(reply({ files: [{ ...file, oldPath: 7 }], head }))).toThrow(
			/files\[0\]\.oldPath/,
		);
		expect(() => decodeGitDiffReply(reply({ files: [{ ...file, untracked: "yes" }], head }))).toThrow(
			/files\[0\]\.untracked/,
		);
	});

	it("fails a line count that is not a number", () => {
		expect(() => decodeGitDiffReply(reply({ files: [{ ...file, deletions: "-" }], head }))).toThrow(
			/files\[0\]\.deletions/,
		);
	});
});

describe("refusals", () => {
	// A refusal is a closed shape like any other: the host's failure is a
	// declared value or absent, and a frame carrying anything else is a
	// repository bug rather than a refusal to hand a caller.
	const failure = { kind: "unavailable", message: "no session attached" };

	it("returns the refusal the host stated, unchanged", () => {
		expect(decodeAckReply({ id: "r1", ok: false, failure })).toEqual({ id: "r1", ok: false, failure });
	});

	it("states `internal` when the refusal carries no failure at all", () => {
		// A Daemon older than the kind states words with no reason code; the page
		// still gets an answer it can show, and no kind it would have to guess at.
		expect(decodeAckReply({ id: "r1", ok: false })).toEqual({
			id: "r1",
			ok: false,
			failure: { kind: "internal", message: "the host refused without a reason" },
		});
	});

	it("fails a refusal that carries a field the protocol does not declare", () => {
		expect(() => decodeAckReply({ id: "r1", ok: false, failure, code: 7 })).toThrow(
			/refusal reply carried an undeclared code/,
		);
		expect(() => decodeListSessionsReply({ id: "r1", ok: false, sessions: [] })).toThrow(
			/refusal reply carried an undeclared sessions/,
		);
	});

	it("fails a refusal whose failure is not a declared value", () => {
		expect(() => decodeAckReply({ id: "r1", ok: false, failure: { kind: "gone", message: "x" } })).toThrow(
			/refusal reply carried a malformed failure\.kind/,
		);
		expect(() => decodeAckReply({ id: "r1", ok: false, failure: { kind: "invalid" } })).toThrow(
			/refusal reply carried no failure\.message/,
		);
	});

	it("fails a refused pull whose words are outside the envelope", () => {
		expect(() => decodePullReply({ id: "r1", ok: false, failure, detail: { retry: true } })).toThrow(
			/refusal reply carried an undeclared detail/,
		);
	});
});

describe("decodeListQueueReply", () => {
	it("reads the queue rows and returns a refusal unwrapped", () => {
		const row = { projectId: "p", sessionId: "s1", stem: "a", location: "later", timestamp: "t" };
		expect(decodeListQueueReply(reply({ sessions: [row] }))).toMatchObject({ ok: true, sessions: [row] });
		expect(decodeListQueueReply({ id: "r1", ok: false })).toMatchObject({ id: "r1", ok: false });
	});

	it("fails a queue with no rows array", () => {
		expect(() => decodeListQueueReply(reply({}))).toThrow(/no sessions/);
	});
});

describe("decodeListFilesReply", () => {
	it("reads completion candidates", () => {
		const entries = [{ path: "/p/src/a.ts", isDirectory: false }];
		expect(decodeListFilesReply(reply({ entries }))).toMatchObject({ ok: true, entries });
	});

	it("fails a candidate without its directory bit", () => {
		expect(() => decodeListFilesReply(reply({ entries: [{ path: "/p/a" }] }))).toThrow(/entries\[0\]\.isDirectory/);
	});
});

describe("decodeListDirectoryReply", () => {
	const listing = {
		path: "/p",
		state: "worktree",
		entries: [{ name: "a.ts", path: "/p/a.ts", isDirectory: false }],
		omitted: 0,
		absent: false,
	};

	it("reads a listing, keeping absent as a value", () => {
		expect(decodeListDirectoryReply(reply(listing))).toMatchObject({ ok: true, absent: false });
	});

	it("fails a listing without its entry count", () => {
		expect(() => decodeListDirectoryReply(reply({ ...listing, omitted: undefined }))).toThrow(/omitted/);
	});

	it("fails an entry that is not a directory entry", () => {
		expect(() => decodeListDirectoryReply(reply({ ...listing, entries: [{ path: "/p/a" }] }))).toThrow(
			/entries\[0\]\.name/,
		);
	});
});

describe("decodeReadFileReply", () => {
	const base = { path: "/p/a.ts", state: "head" };

	it("reads a file snapshot", () => {
		const decoded = decodeReadFileReply(reply({ ...base, kind: "file", content: "x", bytes: 1, truncated: false }));
		expect(decoded).toMatchObject({ ok: true, kind: "file", content: "x", bytes: 1, truncated: false });
	});

	it("reads absent and binary as values, not failures", () => {
		expect(decodeReadFileReply(reply({ ...base, kind: "absent" }))).toMatchObject({ ok: true, kind: "absent" });
		expect(decodeReadFileReply(reply({ ...base, kind: "binary", bytes: 4 }))).toMatchObject({
			ok: true,
			kind: "binary",
			bytes: 4,
		});
	});

	it("fails a snapshot that names no kind", () => {
		expect(() => decodeReadFileReply(reply({ ...base }))).toThrow(/no snapshot kind/);
	});

	it("fails a file snapshot without its content", () => {
		expect(() => decodeReadFileReply(reply({ ...base, kind: "file", bytes: 1, truncated: false }))).toThrow(
			/no content/,
		);
	});
});

describe("decodeGitShowReply / decodeGitBaseReply / decodeGitDiffReply", () => {
	it("reads a commit's stat output and its comparison base", () => {
		expect(decodeGitShowReply(reply({ output: "a | 1 +", truncated: false }))).toMatchObject({
			ok: true,
			output: "a | 1 +",
		});
		expect(decodeGitBaseReply(reply({ baseline: "abc" }))).toMatchObject({ ok: true, baseline: "abc" });
	});

	it("reads the diff directive, its HEAD, and how many files the cap left out", () => {
		const files = [{ path: "a.ts", status: "modified", additions: 1, deletions: 2, binary: false }];
		const head = { oid: "a".repeat(40), branch: "main" };
		expect(decodeGitDiffReply(reply({ files, head, filesOmitted: 3 }))).toMatchObject({
			ok: true,
			files,
			head,
			filesOmitted: 3,
		});
	});

	it("fails a diff directive without HEAD, which the header needs", () => {
		expect(() => decodeGitDiffReply(reply({ files: [] }))).toThrow(/head/);
	});

	it("fails a diff file without its line counts", () => {
		expect(() => decodeGitDiffReply(reply({ files: [{ path: "a.ts", status: "modified" }] }))).toThrow(
			/files\[0\]\.additions/,
		);
	});

	it("fails a stat without its output", () => {
		expect(() => decodeGitShowReply(reply({}))).toThrow(/no output/);
	});
});

describe("decodeGitHistoryReply / decodeGitRefsReply", () => {
	const commit = {
		oid: "a".repeat(40),
		parents: ["b".repeat(40)],
		subject: "a subject",
		author: "Ada",
		authoredAt: "2026-01-02T03:04:05+00:00",
		committer: "Grace",
		committedAt: "2026-01-02T04:05:06+00:00",
	};

	it("reads a log page and the refs that name its commits", () => {
		expect(decodeGitHistoryReply(reply({ commits: [commit], hasMore: true }))).toMatchObject({
			ok: true,
			commits: [commit],
			hasMore: true,
		});
		const refs = [
			{ kind: "branch", name: "main", ref: "refs/heads/main", oid: commit.oid, current: true },
			{ kind: "tag", name: "v1", ref: "refs/tags/v1", oid: commit.oid, current: false },
		];
		const worktrees = [
			{ path: "/repo", oid: commit.oid, branch: "main", bare: false, current: true },
			{ path: "/repo-side", oid: null, branch: null, bare: false, current: false },
		];
		expect(decodeGitRefsReply(reply({ refs, worktrees, head: { oid: commit.oid, branch: "main" } }))).toMatchObject({
			ok: true,
			refs,
			worktrees,
			head: { oid: commit.oid, branch: "main" },
		});
	});

	it("fails a page that omits whether the walk continues", () => {
		expect(() => decodeGitHistoryReply(reply({ commits: [commit] }))).toThrow(/hasMore/);
	});

	it("fails a ref without the commit it names", () => {
		expect(() =>
			decodeGitRefsReply(
				reply({
					refs: [{ kind: "branch", name: "main", ref: "refs/heads/main", current: true }],
					worktrees: [],
					head: null,
				}),
			),
		).toThrow(/refs\[0\]\.oid/);
	});
});

describe("decodeDaemonInfoReply", () => {
	const info = {
		revision: 3,
		build: { version: "1", commit: "c", date: "d" },
		projects: [],
		models: [],
		pinnedModels: [],
		visibleModels: [],
		thinkingLevels: ["off"],
		devMode: false,
	};

	it("reads the aggregate the app boots on", () => {
		expect(decodeDaemonInfoReply(reply(info))).toMatchObject({ ok: true, revision: 3, devMode: false });
	});

	it("tolerates a Daemon that reports no build: the check states that absence", () => {
		const { build: _build, ...withoutBuild } = info;
		expect(decodeDaemonInfoReply(reply(withoutBuild))).toMatchObject({ ok: true, revision: 3 });
	});

	it("fails an aggregate with no thinking levels", () => {
		expect(() => decodeDaemonInfoReply(reply({ ...info, thinkingLevels: undefined }))).toThrow(/thinkingLevels/);
	});

	it("fails an aggregate with no devMode bit", () => {
		expect(() => decodeDaemonInfoReply(reply({ ...info, devMode: null }))).toThrow(/devMode/);
	});
});

describe("decodeAsrCredentialsReply", () => {
	it("reads a registered device and a minted token", () => {
		expect(decodeAsrCredentialsReply(reply({ auth: { kind: "device", deviceId: "d1" } }))).toMatchObject({
			ok: true,
			auth: { kind: "device", deviceId: "d1" },
		});
		expect(decodeAsrCredentialsReply(reply({ auth: { kind: "token", token: "t", expiresAt: 1 } }))).toMatchObject({
			ok: true,
			auth: { kind: "token", token: "t" },
		});
	});

	it("fails a reply that carries no credential", () => {
		expect(() => decodeAsrCredentialsReply(reply({ auth: { kind: "shared-key" } }))).toThrow(/no credential/);
		expect(() => decodeAsrCredentialsReply(reply({ auth: { kind: "token" } }))).toThrow(/auth/);
	});
});

describe("decodeTextPolishReply / decodeCompactReply / decodeRecoverTurnReply", () => {
	it("reads the rewritten draft", () => {
		expect(decodeTextPolishReply(reply({ text: "polished" }))).toMatchObject({ ok: true, text: "polished" });
	});

	it("fails a polish reply that carries no text", () => {
		expect(() => decodeTextPolishReply(reply({}))).toThrow(/no text/);
	});

	it("reads the compaction's token counts", () => {
		expect(decodeCompactReply(reply({ tokensBefore: 100, estimatedTokensAfter: 10 }))).toMatchObject({
			ok: true,
			tokensBefore: 100,
			estimatedTokensAfter: 10,
		});
	});

	it("fails a compaction reply with no measured count", () => {
		expect(() => decodeCompactReply(reply({}))).toThrow(/no tokensBefore/);
	});

	it("reads which repair the recovery ran, and refuses an unknown one", () => {
		expect(decodeRecoverTurnReply(reply({ action: "retry" }))).toMatchObject({ ok: true, action: "retry" });
		expect(() => decodeRecoverTurnReply(reply({ action: "resume" }))).toThrow(/malformed action/);
	});
});
