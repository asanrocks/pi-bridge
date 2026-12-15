// ============================================================================
// Typed reply decoding — the client's trust boundary for the RPC replies it
// reads as values.
//
// A reply crosses the wire as a JSON object. The verb's shape is the protocol's
// own runtime schema (`wire-verbs.ts`), so this file states no field list of its
// own: each decoder checks the reply against that schema and hands back the
// declared reply. A shape outside it is a bug in this repository (the daemon and
// the browser ship together), so it throws and the caller's error path reports
// it, naming the path that failed (`listSessions reply carried a malformed
// sessions[0].messageCount`).
//
// What stays here is what a schema cannot state: a creation reply's operation id
// must be non-empty because the client's selection owner matches on it, a pull
// whose host refused surfaces the host's own words, a file snapshot must name
// one of its three kinds, and dictation credentials must be a device or a token.
// Everything else is the schema's.
// ============================================================================

import type { TSchema } from "typebox";
import type {
	AsrCredentialsReply,
	CompactReply,
	GetDaemonInfoReply,
	GitBaseReply,
	GitDiffReply,
	GitHistoryReply,
	GitRefsReply,
	GitResetPreviewReply,
	GitResetReply,
	GitShowReply,
	ListDirectoryReply,
	ListFilesReply,
	ListQueueReply,
	ListSessionsReply,
	NewSessionReply,
	OpenSessionReply,
	PullReply,
	ReadFileReply,
	RecoverTurnReply,
	RpcFailureReply,
	RpcReply,
	TextPolishReply,
	VerbReply,
} from "./contract.ts";
import type { Failure } from "./failure.ts";
import { FailureError, failureFromWire } from "./failure.ts";
import { firstFailure, type SchemaFailure } from "./wire-failure.ts";
import { RpcFailureReplySchema, replySchemas, VerbReplySchema } from "./wire-verbs.ts";

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

/** The failure a refusal states, or null for a success. The schema has already
 * checked its shape, so the cast states the one thing `RpcReply`'s JSON bag
 * cannot: that `failure` is this envelope's field and not a verb's own. A
 * refusal that states none is `internal`: the host refused without saying why,
 * and the caller still gets an answer. */
function refusalOf(reply: RpcReply): RpcFailureReply | null {
	if (reply.ok) return null;
	checked<RpcFailureReply>(RpcFailureReplySchema, reply, "refusal");
	// The schema admitted `failure`; the cast names which envelope field it is,
	// which `RpcReply`'s JSON bag cannot express.
	const stated = reply.failure as unknown as Failure | undefined;
	return { id: reply.id, ok: false, failure: failureFromWire(stated, "the host refused without a reason") };
}

/** One value checked against one schema, labelled for the diagnostic. */
function checked<T>(schema: TSchema, value: unknown, label: string): T {
	const failure = firstFailure(schema, value);
	if (failure !== null) throw new Error(diagnostic(label, failure));
	// The schema and the declared type are the same shape: a verb's reply type is
	// `Static` of this schema, so the only work left is proving the value is the
	// schema's. Rebuilding a page of rows to satisfy the checker would be a copy
	// this boundary does not need.
	return value as T;
}

/** The words a violated reply reports: what it carried, and where. */
function diagnostic(label: string, failure: SchemaFailure): string {
	if (failure.kind === "missing") return `${label} reply carried no ${failure.path}`;
	if (failure.kind === "unexpected") return `${label} reply carried an undeclared ${failure.path}`;
	return `${label} reply carried a malformed ${failure.path}`;
}

/** A successful reply's payload, checked against the verb's own schema. */
function payload<P>(verb: keyof typeof replySchemas, reply: RpcReply): P {
	return checked<P>(replySchemas[verb], reply, verb);
}

// ---------------------------------------------------------------------------
// Attachment transitions
// ---------------------------------------------------------------------------

/** Decode an `openSession` reply: the address the host attached this
 * Connection to. An open is not a creation, so it carries no operation id. */
export function decodeOpenSessionReply(reply: RpcReply): OpenSessionReply {
	return refusalOf(reply) ?? payload<OpenSessionReply>("openSession", reply);
}

/** Decode a `newSession` reply: the address, plus the operation id the host
 * attributed the creation's initial-sync frame and this reply with. The id is
 * required — the client's selection owner admits that frame only while the
 * intent that sent the request still owns the view, and the id is what it
 * matches on. */
export function decodeNewSessionReply(reply: RpcReply): NewSessionReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const operationId = reply.operationId;
	if (typeof operationId !== "string" || operationId === "") {
		throw new Error("creation reply carried no operation id");
	}
	return payload<NewSessionReply>("newSession", reply);
}

/** Decode a `pull` reply into its values and the attachment generation they
 * describe. */
export function decodePullReply(reply: RpcReply): PullReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) throw new FailureError(refusal.failure);
	return payload<PullReply>("pull", reply);
}

// ---------------------------------------------------------------------------
// Acknowledgements and completions
// ---------------------------------------------------------------------------

/** An acknowledgement: the completion, or the refusal that stood in its place.
 * Verbs that answer with data have their own decoder below. */
export function decodeAckReply(reply: RpcReply): VerbReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	return checked<VerbReply>(VerbReplySchema, reply, "acknowledgement");
}

/** Decode the `compact` completion: what the summary replaced, and the
 * estimate that stands until the next settled response measures it. */
export function decodeCompactReply(reply: RpcReply): CompactReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<CompactReply>("compact", reply);
}

/** Decode the `recoverTurn` completion: which repair the runtime ran. */
export function decodeRecoverTurnReply(reply: RpcReply): RecoverTurnReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<RecoverTurnReply>("recoverTurn", reply);
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------

/** Decode a `listSessions` page: the rows, whether another page exists, and
 * the cursor that names it. `hasMore` absent means "no further page". */
export function decodeListSessionsReply(reply: RpcReply): ListSessionsReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const page = payload<ListSessionsReply>("listSessions", reply);
	return { ...page, hasMore: page.hasMore ?? false };
}

/** Decode the queue snapshot: the same row shape as a Project's history. */
export function decodeListQueueReply(reply: RpcReply): ListQueueReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<ListQueueReply>("listQueue", reply);
}

/** Decode path completion: `path` is one candidate, absolute, and `isDirectory`
 * is what the composer branches on. */
export function decodeListFilesReply(reply: RpcReply): ListFilesReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<ListFilesReply>("listFiles", reply);
}

/** Decode one directory listing. `absent` is a value, not a refusal, so it is
 * part of the listing rather than an error. */
export function decodeListDirectoryReply(reply: RpcReply): ListDirectoryReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<ListDirectoryReply>("listDirectory", reply);
}

// ---------------------------------------------------------------------------
// Repository reads
// ---------------------------------------------------------------------------

/** Decode one file snapshot. Three variants share the listing's envelope, so
 * which kind it is has to be decided before the shape can be checked; `absent`
 * and `binary` are values, not refusals. */
export function decodeReadFileReply(reply: RpcReply): ReadFileReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const kind = reply.kind;
	if (kind !== "file" && kind !== "binary" && kind !== "absent") {
		throw new Error("readFile reply named no snapshot kind");
	}
	return payload<ReadFileReply>("readFile", reply);
}

/** Decode `git show --stat` output. */
export function decodeGitShowReply(reply: RpcReply): GitShowReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<GitShowReply>("gitShow", reply);
}

/** Decode the comparison base of one commit. */
export function decodeGitBaseReply(reply: RpcReply): GitBaseReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<GitBaseReply>("gitBase", reply);
}

/** Decode the diff directive: the file list the review renders, plus how many
 * changed and untracked files the host's cap left out. Content is fetched per
 * file with `readFile`. */
export function decodeGitDiffReply(reply: RpcReply): GitDiffReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<GitDiffReply>("gitDiff", reply);
}

/** Decode one page of the commit log. `hasMore` is required, so a client never
 * infers the end of history from a short page. */
export function decodeGitHistoryReply(reply: RpcReply): GitHistoryReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<GitHistoryReply>("gitHistory", reply);
}

/** Decode the refs and worktree checkouts of one repository. */
export function decodeGitRefsReply(reply: RpcReply): GitRefsReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<GitRefsReply>("gitRefs", reply);
}

/** Decode the reset preview: what a reset would drop, and the HEAD the write
 * must still find. */
export function decodeGitResetPreviewReply(reply: RpcReply): GitResetPreviewReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<GitResetPreviewReply>("gitResetPreview", reply);
}

/** Decode a completed reset: the new HEAD and the untracked paths removed. */
export function decodeGitResetReply(reply: RpcReply): GitResetReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<GitResetReply>("gitReset", reply);
}

// ---------------------------------------------------------------------------
// Daemon aggregates and credentials
// ---------------------------------------------------------------------------

/** Decode the daemon's aggregate: the Projects, catalogue, pinned scope, and
 * thinking levels the app boots on, plus the build stamp the version check
 * reads. The stamp stays optional because a Daemon older than the check omits
 * it, and that absence is exactly what the check reports. */
export function decodeDaemonInfoReply(reply: RpcReply): GetDaemonInfoReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<GetDaemonInfoReply>("getDaemonInfo", reply);
}

/** Decode dictation credentials: a registered device or a minted token, never
 * an access key. Which of the two a credential is has to be decided before its
 * shape can be checked; anything else is a reply the page cannot use. */
export function decodeAsrCredentialsReply(reply: RpcReply): AsrCredentialsReply | RpcFailureReply {
	const refusal = refusalOf(reply);
	if (refusal !== null) return refusal;
	const auth = reply.auth;
	const kind = typeof auth === "object" && auth !== null && !Array.isArray(auth) ? auth.kind : undefined;
	if (kind !== "device" && kind !== "token") throw new Error("asrCredentials reply carried no credential");
	return payload<AsrCredentialsReply>("asrCredentials", reply);
}

/** Decode the rewritten draft. */
export function decodeTextPolishReply(reply: RpcReply): TextPolishReply | RpcFailureReply {
	return refusalOf(reply) ?? payload<TextPolishReply>("textPolish", reply);
}
