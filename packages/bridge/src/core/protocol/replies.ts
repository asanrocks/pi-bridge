// ============================================================================
// Typed reply decoding — the client's trust boundary for the RPC replies it
// reads as values.
//
// A reply crosses the wire as a JSON object and arrives as the loose
// `RpcReply` envelope every verb shares. Every verb is decoded once, here, and
// the decoder builds the declared reply from the fields it read: nothing the
// protocol does not name survives the boundary, and no call site re-reads a
// generic bag or re-asserts a shape. Record-shaped replies (a listing row, the
// daemon's aggregate) are validated to the same depth as the scalars, because
// a row's own fields are what the views key on.
//
// A shape outside the contract is a bug in this repository (the daemon and the
// browser ship together), so it throws and the caller's error path reports it.
// ============================================================================

import type { JsonValue, ModelRef } from "../document/contract.ts";
import type {
	AsrCredential,
	AsrCredentialsReply,
	CompactReply,
	DirectoryEntry,
	DirectoryListing,
	GetDaemonInfoReply,
	GitBaseReply,
	GitDiffFileStat,
	GitDiffFileStatus,
	GitDiffReply,
	GitShowReply,
	ListDirectoryReply,
	ListFilesReply,
	ListQueueReply,
	ListSessionsReply,
	ModelInfo,
	NewSessionReply,
	OpenSessionReply,
	PinnedModelInfo,
	ProjectInfo,
	PulledValue,
	PullReply,
	ReadFileReply,
	RecoverTurnReply,
	RpcFailureReply,
	RpcReply,
	SessionActivityInfo,
	SessionInfo,
	SessionListCursor,
	SessionLocation,
	SessionRef,
	SnapshotFile,
	SnapshotState,
	TextPolishReply,
	VerbReply,
} from "./contract.ts";

// ---------------------------------------------------------------------------
// Envelope and field readers
// ---------------------------------------------------------------------------

/** One decoded JSON object: an envelope, a listing row, a catalogue entry.
 * Every reader below takes this, so a nested record is validated with the same
 * helpers as the reply that carried it. */
type Fields = { [key: string]: JsonValue };

/** The refusal a reply states, or null for a success. */
function refusalOf(reply: RpcReply): RpcFailureReply | null {
	if (reply.ok) return null;
	return { id: reply.id, ok: false, error: typeof reply.error === "string" ? reply.error : undefined };
}

/** A decoded reply outside its contract: a repository bug, not wire input the
 * caller can repair, so it surfaces through the caller's failure path. */
function fail(message: string): never {
	throw new Error(message);
}

function objectAt(value: JsonValue | undefined, label: string): Fields {
	if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${label} is not an object`);
	return value;
}

function arrayAt(reply: Fields, key: string, label: string): JsonValue[] {
	const value = reply[key];
	if (!Array.isArray(value)) fail(`${label} reply carried no ${key}`);
	return value;
}

function stringAt(reply: Fields, key: string, label: string): string {
	const value = reply[key];
	if (typeof value !== "string") fail(`${label} reply carried no ${key}`);
	return value;
}

function numberAt(reply: Fields, key: string, label: string): number {
	const value = reply[key];
	if (typeof value !== "number") fail(`${label} reply carried no ${key}`);
	return value;
}

function booleanAt(reply: Fields, key: string, label: string): boolean {
	const value = reply[key];
	if (typeof value !== "boolean") fail(`${label} reply carried no ${key}`);
	return value;
}

/** The element at `value`, validated as a string. */
function stringIn(value: JsonValue, label: string): string {
	if (typeof value !== "string") fail(`${label} is not a string`);
	return value;
}

/** A field a caller reads only when it is present: absent stays absent, and a
 * present value of the wrong type is a contract violation, not "absent". */
function stringOrAbsent(reply: Fields, key: string, label: string): string | undefined {
	const value = reply[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") fail(`${label} reply carried a malformed ${key}`);
	return value;
}

function numberOrAbsent(reply: Fields, key: string, label: string): number | undefined {
	const value = reply[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number") fail(`${label} reply carried a malformed ${key}`);
	return value;
}

function booleanOrAbsent(reply: Fields, key: string, label: string): boolean | undefined {
	const value = reply[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") fail(`${label} reply carried a malformed ${key}`);
	return value;
}

// ---------------------------------------------------------------------------
// Attachment transitions
// ---------------------------------------------------------------------------

/** Decode an `openSession` reply: the address the host attached this
 * Connection to. An open is not a creation, so it carries no operation id. */
export function decodeOpenSessionReply(reply: RpcReply): OpenSessionReply {
	if (!reply.ok) return refusal(reply);
	return { id: reply.id, ok: true, session: decodeSessionRef(reply.session) };
}

/** Decode a `newSession` reply: the address, plus the operation id the host
 * attributed the creation's initial-sync frame and this reply with. The id is
 * required — the client's selection owner admits that frame only while the
 * intent that sent the request still owns the view, and the id is what it
 * matches on. */
export function decodeNewSessionReply(reply: RpcReply): NewSessionReply {
	if (!reply.ok) return refusal(reply);
	const operationId = reply.operationId;
	if (typeof operationId !== "string" || operationId === "") {
		throw new Error("creation reply carried no operation id");
	}
	return { id: reply.id, ok: true, session: decodeSessionRef(reply.session), operationId };
}

/** Decode a `pull` reply into its values and the attachment generation they
 * describe. */
export function decodePullReply(reply: RpcReply): PullReply {
	if (!reply.ok) throw new Error(typeof reply.error === "string" ? reply.error : "pull failed");
	const generation = reply.generation;
	if (typeof generation !== "number") {
		throw new Error("pull reply carried no attachment generation");
	}
	const raw = reply.values;
	if (!Array.isArray(raw)) throw new Error("pull reply carried no values");
	const values = raw.map((item, index) => decodePulledValue(item, index));
	return { id: reply.id, ok: true, values, generation };
}

function decodePulledValue(item: JsonValue, index: number): PulledValue {
	if (item === null || typeof item !== "object" || Array.isArray(item)) {
		throw new Error(`pull reply value ${index} is not an object`);
	}
	const { entryId, fieldPath, value } = item;
	if (typeof entryId !== "string" || typeof fieldPath !== "string") {
		throw new Error(`pull reply value ${index} names no field`);
	}
	return { entryId, fieldPath, value: value ?? null };
}

/** A transition the host refused: the reason it gave, if it gave one. */
function refusal(reply: RpcReply): { id: string; ok: false; error?: string } {
	return { id: reply.id, ok: false, error: typeof reply.error === "string" ? reply.error : undefined };
}

/** The address a reply names: an attached Session carries one on every
 * successful transition, so a reply without a well-formed ref is a bug. */
function decodeSessionRef(value: JsonValue): SessionRef {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("attachment reply carried no session");
	}
	const { projectId, sessionId, stem } = value;
	if (typeof projectId !== "string" || typeof sessionId !== "string" || typeof stem !== "string") {
		throw new Error("attachment reply carried a malformed session");
	}
	return { projectId, sessionId, stem };
}

// ---------------------------------------------------------------------------
// Acknowledgements and completions
// ---------------------------------------------------------------------------

/** An acknowledgement: the host's outcome, and its reason when it refused.
 * Verbs that answer with data have their own decoder below. */
export function decodeAckReply(reply: RpcReply): VerbReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const error = stringOrAbsent(reply, "error", "acknowledgement");
	return error === undefined ? { id: reply.id, ok: true } : { id: reply.id, ok: true, error };
}

/** Decode the `compact` completion: what the summary replaced, and the
 * estimate that stands until the next settled response measures it. */
export function decodeCompactReply(reply: RpcReply): CompactReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const tokensBefore = numberAt(reply, "tokensBefore", "compact");
	const estimatedTokensAfter = numberOrAbsent(reply, "estimatedTokensAfter", "compact");
	return estimatedTokensAfter === undefined
		? { id: reply.id, ok: true, tokensBefore }
		: { id: reply.id, ok: true, tokensBefore, estimatedTokensAfter };
}

/** Decode the `recoverTurn` completion: which repair the runtime ran. */
export function decodeRecoverTurnReply(reply: RpcReply): RecoverTurnReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const action = reply.action;
	if (action !== "retry" && action !== "continue") fail("recoverTurn reply named no action");
	return { id: reply.id, ok: true, action };
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------

/** One listing row. Everything the row declares is checked — the address the
 * client keys its cache on, the location the sidebar groups by, the clocks it
 * sorts by, and the activity line a running row renders. */
function decodeSessionInfo(value: JsonValue, index: number): SessionInfo {
	const label = `session row ${index}`;
	const row = objectAt(value, label);
	const projectId = stringIn(row.projectId, `${label} projectId`);
	const sessionId = stringIn(row.sessionId, `${label} sessionId`);
	const stem = stringIn(row.stem, `${label} stem`);
	const timestamp = stringIn(row.timestamp, `${label} timestamp`);
	const location = decodeLocation(row.location, label);
	const name = stringOrAbsent(row, "name", label);
	const firstMessageText = stringOrAbsent(row, "firstMessageText", label);
	const lastMessageText = stringOrAbsent(row, "lastMessageText", label);
	const lastAgentText = stringOrAbsent(row, "lastAgentText", label);
	const lastActivityAt = stringOrAbsent(row, "lastActivityAt", label);
	const lastUserActivity = stringOrAbsent(row, "lastUserActivity", label);
	const lastAgentActivity = stringOrAbsent(row, "lastAgentActivity", label);
	const placedAt = stringOrAbsent(row, "placedAt", label);
	const messageCount = numberOrAbsent(row, "messageCount", label);
	const activity = row.activity === undefined ? undefined : decodeActivity(row.activity, `${label} activity`);
	return {
		projectId,
		sessionId,
		stem,
		location,
		timestamp,
		...(name === undefined ? {} : { name }),
		...(firstMessageText === undefined ? {} : { firstMessageText }),
		...(lastMessageText === undefined ? {} : { lastMessageText }),
		...(lastAgentText === undefined ? {} : { lastAgentText }),
		...(lastActivityAt === undefined ? {} : { lastActivityAt }),
		...(lastUserActivity === undefined ? {} : { lastUserActivity }),
		...(lastAgentActivity === undefined ? {} : { lastAgentActivity }),
		...(placedAt === undefined ? {} : { placedAt }),
		...(messageCount === undefined ? {} : { messageCount }),
		...(activity === undefined ? {} : { activity }),
	};
}

function decodeLocation(value: JsonValue | undefined, label: string): SessionLocation {
	if (value === "inbox" || value === "later" || value === "archive") return value;
	fail(`${label} names no location`);
}

/** A running row's phase. `startedAt` is what the client rebases onto its own
 * clock, so a tool phase without one is not renderable. */
function decodeActivity(value: JsonValue, label: string): SessionActivityInfo {
	const activity = objectAt(value, label);
	if (activity.kind === "responding") return { kind: "responding" };
	if (activity.kind === "compacting") return { kind: "compacting" };
	if (activity.kind === "tool") {
		const name = stringIn(activity.name, `${label} name`);
		const startedAt = stringIn(activity.startedAt, `${label} startedAt`);
		return { kind: "tool", name, startedAt };
	}
	fail(`${label} names no activity`);
}

/** Decode a `listSessions` page: the rows, whether another page exists, and
 * the cursor that names it. */
export function decodeListSessionsReply(reply: RpcReply): ListSessionsReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const sessions = sessionRowsAt(reply, "sessions", "listSessions");
	// Absent means "no further page"; a present non-boolean is a contract
	// violation, not a falsy answer.
	const hasMore = booleanOrAbsent(reply, "hasMore", "listSessions") ?? false;
	const nextCursor = reply.nextCursor;
	if (nextCursor === undefined || nextCursor === null) return { id: reply.id, ok: true, sessions, hasMore };
	return { id: reply.id, ok: true, sessions, hasMore, nextCursor: decodeCursor(nextCursor) };
}

function sessionRowsAt(reply: RpcReply, key: string, label: string): SessionInfo[] {
	return arrayAt(reply, key, label).map((value, index) => decodeSessionInfo(value, index));
}

function decodeCursor(value: JsonValue): SessionListCursor {
	const cursor = objectAt(value, "listSessions cursor");
	if (typeof cursor.sortTimeMs !== "number" || typeof cursor.stem !== "string") {
		fail("listSessions reply carried a malformed cursor");
	}
	return { sortTimeMs: cursor.sortTimeMs, stem: cursor.stem };
}

/** Decode the queue snapshot: the same row shape as a Project's history. */
export function decodeListQueueReply(reply: RpcReply): ListQueueReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	return { id: reply.id, ok: true, sessions: sessionRowsAt(reply, "sessions", "listQueue") };
}

/** Decode path completion: `path` is one candidate, absolute, and `isDirectory`
 * is what the composer branches on. */
export function decodeListFilesReply(reply: RpcReply): ListFilesReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const entries = arrayAt(reply, "entries", "listFiles").map((value, index) => {
		const label = `listFiles entry ${index}`;
		const entry = objectAt(value, label);
		return {
			path: stringIn(entry.path, `${label} path`),
			isDirectory: booleanIn(entry.isDirectory, `${label} isDirectory`),
		};
	});
	return { id: reply.id, ok: true, entries };
}

/** Decode one directory listing. `absent` is a value, not a refusal, so it is
 * part of the listing rather than an error. */
export function decodeListDirectoryReply(reply: RpcReply): ListDirectoryReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const listing: DirectoryListing = {
		path: stringAt(reply, "path", "listDirectory"),
		state: stringAt(reply, "state", "listDirectory"),
		entries: arrayAt(reply, "entries", "listDirectory").map((value, index) => decodeDirectoryEntry(value, index)),
		omitted: numberAt(reply, "omitted", "listDirectory"),
		absent: booleanAt(reply, "absent", "listDirectory"),
	};
	return { id: reply.id, ok: true, ...listing };
}

function decodeDirectoryEntry(value: JsonValue, index: number): DirectoryEntry {
	const label = `listDirectory entry ${index}`;
	const entry = objectAt(value, label);
	return {
		name: stringIn(entry.name, `${label} name`),
		path: stringIn(entry.path, `${label} path`),
		isDirectory: booleanIn(entry.isDirectory, `${label} isDirectory`),
	};
}

// ---------------------------------------------------------------------------
// Repository reads
// ---------------------------------------------------------------------------

/** Decode one file snapshot. The `kind` discriminant decides which fields the
 * browser reads, so each variant's are checked; `absent` and `binary` are
 * values, not refusals. */
export function decodeReadFileReply(reply: RpcReply): ReadFileReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const state: SnapshotState = stringAt(reply, "state", "readFile");
	const path = stringAt(reply, "path", "readFile");
	const kind = reply.kind;
	if (kind === "file") {
		const file: SnapshotFile = {
			kind,
			state,
			path,
			content: stringAt(reply, "content", "readFile"),
			truncated: booleanAt(reply, "truncated", "readFile"),
			bytes: numberAt(reply, "bytes", "readFile"),
		};
		return { id: reply.id, ok: true, ...file };
	}
	if (kind === "binary") {
		const file: SnapshotFile = { kind, state, path, bytes: numberAt(reply, "bytes", "readFile") };
		return { id: reply.id, ok: true, ...file };
	}
	if (kind === "absent") {
		const file: SnapshotFile = { kind, state, path };
		return { id: reply.id, ok: true, ...file };
	}
	fail("readFile reply named no snapshot kind");
}

/** Decode `git show --stat` output. */
export function decodeGitShowReply(reply: RpcReply): GitShowReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	return {
		id: reply.id,
		ok: true,
		output: stringAt(reply, "output", "gitShow"),
		truncated: booleanAt(reply, "truncated", "gitShow"),
	};
}

/** Decode the comparison base of one commit. */
export function decodeGitBaseReply(reply: RpcReply): GitBaseReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	return { id: reply.id, ok: true, baseline: stringAt(reply, "baseline", "gitBase") };
}

/** Decode the diff directive: the file list the review renders, plus how many
 * changed and untracked files the host's cap left out. Content is fetched per
 * file with `readFile`. */
export function decodeGitDiffReply(reply: RpcReply): GitDiffReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const files = arrayAt(reply, "files", "gitDiff").map((value, index) => decodeGitDiffStat(value, index));
	const filesOmitted = numberOrAbsent(reply, "filesOmitted", "gitDiff");
	const untrackedOmitted = numberOrAbsent(reply, "untrackedOmitted", "gitDiff");
	return {
		id: reply.id,
		ok: true,
		files,
		...(filesOmitted === undefined ? {} : { filesOmitted }),
		...(untrackedOmitted === undefined ? {} : { untrackedOmitted }),
	};
}

/** The change kinds a diff row may name. */
const GIT_DIFF_STATUSES: readonly GitDiffFileStatus[] = [
	"added",
	"modified",
	"deleted",
	"renamed",
	"copied",
	"typechange",
	"unmerged",
	"unknown",
];

function isDiffStatus(value: string): value is GitDiffFileStatus {
	return GIT_DIFF_STATUSES.some((status) => status === value);
}

function decodeGitDiffStat(value: JsonValue, index: number): GitDiffFileStat {
	const label = `gitDiff file ${index}`;
	const file = objectAt(value, label);
	const status = file.status;
	if (typeof status !== "string" || !isDiffStatus(status)) fail(`${label} names no status`);
	const oldPath = stringOrAbsent(file, "oldPath", label);
	const untracked = booleanOrAbsent(file, "untracked", label);
	return {
		path: stringIn(file.path, `${label} path`),
		status,
		additions: numberIn(file.additions, `${label} additions`),
		deletions: numberIn(file.deletions, `${label} deletions`),
		binary: booleanIn(file.binary, `${label} binary`),
		...(oldPath === undefined ? {} : { oldPath }),
		...(untracked === undefined ? {} : { untracked }),
	};
}

function numberIn(value: JsonValue | undefined, label: string): number {
	if (typeof value !== "number") fail(`${label} is not a number`);
	return value;
}

function booleanIn(value: JsonValue | undefined, label: string): boolean {
	if (typeof value !== "boolean") fail(`${label} is not a boolean`);
	return value;
}

// ---------------------------------------------------------------------------
// Daemon aggregates and credentials
// ---------------------------------------------------------------------------

/** Decode the daemon's aggregate: the Projects, catalogue, pinned scope, and
 * thinking levels the app boots on, plus the build stamp the version check
 * reads. The stamp stays optional because a Daemon older than the check omits
 * it, and that absence is exactly what the check reports. */
export function decodeDaemonInfoReply(reply: RpcReply): GetDaemonInfoReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const build = reply.build;
	return {
		id: reply.id,
		ok: true,
		revision: numberAt(reply, "revision", "getDaemonInfo"),
		...(build === undefined ? {} : { build: decodeBuildStamp(build) }),
		projects: arrayAt(reply, "projects", "getDaemonInfo").map(decodeProjectInfo),
		models: arrayAt(reply, "models", "getDaemonInfo").map(decodeModelInfo),
		pinnedModels: arrayAt(reply, "pinnedModels", "getDaemonInfo").map(decodePinnedModelInfo),
		visibleModels: arrayAt(reply, "visibleModels", "getDaemonInfo").map((value, index) =>
			stringIn(value, `visibleModels element ${index}`),
		),
		thinkingLevels: arrayAt(reply, "thinkingLevels", "getDaemonInfo").map((value, index) =>
			stringIn(value, `thinkingLevels element ${index}`),
		),
		devMode: booleanAt(reply, "devMode", "getDaemonInfo"),
	};
}

/** The stamp the version check compares. A malformed stamp is not an absent
 * one: the check reports what it can compare, so a present-but-broken stamp is
 * a contract violation. */
function decodeBuildStamp(value: JsonValue): { version: string; commit: string; date: string } {
	const stamp = objectAt(value, "daemon build");
	return {
		version: stringIn(stamp.version, "daemon build version"),
		commit: stringIn(stamp.commit, "daemon build commit"),
		date: stringIn(stamp.date, "daemon build date"),
	};
}

function decodeProjectInfo(value: JsonValue, index: number): ProjectInfo {
	const label = `daemon project ${index}`;
	const project = objectAt(value, label);
	const defaultModel = project.defaultModel;
	const defaultThinkingLevel = project.defaultThinkingLevel;
	if (defaultThinkingLevel !== null && typeof defaultThinkingLevel !== "string") {
		fail(`${label} carries a malformed thinking level`);
	}
	return {
		id: stringIn(project.id, `${label} id`),
		cwd: stringIn(project.cwd, `${label} cwd`),
		defaultModel: defaultModel === null ? null : decodeModelRef(defaultModel, `${label} default model`),
		defaultThinkingLevel,
	};
}

function decodeModelRef(value: JsonValue | undefined, label: string): ModelRef {
	const ref = objectAt(value, label);
	return {
		provider: stringIn(ref.provider, `${label} provider`),
		modelId: stringIn(ref.modelId, `${label} modelId`),
	};
}

function decodeModelInfo(value: JsonValue, index: number): ModelInfo {
	const label = `daemon model ${index}`;
	const model = objectAt(value, label);
	const providerName = stringOrAbsent(model, "providerName", label);
	const contextWindow = numberOrAbsent(model, "contextWindow", label);
	const levels = model.supportedThinkingLevels;
	if (levels !== undefined && !Array.isArray(levels)) fail(`${label} carries malformed thinking levels`);
	return {
		provider: stringIn(model.provider, `${label} provider`),
		id: stringIn(model.id, `${label} id`),
		name: stringIn(model.name, `${label} name`),
		reasoning: booleanIn(model.reasoning, `${label} reasoning`),
		...(providerName === undefined ? {} : { providerName }),
		...(levels === undefined
			? {}
			: { supportedThinkingLevels: levels.map((entry, at) => stringIn(entry, `${label} level ${at}`)) }),
		...(contextWindow === undefined ? {} : { contextWindow }),
	};
}

function decodePinnedModelInfo(value: JsonValue, index: number): PinnedModelInfo {
	const label = `daemon pinned model ${index}`;
	const pinned = objectAt(value, label);
	const thinkingLevel = stringOrAbsent(pinned, "thinkingLevel", label);
	return {
		provider: stringIn(pinned.provider, `${label} provider`),
		id: stringIn(pinned.id, `${label} id`),
		name: stringIn(pinned.name, `${label} name`),
		...(thinkingLevel === undefined ? {} : { thinkingLevel }),
	};
}

/** Decode dictation credentials: a registered device or a minted token, never
 * an access key. */
export function decodeAsrCredentialsReply(reply: RpcReply): AsrCredentialsReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const auth = objectAt(reply.auth, "asrCredentials credential");
	const credential: AsrCredential =
		auth.kind === "device"
			? { kind: "device", deviceId: stringIn(auth.deviceId, "asrCredentials deviceId") }
			: auth.kind === "token"
				? {
						kind: "token",
						token: stringIn(auth.token, "asrCredentials token"),
						expiresAt: numberIn(auth.expiresAt, "asrCredentials expiresAt"),
					}
				: fail("asrCredentials reply carried no credential");
	return { id: reply.id, ok: true, auth: credential };
}

/** Decode the rewritten draft. */
export function decodeTextPolishReply(reply: RpcReply): TextPolishReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	return { id: reply.id, ok: true, text: stringAt(reply, "text", "textPolish") };
}
