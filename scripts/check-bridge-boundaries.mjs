// Enforce every component's public entry points, the layer order, and the
// dependency direction.
//
// A component boundary that only prose protects is not a boundary. Outside a
// component's directory, production code may import its public entry
// (`index.ts`) or its type-only contract (`contract.ts`); every other file in
// the directory is an implementation detail, refused for production sources by
// `check-bridge-doors.mjs` and for tests by the scan below. A component that
// needs an outside world names it: `allowedDependencies` is the exhaustive list
// of non-relative imports its files may reach, so a component cannot quietly
// grow a dependency on the store, the socket, or a feature module.
//
// Components only cover the directories the table names, so two coarser rules
// make the table authoritative over the rest of the tree. `createLayers` orders
// the built-in layers: a file may import the layers its own entry names, which
// keeps `core` and `viewmodel` pure, keeps the host out of the browser client,
// and refuses Node builtins everywhere but the host. A layer also declares the
// root modules that are part of its surface (`publicModules`), so a new module
// beside its components is private until the table names it. `createComponentRoots`
// names the directories whose immediate subdirectories are all components, so a
// new one cannot appear without a table entry. `createEntryPoints` closes the
// one bypass path resolution cannot see: the barrels that re-export layers.
//
// A component may also declare the modules its public entries are allowed to
// wrap (`exportedModules`). Every relative re-export in a wrapping door must
// name one of them, so a new implementation file cannot become public by being
// added to a barrel, and a declared module that was renamed fails instead of
// leaving a stale allowance. The type-only `contract.ts` door is excluded: it
// declares the component's types rather than wrapping implementation files.
// A wrapping door may be declared DOM-free (`domFreeEntries`), which rejects a
// re-export of a `.tsx` module: that is how the Browser state entry stays
// importable from Node tests that have no JSX setting.
//
// Tests are covered by the same scan for the one rule the door lint cannot
// express: a test file reaches a component's internals only through a declared
// `testDoors` entry, because a sanctioned exception is a table decision rather
// than a pattern. Production doors are the lint's (`check-bridge-doors.mjs`).
//
// Node builtins are not a free allowance. A browser-safe component (core, the
// browser Session) must not reach `node:*` at all, so `allowNodeBuiltins` is
// opt-in for the host components that execute.
//
// The table is the source of truth for both the directories and the messages.
// The check is exported so `check-bridge-boundaries.test.mjs` can run fixture
// trees through the same code path the repository uses.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaultPackageRoot = resolve(import.meta.dirname, "..", "packages", "bridge");
const sourceExtensions = [".ts", ".tsx"];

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
			// The entry wraps the model, its pure transformations, the path grammar,
			// and the seal check. Internal helpers beside them (the projection of pi
			// entries, the invariant machinery) are not a caller's surface.
			exportedModules: new Set(["contract", "document", "document-path", "entry"]),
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
			// than a caller's entry.
			exportedModules: new Set([
				"client",
				"compact-codec",
				"contract",
				"limits",
				"replies",
				"wire-schema",
			]),
			testDoors: new Set(),
			// The wire contract: request, reply, and push envelopes, the reply
			// decoders, transport compaction, and the browser's typed RPC client. It
			// composes the Document model and the Replication component its client
			// carries, plus the build stamp identity the daemon aggregate reports; it
			// names no socket implementation, store, host, or UI module.
			allowedDependencies: [
				"../build-identity.ts",
				"../document/contract.ts",
				"../replication/index.ts",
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
			// The entry wraps the read verbs and their limits. The state parser, the
			// path translation, and the spawn runner are private.
			exportedModules: new Set(["caps", "completion", "contract", "diff", "git", "snapshot"]),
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
				"../../../../src/core/index.ts",
				"../../../../src/core/protocol/contract.ts",
				"../../../../src/core/protocol/index.ts",
				"../../../../src/viewmodel/index.ts",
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
				"../../../../src/core/index.ts",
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
			allowedDependencies: ["../lib/", "../../../../src/core/index.ts"],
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
			publicModules: new Set(["agent-contract", "build-identity", "git-stamp", "reactor", "recovery"]),
		},
		{
			name: "viewmodel",
			directory: join(sourceRoot, "viewmodel"),
			mayImport: ["core"],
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
			mayImport: ["core", "viewmodel"],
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

function collect(directory) {
	const files = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			files.push(...collect(join(directory, entry.name)));
		} else if (entry.isFile() && sourceExtensions.some((extension) => entry.name.endsWith(extension))) {
			files.push(join(directory, entry.name));
		}
	}
	return files;
}

// ---------------------------------------------------------------------------
// Import specifiers
//
// A regex over raw source cannot tell code from comments or strings, and the
// repository's TypeScript 7 build exposes no parser API. This scanner emits
// identifiers, strings, and single-character punctuation while skipping the
// constructs that merely look like imports, then reads import/export clauses
// from those tokens. It is deliberately not a JavaScript parser: the boundary
// check needs module specifiers, not syntax trees.
// ---------------------------------------------------------------------------

const punctuators = new Set("{}()[];,:.?=!+-*/%<>&|^~@#".split(""));
const identifierStart = /[A-Za-z_$]/;
const identifierPart = /[A-Za-z0-9_$]/;
const newline = /\r|\n/;

/** A `/` starts a regex when the previous significant token cannot end an
 * expression; the same heuristic editors and syntax highlighters use. */
const expressionKeywords = new Set([
	"return",
	"typeof",
	"instanceof",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"case",
	"do",
	"else",
	"yield",
	"await",
]);

const simpleEscapes = new Map([
	["n", "\n"],
	["r", "\r"],
	["t", "\t"],
	["b", "\b"],
	["f", "\f"],
	["v", "\v"],
	["0", "\0"],
]);

/** The runtime value of a quoted literal, so an escaped specifier such as
 * `"./impl\u002Ets"` resolves to the path the module loader would see. */
function readStringLiteral(source, start, quote) {
	let i = start + 1;
	let value = "";
	while (i < source.length) {
		const char = source[i];
		if (char === quote) return { value, end: i + 1 };
		if (char !== "\\") {
			value += char;
			i += 1;
			continue;
		}
		const escaped = source[i + 1];
		if (escaped === undefined) return { value, end: i + 1 };
		if (escaped === "u") {
			if (source[i + 2] === "{") {
				const close = source.indexOf("}", i + 3);
				const hex = close === -1 ? "" : source.slice(i + 3, close);
				if (close !== -1 && /^[0-9a-fA-F]+$/.test(hex)) {
					const codePoint = Number.parseInt(hex, 16);
					if (codePoint <= 0x10ffff) {
						value += String.fromCodePoint(codePoint);
						i = close + 1;
						continue;
					}
				}
				value += "u";
				i += 2;
				continue;
			}
			const hex = source.slice(i + 2, i + 6);
			if (/^[0-9a-fA-F]{4}$/.test(hex)) {
				value += String.fromCharCode(Number.parseInt(hex, 16));
				i += 6;
				continue;
			}
			value += "u";
			i += 2;
			continue;
		}
		if (escaped === "x") {
			const hex = source.slice(i + 2, i + 4);
			if (/^[0-9a-fA-F]{2}$/.test(hex)) {
				value += String.fromCharCode(Number.parseInt(hex, 16));
				i += 4;
				continue;
			}
			value += "x";
			i += 2;
			continue;
		}
		// A backslash before a line terminator is a continuation, not a
		// character in the value.
		if (escaped === "\r") {
			i += source[i + 2] === "\n" ? 3 : 2;
			continue;
		}
		if (escaped === "\n") {
			i += 2;
			continue;
		}
		value += simpleEscapes.get(escaped) ?? escaped;
		i += 2;
	}
	return { value, end: i };
}

function tokenize(source) {
	const tokens = [];
	let i = 0;
	let previous = null;
	let braceDepth = 0;
	// The brace depth at each `${`: closing `}` at that depth resumes the
	// template text. A stack because templates nest inside interpolations.
	const templateDepths = [];
	let inTemplateText = false;
	const push = (kind, value) => {
		const token = { kind, value };
		tokens.push(token);
		previous = token;
	};

	while (i < source.length) {
		const char = source[i];
		const next = source[i + 1];

		if (inTemplateText) {
			if (char === "\\") {
				i += 2;
				continue;
			}
			if (char === "`") {
				i += 1;
				inTemplateText = false;
				push("template", "");
				continue;
			}
			if (char === "$" && next === "{") {
				templateDepths.push(braceDepth);
				braceDepth += 1;
				i += 2;
				inTemplateText = false;
				push("punct", "${");
				continue;
			}
			// Literal template text, including quotes and `//`.
			i += 1;
			continue;
		}

		if (char === "/" && next === "/") {
			i = source.indexOf("\n", i);
			if (i === -1) break;
			continue;
		}
		if (char === "/" && next === "*") {
			const end = source.indexOf("*/", i + 2);
			i = end === -1 ? source.length : end + 2;
			continue;
		}
		if (char === '"' || char === "'") {
			const { value, end } = readStringLiteral(source, i, char);
			push("string", value);
			i = end;
			continue;
		}
		if (char === "`") {
			i += 1;
			inTemplateText = true;
			push("template", "");
			continue;
		}
		if (char === "/" && startsRegex(previous)) {
			i += 1;
			let inClass = false;
			while (i < source.length) {
				const current = source[i];
				if (current === "\\") {
					i += 2;
					continue;
				}
				if (current === "[") inClass = true;
				else if (current === "]") inClass = false;
				else if (current === "/" && !inClass) {
					i += 1;
					break;
				}
				i += 1;
			}
			while (i < source.length && /[a-z]/i.test(source[i])) i += 1;
			push("regex", "");
			continue;
		}
		if (newline.test(char)) {
			i += 1;
			continue;
		}
		if (/\s/.test(char)) {
			i += 1;
			continue;
		}
		if (identifierStart.test(char)) {
			const start = i;
			i += 1;
			while (i < source.length && identifierPart.test(source[i])) i += 1;
			push("id", source.slice(start, i));
			continue;
		}
		if (/\d/.test(char)) {
			const start = i;
			i += 1;
			while (i < source.length && /[0-9a-z_.]/i.test(source[i])) i += 1;
			push("number", source.slice(start, i));
			continue;
		}
		if (char === "{") {
			braceDepth += 1;
			push("punct", char);
			i += 1;
			continue;
		}
		if (char === "}") {
			const closing = braceDepth - 1;
			if (templateDepths.length > 0 && closing === templateDepths[templateDepths.length - 1]) {
				templateDepths.pop();
				braceDepth = closing;
				inTemplateText = true;
				i += 1;
				push("punct", char);
				continue;
			}
			braceDepth = Math.max(0, closing);
			push("punct", char);
			i += 1;
			continue;
		}
		if (punctuators.has(char)) {
			push("punct", char);
			i += 1;
			continue;
		}
		// Anything else is not needed to locate a specifier.
		i += 1;
	}

	return tokens;
}

function startsRegex(previous) {
	if (previous === null) return true;
	if (previous.kind === "id") return expressionKeywords.has(previous.value);
	if (previous.kind === "string" || previous.kind === "template" || previous.kind === "regex") return false;
	return !(previous.value === ")" || previous.value === "]" || previous.value === "}");
}

/** Module specifiers in one file: static imports (including side-effect and
 * type-only), re-exports, `import x = require(...)`, standalone `require(...)`,
 * and inline `import(...)`. Interpolations in template literals are scanned as
 * code, so an executable `import()` there is not missed. */
export function importSpecifiers(source) {
	const tokens = tokenize(source);
	const specifiers = [];

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token.kind !== "id") continue;

		if (token.value === "import") {
			const next = tokens[index + 1];
			if (next?.kind === "string") {
				specifiers.push(next.value);
				continue;
			}
			if (next?.kind === "punct" && next.value === "(") {
				const argument = tokens[index + 2];
				if (argument?.kind === "string") specifiers.push(argument.value);
				continue;
			}
			if (next?.kind === "punct" && next.value === ".") continue; // import.meta
			readClause(tokens, index, specifiers);
			continue;
		}

		if (token.value === "export" && startsExportClause(tokens, index)) {
			readClause(tokens, index, specifiers);
			continue;
		}

		if (token.value === "require") {
			const previous = tokens[index - 1];
			// `foo.require(...)` is a method call, not the module loader.
			if (previous?.kind === "punct" && previous.value === ".") continue;
			if (previous?.kind === "id" && previous.value === "function") continue;
			if (
				tokens[index + 1]?.kind === "punct" &&
				tokens[index + 1].value === "(" &&
				tokens[index + 2]?.kind === "string"
			) {
				specifiers.push(tokens[index + 2].value);
			}
		}
	}

	// `import x = require("x")` is found by both the clause reader and the
	// standalone require rule; report each crossing once.
	return [...new Set(specifiers)];
}

/** Module specifiers of `export ... from` clauses only. A component's public
 * entry is checked against this instead of every specifier it contains, so an
 * ordinary import in the entry does not have to name a public module. */
export function exportSpecifiers(source) {
	const tokens = tokenize(source);
	const specifiers = [];

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token.kind !== "id" || token.value !== "export") continue;
		if (!startsExportClause(tokens, index)) continue;
		readClause(tokens, index, specifiers);
	}

	return [...new Set(specifiers)];
}

/** Only `export *` and `export { ... }` (including `export type`) can carry a
 * `from` clause; a value export such as `export const x = ...` must not be
 * scanned into a later statement. */
function startsExportClause(tokens, index) {
	const first = tokens[index + 1];
	if (first === undefined) return false;
	if (first.kind === "punct" && (first.value === "*" || first.value === "{")) return true;
	if (first.kind !== "id" || first.value !== "type") return false;
	const second = tokens[index + 2];
	return second !== undefined && second.kind === "punct" && (second.value === "*" || second.value === "{");
}

/** Read the `... from "specifier"` part of an import/export clause. Two import
 * forms are recognized without one: `import "x"` (handled above) and
 * `import x = require("x")`. There is no token cap: a clause may list hundreds
 * of names with comments between them. */
function readClause(tokens, start, specifiers) {
	for (let index = start + 1; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token.kind === "punct" && token.value === ";") return;
		// A new statement ends a malformed clause; without this, a missing
		// semicolon could attribute the next import's specifier to this one.
		if (token.kind === "id" && (token.value === "import" || token.value === "export") && index > start + 1) return;
		if (token.kind === "id" && token.value === "from") {
			const next = tokens[index + 1];
			if (next?.kind === "string") {
				specifiers.push(next.value);
				return;
			}
		}
		if (
			token.kind === "id" &&
			token.value === "require" &&
			tokens[index + 1]?.kind === "punct" &&
			tokens[index + 1].value === "(" &&
			tokens[index + 2]?.kind === "string"
		) {
			specifiers.push(tokens[index + 2].value);
			return;
		}
	}
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

const isWithin = (path, directory) => path === directory || path.startsWith(`${directory}${sep}`);

/** Value declarations in a module that must stay type-only: an import without
 * the `type` modifier, or an export other than `type` / `interface`. Such a
 * contract is the door a consumer imports precisely so it does not load the
 * component's runtime half; a value here would quietly turn that door into a
 * module (and, for Replication, close a runtime cycle through the client). */
function valueDeclarationsIn(source) {
	const tokens = tokenize(source);
	const found = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token.kind !== "id") continue;
		if (token.value === "import") {
			const next = tokens[index + 1];
			if (next?.kind === "id" && next.value === "type") continue;
			// `import.meta` is a value expression, not a module crossing, but a
			// contract has no business evaluating one either way.
			if (next?.kind === "punct" && next.value === ".") continue;
			found.push("a value import");
			continue;
		}
		if (token.value !== "export") continue;
		const next = tokens[index + 1];
		if (next?.kind === "id" && (next.value === "type" || next.value === "interface")) continue;
		// `export {}` marks a module and introduces no binding.
		if (next?.kind === "punct" && next.value === "{" && tokens[index + 2]?.value === "}") continue;
		if (next?.kind === "punct" && next.value === "{" && typeOnlyExportClause(tokens, index + 1)) continue;
		found.push(`an export of ${next?.value ?? "a declaration"}`);
	}
	return found;
}

/** Named exports are type-only only when every specifier says so. */
function typeOnlyExportClause(tokens, open) {
	let depth = 0;
	let needsType = true;
	for (let index = open; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token.kind === "punct" && token.value === "{") {
			depth += 1;
			continue;
		}
		if (token.kind === "punct" && token.value === "}") {
			depth -= 1;
			if (depth === 0) return true;
			continue;
		}
		if (depth !== 1) continue;
		if (token.kind === "punct" && token.value === ",") {
			needsType = true;
			continue;
		}
		if (needsType) {
			if (token.kind !== "id" || token.value !== "type") return false;
			needsType = false;
		}
	}
	return false;
}

/** All violations in one package root. Empty means every component boundary
 * holds. */
export function checkBoundaries({
	packageRoot = defaultPackageRoot,
	components = createComponents(packageRoot),
	layers = createLayers(packageRoot),
	componentRoots = createComponentRoots(packageRoot),
	entryPoints = createEntryPoints(packageRoot),
} = {}) {
	const sourceRoot = join(packageRoot, "src");
	const testRoot = join(packageRoot, "test");
	const webRoot = join(packageRoot, "web", "src");
	const failures = [];

	// A table entry naming a missing directory would silently disable that
	// component's gate, so treat it as a failure of the check itself.
	for (const component of components) {
		try {
			collect(component.directory);
		} catch (error) {
			throw new Error(`${component.name}: component directory is missing (${component.directory})`, {
				cause: error,
			});
		}
	}

	// A component promises a public door: an entry the table names but the disk
	// does not have would advertise a surface nothing can import.
	for (const component of components) {
		for (const entry of component.publicEntries) {
			if (existsSync(join(component.directory, entry))) continue;
			failures.push(
				`${relative(packageRoot, component.directory)}/${entry} is missing — ${component.name} declares it as a public entry`,
			);
		}
	}

	// A declared module surface: each wrapping door exports only what the
	// component names, and every named module still exists. Without the first
	// rule a new implementation file becomes public the moment it is added to a
	// barrel; without the second a rename leaves an allowance for a file nobody
	// ships. `contract.ts` is a declaration door, not a barrel, so it is checked
	// by the type-only rule below instead.
	for (const component of components) {
		if (component.exportedModules === undefined) continue;
		for (const door of component.publicEntries) {
			if (door === "contract.ts") continue;
			const entry = join(component.directory, door);
			if (!existsSync(entry)) continue; // the missing-door rule already reports it
			const specifiers = exportSpecifiers(readFileSync(entry, "utf8"));
			for (const specifier of specifiers) {
				if (!specifier.startsWith(".")) continue;
				const target = resolve(join(entry, ".."), specifier);
				// A re-export outside the component is the private-import rule's case.
				if (!isWithin(target, component.directory)) continue;
				const name = relative(component.directory, target)
					.replace(/\.(ts|tsx)$/, "")
					.split(sep)
					.join("/");
				if (!component.exportedModules.has(name)) {
					failures.push(
						`${relative(packageRoot, entry)} re-exports "${specifier}" — ${component.name} declares only ` +
							`${[...component.exportedModules].join(", ")} as its public modules`,
					);
				}
			}
			if (component.domFreeEntries?.has(door)) {
				for (const specifier of specifiers) {
					if (!specifier.endsWith(".tsx")) continue;
					failures.push(
						`${relative(packageRoot, entry)} re-exports "${specifier}" — ${component.name} declares ` +
							`${door} DOM-free, so it must not wrap a JSX module`,
					);
				}
			}
		}
		for (const name of component.exportedModules) {
			if (sourceExtensions.some((extension) => existsSync(join(component.directory, `${name}${extension}`)))) continue;
			failures.push(
				`${relative(packageRoot, join(component.directory, `${name}.ts`))} is missing — ` +
					`${component.name} declares it as a public module`,
			);
		}
	}

	// A contract is a type-only door. A value in it would make every consumer of
	// the component's types load its runtime half — for Protocol, the concrete
	// client and the replica it carries — so the door is checked, not merely
	// described.
	for (const component of components) {
		if (!component.publicEntries.has("contract.ts")) continue;
		const file = join(component.directory, "contract.ts");
		if (!existsSync(file)) continue;
		for (const declaration of valueDeclarationsIn(readFileSync(file, "utf8"))) {
			failures.push(
				`${relative(packageRoot, file)} is a type-only contract but declares ${declaration} — ` +
					`name the value in ${component.name}'s index.ts`,
			);
		}
	}

	// Every subdirectory of a component root must be a component or a declared
	// shared leaf, so the tree cannot grow an unowned directory.
	for (const root of componentRoots) {
		if (!existsSync(root.directory)) continue;
		for (const entry of readdirSync(root.directory, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === "dist") continue;
			if (root.sharedLeaves.has(entry.name)) continue;
			const directory = join(root.directory, entry.name);
			if (components.some((component) => isWithin(directory, component.directory))) continue;
			failures.push(
				`${relative(packageRoot, directory)} is not a declared component — name it in ` +
					"scripts/check-bridge-boundaries.mjs with a public entry, or declare it a shared leaf of its root",
			);
		}
	}

	// Production doors are closed by `scripts/check-bridge-doors.mjs`: it reads
	// this same table and reports an import of a private file with a location,
	// which a resolved-path read here would only repeat. The test tree is what
	// that lint cannot see — its doors are declared (`testDoors`), not a glob —
	// so the scan keeps that half.
	const testFiles = [...collect(sourceRoot), ...collect(testRoot), ...collect(webRoot)].filter(
		(file) => isWithin(file, testRoot) || /\.test\.tsx?$/.test(file),
	);
	for (const component of components) {
		for (const file of testFiles) {
			// The component's own files are allowed to reach each other.
			if (isWithin(file, component.directory)) continue;
			if (component.testDoors.has(file)) continue;
			for (const specifier of importSpecifiers(readFileSync(file, "utf8"))) {
				if (!specifier.startsWith(".")) continue;
				const target = resolve(join(file, ".."), specifier);
				if (!isWithin(target, component.directory)) continue;
				if (target === component.directory) continue;
				const entry = relative(component.directory, target);
				if (component.publicEntries.has(entry)) continue;
				failures.push(
					`${relative(packageRoot, file)} imports "${specifier}" — ${component.name} internals are private; ` +
						"a test reaches them only through a declared test door",
				);
			}
		}
	}

	// Dependency direction: a component's own files may reach only its declared
	// outside world. Relative entries are resolved against the component
	// directory; bare entries are package names (a subpath counts as that
	// package). Node builtins are allowed only where the component opts in.
	// Tests are included: a component's test harness names its own dependencies
	// rather than borrowing production reach.
	for (const component of components) {
		const declared = component.allowedDependencies ?? [];
		const allowedPaths = declared.filter((d) => d.startsWith(".")).map((d) => resolve(component.directory, d));
		const allowedPackages = declared.filter((d) => !d.startsWith("."));

		for (const file of collect(component.directory)) {
			for (const specifier of importSpecifiers(readFileSync(file, "utf8"))) {
				if (!specifier.startsWith(".")) {
					if (specifier.startsWith("node:")) {
						if (component.allowNodeBuiltins === true) continue;
						failures.push(
							`${relative(packageRoot, file)} imports "${specifier}" — ${component.name} is browser-safe and may not reach Node builtins`,
						);
						continue;
					}
					if (allowedPackages.some((name) => specifier === name || specifier.startsWith(`${name}/`))) continue;
					failures.push(
						`${relative(packageRoot, file)} imports "${specifier}" — ${component.name} may reach only: ` +
							`${declared.join(", ") || "nothing"}`,
					);
					continue;
				}
				const target = resolve(join(file, ".."), specifier);
				if (isWithin(target, component.directory)) continue;
				if (allowedPaths.some((allowed) => isWithin(target, allowed))) continue;
				failures.push(
					`${relative(packageRoot, file)} imports "${specifier}" — ${component.name} may reach only: ` +
						`${declared.join(", ") || "nothing"}`,
				);
			}
		}
	}

	// Layer direction: the two pure layers stay pure and Node-free, and the
	// browser client stays out of the host. This covers the files no component
	// owns, which is most of `src/host` and `web/src`. An unknown name in
	// `mayImport` is a table bug and fails closed.
	const layersByName = new Map(layers.map((layer) => [layer.name, layer]));
	for (const layer of layers) {
		const mayImport = layer.mayImport.map((name) => {
			const target = layersByName.get(name);
			if (target === undefined) throw new Error(`${layer.name}: unknown layer in mayImport (${name})`);
			return target;
		});
		for (const file of collect(layer.directory)) {
			for (const specifier of importSpecifiers(readFileSync(file, "utf8"))) {
				if (specifier.startsWith("node:")) {
					if (layer.allowNodeBuiltins === true) continue;
					failures.push(
						`${relative(packageRoot, file)} imports "${specifier}" — the ${layer.name} layer is browser-safe and may not reach Node builtins`,
					);
					continue;
				}
				if (!specifier.startsWith(".")) continue;
				const target = resolve(join(file, ".."), specifier);
				if (entryPoints.includes(target)) {
					failures.push(
						`${relative(packageRoot, file)} imports "${specifier}" — the ${layer.name} layer may not import a package entry point, which re-exports every layer`,
					);
					continue;
				}
				// A layer's own `index.ts` is its aggregate barrel: every component
				// in the layer, including the ones a same-layer file may not
				// otherwise reach (core's carries the protocol client). Resolving
				// through it would keep the path inside the layer, so the direction
				// rule above could not see the crossing.
				if (target === join(layer.directory, "index.ts")) {
					failures.push(
						`${relative(packageRoot, file)} imports "${specifier}" — a file in the ${layer.name} layer may not import its own aggregate barrel`,
					);
					continue;
				}
				const reached = layers.find((candidate) => isWithin(target, candidate.directory));
				if (reached === undefined || reached === layer) continue;
				if (!mayImport.includes(reached)) {
					failures.push(
						`${relative(packageRoot, file)} imports "${specifier}" — the ${layer.name} layer may not reach the ${reached.name} layer`,
					);
					continue;
				}
				// The reached layer's root modules are its own surface: its
				// subdirectories are components with doors of their own, and its
				// `index.ts` is the aggregate. Everything else at that root is private,
				// so a new module cannot become public by existing.
				if (target === join(reached.directory, "index.ts")) continue;
				if (components.some((component) => isWithin(target, component.directory))) continue;
				const layerModule = basename(target).replace(/\.(ts|tsx)$/, "");
				if (reached.publicModules?.has(layerModule) === true) continue;
				failures.push(
					`${relative(packageRoot, file)} imports "${specifier}" — ${reached.name} declares no layer module "${layerModule}"; ` +
						`import ${relative(packageRoot, reached.directory)}/index.ts, a component door, or declare it in the layer table`,
				);
			}
		}
	}

	return failures;
}

function main() {
	const rootArgument = process.argv.indexOf("--root");
	const packageRoot =
		rootArgument === -1
			? defaultPackageRoot
			: resolve(process.argv[rootArgument + 1] ?? defaultPackageRoot);
	const failures = checkBoundaries({ packageRoot });
	if (failures.length === 0) return;
	console.error("Component boundary violations:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
