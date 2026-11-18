// Tests for the component boundary gate (scripts/check-bridge-boundaries.mjs).
//
// Each case builds a package tree in a temp directory and runs the same
// `checkBoundaries` the repository gate runs. The fixtures pin both directions:
// private imports from outside a component, and a component reaching an
// undeclared dependency. The coarser rules are pinned too: the layer order, the
// component-root coverage, and a declared public door that does not exist. A
// scanner case pins that comments, strings, and regexes cannot manufacture an
// import.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkBoundaries, createComponents, importSpecifiers } from "./check-bridge-boundaries.mjs";

const script = fileURLToPath(new URL("./check-bridge-boundaries.mjs", import.meta.url));

/** Every fixture component exists with both of its public doors, so a case
 * asserts the rule it is about instead of the table's door check. */
const fixtureComponents = [
	"packages/bridge/src/core/document",
	"packages/bridge/src/core/protocol",
	"packages/bridge/src/core/replication",
	"packages/bridge/src/core/projection",
	"packages/bridge/src/host/session-runtime",
	"packages/bridge/src/host/git-stamps",
	"packages/bridge/src/host/agent-control",
	"packages/bridge/src/host/repository",
	"packages/bridge/src/host/storage",
	"packages/bridge/src/host/listings",
	"packages/bridge/src/host/transport",
	"packages/bridge/src/host/worker",
	"packages/bridge/src/host/worker-routing",
	"packages/bridge/src/host/queue-publication",
	"packages/bridge/src/host/daemon-info",
	"packages/bridge/src/viewmodel",
	"packages/bridge/web/src/infra/session",
	"packages/bridge/web/src/infra/net",
	"packages/bridge/web/src/infra/persist",
	"packages/bridge/web/src/infra/state",
];

async function fixture(t, files) {
	const root = await mkdtemp(join(tmpdir(), "pi-bridge-boundaries-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	// The checker walks all three roots, so every fixture provides them even
	// when a case only needs one.
	for (const directory of [
		"packages/bridge/src",
		"packages/bridge/test",
		"packages/bridge/web/src",
		// Every table entry must exist; the checker refuses to silently ignore
		// a component whose directory was renamed or removed.
		...fixtureComponents,
	]) {
		await mkdir(join(root, directory), { recursive: true });
	}
	for (const directory of fixtureComponents) {
		// An empty door is enough for the rule that the door exists; a case that
		// cares about its contents writes its own.
		for (const entry of ["index.ts", "contract.ts", "react.ts"]) {
			await writeFile(join(root, directory, entry), "export {};\n");
		}
	}
	// A component that declares its public modules expects them on disk, the
	// same way it expects its doors: a fixture must not fail that rule by being
	// empty.
	for (const component of createComponents(join(root, "packages", "bridge"))) {
		for (const name of component.exportedModules ?? []) {
			await writeFile(join(component.directory, `${name}.ts`), "export {};\n");
		}
	}
	for (const [path, content] of Object.entries(files)) {
		const target = join(root, "packages", "bridge", path);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, content);
	}
	return join(root, "packages", "bridge");
}

function violations(packageRoot) {
	return checkBoundaries({ packageRoot, components: createComponents(packageRoot) });
}

test("accepts an outside import of a public entry or contract", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/index.ts": "export const value = 1;\n",
		"src/core/projection/contract.ts": "export interface Contract {}\n",
		"src/host/consumer.ts": [
			'import { value } from "../core/projection/index.ts";',
			'import type { Contract } from "../core/projection/contract.ts";',
			"export const consumer = value;",
			"export type Consumer = Contract;",
		].join("\n"),
	});
	assert.deepEqual(violations(root), []);
});

test("rejects an outside private import", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": 'import { value } from "../core/projection/impl.ts";\nexport const consumer = value;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/host\/consumer\.ts imports "\.\.\/core\/projection\/impl\.ts"/);
	assert.match(found[0], /Entry projection internals are private/);
});

test("accepts an outside import of the Document public entry and contract", async (t) => {
	const root = await fixture(t, {
		"src/core/document/index.ts": "export const value = 1;\n",
		"src/core/document/contract.ts": "export interface Contract {}\n",
		"src/viewmodel/projection.ts": [
			'import { value } from "../core/document/index.ts";',
			'import type { Contract } from "../core/document/contract.ts";',
			"export const project = value;",
			"export type Projection = Contract;",
		].join("\n"),
	});
	assert.deepEqual(violations(root), []);
});

test("rejects an outside private import or re-export of the Document component", async (t) => {
	const imported = await fixture(t, {
		"src/core/document/impl.ts": "export const value = 1;\n",
		"src/viewmodel/projection.ts":
			'import { value } from "../core/document/impl.ts";\nexport const project = value;\n',
	});
	const found = violations(imported);
	// The component's dependency allowlist also rejects this path (it declares only
	// the door), so the case pins the privacy message instead of a total count.
	assert.equal(found.filter((failure) => /Document internals are private/.test(failure)).length, 1);

	// A re-export is the same crossing as an import.
	const reexported = await fixture(t, {
		"src/core/document/impl.ts": "export const value = 1;\n",
		"src/viewmodel/projection.ts": 'export { value } from "../core/document/impl.ts";\n',
	});
	const reexportFailures = violations(reexported);
	assert.equal(reexportFailures.filter((failure) => /Document internals are private/.test(failure)).length, 1);
});

test("rejects the Document component reaching wire types or the pi runtime", async (t) => {
	const root = await fixture(t, {
		"src/core/document/document.ts": [
			'import type { SessionRef } from "../protocol/contract.ts";',
			'import type { SessionEntry } from "@earendil-works/pi-coding-agent";',
			"export const value = 1;",
		].join("\n"),
		"src/core/protocol/contract.ts": "export interface SessionRef {}\n",
	});
	// One failure per undeclared specifier: the model and its transformations
	// name no outside world, so an RPC envelope or pi's entry type cannot enter.
	const found = violations(root);
	assert.equal(found.length, 2);
	assert.ok(found.every((failure) => /Document may reach only: nothing/.test(failure)));
});

test("accepts Replication reaching the Document, projection, and wire types", async (t) => {
	const root = await fixture(t, {
		"src/core/replication/sync.ts": [
			'import type { ProjectionView } from "../projection/index.ts";',
			'import type { InitialSyncFrame } from "../protocol/contract.ts";',
			'import { entryPath } from "../document/index.ts";',
			"export const frame = entryPath;",
			"export type View = ProjectionView;",
			"export type Frame = InitialSyncFrame;",
		].join("\n"),
		"src/core/document/index.ts": "export const entryPath = 1;\n",
		"src/core/projection/index.ts": "export type ProjectionView = {};\n",
		"src/core/protocol/contract.ts": "export type InitialSyncFrame = {};\n",
	});
	assert.deepEqual(violations(root), []);
});

test("rejects an outside private import of the Replication component", async (t) => {
	const root = await fixture(t, {
		"src/core/replication/mirror.ts": "export const mirror = 1;\n",
		"src/host/consumer.ts":
			'import { mirror } from "../core/replication/mirror.ts";\nexport const consumer = mirror;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /Replication internals are private/);
});

test("rejects Replication reaching a wire client or a storage implementation", async (t) => {
	// The component is sync policy, not the transport: a concrete client or a
	// browser storage adapter would put a socket or IndexedDB behind the
	// replica. Those enter through the component's injected seams instead, and
	// the wire envelopes come through the type-only Protocol contract.
	const root = await fixture(t, {
		"src/core/replication/mirror.ts": [
			'import { BridgeClient } from "../protocol/index.ts";',
			'import { openDB } from "../indexeddb.ts";',
			"export const value = BridgeClient ?? openDB;",
		].join("\n"),
		"src/core/protocol/index.ts": "export const BridgeClient = 1;\n",
		"src/core/indexeddb.ts": "export const openDB = 1;\n",
	});
	const found = violations(root);
	assert.equal(found.length, 2);
	assert.ok(found.every((failure) => /Replication may reach only:/.test(failure)));
});

test("accepts an outside import of the Protocol public entry and type-only contract", async (t) => {
	const root = await fixture(t, {
		"src/core/protocol/replies.ts": "export const value = 1;\n",
		"src/core/protocol/index.ts": 'export { value } from "./replies.ts";\n',
		"src/core/protocol/contract.ts": "export interface Contract {}\n",
		"src/host/consumer.ts": [
			'import { value } from "../core/protocol/index.ts";',
			'import type { Contract } from "../core/protocol/contract.ts";',
			"export const consumer = value;",
			"export type Consumer = Contract;",
		].join("\n"),
	});
	assert.deepEqual(violations(root), []);
});

test("rejects an outside private import or re-export of the Protocol component", async (t) => {
	const imported = await fixture(t, {
		"src/core/protocol/client.ts": "export const BridgeClient = 1;\n",
		"src/host/consumer.ts":
			'import { BridgeClient } from "../core/protocol/client.ts";\nexport const consumer = BridgeClient;\n',
	});
	const found = violations(imported);
	assert.equal(found.length, 1);
	assert.match(found[0], /Protocol internals are private/);

	// A re-export is the same crossing as an import.
	const reexported = await fixture(t, {
		"src/core/protocol/client.ts": "export const BridgeClient = 1;\n",
		"src/host/consumer.ts": 'export { BridgeClient } from "../core/protocol/client.ts";\n',
	});
	const reexportFailures = violations(reexported);
	assert.equal(reexportFailures.length, 1);
	assert.match(reexportFailures[0], /Protocol internals are private/);
});

test("rejects the Protocol component reaching a socket implementation or a store", async (t) => {
	// The component is the wire contract and its pure client: a socket
	// implementation or a browser store would put delivery or rendering state
	// behind the protocol. They enter as values through the caller instead.
	const root = await fixture(t, {
		"src/core/protocol/client.ts": [
			'import { WebSocket } from "ws";',
			'import { createStore } from "zustand/vanilla";',
			"export const value = WebSocket ?? createStore;",
		].join("\n"),
	});
	const found = violations(root);
	assert.equal(found.length, 2);
	assert.ok(found.every((failure) => /Protocol may reach only:/.test(failure)));
});

test("rejects a value in a type-only contract", async (t) => {
	// A contract is the door a type consumer imports without loading the
	// component's runtime half. A value would make that door a module, and for
	// Replication it would close a runtime cycle through the client.
	const root = await fixture(t, {
		"src/core/protocol/impl.ts": "export interface Wire {}\n",
		"src/core/protocol/contract.ts": [
			'import { thing } from "./impl.ts";',
			"export interface Contract {}",
			"export type Alias = Contract;",
			"export const value = thing;",
		].join("\n"),
	});
	const found = violations(root);
	assert.equal(found.length, 2);
	assert.ok(found.some((failure) => /type-only contract but declares a value import/.test(failure)));
	assert.ok(found.some((failure) => /type-only contract but declares an export of const/.test(failure)));
});

test("accepts named type-only re-exports but rejects mixed exports in a type-only contract", async (t) => {
	const root = await fixture(t, {
		"src/core/protocol/contract.ts": [
			'export { type Foo, type Bar as Baz } from "./types.ts";',
			'export { type Qux, value } from "./values.ts";',
		].join("\n"),
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /type-only contract but declares an export of {/);
});

test("rejects a private import reached by a sibling-directory prefix", async (t) => {
	// `session-extra` shares a component directory's prefix but is not part of
	// it; a string prefix check would either block it or let it through. The
	// consumer lives in `web/src/render`, outside every component root, so the
	// only rule in play is the component one.
	const root = await fixture(t, {
		"web/src/features/session-extra/impl.ts": "export const value = 1;\n",
		"web/src/render/Consumer.tsx":
			'import { value } from "../features/session-extra/impl.ts";\nexport const Consumer = () => value;\n',
	});
	assert.deepEqual(violations(root), []);
});

test("rejects a private import of a browser component", async (t) => {
	const root = await fixture(t, {
		"web/src/infra/state/store.ts": "export const getStore = 1;\n",
		"web/src/features/Consumer.tsx":
			'import { getStore } from "../infra/state/store.ts";\nexport const Consumer = () => getStore;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /infra\/state\/store\.ts" — Browser state internals are private/);
});

test("rejects an undeclared directory in the web infra component root", async (t) => {
	const root = await fixture(t, {
		"web/src/infra/widgets/impl.ts": "export const widget = 1;\n",
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /web\/src\/infra\/widgets is not a declared component/);
});

test("rejects the browser Session component reaching the protocol client entry", async (t) => {
	// Selection names the wire through its narrow injected seam. The Protocol
	// contract is the only door it may use for envelopes; the component entry
	// carries the concrete client and its whole verb surface, so a controller
	// or a test fixture importing it would put the socket back behind
	// selection.
	const root = await fixture(t, {
		"web/src/infra/session/controller.ts": [
			'import { BridgeClient } from "../../../../src/core/protocol/index.ts";',
			"export const make = () => BridgeClient;",
		].join("\n"),
		"web/src/infra/session/controller.test.ts": [
			'import { BridgeClient } from "../../../../src/core/protocol/client.ts";',
			"export const fixture = BridgeClient;",
		].join("\n"),
		"src/core/protocol/index.ts": "export const BridgeClient = 1;\n",
		"src/core/protocol/client.ts": "export class BridgeClient {}\n",
	});
	const found = violations(root);
	// Both files are undeclared dependencies of Browser Session; the private
	// client import additionally trips the Protocol privacy rule.
	const dependencyFailures = found.filter((failure) => /Browser Session may reach only:/.test(failure));
	assert.equal(dependencyFailures.length, 2);
	assert.ok(found.some((failure) => /Protocol internals are private/.test(failure)));
});

test("accepts the browser Session component's document, replication, and wire-type imports", async (t) => {
	const root = await fixture(t, {
		"web/src/infra/session/controller.ts": [
			'import { computeCursor } from "../../../../src/core/replication/index.ts";',
			'import { getAtPath } from "../../../../src/core/document/index.ts";',
			'import type { PullReply } from "../../../../src/core/protocol/contract.ts";',
			"export const value = computeCursor ?? getAtPath;",
			"export type Reply = PullReply;",
		].join("\n"),
		"src/core/replication/index.ts": "export const computeCursor = 1;\n",
		"src/core/document/index.ts": "export const getAtPath = 1;\n",
		"src/core/protocol/contract.ts": "export interface PullReply {}\n",
	});
	assert.deepEqual(violations(root), []);
});

test("accepts a declared shared leaf inside a component root", async (t) => {
	// `infra/lib` holds independent browser-safe helpers, not one concept: it is
	// a named leaf, so its modules stay reachable without becoming a barrel.
	const root = await fixture(t, {
		"web/src/infra/lib/paths.ts": "export const isHomePath = () => true;\n",
		"web/src/features/Consumer.tsx":
			'import { isHomePath } from "../infra/lib/paths.ts";\nexport const Consumer = () => isHomePath();\n',
	});
	assert.deepEqual(violations(root), []);
});

test("rejects a private import from a test file", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"test/suite/private.test.ts":
			'import { value } from "../../src/core/projection/impl.ts";\nexport const testValue = value;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /test\/suite\/private\.test\.ts/);
});

test("accepts a declared test door for its own component", async (t) => {
	const root = await fixture(t, {
		"src/host/session-runtime/actor.ts": "export const actor = 1;\n",
		"test/suite/runtime-stub.ts":
			'import { actor } from "../../src/host/session-runtime/actor.ts";\nexport const stub = actor;\n',
	});
	assert.deepEqual(violations(root), []);
});

test("rejects a private side-effect import", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": 'import "../core/projection/impl.ts";\n',
	});
	assert.match(violations(root)[0], /internals are private/);
});

test("rejects a private re-export", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": 'export { value } from "../core/projection/impl.ts";\n',
	});
	assert.match(violations(root)[0], /internals are private/);
});

test("rejects a private inline import", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": 'export const load = () => import("../core/projection/impl.ts");\n',
	});
	assert.match(violations(root)[0], /internals are private/);
});

test("accepts a component importing its own files", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/core/projection/index.ts": 'import { value } from "./impl.ts";\nexport const doubled = value * 2;\n',
	});
	assert.deepEqual(violations(root), []);
});

test("rejects an undeclared relative dependency", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": 'import { helper } from "../helper.ts";\nexport const value = helper;\n',
		"src/core/helper.ts": "export const helper = 1;\n",
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /Entry projection may reach only:/);
});

test("rejects a repository read reaching Session storage", async (t) => {
	// The read surface is the bounded process/filesystem half: a dependency on
	// Session storage — even its public door — would put address validation and
	// storage policy in the component that spawns git.
	const root = await fixture(t, {
		"src/host/repository/snapshot.ts":
			'import { normalizeStem } from "../storage/index.ts";\nexport const stem = normalizeStem("a");\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /Repository reads may reach only:/);
});

test("rejects an outside private import of Session storage", async (t) => {
	// The path grammar, containment rule, and reservation are one component's
	// implementation: a caller uses the declared operations so a raw path cannot
	// bypass the address validation.
	const root = await fixture(t, {
		"src/host/storage/addressing.ts": "export const normalizeStem = (value: string) => value;\n",
		"src/host/worker/worker-local.ts":
			'import { normalizeStem } from "../storage/addressing.ts";\nexport const stem = normalizeStem("a");\n',
	});
	const found = violations(root);
	// The Worker's dependency allowlist rejects this path as well; the case pins
	// the privacy message rather than a total count.
	assert.equal(found.filter((failure) => /Session storage internals are private/.test(failure)).length, 1);
});

test("rejects Session storage reaching execution, listings, or the wire", async (t) => {
	// The component owns configuration and files, not what a Session is doing:
	// a runtime, a listing store, or a wire type behind this door would make the
	// storage layer a second policy owner.
	const root = await fixture(t, {
		"src/host/storage/projects.ts": [
			'import { createSessionRuntime } from "../session-runtime/index.ts";',
			'import { createSessionListings } from "../listings/index.ts";',
			"export const value = [createSessionRuntime, createSessionListings];",
		].join("\n"),
	});
	const found = violations(root);
	assert.equal(found.length, 2);
	assert.ok(found.every((failure) => /Session storage may reach only:/.test(failure)));
});

test("rejects an outside private import of Agent control", async (t) => {
	// The live tree, capacity claims, and delivery are the component's: a caller
	// uses the tool surface and the dependency seam, never a record operation.
	const root = await fixture(t, {
		"src/host/agent-control/control.ts": "export const createAgentControl = 1;\n",
		"src/host/daemon.ts":
			'import { createAgentControl } from "./agent-control/control.ts";\nexport const control = createAgentControl;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /Agent control internals are private/);
});

test("rejects the Session runtime reaching the Agent control service", async (t) => {
	// A runtime is given the tool provider (contract.ts) and nothing else: the
	// component entry would put the tree, delivery, and the Worker's deps behind
	// the Session's execution.
	const root = await fixture(t, {
		"src/host/session-runtime/manager.ts":
			'import { createAgentControl } from "../agent-control/index.ts";\nexport const control = createAgentControl;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /Session runtime may reach only:/);
});

test("rejects Agent control reaching the Worker or a runtime", async (t) => {
	// The dependency direction is the ownership rule: creation and collection are
	// injected by the Worker, so the component must not name a runtime, a listing,
	// or the Worker's own door.
	const root = await fixture(t, {
		"src/host/agent-control/control.ts": [
			'import { createLocalWorker } from "../worker/index.ts";',
			'import { createSessionRuntime } from "../session-runtime/index.ts";',
			"export const value = [createLocalWorker, createSessionRuntime];",
		].join("\n"),
	});
	const found = violations(root);
	assert.equal(found.length, 2);
	assert.ok(found.every((failure) => /Agent control may reach only:/.test(failure)));
});

test("accepts a declared relative dependency and its subpaths", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": [
			'import type { Shape } from "../document/contract.ts";',
			'import { helper, sub } from "../document/index.ts";',
			"export const value = helper + sub;",
			"export type Value = Shape;",
		].join("\n"),
		"src/core/document/contract.ts": "export interface Shape {}\n",
		"src/core/document/index.ts": 'export { helper, sub } from "./document-path.ts";\n',
		"src/core/document/document-path.ts": "export const helper = 1;\nexport const sub = 1;\n",
	});
	assert.deepEqual(violations(root), []);
});

test("accepts a declared package and its subpaths but not its prefix neighbours", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": [
			'import { Type } from "@earendil-works/pi-coding-agent";',
			'import { nested } from "@earendil-works/pi-coding-agent/nested";',
			"export const value = Type ?? nested;",
		].join("\n"),
	});
	assert.deepEqual(violations(root), []);

	const bad = await fixture(t, {
		"src/core/projection/impl.ts":
			'import { other } from "@earendil-works/pi-coding-agent-extra";\nexport const value = other;\n',
	});
	const found = violations(bad);
	assert.equal(found.length, 1);
	assert.match(found[0], /may reach only:/);
});

test("rejects Node builtins in a browser-safe component", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": 'import { join } from "node:path";\nexport const path = join("a", "b");\n',
	});
	// The component table and the layer table both refuse it; the two gates
	// overlap on purpose, because either one alone would have a hole.
	const found = violations(root);
	assert.equal(found.length, 2);
	assert.ok(found.some((failure) => /browser-safe and may not reach Node builtins/.test(failure)));
	assert.ok(found.some((failure) => /the core layer is browser-safe/.test(failure)));
});

test("allows Node builtins only where the component opts in", async (t) => {
	const root = await fixture(t, {
		"src/host/session-runtime/manager.ts": 'import { join } from "node:path";\nexport const path = join("a", "b");\n',
	});
	assert.deepEqual(violations(root), []);
});

test("gates the ViewModel component: public entry, core-only world", async (t) => {
	const privateRoot = await fixture(t, {
		"src/viewmodel/projection.ts": "export const project = 1;\n",
		"web/src/features/Consumer.tsx":
			'import { project } from "../../../src/viewmodel/projection.ts";\nexport const Consumer = () => project;\n',
	});
	assert.match(violations(privateRoot)[0], /ViewModel internals are private/);

	const reactRoot = await fixture(t, {
		"src/viewmodel/projection.ts": 'import { useState } from "react";\nexport const project = useState;\n',
	});
	assert.match(violations(reactRoot)[0], /ViewModel may reach only/);

	const coreRoot = await fixture(t, {
		"src/viewmodel/index.ts":
			'import type { Document } from "../core/protocol/contract.ts";\nexport type D = Document;\n',
		"src/viewmodel/projection.ts":
			'import type { Document } from "../core/protocol/contract.ts";\nexport const project = (d: Document) => d;\n',
	});
	assert.deepEqual(violations(coreRoot), []);
});

test("rejects a private import from a .tsx consumer", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"web/src/features/Consumer.tsx":
			'import { value } from "../../../src/core/projection/impl.ts";\nexport const Consumer = () => value;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /Consumer\.tsx/);
});

test("ignores imports written inside comments, strings, templates, and regexes", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": [
			'// import { value } from "../core/projection/impl.ts";',
			"/* export { value } from '../core/projection/impl.ts'; */",
			'const text = "import x from \\"../core/projection/impl.ts\\"";',
			"const template = `import '../core/projection/impl.ts'`;",
			'const pattern = /from "\\.\\.\\/core\\/projection\\/impl\\.ts"/;',
			"export const consumer = text + template + pattern.source;",
		].join("\n"),
	});
	assert.deepEqual(violations(root), []);
});

test("scanner reads every module-specifier form", () => {
	const source = [
		'import { a } from "./a.ts";',
		'import type { B } from "./b.ts";',
		'import "./side.ts";',
		'export * from "./c.ts";',
		'export type { D } from "./d.ts";',
		'import e = require("./e.ts");',
		'const f = import("./f.ts");',
		"// import './comment.ts'",
		'const text = "from \'./string.ts\'";',
		"const template = `./template.ts`;",
		"const pattern = /from '\\.\\/regex\\.ts'/;",
	].join("\n");
	assert.deepEqual(importSpecifiers(source), [
		"./a.ts",
		"./b.ts",
		"./side.ts",
		"./c.ts",
		"./d.ts",
		"./e.ts",
		"./f.ts",
	]);
});

test("rejects a standalone require of a private file", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": 'const value = require("../core/projection/impl.ts");\nexport const consumer = value;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /internals are private/);
});

test("rejects a standalone require of an undeclared package", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": 'const helper = require("undeclared-package");\nexport const value = helper;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /Entry projection may reach only:/);
});

test("ignores require in comments, strings, templates, and method calls", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": [
			'// require("../core/projection/impl.ts")',
			'const text = \'require("../core/projection/impl.ts")\';',
			"const template = `require('../core/projection/impl.ts')`;",
			"const obj = { require: () => 1 };",
			'obj.require("../core/projection/impl.ts");',
			"export const consumer = text + template;",
		].join("\n"),
	});
	assert.deepEqual(violations(root), []);
});

test("finds an executable import inside a template interpolation", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": [
			'const ignored = `import x from "../core/projection/impl.ts"`;',
			'const executed = `${import("../core/projection/impl.ts")}`;',
			"export const consumer = [ignored, executed];",
		].join("\n"),
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /internals are private/);
});

test("finds an import in a nested template interpolation", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": [
			"const nested = `${`text import('./ignored.ts')` + import('../core/projection/impl.ts')}`;",
			"export const consumer = nested;",
		].join("\n"),
	});
	assert.equal(violations(root).length, 1);
});

test("reads a long import clause without a token cap", async (t) => {
	const names = Array.from({ length: 80 }, (_, index) => `name${index}`).join(", ");
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": `import { ${names} } from "../core/projection/impl.ts";\nexport const consumer = name0;\n`,
	});
	assert.equal(violations(root).length, 1);
});

test("reads a long re-export clause without a token cap", async (t) => {
	const names = Array.from({ length: 80 }, (_, index) => `name${index}`).join(", ");
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": `export { ${names} } from "../core/projection/impl.ts";\n`,
	});
	assert.equal(violations(root).length, 1);
});

test("does not read a value export into the next statement's import", () => {
	assert.deepEqual(
		importSpecifiers('export const value = 1\nexport { other } from "./other.ts";\n'),
		["./other.ts"],
	);
});

test("decodes escaped module specifiers", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": [
			'import { value } from "../core/projection/impl\\u002Ets";',
			"export const consumer = value;",
		].join("\n"),
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /internals are private/);
});

test("decodes hexadecimal and line-continuation escapes", () => {
	assert.deepEqual(importSpecifiers('import { a } from "./a\\x2Ets";'), ["./a.ts"]);
	assert.deepEqual(importSpecifiers('import { b } from "./b\\\nts";'), ["./bts"]);
	assert.deepEqual(importSpecifiers('import { c } from "./c\\u{2E}ts";'), ["./c.ts"]);
});

test("rejects an upward layer import", async (t) => {
	const coreToHost = await fixture(t, {
		"src/core/bad.ts": 'import { socket } from "../host/daemon-socket.ts";\nexport const value = socket;\n',
		"src/host/daemon-socket.ts": "export const socket = 1;\n",
	});
	const found = violations(coreToHost);
	assert.equal(found.length, 1);
	assert.match(found[0], /the core layer may not reach the host layer/);

	// `core` names no importable layer, so the ViewModel is out of reach too.
	const coreToViewmodel = await fixture(t, {
		"src/core/bad.ts": 'import { project } from "../viewmodel/index.ts";\nexport const value = project;\n',
	});
	assert.match(violations(coreToViewmodel)[0], /the core layer may not reach the viewmodel layer/);
});

test("rejects the browser client reaching the host layer", async (t) => {
	const root = await fixture(t, {
		"src/host/daemon.ts": "export const daemon = 1;\n",
		"web/src/features/Consumer.tsx":
			'import { daemon } from "../../../src/host/daemon.ts";\nexport const Consumer = () => daemon;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /the web layer may not reach the host layer/);
});

test("accepts the host layer and the browser client reaching the pure layers", async (t) => {
	const root = await fixture(t, {
		// `git-stamp` is one of the layer modules `core` declares, and the one the
		// ViewModel component also names, so the case pins the layer rule alone.
		"src/core/git-stamp.ts": "export const stamp = 1;\n",
		"src/viewmodel/index.ts": 'export { stamp as projection } from "../core/git-stamp.ts";\n',
		"src/host/worker.ts": [
			'import { stamp } from "../core/git-stamp.ts";',
			'import { projection } from "../viewmodel/index.ts";',
			"export const worker = stamp + projection;",
		].join("\n"),
		"web/src/features/Consumer.tsx": [
			'import { stamp } from "../../../src/core/git-stamp.ts";',
			'import { projection } from "../../../src/viewmodel/index.ts";',
			"export const Consumer = () => stamp + projection;",
		].join("\n"),
	});
	assert.deepEqual(violations(root), []);
});

test("rejects a cross-layer import of an undeclared layer module", async (t) => {
	// A module at a layer's root is not reachable just by existing: `core`
	// declares its surface, so a new `core/helper.ts` stays private until the
	// table names it. The layer entry and a component door remain importable.
	const root = await fixture(t, {
		"src/core/helper.ts": "export const helper = 1;\n",
		"src/host/consumer.ts": 'import { helper } from "../core/helper.ts";\nexport const value = helper;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /core declares no layer module "helper"/);
});

test("accepts the layer entry and a component door across layers", async (t) => {
	const root = await fixture(t, {
		"src/core/index.ts": 'export { helper } from "./helper.ts";\n',
		"src/core/helper.ts": "export const helper = 1;\n",
		"src/core/document/contract.ts": "export interface Shape {}\n",
		"src/host/consumer.ts": [
			'import { helper } from "../core/index.ts";',
			'import type { Shape } from "../core/document/contract.ts";',
			"export const value = helper;\n",
			"export type Value = Shape;",
		].join("\n"),
	});
	assert.deepEqual(violations(root), []);
});

test("rejects Node builtins in a pure layer, wherever the file is", async (t) => {
	const root = await fixture(t, {
		"src/core/paths.ts": 'import { join } from "node:path";\nexport const path = join("a", "b");\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /the core layer is browser-safe and may not reach Node builtins/);
});

test("allows Node builtins in the host layer", async (t) => {
	const root = await fixture(t, {
		"src/host/worker.ts": 'import { join } from "node:path";\nexport const path = join("a", "b");\n',
	});
	assert.deepEqual(violations(root), []);
});

test("rejects an undeclared directory in a component root", async (t) => {
	const root = await fixture(t, {
		"src/host/widgets/impl.ts": "export const widget = 1;\n",
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/host\/widgets is not a declared component/);
});

test("accepts plain files in a component root and modules outside one", async (t) => {
	const root = await fixture(t, {
		"src/host/worker.ts": "export const worker = 1;\n",
		"web/src/render/markdown.ts": "export const markdown = 1;\n",
	});
	assert.deepEqual(violations(root), []);
});

test("rejects a component whose declared door is missing", async (t) => {
	const root = await fixture(t, { "src/host/worker.ts": "export const worker = 1;\n" });
	await rm(join(root, "src", "viewmodel", "index.ts"));
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/viewmodel\/index\.ts is missing — ViewModel declares it as a public entry/);
});

test("accepts a public entry re-exporting a declared module", async (t) => {
	// `worker-local` is one of the Worker's declared public modules: the
	// deployment seam, not a capability the entry happens to see.
	const root = await fixture(t, {
		"src/host/worker/index.ts": 'export { createLocalWorker } from "./worker-local.ts";\n',
	});
	assert.deepEqual(violations(root), []);
});

test("rejects a public entry re-exporting an undeclared module", async (t) => {
	// The capability modules stay private: adding one to the barrel is how a
	// narrow internal seam would otherwise become a public surface.
	const root = await fixture(t, {
		"src/host/worker/index.ts": 'export { createAgentCoordinator } from "./agent-coordinator.ts";\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/host\/worker\/index\.ts re-exports "\.\/agent-coordinator\.ts"/);
	assert.match(found[0], /Worker declares only/);
});

test("rejects a declared public module that no longer exists", async (t) => {
	const root = await fixture(t, {});
	await rm(join(root, "src", "host", "worker", "worker-local.ts"));
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/host\/worker\/worker-local\.ts is missing — Worker declares it as a public module/);
});

test("rejects an outside import of a Worker capability module", async (t) => {
	// The capability modules are internal seams: a caller outside the component
	// reaches the Worker through its entry, or the type-only contract.
	const root = await fixture(t, {
		"src/host/worker/agent-coordinator.ts": "export const coordinator = 1;\n",
		"src/host/consumer.ts":
			'import { coordinator } from "./worker/agent-coordinator.ts";\nexport const consumer = coordinator;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/host\/consumer\.ts imports "\.\/worker\/agent-coordinator\.ts"/);
	assert.match(found[0], /Worker internals are private/);
});

test("rejects a Transport entry re-exporting its private decoder", async (t) => {
	// The decoder turns an untrusted frame into a message; a caller reaches it
	// through `Connection`, never by name from the entry.
	const root = await fixture(t, {
		"src/host/transport/decode.ts": "export const decodeClientFrame = () => {};\n",
		"src/host/transport/index.ts": 'export { decodeClientFrame } from "./decode.ts";\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/host\/transport\/index\.ts re-exports "\.\/decode\.ts"/);
	assert.match(found[0], /Transport declares only/);
});

test("rejects an Entry projection entry re-exporting its private conversion", async (t) => {
	// The conversion reads pi's on-disk entry shapes; the entry promises the
	// transitions and lifecycle types, not the reader.
	const root = await fixture(t, {
		"src/core/projection/convert.ts": "export const convert = 1;\n",
		"src/core/projection/index.ts": 'export { convert } from "./convert.ts";\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/core\/projection\/index\.ts re-exports "\.\/convert\.ts"/);
	assert.match(found[0], /Entry projection declares only/);
});

test("rejects a ViewModel entry re-exporting a private module", async (t) => {
	// A new projection helper becomes public only by naming it in the table: the
	// entry is the projection's surface, not a barrel over every file beside it.
	const root = await fixture(t, {
		"src/viewmodel/internal.ts": "export const helper = 1;\n",
		"src/viewmodel/index.ts": 'export { helper } from "./internal.ts";\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/viewmodel\/index\.ts re-exports "\.\/internal\.ts"/);
	assert.match(found[0], /ViewModel declares only/);
});

test("rejects a host entry re-exporting a private module", async (t) => {
	// Each host component names the modules its entry wraps. A file beside them
	// is an implementation detail until that table says otherwise, so adding it
	// to the barrel is a decision, not an accident.
	const cases = [
		["src/host/session-runtime", "manager.ts", "createManager", "Session runtime"],
		["src/host/git-stamps", "observation.ts", "createObservationQueue", "Git stamps"],
		["src/host/agent-control", "tools.ts", "createAgentTools", "Agent control"],
		["src/host/listings", "locations.ts", "createLocationStore", "Session listings"],
		["src/host/repository", "state.ts", "parseSnapshotState", "Repository reads"],
		["src/host/storage", "realpath.ts", "realpathOrSelf", "Session storage"],
	];
	for (const [directory, file, symbol, name] of cases) {
		const root = await fixture(t, {
			[`${directory}/${file}`]: `export const ${symbol} = 1;\n`,
			[`${directory}/index.ts`]: `export { ${symbol} } from "./${file}";\n`,
		});
		const found = violations(root);
		assert.equal(found.length, 1, name);
		assert.match(found[0], new RegExp(`${directory.replaceAll("/", "\\/")}\\/index\\.ts re-exports`));
		assert.match(found[0], new RegExp(`${name} declares only`));
	}
});

test("rejects a Protocol entry re-exporting its private push table", async (t) => {
	// `pushes.ts` narrows parsed frames for the client; it is not part of the
	// envelopes, limits, decoders, codec, or client the entry promises.
	const root = await fixture(t, {
		"src/core/protocol/pushes.ts": "export const kinds = {};\n",
		"src/core/protocol/index.ts": 'export { kinds } from "./pushes.ts";\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/core\/protocol\/index\.ts re-exports "\.\/pushes\.ts"/);
	assert.match(found[0], /Protocol declares only/);
});

test("rejects a Document entry re-exporting a private module", async (t) => {
	// The entry promises the model, its transformations, the path grammar, and
	// the seal check; a helper beside them becomes public only by being named.
	const root = await fixture(t, {
		"src/core/document/internal.ts": "export const helper = 1;\n",
		"src/core/document/index.ts": 'export { helper } from "./internal.ts";\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/core\/document\/index\.ts re-exports "\.\/internal\.ts"/);
	assert.match(found[0], /Document declares only/);
});

test("rejects a Replication entry re-exporting a private module", async (t) => {
	// Cache decode and record builders are policy internals: the entry promises
	// the replica, sync planning, lazy demand, and the store seam.
	const root = await fixture(t, {
		"src/core/replication/internal.ts": "export const helper = 1;\n",
		"src/core/replication/index.ts": 'export { helper } from "./internal.ts";\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /src\/core\/replication\/index\.ts re-exports "\.\/internal\.ts"/);
	assert.match(found[0], /Replication declares only/);
});

test("rejects a browser component door re-exporting a module it does not declare", async (t) => {
	// Each browser component names the modules its doors wrap. The socket
	// pipeline, the boot policy, the reactor, and an adapter's internals are
	// implementation: adding one to a barrel is a decision, not an accident.
	const cases = [
		["web/src/infra/session", "reactor-internal.ts", "internal", "Browser Session"],
		["web/src/infra/net", "socket-internal.ts", "internal", "Browser transport"],
		["web/src/infra/state", "slice-internal.ts", "internal", "Browser state"],
		["web/src/infra/persist", "idb-internal.ts", "internal", "Browser persistence"],
	];
	for (const [directory, file, symbol, name] of cases) {
		const root = await fixture(t, {
			[`${directory}/${file}`]: `export const ${symbol} = 1;\n`,
			[`${directory}/index.ts`]: `export { ${symbol} } from "./${file}";\n`,
		});
		const found = violations(root);
		assert.equal(found.length, 1, `${name}: ${found.join("; ")}`);
		assert.match(found[0], new RegExp(`${name} declares only`));
	}
});

test("rejects a DOM-free door re-exporting a JSX module", async (t) => {
	// The store must stay importable from Node tests without a JSX setting. The
	// React binding belongs in `react.ts`; putting it in the DOM-free door is the
	// mistake the rule catches, and the same re-export through `react.ts` is fine.
	const domFree = await fixture(t, {
		"web/src/infra/state/index.ts": 'export { useStore } from "./store.tsx";\n',
	});
	const found = violations(domFree);
	assert.equal(found.length, 1);
	assert.match(found[0], /web\/src\/infra\/state\/index\.ts re-exports "\.\/store\.tsx"/);
	assert.match(found[0], /index\.ts DOM-free/);

	const reactDoor = await fixture(t, {
		"web/src/infra/state/react.ts": 'export { useStore } from "./store.tsx";\n',
	});
	assert.deepEqual(violations(reactDoor), []);
});

test("rejects a layer importing a package entry point", async (t) => {
	// Resolving the path lands on `src/index.ts`, outside every layer, so only a
	// named entry point can catch the barrel that re-exports the ViewModel.
	const root = await fixture(t, {
		"src/index.ts": 'export * from "./viewmodel/index.ts";\n',
		"src/core/bad.ts": 'import { project } from "../index.ts";\nexport const value = project;\n',
	});
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /the core layer may not import a package entry point/);
});

test("accepts a shared leaf outside every layer", async (t) => {
	const root = await fixture(t, {
		"src/version.ts": "export const version = 1;\n",
		"src/host/worker.ts": 'import { version } from "../version.ts";\nexport const worker = version;\n',
	});
	assert.deepEqual(violations(root), []);
});

test("rejects a layer importing its own aggregate barrel", async (t) => {
	// `src/core/index.ts` re-exports every core component, so resolving through
	// it stays inside the core layer and the direction rule cannot see that the
	// file reached (for example) the concrete protocol client behind the barrel.
	const root = await fixture(t, {
		"src/core/index.ts": 'export * from "./protocol/index.ts";\n',
		"src/core/protocol/index.ts": "export const BridgeClient = 1;\n",
		"src/core/replication/sync.ts":
			'import { BridgeClient } from "../index.ts";\nexport const value = BridgeClient;\n',
	});
	const found = violations(root).filter((failure) => /aggregate barrel/.test(failure));
	assert.equal(found.length, 1);
	assert.match(found[0], /the core layer may not import its own aggregate barrel/);
});

test("the CLI reports the fixture failures and exits non-zero", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts": 'import { value } from "../core/projection/impl.ts";\nexport const consumer = value;\n',
	});
	const result = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Component boundary violations:/);
	assert.match(result.stderr, /internals are private/);
});

test("the CLI accepts a clean fixture root", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/index.ts": "export const value = 1;\n",
	});
	const result = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
});
