// ============================================================================
// Session component contract — the public surface of browser Session
// selection.
//
// The component owns one browser view's Session selection: which target was
// requested, which view is displayed, and which attachment is committed. It is
// built as one instance with explicit dependencies (the connected wire's
// replica, transition, and command operations, the publication port, the cache
// read, and the alias lookup) and one lifetime; its reactor state is private
// and a second instance shares none of it.
//
// The wire dependency is a narrow interface, not the protocol client: the
// component may issue the transitions it owns, read and apply the connected
// replica, pull lazy content, and hand out the committed attachment's verbs.
// Listings, the queue, repository reads, dictation, and the socket itself are
// outside its authority, so they are not expressible here.
//
// Three things are deliberately not the same, and the vocabulary says so:
//
//   - the **requested target** — what an operation asked to show, carried by
//     `pending` and never mistaken for a view;
//   - the **displayed view** — `view`, the last decision published to the port;
//   - the **committed attachment** — one `attachment` pair (its `SessionRef`
//     and the establishing frame's generation), which exists only once an
//     address-bearing initial sync has landed. Until then a pending open's
//     content is provisional: a cache paint at best.
//
// Command promises mean *the request settled*, not *the view committed*: an
// open resolves with the RPC's outcome, and a commit is the step's decision
// (a superseded transition resolves `superseded` and commits nothing).
//
// The replica is this component's too. The transport hands it typed push
// events; the component buffers live operations, flushes them on its own
// schedule (a status operation is urgent), and publishes the replica's
// document and revision as one write. Nothing outside the component coalesces,
// barriers, or writes the document into the store: `SessionViewPort` is that
// write surface, and the app adapter implements it over the store.
//
// Cache persistence is a consequence of publication, not a second authority:
// the component plans it from the document it just published and the cache base
// it owns. A failed or late write changes performance, never correctness.
// ============================================================================

import type { Document, ImageContent, ModelRef, PatchOp } from "../../../../src/core/document/contract.ts";
import type {
	NewSessionReply,
	OpenSessionReply,
	PrefixCursor,
	PulledValue,
	PullReply,
	PullRequestItem,
	RpcReplyOutcomeFor,
	SessionInfo,
	SessionRef,
} from "../../../../src/core/protocol/contract.ts";
import type {
	CacheEntryRecord,
	EntryCacheStore,
	SessionStatusHint,
} from "../../../../src/core/replication/contract.ts";

// ---------------------------------------------------------------------------
// Publication schedule
// ---------------------------------------------------------------------------

/** The browser's frame and visibility APIs, injected: the controller coalesces
 * streaming writes to one per frame while visible and to a coarse timer while
 * hidden (backgrounded tabs suspend animation frames), and tests drive the
 * schedule deterministically. */
export interface FlushScheduler {
	/** True while the tab is hidden. */
	hidden(): boolean;
	/** Register a visibility listener; the return value removes it. */
	onVisibilityChange(listener: () => void): () => void;
	/** Schedule one flush; the return value cancels it. */
	scheduleFrame(flush: () => void): () => void;
}

// ---------------------------------------------------------------------------
// View vocabulary
// ---------------------------------------------------------------------------

/** Where the browser is, as the user sees it. */
export type SessionView =
	| { kind: "launcher" }
	| { kind: "project"; projectId: string }
	| { kind: "session"; projectId: string; stem: string };

/** The URL a view decision writes. The adapter maps it onto the route
 * module's own route type; the component does not depend on that module. */
export type SessionRoute =
	| { kind: "launcher" }
	| { kind: "alias"; alias: "latest"; projectId: string | null }
	| { kind: "project"; projectId: string }
	| { kind: "session"; projectId: string; stem: string };

/** One Session's public address: the target an operation names. */
export interface SessionTarget {
	readonly projectId: string;
	readonly stem: string;
}

/** The result a caller awaits: the request's outcome, not the commit
 * decision. The tags are exclusive so a caller cannot read an error from a
 * success or a supersession as a failure.
 *
 * - `settled` — the request completed; the view decision is the component's
 *   and may still be provisional. It does not mean the attachment committed.
 * - `failed` — the request was admitted and failed; `error` is displayable.
 * - `superseded` — a newer intent owned the view before this request sent
 *   anything: nothing ran and nothing failed. */
export type SessionResult =
	| { readonly kind: "settled" }
	| { readonly kind: "failed"; readonly error: string }
	| { readonly kind: "superseded" };

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

/** The transition in flight, if any. A request, never a displayed fact. */
export type PendingSessionTransition =
	| {
			readonly kind: "open";
			readonly target: SessionTarget;
			readonly mode: "navigate" | "boot";
			/** False while the displayed content for the target is a provisional
			 * cache paint; true once an address-bearing initial sync committed
			 * the target's document. */
			readonly committed: boolean;
	  }
	| {
			readonly kind: "create";
			readonly projectId: string;
			/** The creation's identity, carried onto its initial-sync frame and
			 * reply so both can be attributed to this intent. */
			readonly operationId: string;
	  };

/** The committed attachment the view holds: its durable reference and the
 * generation of the initial-sync frame that established it. The two exist
 * together or not at all, so no consumer can pair one session's id with
 * another attachment's generation. */
export interface CommittedAttachment {
	readonly ref: SessionRef;
	readonly generation: number;
}

/** What a consumer reads. `view` is what the last decision published; `pending`
 * is what this intent asked for; `attachment` is the committed observation and
 * is null before one. A displayed session view without an attachment is a
 * provisional paint, not a commit. */
export interface SessionSnapshot {
	readonly view: SessionView;
	readonly attachment: CommittedAttachment | null;
	readonly pending: PendingSessionTransition | null;
}

// ---------------------------------------------------------------------------
// Observation input
// ---------------------------------------------------------------------------

/** Typed observation events, delivered by the connection pipeline. The
 * controller decides whether an event becomes a view and owns document
 * publication; the pipeline decides nothing. */
export type SessionObservation =
	| {
			readonly kind: "initial_sync";
			readonly generation: number;
			readonly ref: SessionRef;
			/** Null for a replace; the cursor-aware delta's ops otherwise. */
			readonly ops: PatchOp[] | null;
			readonly operationId?: string;
	  }
	/** A live delta on the committed attachment: content only, never a selection
	 * decision. The client has already applied it to the replica (and dropped it
	 * when its generation names another attachment). */
	| {
			readonly kind: "live_patch";
			readonly generation: number;
			readonly ops: PatchOp[];
	  }
	| {
			readonly kind: "session_closed";
			readonly generation: number;
			readonly projectId: string;
			readonly stem: string;
	  }
	| { readonly kind: "projects_removed"; readonly projectIds: readonly string[] };

/** A cache-first restore's values (see `sessionBoot.ts`): last-known state,
 * never authoritative. The controller decides whether they become visible. */
export interface LocalSeed {
	readonly projectId: string;
	readonly stem: string;
	readonly sessionId: string;
	readonly doc: Document;
}

/** The cached prefix a prepare effect read for a transition's target. */
export interface CachedPrefix {
	readonly sessionId: string;
	readonly records: CacheEntryRecord[];
	readonly hint: SessionStatusHint | null;
}

// ---------------------------------------------------------------------------
// Publication port
// ---------------------------------------------------------------------------

/** What the last decision published: the actor's explicit read input. */
export interface PublishedAddress {
	readonly projectId: string | null;
	readonly stem: string | null;
}

/** The attachment a rollback restores: the durable id and the generation of
 * the frame that established it. It carries no address of its own — the
 * restored view names it — so a rollback cannot republish one session's id
 * under another session's address. */
export interface RestoredAttachment {
	readonly sessionId: string;
	readonly generation: number;
}

/** A stage's view and route agree on what they name: a Project home stages a
 * Project route (or none, at boot), a session stages its own address, and the
 * alias stance is carried only with an alias route. */
type StagePublication =
	| {
			readonly view: Extract<SessionView, { kind: "project" }>;
			readonly alias: null;
			readonly route: { readonly kind: "project"; readonly projectId: string } | null;
	  }
	| {
			readonly view: Extract<SessionView, { kind: "session" }>;
			readonly alias: null;
			readonly route: { readonly kind: "session"; readonly projectId: string; readonly stem: string } | null;
	  }
	| {
			readonly view: Extract<SessionView, { kind: "session" }>;
			readonly alias: { readonly projectId: string | null };
			readonly route: { readonly kind: "alias"; readonly alias: "latest"; readonly projectId: string | null } | null;
	  };

/** One complete publication decision. Each tag carries everything its store
 * write needs, so no caller can publish an address, id, document, and
 * authority as a sequence of dependent setter calls. The two destinations a
 * view and its URL both name (a clear, a rollback) are one value, not two
 * fields a caller can disagree about. */
export type SessionPublication =
	/** Stage a view optimistically (a transition in flight). `route` is null
	 * when the URL already names it (boot); a non-null `alias` keeps the alias
	 * URL on a later commit (ADR 13). `sessionId` is the durable id the stage
	 * installs — the committed one when the address is unchanged, null when the
	 * view has no identity yet — so the store writes a decision instead of
	 * inferring one from what it already held. */
	| ({ readonly kind: "stage"; readonly sessionId: string | null } & StagePublication)
	/** Publish local cache content before the wire claims it. A `ref` sets the
	 * address and durable id with the document in one write (a cache-first
	 * restore); a null `ref` paints only the document of the already-staged
	 * view (boot seeding). `docAuthority` becomes `seeded` either way. */
	| {
			readonly kind: "seed";
			readonly ref: SessionRef | null;
			readonly document: Document;
	  }
	/** Install an address-bearing initial sync. The ref, document, and revision
	 * are required together, so a commit cannot publish half an observation. */
	| {
			readonly kind: "commit";
			readonly ref: SessionRef;
			readonly document: Document;
			readonly revision: number;
	  }
	/** Restore a committed view after a failed navigate, with the document it
	 * republishes (the rollback's repaint). */
	| {
			readonly kind: "rollback";
			readonly view: SessionView;
			readonly attachment: RestoredAttachment | null;
			readonly document?: Document;
	  }
	/** Leave the Session for a Project home or the Launcher: the destination
	 * names both the view and the URL. */
	| {
			readonly kind: "clear";
			readonly destination: { readonly kind: "project"; readonly projectId: string } | { readonly kind: "launcher" };
	  }
	/** Publish the replica's current document and revision (a live flush). The
	 * address and authority are unchanged. */
	| {
			readonly kind: "replica";
			readonly document: Document;
			readonly revision: number;
	  };

/** The component's complete write surface for published state, plus the reads it
 * cannot author. The app implements it over the store, the route, and the
 * address index; the controller never touches those directly. Writes are
 * complete decisions, not dependent setters: `publish` is the only mutation
 * surface.
 *
 * Selection is deliberately not readable here: every publication that changes it
 * carries it in full (`stage.sessionId`, a seed's ref, a commit's ref, a
 * rollback's attachment, a clear's destination), so the component records what
 * it decided instead of asking the store what it rendered. What the component
 * still reads is what it does not author: the document (the replica applies
 * frames) and the daemon's unavailable Projects. */
export interface SessionViewPort {
	// Reads of state the controller does not own.
	/** True when the rendered document holds no entries. */
	renderedDocumentEmpty(): boolean;
	/** The rendered document (the store's copy of the mirror). */
	renderedDocument(): Document;
	/** True when a `worker_unavailable` push named this Project and no
	 * aggregate has served the id since. */
	projectUnavailable(projectId: string): boolean;

	// The one write surface.
	publish(publication: SessionPublication): void;
	/** Invalidate projections that read content a pull filled (the pull tick). */
	publishPullActivity(): void;
}

// ---------------------------------------------------------------------------
// Dependencies and the controller
// ---------------------------------------------------------------------------

/** The connected socket's replica of the attached Document: the document and
 * revision a publication carries, the attachment generation a pull reply must
 * still match, and the two applications this component performs for its own
 * decisions (installing a promoted candidate or a boot seed, and merging
 * pulled values) plus the demand check that keeps a filled field from being
 * requested again. Narrower than Replication's mirror on purpose: applying
 * transport frames and minting the attachment generation stay with their
 * owner, and the component's only demand read is `needsPull`. */
export interface SessionReplica {
	readonly document: Document;
	readonly revision: number;
	/** The attachment generation of the last address-bearing frame, or null
	 * before one (a seeded cache replica replicates no observation yet). */
	readonly generation: number | null;
	/** Install a whole document (a promoted candidate, a boot seed). */
	applyReplace(document: Document): void;
	/** The declared demand whose fields this replica still lacks (already
	 * filled paths are dropped here, not re-requested). */
	needsPull(items: PullRequestItem[]): PullRequestItem[];
	/** Merge the values one pull reply filled. */
	ingestPullResponse(values: readonly PulledValue[]): void;
}

/** The verbs bound to the committed attachment. A command is issued only
 * while the displayed Session is the one the connection is attached to; a
 * provisional cache paint, a transition in flight, or a disconnected socket
 * has no target to address, so `SessionController.sessionCommands` returns
 * null instead of sending into whatever the socket still holds. */
export interface SessionCommands {
	prompt(
		text: string,
		images?: ImageContent[],
		model?: ModelRef,
		thinkingLevel?: string,
	): Promise<RpcReplyOutcomeFor<"prompt">>;
	abort(): Promise<RpcReplyOutcomeFor<"abort">>;
	discardSteer(): Promise<RpcReplyOutcomeFor<"discardSteer">>;
	compact(customInstructions?: string): Promise<RpcReplyOutcomeFor<"compact">>;
	renameSession(name: string): Promise<RpcReplyOutcomeFor<"renameSession">>;
	setLabel(entryId: string, label: string): Promise<RpcReplyOutcomeFor<"setLabel">>;
	navigate(entryId: string | null): Promise<RpcReplyOutcomeFor<"navigate">>;
	recoverTurn(): Promise<RpcReplyOutcomeFor<"recoverTurn">>;
}

/** The connected wire this component may use: the socket's replica, the three
 * attachment transitions it owns, one lazy read, and the verbs of the committed
 * attachment. The protocol client satisfies it structurally and is the
 * production value, while the component names only this surface — a listing, a
 * queue query, a repository read, dictation, or the socket itself is not
 * expressible here.
 *
 * One value per Connection: the socket holder returns the same object until a
 * reconnect replaces it, which is how a buffered publication or an in-flight
 * pull is recognised as belonging to the socket that ended. */
export interface SessionWire extends SessionCommands {
	/** The replica this socket's frames were applied to. */
	readonly mirror: SessionReplica;
	/** Attach to an address, optionally resuming from a cache cursor. */
	openSession(projectId: string, stem: string, cursor?: PrefixCursor): Promise<OpenSessionReply>;
	/** Create a Session by admitting its first prompt. `operationId` is the
	 * creation's identity, which the host stamps onto the transition's
	 * initial-sync frame and reply so both can be attributed to it. */
	newSession(
		projectId: string,
		text: string,
		options: { operationId: string; images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
	): Promise<NewSessionReply>;
	/** Release the server-side attachment. */
	detach(): Promise<RpcReplyOutcomeFor<"detach">>;
	/** Read one batch of lazy fields from the attached observation. */
	pull(requests: PullRequestItem[]): Promise<PullReply>;
}

/** The selection a publication installs, and the record of it the component
 * keeps: the address, the durable id the store holds for it, and whether the
 * document it published is empty. The component is the only writer, so the
 * record is authoritative for the lifetime of one instance; `initialSelection`
 * hands it over at construction. */
export interface SessionSelection extends PublishedAddress {
	readonly sessionId: string | null;
	readonly documentEmpty: boolean;
}

/** Everything the controller may reach outside itself. Values are injected, so
 * a test runs the component without the store, the socket, or IndexedDB. */
export interface SessionDeps {
	/** The connected socket's wire surface, or null while disconnected. */
	wire(): SessionWire | null;
	port: SessionViewPort;
	/** The store's selection when this instance is built. A controller created
	 * against a page that already shows a Session takes over that record; every
	 * later change is its own publication. Read once, never polled. */
	initialSelection(): SessionSelection;
	/** The address index's remembered durable id for an address. */
	lookupSessionId(projectId: string, stem: string): string | undefined;
	/** The disposable entry cache: a cached prefix read, write-through, and
	 * repair. Injected so the component runs without IndexedDB in tests. */
	entryCache(): Promise<EntryCacheStore>;
	/** The coalescing/visibility schedule for live publication. */
	scheduler: FlushScheduler;
	/** Resolve the `@latest` alias inside its scope over the current connection.
	 * The component issues no listing verb itself; null means no connection or
	 * nothing in scope. */
	resolveLatest(projectId: string | null): Promise<SessionInfo | null>;
}

/** The creation options a send carries (the stateless client API). */
export interface CreateOptions {
	readonly images?: ImageContent[];
	readonly model?: ModelRef;
	readonly thinkingLevel?: string;
}

/** One browser Session-selection owner. Every operation resolves when its
 * request settles; the view decision is the controller's. */
export interface SessionController {
	/** The current selection state. */
	snapshot(): SessionSnapshot;
	/** "open" until close begins. */
	readonly phase: "open" | "closing" | "closed";

	/** The verbs of the committed attachment, or null while the displayed
	 * target is provisional (a pending transition, a cache paint, or no
	 * committed initial sync yet). Callers never address a Session the view
	 * does not hold. */
	sessionCommands(): SessionCommands | null;

	/** Open a Session by address (user navigation). */
	open(target: SessionTarget, options?: { sessionId?: string }): Promise<SessionResult>;
	/** Open the route's Session (boot and every reconnect). */
	boot(target: SessionTarget): Promise<SessionResult>;
	/** Resolve the `@latest` alias (user action). */
	latest(aliasProjectId?: string | null): Promise<SessionResult>;
	/** Resolve the `@latest` alias at boot. */
	bootLatest(aliasProjectId?: string | null): Promise<SessionResult>;
	/** Show a Project home. */
	showProject(projectId: string, mode?: "navigate" | "boot"): Promise<SessionResult>;
	/** Leave to the Launcher. */
	showLauncher(mode?: "navigate" | "boot"): Promise<SessionResult>;
	/** Create a Session by sending its first prompt (the newSession verb). */
	create(projectId: string, text: string, options?: CreateOptions): Promise<SessionResult>;

	/** Reveal a cache-first local restore, if the wire has not claimed it. */
	localSeed(seed: LocalSeed): Promise<void>;
	/** Deliver one observation event. Applies synchronously when the mailbox is
	 * idle (the transport's call path is never inside a step). */
	observe(event: SessionObservation): void;
	/** Drop the live operations buffered from the socket `wire` names (or every
	 * buffer when omitted). A socket that ended must not publish through its
	 * successor's connection, and must not clear the successor's own buffer. */
	interruptPublication(wire?: SessionWire): void;
	/** Declare lazy content the rendered view needs. The component batches,
	 * deduplicates against the replica and in-flight reads, and is the only
	 * fetcher; callers never issue a pull themselves. */
	demandPulls(items: readonly PullRequestItem[]): void;

	/** The cache base as it stands (diagnostics and tests). Persistence
	 * consequences are the component's; no caller reads or advances the base
	 * to plan a write. */
	currentCacheBase(): { sessionId: string; doc: Document } | null;

	/** Stop admission and drain every admitted message and effect. Idempotent;
	 * a closed controller's operations reject. */
	close(): Promise<void>;
}
