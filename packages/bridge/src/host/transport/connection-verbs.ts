// ============================================================================
// connection-verbs — the typed verb handlers for one Connection's protocol
// (ADR 19).
//
// A verb handler is a seam function: it validates the request shape, captures
// its target before any await (the attachment's commands, at handler entry),
// and replies through the context. It receives no socket, no transition state,
// and no runtime — the Session path is the target-bound commands, and the
// daemon path is the DaemonVerbs seam. The three attachment-changing
// transitions (openSession, newSession, detach) are not handlers: they are the
// Connection's serialized transition line and stay in connection.ts.
//
// A handler is typed by its own verb (`VerbHandlerFor`), so `msg` is the
// payload the protocol declares for it. The tables are typed by
// `RpcHandlerVerb`, which makes the verb list unskippable: a verb without a
// handler fails to compile, and a handler whose key is not a protocol verb is
// an excess property. The shape checks stay in the handlers because the socket
// is the trust boundary: a frame arrives as JSON, and until the decoder owns
// that validation these checks are what refuses it (with the errors the wire
// contract names).
//
// `pull` is Connection-local (glossary B.6): it reads the attached
// observation and registers live demand on it. Lazy filtering belongs to the
// observation, so a Connection never holds a subscription set of its own.
// ============================================================================

import type { GetDaemonInfoReply, ListSessionsReply, RpcHandlerVerb, RpcVerbDrift } from "../../core/index.ts";
import {
	MAX_COMPACT_INSTRUCTIONS,
	MAX_IMAGE_BASE64_LENGTH,
	MAX_IMAGES_PER_MESSAGE,
	MAX_PINNED_MODELS,
	THINKING_LEVEL_NAMES,
} from "../../core/index.ts";

import type { VerbHandler, VerbHandlerFor } from "./contract.ts";

// ============================================================================
// Handlers
// ============================================================================

// ── Attached session verbs ─────────────────────────────────────────────────

const sessionVerbs = {
	prompt: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		if (typeof msg.text !== "string") throw new Error("Missing `text`");
		// Light shape validation: images are opaque base64 blobs relayed
		// to the provider; only the envelope fields and wire limits are
		// checked here.
		const images = msg.images;
		if (
			images !== undefined &&
			(!Array.isArray(images) ||
				images.length > MAX_IMAGES_PER_MESSAGE ||
				images.some(
					(i) =>
						i === null ||
						typeof i !== "object" ||
						typeof i.data !== "string" ||
						i.data.length > MAX_IMAGE_BASE64_LENGTH ||
						typeof i.mimeType !== "string",
				))
		) {
			throw new Error("Invalid `images`");
		}
		// The stateless client API's carries (see PromptRequest): a malformed
		// selection is refused rather than silently dropped — the client meant
		// it, and a half-applied one would misattribute the turn.
		const model = msg.model;
		if (
			model !== undefined &&
			(typeof model !== "object" ||
				model === null ||
				typeof model.provider !== "string" ||
				model.provider === "" ||
				typeof model.modelId !== "string" ||
				model.modelId === "")
		) {
			throw new Error("Invalid `model`");
		}
		if (msg.thinkingLevel !== undefined && typeof msg.thinkingLevel !== "string") {
			throw new Error("Invalid `thinkingLevel`");
		}
		// A level outside the protocol's set is a client bug, not a value to
		// clamp: pi clamps a *supported* level down to the model's subset, but it
		// would cast an unknown name straight into its state.
		if (msg.thinkingLevel !== undefined && !THINKING_LEVEL_NAMES.includes(msg.thinkingLevel)) {
			throw new Error("Invalid `thinkingLevel`");
		}
		await commands.prompt(msg.text, images, model, msg.thinkingLevel);
		ctx.reply(msg.id, true);
	},
	abort: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		await commands.abort();
		ctx.reply(msg.id, true);
	},
	discardSteer: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		await commands.discardSteer();
		ctx.reply(msg.id, true);
	},
	compact: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		if (msg.customInstructions !== undefined && typeof msg.customInstructions !== "string") {
			throw new Error("Invalid `customInstructions`");
		}
		if (msg.customInstructions !== undefined && msg.customInstructions.length > MAX_COMPACT_INSTRUCTIONS) {
			throw new Error("`customInstructions` is too long");
		}
		const instructions = msg.customInstructions?.trim();
		const result = await commands.compact(instructions === "" ? undefined : instructions);
		// Completion-style, unlike `prompt`: the reply names what the summary
		// replaced, so the composer can state the outcome in place. Effects (the
		// CompactionEntry, the cleared `isCompacting`) arrive as patches first.
		ctx.send({
			id: msg.id,
			ok: true,
			tokensBefore: result.tokensBefore,
			...(result.estimatedTokensAfter !== undefined ? { estimatedTokensAfter: result.estimatedTokensAfter } : {}),
		});
	},
	renameSession: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		// Captured before the await: the refresh broadcast belongs to the session
		// this command named, not to whatever a concurrent transition attached.
		const target = ctx.requireTarget();
		if (typeof msg.name !== "string") throw new Error("Missing `name`");
		await commands.renameSession(msg.name);
		ctx.reply(msg.id, true);
		ctx.daemonVerbs.sessionsChanged(target.projectId);
	},
	setLabel: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		if (typeof msg.entryId !== "string") throw new Error("Missing `entryId`");
		if (typeof msg.label !== "string") throw new Error("Missing `label`");
		await commands.setLabel(msg.entryId, msg.label);
		ctx.reply(msg.id, true);
	},
	navigate: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		if (msg.entryId !== null && typeof msg.entryId !== "string") throw new Error("Missing `entryId`");
		await commands.navigate(msg.entryId);
		ctx.reply(msg.id, true);
	},
	recoverTurn: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		// The runtime re-derives the boundary and refuses when the tail is
		// not recoverable; `action` reports which repair ran.
		const action = await commands.recoverTurn();
		ctx.send({ id: msg.id, ok: true, action });
	},
	gitShow: async (ctx, msg) => {
		if (typeof msg.commit !== "string" || msg.commit === "") throw new Error("Missing `commit`");
		// Requires an attachment: the recorded commit belongs to the attached
		// session's repository, so its reported cwd is the query base. The target
		// is captured before the await for the same reason every verb is.
		const target = ctx.requireTarget();
		const result = await ctx.daemonVerbs.gitShow(msg.commit, target.cwd);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Connection-local (glossary B.6): reads the attached observation's lazy
	// values. A live value becomes that observation's demand (it filters the
	// patches it delivers), so the Connection holds no subscription state.
	pull: async (ctx, msg) => {
		if (!msg.requests || !Array.isArray(msg.requests)) throw new Error("Missing `requests` array");
		const pulled = await ctx.requireCommands().pull(msg.requests);
		// The reply is PullReply: the demand flag a live value carries is the
		// Worker's own, not part of what the client reads.
		ctx.send({
			id: msg.id,
			ok: true,
			values: pulled.map(({ entryId, fieldPath, value }) => ({ entryId, fieldPath, value })),
			generation: ctx.attachmentGeneration,
		});
	},
} satisfies Partial<{ [V in RpcHandlerVerb]: VerbHandlerFor<V> }>;

// ── Daemon-routed verbs (queries, terminal session operations, dev) ────────

const daemonVerbs = {
	trashSession: async (ctx, msg) => {
		if (typeof msg.projectId !== "string" || msg.projectId === "") throw new Error("Missing `projectId`");
		if (typeof msg.stem !== "string" || msg.stem === "") throw new Error("Missing `stem`");
		const result = await ctx.daemonVerbs.trashSession(msg.projectId, msg.stem);
		ctx.reply(msg.id, result.ok, result.error);
	},
	listSessions: async (ctx, msg) => {
		if (typeof msg.projectId !== "string" || msg.projectId === "") throw new Error("Missing `projectId`");
		const result = await ctx.daemonVerbs.listSessions(msg.projectId, msg.max ?? undefined, msg.cursor ?? null);
		const reply: ListSessionsReply = {
			id: msg.id,
			ok: true,
			sessions: result.sessions,
			hasMore: result.hasMore,
		};
		if (result.nextCursor) reply.nextCursor = result.nextCursor;
		ctx.send(reply);
	},
	listQueue: async (ctx, msg) => {
		ctx.send({ id: msg.id, ok: true, sessions: await ctx.daemonVerbs.listQueue() });
	},
	setSessionLocation: async (ctx, msg) => {
		if (typeof msg.projectId !== "string" || msg.projectId === "") throw new Error("Missing `projectId`");
		if (typeof msg.stem !== "string" || msg.stem === "") throw new Error("Missing `stem`");
		if (msg.location !== "inbox" && msg.location !== "later" && msg.location !== "archive") {
			throw new Error("Invalid `location`");
		}
		const result = await ctx.daemonVerbs.setSessionLocation(msg.projectId, msg.stem, msg.location);
		ctx.reply(msg.id, result.ok, result.error);
	},
	getDaemonInfo: async (ctx, msg) => {
		const info = await ctx.daemonVerbs.getDaemonInfo();
		const reply: GetDaemonInfoReply = { id: msg.id, ok: true, ...info };
		ctx.send(reply);
	},
	setPinnedModels: async (ctx, msg) => {
		if (!Array.isArray(msg.models)) throw new Error("Invalid `models`");
		if (msg.models.length > MAX_PINNED_MODELS) throw new Error("Too many pinned models");
		// Shape only: an entry the catalogue cannot resolve is the host's to
		// filter, so a replace is a proposal and the pushed list is the verdict.
		for (const entry of msg.models) {
			if (
				typeof entry !== "object" ||
				entry === null ||
				typeof entry.provider !== "string" ||
				entry.provider === "" ||
				typeof entry.id !== "string" ||
				entry.id === ""
			) {
				throw new Error("Invalid `models`");
			}
			if (entry.thinkingLevel !== undefined && !THINKING_LEVEL_NAMES.includes(entry.thinkingLevel)) {
				throw new Error("Invalid `models`");
			}
		}
		await ctx.daemonVerbs.setPinnedModels(msg.models);
		ctx.send({ id: msg.id, ok: true });
	},
	// Daemon-global and attachment-free, like getDaemonInfo: the ASR stream
	// belongs to the browser, so this socket carries only the credential. A
	// failure here is a plain RPC error the client shows.
	asrCredentials: async (ctx, msg) => {
		const auth = await ctx.daemonVerbs.asrCredentials();
		ctx.send({ id: msg.id, ok: true, auth });
	},
	// Daemon-global like asrCredentials, and for the same reason: the browser
	// cannot speak the upstream protocol, so the daemon does. The draft is
	// the only payload; the credential never leaves the host.
	textPolish: async (ctx, msg) => {
		if (typeof msg.text !== "string" || msg.text.trim() === "") throw new Error("Missing `text`");
		const text = await ctx.daemonVerbs.textPolish(msg.text);
		ctx.send({ id: msg.id, ok: true, text });
	},
	// Project-addressed, not attachment-scoped (ADR 12): relative paths
	// resolve against the Project cwd, so the Project home's pre-send
	// completion needs no attachment.
	listFiles: async (ctx, msg) => {
		if (typeof msg.prefix !== "string") throw new Error("Missing `prefix`");
		if (typeof msg.projectId !== "string" || msg.projectId === "") throw new Error("Missing `projectId`");
		const entries = await ctx.daemonVerbs.listFiles(msg.prefix, msg.projectId);
		ctx.send({ id: msg.id, ok: true, entries });
	},
	// Attachment-free (ADR 14): the path is absolute, so no Session is needed
	// to resolve it. An omitted state reads the live filesystem.
	readFile: async (ctx, msg) => {
		if (typeof msg.path !== "string" || msg.path === "") throw new Error("Missing `path`");
		if (msg.state !== undefined && (typeof msg.state !== "string" || msg.state === "")) {
			throw new Error("Invalid `state`");
		}
		const result = await ctx.daemonVerbs.readFile(msg.path, msg.state);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Attachment-free, like readFile.
	listDirectory: async (ctx, msg) => {
		if (typeof msg.path !== "string" || msg.path === "") throw new Error("Missing `path`");
		if (msg.state !== undefined && (typeof msg.state !== "string" || msg.state === "")) {
			throw new Error("Invalid `state`");
		}
		const listing = await ctx.daemonVerbs.listDirectory(msg.path, msg.state);
		ctx.send({ id: msg.id, ok: true, ...listing });
	},
	// Attachment-free: the absolute directory owns the commit.
	gitBase: async (ctx, msg) => {
		if (typeof msg.directory !== "string" || msg.directory === "") throw new Error("Missing `directory`");
		if (typeof msg.commit !== "string" || msg.commit === "") throw new Error("Missing `commit`");
		const result = await ctx.daemonVerbs.gitBase(msg.directory, msg.commit);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Attachment-free (ADR 14): the absolute directory scopes the diff.
	gitDiff: async (ctx, msg) => {
		if (typeof msg.directory !== "string" || msg.directory === "") throw new Error("Missing `directory`");
		if (typeof msg.old !== "string" || typeof msg.new !== "string") throw new Error("Missing diff states");
		const result = await ctx.daemonVerbs.gitDiff(msg.directory, msg.old, msg.new);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Dev-mode console relay.
	console: async (ctx, msg) => {
		if (!ctx.devMode) throw new Error("console verb requires --dev mode");
		ctx.reply(msg.id, true);
	},
} satisfies Partial<{ [V in RpcHandlerVerb]: VerbHandlerFor<V> }>;

/** Every handler verb, exactly once. Three checks meet here:
 *
 *  - `RpcHandlerVerb` is the protocol's verb list minus the transition line, so
 *    a verb with no handler does not compile and a key that is not a verb is an
 *    excess property;
 *  - each handler is typed by its own verb, so its payload and its reply are
 *    correlated with the key it sits under;
 *  - `Record<RpcVerbDrift, never>` makes the request and reply verb sets equal:
 *    with no drift the intersection is `{}`, and with drift it demands a
 *    property of type `never` that no handler can supply. */
const verbTable = {
	...sessionVerbs,
	...daemonVerbs,
} satisfies { [V in RpcHandlerVerb]: VerbHandlerFor<V> } & Record<RpcVerbDrift, never>;

/** The single erasure in the transport. Each handler's `ctx` and `msg` are
 * correlated with its verb, and one key lookup cannot carry that correlation:
 * TypeScript would need the message to narrow the table index, which is a
 * switch over every verb. The assertion is lawful because dispatch reaches a
 * handler only through `msg.verb` itself, so the wider `VerbContext` and
 * message it is handed are exactly the ones that key names. The socket decoder
 * will remove it by narrowing the request before dispatch. */
const dispatchTable = verbTable as Readonly<Record<string, VerbHandler>>;

/** The typed handler for one verb, or undefined for an unknown verb. The
 * three attachment transitions (openSession, newSession, detach) are handled
 * by the Connection itself — they are its serialized transition line. */
export function connectionVerbHandler(verb: string): VerbHandler | undefined {
	return dispatchTable[verb];
}
