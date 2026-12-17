// ============================================================================
// connection-verbs — the typed verb handlers for one Connection's protocol
// (architecture.md §7).
//
// A verb handler is a seam function: it captures its target before any await
// (the attachment's commands, at handler entry) and replies through the
// context. It receives no socket, no transition state, and no runtime — the
// Session path is the target-bound commands, and the daemon path is the
// DaemonVerbs seam. The three attachment-changing transitions (openSession,
// newSession, detach) are not handlers: they are the Connection's serialized
// transition line and stay in connection.ts.
//
// A handler is typed by its own verb (`VerbHandlerFor`), so `msg` is the
// payload the protocol declares for it: the socket decoder (`decode.ts`) has
// already refused anything that is not that payload, so a body here reads its
// fields and runs. The tables are typed by `RpcHandlerVerb`, which makes the
// verb list unskippable: a verb without a handler fails to compile, and a
// handler whose key is not a protocol verb is an excess property.
//
// `pull` is Connection-local (glossary B.6): it reads the attached
// observation and registers live demand on it. Lazy filtering belongs to the
// observation, so a Connection never holds a subscription set of its own.
// ============================================================================

import type { GetDaemonInfoReply, RpcHandlerVerb, RpcVerbDrift } from "../../core/index.ts";

import type { HandlerMessage, VerbContext, VerbHandlerFor } from "./contract.ts";

// ============================================================================
// Handlers
// ============================================================================

// ── Attached session verbs ─────────────────────────────────────────────────

const sessionVerbs = {
	prompt: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		await commands.prompt(msg.text, msg.images, msg.model, msg.thinkingLevel);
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
		await commands.renameSession(msg.name);
		ctx.reply(msg.id, true);
		ctx.sessions.sessionsChanged(target.projectId);
	},
	setLabel: async (ctx, msg) => {
		const commands = ctx.requireCommands();
		await commands.setLabel(msg.entryId, msg.label);
		ctx.reply(msg.id, true);
	},
	navigate: async (ctx, msg) => {
		const commands = ctx.requireCommands();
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
		// Requires an attachment: the recorded commit belongs to the attached
		// session's repository, so its reported cwd is the query base. The target
		// is captured before the await for the same reason every verb is.
		const target = ctx.requireTarget();
		const result = await ctx.repository.gitShow(msg.commit, target.cwd);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Connection-local (glossary B.6): reads the attached observation's lazy
	// values. A live value becomes that observation's demand (it filters the
	// patches it delivers), so the Connection holds no subscription state.
	pull: async (ctx, msg) => {
		const pulled = await ctx.requireCommands().pull(msg.requests);
		// The reply is PullReply: the demand flag a live value carries is the
		// Worker's own, not part of what the client reads.
		ctx.send({
			id: msg.id,
			ok: true,
			values: pulled.map(({ entryId, fieldPath, value }) => ({ entryId, fieldPath, value: value ?? null })),
			generation: ctx.attachmentGeneration,
		});
	},
} satisfies Partial<{ [V in RpcHandlerVerb]: VerbHandlerFor<V> }>;

// ── Daemon-routed verbs (queries, terminal session operations, dev) ────────

const daemonVerbs = {
	trashSession: async (ctx, msg) => {
		await ctx.sessions.trashSession(msg.projectId, msg.stem);
		ctx.reply(msg.id, true);
	},
	listSessions: async (ctx, msg) => {
		const result = await ctx.queries.listSessions(
			msg.projectId,
			msg.max ?? undefined,
			msg.cursor ?? null,
			msg.parentStem ?? null,
		);
		ctx.send({
			id: msg.id,
			ok: true,
			sessions: result.sessions,
			hasMore: result.hasMore,
			...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
		});
	},
	listQueue: async (ctx, msg) => {
		ctx.send({ id: msg.id, ok: true, sessions: await ctx.queries.listQueue() });
	},
	setSessionLocation: async (ctx, msg) => {
		await ctx.sessions.setSessionLocation(msg.projectId, msg.stem, msg.location);
		ctx.reply(msg.id, true);
	},
	getDaemonInfo: async (ctx, msg) => {
		const info = await ctx.settings.getDaemonInfo();
		const reply: GetDaemonInfoReply = { id: msg.id, ok: true, ...info };
		ctx.send(reply);
	},
	setPinnedModels: async (ctx, msg) => {
		// Shape only at the boundary: an entry the catalogue cannot resolve is the
		// host's to filter, so a replace is a proposal and the pushed list is the
		// verdict.
		await ctx.settings.setPinnedModels(msg.models);
		ctx.send({ id: msg.id, ok: true });
	},
	// Daemon-global and attachment-free, like getDaemonInfo: the ASR stream
	// belongs to the browser, so this socket carries only the credential. A
	// failure here is a plain RPC error the client shows.
	asrCredentials: async (ctx, msg) => {
		const auth = await ctx.services.asrCredentials();
		ctx.send({ id: msg.id, ok: true, auth });
	},
	// Daemon-global like asrCredentials, and for the same reason: the browser
	// cannot speak the upstream protocol, so the daemon does. The draft is
	// the only payload; the credential never leaves the host.
	textPolish: async (ctx, msg) => {
		const text = await ctx.services.textPolish(msg.text);
		ctx.send({ id: msg.id, ok: true, text });
	},
	// Project-addressed, not attachment-scoped (ADR 12): relative paths
	// resolve against the Project cwd, so the Project home's pre-send
	// completion needs no attachment.
	listFiles: async (ctx, msg) => {
		const entries = await ctx.queries.listFiles(msg.prefix, msg.projectId);
		ctx.send({ id: msg.id, ok: true, entries });
	},
	// Attachment-free (ADR 14): the path is absolute, so no Session is needed
	// to resolve it. An omitted state reads the live filesystem.
	readFile: async (ctx, msg) => {
		const result = await ctx.repository.readFile(msg.path, msg.state, msg.encoding);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Attachment-free, like readFile.
	listDirectory: async (ctx, msg) => {
		const listing = await ctx.repository.listDirectory(msg.path, msg.state);
		ctx.send({ id: msg.id, ok: true, ...listing });
	},
	// Attachment-free: the absolute directory owns the commit.
	gitBase: async (ctx, msg) => {
		const result = await ctx.repository.gitBase(msg.directory, msg.commit);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Attachment-free (ADR 14): the absolute directory scopes the diff.
	gitDiff: async (ctx, msg) => {
		const result = await ctx.repository.gitDiff(msg.directory, msg.old, msg.new);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Attachment-free: the absolute directory scopes the log page.
	gitHistory: async (ctx, msg) => {
		const result = await ctx.repository.gitHistory(msg.directory, {
			scope: msg.scope,
			ref: msg.ref,
			max: msg.max,
			skip: msg.skip,
			withMessage: msg.withMessage,
		});
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Attachment-free: the absolute directory scopes the ref read.
	gitRefs: async (ctx, msg) => {
		const result = await ctx.repository.gitRefs(msg.directory);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Attachment-free, and a read: the brief the reset dialog states before
	// anything moves. The directory is the worktree the write will rewrite.
	gitResetPreview: async (ctx, msg) => {
		const result = await ctx.repository.gitResetPreview(msg.directory, msg.target);
		ctx.send({ id: msg.id, ok: true, ...result });
	},
	// Attachment-free, and the one write on this surface: every file the target
	// differs in is rewritten, so the preview's HEAD is the caller's guard.
	gitReset: async (ctx, msg) => {
		const result = await ctx.repository.gitReset(msg.directory, msg.target, {
			clean: msg.clean,
			expectedHead: msg.expectedHead,
		});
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

/** The single erasure, removed: dispatch is written out per verb. Indexing the
 * table by a union of verbs yields a union of handler types, which cannot be
 * called with one message; a switch narrows `msg` to its own verb first, so
 * each arm passes the exact payload its handler declares. The cost is one line
 * per verb; the gain is that a new verb cannot be dispatched to the wrong
 * handler, and no assertion stands between the wire and a handler. */
export async function dispatchVerb(ctx: VerbContext, msg: HandlerMessage): Promise<void> {
	switch (msg.verb) {
		case "prompt":
			return verbTable.prompt(ctx, msg);
		case "abort":
			return verbTable.abort(ctx, msg);
		case "discardSteer":
			return verbTable.discardSteer(ctx, msg);
		case "compact":
			return verbTable.compact(ctx, msg);
		case "renameSession":
			return verbTable.renameSession(ctx, msg);
		case "setLabel":
			return verbTable.setLabel(ctx, msg);
		case "navigate":
			return verbTable.navigate(ctx, msg);
		case "recoverTurn":
			return verbTable.recoverTurn(ctx, msg);
		case "gitShow":
			return verbTable.gitShow(ctx, msg);
		case "pull":
			return verbTable.pull(ctx, msg);
		case "trashSession":
			return verbTable.trashSession(ctx, msg);
		case "listSessions":
			return verbTable.listSessions(ctx, msg);
		case "listQueue":
			return verbTable.listQueue(ctx, msg);
		case "setSessionLocation":
			return verbTable.setSessionLocation(ctx, msg);
		case "getDaemonInfo":
			return verbTable.getDaemonInfo(ctx, msg);
		case "setPinnedModels":
			return verbTable.setPinnedModels(ctx, msg);
		case "asrCredentials":
			return verbTable.asrCredentials(ctx, msg);
		case "textPolish":
			return verbTable.textPolish(ctx, msg);
		case "listFiles":
			return verbTable.listFiles(ctx, msg);
		case "readFile":
			return verbTable.readFile(ctx, msg);
		case "listDirectory":
			return verbTable.listDirectory(ctx, msg);
		case "gitBase":
			return verbTable.gitBase(ctx, msg);
		case "gitDiff":
			return verbTable.gitDiff(ctx, msg);
		case "gitHistory":
			return verbTable.gitHistory(ctx, msg);
		case "gitRefs":
			return verbTable.gitRefs(ctx, msg);
		case "gitResetPreview":
			return verbTable.gitResetPreview(ctx, msg);
		case "gitReset":
			return verbTable.gitReset(ctx, msg);
		case "console":
			return verbTable.console(ctx, msg);
		default: {
			// `HandlerMessage` excludes the transition line and every handler verb
			// is covered, so this arm is unreachable by type. It stays so a verb
			// added to the protocol without a case is a compile error rather than
			// a silent no-reply.
			const unhandled: never = msg;
			throw new Error(`unhandled verb: ${JSON.stringify(unhandled)}`);
		}
	}
}
