// The bridge component policy, as data bound to one package root.
//
// Everything here is a decision: which components exist, the doors each one
// publishes, the modules its public entry may wrap, the test doors it sanctions,
// the outside world it may name, the layer order, the directories that must hold
// only components, and the barrels that would bypass the layer rule.
//
// `check-bridge-boundaries.mjs` reads this structure and scans for violations;
// `check-bridge-doors.mjs` turns the component entries into the door lint. The
// policy lives here so neither checker is the other's API, and so a fixture tree
// and the repository run the same decisions. Adding a component, a door, or an
// allowed dependency is an edit to this file alone.

import { join } from "node:path";

/** The component table for one package root. Fixtures build their own root and
 * get the same shape, so the rules under test are the rules that run. */
export function createComponents(packageRoot) {
	const sourceRoot = join(packageRoot, "src");
	const testRoot = join(packageRoot, "test");
	const webRoot = join(packageRoot, "web", "src");

	return [
		{
			name: "Document",
			directory: join(sourceRoot, "core", "document"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the model, its pure transformations, the path grammar, the
			// seal check, and the typed write constructors. Internal helpers beside
			// them (the projection of pi entries, the invariant machinery) are not a
			// caller's surface.
			exportedModules: new Set(["contract", "document", "document-path", "entry", "writes"]),
			testDoors: new Set(),
			// The canonical Document, its Entry and Patch model, the path grammar,
			// and their pure transformations. It names no outside world at all: no
			// wire envelope, cache adapter, transport, or pi runtime type.
			allowedDependencies: [],
			allowNodeBuiltins: false,
		},
		{
			name: "Replication",
			directory: join(sourceRoot, "core", "replication"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the replica, initial-sync planning, lazy demand, and
			// cache projection with its store seam. The decode and record builders
			// stay internal to that policy.
			exportedModules: new Set(["cache", "cache-store", "contract", "mirror", "pull", "sync"]),
			testDoors: new Set(),
			// The client replica, initial-sync planning and cursor validation, lazy
			// demand, and cache projection policy with its injected store seam. It
			// composes the Document and projection models and the wire envelopes;
			// it names no socket, UI module, storage implementation, or concrete
			// client. The wire envelopes come through the Protocol contract only: a
			// type-only import, so the client that composes this component cannot be
			// reached back through it.
			allowedDependencies: [
				"../document/contract.ts",
				"../document/index.ts",
				"../projection/index.ts",
				"../protocol/contract.ts",
			],
			allowNodeBuiltins: false,
		},
		{
			name: "Protocol",
			directory: join(sourceRoot, "core", "protocol"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the envelopes, limits, reply decoders, transport
			// compaction, the browser client, and the wire's runtime schemas.
			// `pushes.ts` is the client's private kind table: re-exporting it would
			// make an internal narrowing helper a caller's surface. `wire-schema.ts`
			// is the one module surface for the runtime shapes: the files beside it
			// are its parts, and `wire-conformance.ts` is a type-level check rather
			// than a caller's entry. `failure.ts` is the refusal vocabulary both
			// crossings carry, so a consumer names a kind without reaching the
			// envelope that carries it.
			exportedModules: new Set([
				"cache-record",
				"client",
				"compact-codec",
				"contract",
				"failure",
				"limits",
				"replies",
				"wire-schema",
			]),
			testDoors: new Set(),
			// The wire contract: request, reply, and push envelopes, the reply
			// decoders, transport compaction, and the browser's typed RPC client. It
			// composes the Document model and the Replication component its client
			// carries, plus the build stamp identity the daemon aggregate reports and
			// the shared Session command vocabulary (ADR 26) its client implements; it
			// names no socket implementation, store, host, or UI module.
			allowedDependencies: [
				"../build-identity.ts",
				"../command-spec.ts",
				"../document/contract.ts",
				"../replication/contract.ts",
				"../replication/index.ts",
				"@earendil-works/pi-schema",
				"typebox",
			],
			allowNodeBuiltins: false,
		},
		{
			name: "Entry projection",
			directory: join(sourceRoot, "core", "projection"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the transitions and the lifecycle types a caller
			// observes. The persisted conversion and live-event reconciliation are
			// internals, so re-exporting one from `index.ts` fails the gate.
			exportedModules: new Set(["contract", "projection"]),
			testDoors: new Set(),
			// The persisted conversion boundary and the Document model it composes:
			// no host, store, socket, cache, or feature module.
			allowedDependencies: ["../document/contract.ts", "../document/index.ts", "@earendil-works/pi-coding-agent"],
			allowNodeBuiltins: false,
		},
		{
			name: "Session runtime",
			directory: join(sourceRoot, "host", "session-runtime"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the runtime handle, its factory, and the idle-collection
			// constants. `manager.ts` is the private execution core, so re-exporting
			// it from the barrel fails instead of widening the component's surface.
			exportedModules: new Set(["actor", "contract", "create"]),
			testDoors: new Set([join(testRoot, "suite", "runtime-stub.ts")]),
			// Execution and the wire-safe model, plus the host seams it composes
			// today: the observation scope, listing previews, and the git-stamp
			// writer through its component contract. The collaboration tools enter
			// as the type-only tool provider: the runtime cannot reach the
			// agent-control entry, its records, or its delivery.
			allowedDependencies: [
				"../../core/index.ts",
				"../../core/recovery.ts",
				"@earendil-works/pi-ai",
				"@earendil-works/pi-coding-agent",
				"../agent-control/contract.ts",
				"../lifecycle-scope.ts",
				"../preview.ts",
				"../git-stamps/contract.ts",
				"../git-stamps/index.ts",
				"../process-title.ts",
			],
			allowNodeBuiltins: true,
		},
		{
			name: "Git stamps",
			directory: join(sourceRoot, "host", "git-stamps"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the extension factories, the types, and the bounded git
			// process seam. The serialized observation queue is private.
			exportedModules: new Set(["contract", "extension", "runner"]),
			testDoors: new Set(),
			// The repository-identity observation seam: the bundled extension
			// factory, the serialized observation queue, the bounded git runner,
			// stamp creation, and the terminal drain. It composes the core payload
			// model and the shared lifecycle scope; it owns no Manager, listing,
			// Connection, or wire type. The process seam is the only Node half.
			allowedDependencies: ["../../core/git-stamp.ts", "../lifecycle-scope.ts", "@earendil-works/pi-coding-agent"],
			allowNodeBuiltins: true,
		},
		{
			name: "Agent control",
			directory: join(sourceRoot, "host", "agent-control"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the control plane, the path grammar, the mail envelope,
			// and the role briefs. `tools.ts` is the pi tool surface those policies
			// present, not a separate public module.
			exportedModules: new Set(["addressing", "contract", "control", "mail", "policy"]),
			// The role briefs are text with one consumer — the spawn path — and a
			// unit test of their wording; the test is the door.
			testDoors: new Set([join(testRoot, "suite", "agent-policy.test.ts")]),
			// The collaboration tool surface, the live tree with its capacity, wait,
			// and residency policy, the task-path grammar, the inter-agent envelope,
			// and the role briefs. Creation, delivery, probing, and the path/stem
			// mapping enter as `AgentControlDeps` from the Worker; no runtime, listing,
			// Connection, or wire type may be reached from here.
			allowedDependencies: ["../../core/index.ts", "@earendil-works/pi-coding-agent", "typebox"],
			allowNodeBuiltins: true,
		},
		{
			name: "Session listings",
			directory: join(sourceRoot, "host", "listings"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the component factory and its types. The catalog and the
			// durable placement store are implementation details.
			exportedModules: new Set(["component", "contract"]),
			testDoors: new Set([join(testRoot, "suite", "session-locations.test.ts")]),
			allowedDependencies: [
				"../../core/index.ts",
				"../preview.ts",
				"../session-runtime/index.ts",
				"../storage/contract.ts",
				"../storage/index.ts",
				"../worker/contract.ts",
			],
			allowNodeBuiltins: true,
		},
		{
			name: "Repository reads",
			directory: join(sourceRoot, "host", "repository"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the read verbs, the one write (`reset`), and their
			// limits. The state parser, the path translation, and the spawn runner
			// are private.
			exportedModules: new Set(["caps", "completion", "contract", "diff", "git", "history", "reset", "snapshot"]),
			testDoors: new Set(),
			// The read surface behind the attachment-free verbs: the pure wire
			// model, Node's filesystem and process APIs, and nothing that owns a
			// Session, a listing, a Connection, or Project configuration.
			allowedDependencies: ["../../core/index.ts"],
			allowNodeBuiltins: true,
		},
		{
			name: "Session storage",
			directory: join(sourceRoot, "host", "storage"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the address grammar, Project validation, the trash move,
			// and the exclusion lock. The realpath containment helper stays beside
			// them, private.
			exportedModules: new Set(["addressing", "contract", "project", "storage-lock", "trash"]),
			testDoors: new Set(),
			// Project configuration and the Session filesystem: the `--allow` and
			// stem grammars, containment after symlink resolution, exclusive address
			// reservation, the trash subtree, and the per-directory exclusion lock.
			// It composes pi's session-directory derivation and the generic path
			// containment helper; it owns no runtime, listing, Connection, or wire
			// type. A caller addresses a validated Project, never a bare directory.
			allowedDependencies: ["../path-containment.ts", "@earendil-works/pi-coding-agent"],
			allowNodeBuiltins: true,
		},
		{
			name: "Transport",
			directory: join(sourceRoot, "host", "transport"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry carries `Connection` and the two type-only seams. The decoder,
			// the verb table, and the transition machinery are not a caller's surface,
			// so re-exporting one from `index.ts` fails the gate.
			exportedModules: new Set(["connection", "contract"]),
			// The socket decoder has no public entry of its own: a caller reaches
			// it through a Connection, and its unit test is the door.
			testDoors: new Set([join(testRoot, "suite", "decode.test.ts")]),
			// The browser-facing wire layer: the pure model, the two host seams a
			// Connection is built on, and the Worker contract it dispatches against.
			// It owns no runtime, no daemon state, and no filesystem.
			allowedDependencies: [
				"../../core/index.ts",
				"../lifecycle-scope.ts",
				"../logger.ts",
				"../session-commands.ts",
				"../worker/contract.ts",
				"ws",
			],
			allowNodeBuiltins: true,
		},
		{
			name: "Worker",
			directory: join(sourceRoot, "host", "worker"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the deployment seam (local, host, client, process) and
			// the protocol/socket helpers a Daemon or a CLI needs to reach a Worker.
			// The capability modules the entry composes — the environment, commands,
			// lifecycle, creation, coordination, and the private registry/observation
			// table — are not a caller's surface, so re-exporting one fails the gate.
			exportedModules: new Set([
				"contract",
				"daemon-socket",
				"discovery",
				"worker-client",
				"worker-host",
				"worker-local",
				"worker-process",
				"worker-protocol",
				"worker-server",
			]),
			// The Activation registry and the observation table are Worker
			// internals with no public entry; their unit tests are the door.
			testDoors: new Set([
				join(testRoot, "suite", "activation-addressing.test.ts"),
				join(testRoot, "suite", "activation-terminal.test.ts"),
				join(testRoot, "suite", "agent-control-integration.test.ts"),
				join(testRoot, "suite", "agent-mail-journal.test.ts"),
				join(testRoot, "suite", "observation-table.test.ts"),
				join(testRoot, "suite", "ownership-gates.test.ts"),
				join(testRoot, "suite", "wire-schema.test.ts"),
				join(testRoot, "suite", "worker-wire.test.ts"),
			]),
			// Everything that executes for a Session, plus the host seams it
			// composes: the Session storage component, the repository read surface,
			// settings, the listing component, and the Session runtime component.
			allowedDependencies: [
				"../../core/build-identity.ts",
				"../../core/index.ts",
				"../../version.ts",
				"../agent-control/index.ts",
				"../lifecycle-scope.ts",
				"../listings/index.ts",
				"../model-visibility.ts",
				"../process-title.ts",
				"../repository/index.ts",
				"../session-commands.ts",
				"../session-runtime/index.ts",
				"../settings.ts",
				"../storage/contract.ts",
				"../storage/index.ts",
				"@earendil-works/pi-ai",
				"@earendil-works/pi-coding-agent",
				"typebox",
				"ws",
			],
			allowNodeBuiltins: true,
		},
		{
			name: "Queue publication",
			directory: join(sourceRoot, "host", "queue-publication"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the source/change types and the publication owner. The
			// merge, the diff, and the timer are one implementation behind it.
			exportedModules: new Set(["contract", "publication"]),
			testDoors: new Set(),
			// The browser queue frame: the slices registrations report, the published
			// baseline, its revision, and one publication timer. It composes the wire
			// values and the shared row order; it names no Worker, Connection, or
			// Project configuration, and it reaches no socket.
			allowedDependencies: ["../../core/index.ts"],
			allowNodeBuiltins: false,
		},
		{
			name: "Daemon info",
			directory: join(sourceRoot, "host", "daemon-info"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the registration source and the publication owner. The
			// merge, the revision, and the coalescing loop are one implementation.
			exportedModules: new Set(["contract", "publication"]),
			testDoors: new Set(),
			// The daemon aggregate frame: the merge over every registration, the
			// revision that orders a baseline against a push, and the coalescing
			// loop. It composes the wire values only; a registration enters as a
			// structural `info()` read, so no Worker type is named.
			allowedDependencies: ["../../core/index.ts"],
			allowNodeBuiltins: false,
		},
		{
			name: "Worker routing",
			directory: join(sourceRoot, "host", "worker-routing"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the accepted registration set and its Project table.
			exportedModules: new Set(["contract", "registry"]),
			testDoors: new Set(),
			// Which registration serves a Project, which owns an absolutely addressed
			// path, and the queue query over the set. It holds Worker hosts as values,
			// so it names the Worker entry and the wire values a route's answer
			// carries; it owns no socket, runtime, or Connection.
			allowedDependencies: ["../../core/index.ts", "../worker/index.ts"],
			allowNodeBuiltins: false,
		},
		{
			name: "ViewModel",
			directory: join(sourceRoot, "viewmodel"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry re-exports each projection mechanism by name. Declaring the
			// list keeps a new implementation file private until someone decides it
			// is part of the projection's surface; a rename fails instead of leaving
			// a stale allowance.
			exportedModules: new Set([
				"accounting",
				"apply-patch",
				"contract",
				"identity",
				"models",
				"navigation",
				"paths",
				"projection",
				"provider-error",
				"pulls",
				"shell-command",
				"summary",
				"tree",
				"viewModelProjection",
			]),
			testDoors: new Set(),
			// The pure Document projection: browser-safe core types and helpers,
			// nothing from the host, store, transport, persistence, or Node.
			allowedDependencies: [
				"../core/agent-contract.ts",
				"../core/document/contract.ts",
				"../core/document/index.ts",
				"../core/git-stamp.ts",
				"../core/protocol/contract.ts",
				"../core/recovery.ts",
			],
			allowNodeBuiltins: false,
		},
		{
			name: "Browser Session",
			directory: join(webRoot, "infra", "session"),
			publicEntries: new Set(["index.ts", "contract.ts"]),
			// The entry wraps the controller factory, the candidate promotion used by
			// the cache path, the address projection the store adapter shares, and the
			// contract. The reactor, the decisions, the effects, the publication, the
			// pull demand, and the cache writer stay private: they are mechanisms the
			// controller composes, not surfaces a caller may call.
			exportedModules: new Set(["candidate", "contract", "controller", "state"]),
			testDoors: new Set(),
			// Pure selection and replication: the Document model, the replication
			// values it seeds and plans pulls with, the reactor primitive, and the
			// Protocol component's type-only contract for the envelopes it names.
			// The protocol client entry is unreachable on purpose — the connected
			// wire enters as the narrow injected `SessionWire` value — and no
			// store, socket, cache adapter, or feature module may enter either.
			allowedDependencies: [
				"../../../../src/core/command-spec.ts",
				"../../../../src/core/document/contract.ts",
				"../../../../src/core/document/index.ts",
				"../../../../src/core/protocol/contract.ts",
				"../../../../src/core/replication/contract.ts",
				"../../../../src/core/replication/index.ts",
				"../../../../src/core/reactor.ts",
				"vitest",
			],
			allowNodeBuiltins: false,
		},
		{
			name: "Browser state",
			directory: join(webRoot, "infra", "state"),
			publicEntries: new Set(["index.ts", "react.ts"]),
			// The two doors wrap the store, the slice capabilities and selectors the UI
			// reads, and the React bindings. `protocol.ts`, `ui.ts`, and `composer.ts`
			// are wrapping modules; their slice internals are not part of the door.
			exportedModules: new Set([
				"composer",
				"connectionStatus",
				"protocol",
				"secureContext",
				"store",
				"ui",
				"useViewModel",
			]),
			// `index.ts` must stay importable from Node tests that compile without a
			// JSX setting; only `react.ts` may wrap a `.tsx` module.
			domFreeEntries: new Set(["index.ts"]),
			// The root tsconfig compiles `test/suite` without a JSX setting, so a
			// Node-side integration test cannot import a door that re-exports the
			// React binding. These files exercise the vanilla store and its
			// selectors directly, which is the mechanism they test.
			testDoors: new Set([
				join(testRoot, "suite", "composer-draft.test.ts"),
				join(testRoot, "suite", "lifecycle-trace.test.ts"),
				join(testRoot, "suite", "load-bounds.test.ts"),
				join(testRoot, "suite", "send-anchor.test.ts"),
				join(testRoot, "suite", "store-unit.test.ts"),
				join(testRoot, "suite", "trace-harness.ts"),
			]),
			// The store and its three slices, the selectors the UI reads it through,
			// and the capability modules that present it. It reads browser-safe path
			// helpers (`infra/lib`) and the pure model; it reaches no socket.
			allowedDependencies: [
				"../lib/",
				"../../../../src/core/build-identity.ts",
				"../../../../src/core/document/contract.ts",
				"../../../../src/core/protocol/contract.ts",
				"../../../../src/core/protocol/index.ts",
				"../../../../src/model/index.ts",
				"react",
				"vitest",
				"zustand",
			],
			allowNodeBuiltins: false,
		},
		{
			name: "Browser transport",
			directory: join(webRoot, "infra", "net"),
			publicEntries: new Set(["index.ts"]),
			// The door wraps the app hooks and the RPC verbs features call. The
			// connection pipeline, the session application, the boot policy, the view
			// port, and the push/demand machinery are the component's implementation:
			// they are composed by the hooks, not called by a feature.
			exportedModules: new Set([
				"pullQueue",
				"useConnection",
				"useRpc",
				"useServiceWorkerSessionOpen",
			]),
			// Same JSX constraint as Browser state: these integration tests drive
			// the pipeline under Node and name the modules they exercise.
			testDoors: new Set([
				join(testRoot, "suite", "lifecycle-trace.test.ts"),
				join(testRoot, "suite", "load-bounds.test.ts"),
				join(testRoot, "suite", "trace-harness.ts"),
			]),
			// The socket pipeline, the boot policy, and the publications they drive:
			// the store, the cache, and the Session selection it commits into. No UI
			// module and no feature may be reached from here.
			allowedDependencies: [
				"../lib/",
				"../persist/",
				"../session/",
				"../state/",
				"../../../../src/model/index.ts",
				"react",
				"vitest",
			],
			allowNodeBuiltins: false,
		},
		{
			name: "Browser persistence",
			directory: join(webRoot, "infra", "persist"),
			publicEntries: new Set(["index.ts"]),
			// The adapter pair: the address index and the entry cache. Both are wrapped
			// by the door; neither may grow a second exported mechanism unnoticed.
			exportedModules: new Set(["addressIndex", "entryCache"]),
			testDoors: new Set(),
			// Browser storage adapters: IndexedDB entry cache, address index, drafts.
			// They map durable identities and documents; they never parse frames.
			allowedDependencies: ["../lib/", "../../../../src/model/index.ts"],
			allowNodeBuiltins: false,
		},
	];
}

/** The built-in layers, each naming the layers it may import. Order is
 * incidental: `host` and `web` are siblings that both see the pure layers, and
 * neither sees the other, because the browser client must not reach Node code.
 * A file outside every layer (an entry point at `src/`, a package) is not a
 * layer crossing.
 *
 * `publicModules` is the layer's own surface for the modules that sit at its
 * root, beside the component directories: `core/git-stamp.ts` is reachable
 * across a layer only because it is named here. A module that is not declared
 * is private to its layer, so creating `core/new-thing.ts` cannot silently
 * widen what every layer above `core` may import. Components need no entry:
 * their doors already decide what a caller reaches.
 */
export function createLayers(packageRoot) {
	const sourceRoot = join(packageRoot, "src");
	return [
		{
			name: "core",
			directory: join(sourceRoot, "core"),
			mayImport: [],
			allowNodeBuiltins: false,
			publicModules: new Set(["agent-contract", "build-identity", "command-spec", "git-stamp", "reactor", "recovery"]),
		},
		{
			name: "viewmodel",
			directory: join(sourceRoot, "viewmodel"),
			mayImport: ["core"],
			allowNodeBuiltins: false,
		},
		{
			// The shared model door (ADR 26): the surface both placements must
			// agree on. It re-exports the two pure layers, so its only reach is
			// downward. `allowNodeBuiltins: false` is what refuses a `node:` import
			// here; `tsconfig.model.json` refuses DOM by dropping it from `lib`.
			name: "model",
			directory: join(sourceRoot, "model"),
			mayImport: ["core", "viewmodel"],
			allowNodeBuiltins: false,
		},
		{
			name: "host",
			directory: join(sourceRoot, "host"),
			mayImport: ["core", "viewmodel"],
			allowNodeBuiltins: true,
		},
		{
			name: "web",
			directory: join(packageRoot, "web", "src"),
			mayImport: ["core", "model"],
			// The browser's aggregate is the shared model door (ADR 26). It may
			// reach `core` for the type-only contracts and the root modules it
			// declares, but not `core/index.ts` or `viewmodel/index.ts`: those
			// barrels are what the model door replaces for a placement.
			aggregate: "model",
			allowNodeBuiltins: false,
		},
	];
}

/** Directories whose immediate subdirectories are all components. Adding a
 * component is a decision, so a new directory here fails until the table names
 * it. A directory that is not a root may hold plain modules.
 *
 * A root may also name shared leaves: directories it deliberately keeps as
 * plain module collections rather than components. `infra/lib` is one — a set
 * of independent browser-safe helpers with no single concept to own, which a
 * barrel would turn into a grab bag. Naming the leaf here keeps the rule
 * strict: an unlisted directory still fails. */
export function createComponentRoots(packageRoot) {
	const sourceRoot = join(packageRoot, "src");
	return [
		{ directory: join(sourceRoot, "core"), sharedLeaves: new Set() },
		{ directory: join(sourceRoot, "host"), sharedLeaves: new Set() },
		{ directory: join(packageRoot, "web", "src", "infra"), sharedLeaves: new Set(["lib"]) },
	];
}

/** The package entry points re-export whole layers, so a layer file that
 * imported one would reach every layer through it — the one bypass the
 * direction rule cannot see by resolving paths. Shared leaves such as
 * `src/version.ts` are not entry points and stay reachable. */
export function createEntryPoints(packageRoot) {
	const sourceRoot = join(packageRoot, "src");
	return [join(sourceRoot, "index.ts"), join(sourceRoot, "node.ts")];
}

/** Which environment owns each package entry (ADR 26). `layer` names the
 * project in `tsconfig.<layer>.json` that must list the file, and that listing
 * is the enforcement: a project compiles with one environment's `lib` and
 * `types`, so the entry is checked in the world it is published for. The
 * browser-safe `.` entry is compiled by the pure model project, which is what
 * keeps a DOM reference out of it; the Node entries are compiled by the shell
 * project, which is allowed both.
 *
 * `browserSafe` is also the list the boundary scan holds to `allowNodeBuiltins:
 * false`: a `node:` *import* resolves through `@types/node` even under
 * `types: []`, so the compiler cannot refuse it and the gate does. */
export function createEnvironmentEntries(packageRoot) {
	const sourceRoot = join(packageRoot, "src");
	return {
		browserSafe: [{ file: join(sourceRoot, "index.ts"), layer: "model" }],
		node: [
			{ file: join(sourceRoot, "node.ts"), layer: "shell" },
			{ file: join(sourceRoot, "cli.ts"), layer: "shell" },
			{ file: join(sourceRoot, "cli-args.ts"), layer: "shell" },
			{ file: join(sourceRoot, "cli-banner.ts"), layer: "shell" },
		],
	};
}
