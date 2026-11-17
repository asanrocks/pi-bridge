// Tests for the component boundary gate (scripts/check-bridge-boundaries.mjs).
//
// Each case builds a package tree in a temp directory and runs the same
// `checkBoundaries` the repository gate runs. The fixtures pin both directions:
// private imports from outside a component, and a component reaching an
// undeclared dependency. A scanner case pins that comments, strings, and
// regexes cannot manufacture an import.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkBoundaries, createComponents, importSpecifiers } from "./check-bridge-boundaries.mjs";

const script = fileURLToPath(new URL("./check-bridge-boundaries.mjs", import.meta.url));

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
		"packages/bridge/src/core/projection",
		"packages/bridge/src/host/session-runtime",
		"packages/bridge/src/host/listings",
		"packages/bridge/src/viewmodel",
		"packages/bridge/web/src/infra/session",
	]) {
		await mkdir(join(root, directory), { recursive: true });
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

test("rejects a private import reached by a sibling-directory prefix", async (t) => {
	// `projection-extra` shares the component directory's prefix but is not part
	// of it; a string prefix check would either block it or let it through.
	const root = await fixture(t, {
		"src/core/projection-extra/impl.ts": "export const value = 1;\n",
		"src/host/consumer.ts":
			'import { value } from "../core/projection-extra/impl.ts";\nexport const consumer = value;\n',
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
		"src/core/projection/index.ts": 'export { value } from "./impl.ts";\n',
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

test("accepts a declared relative dependency and its subpaths", async (t) => {
	const root = await fixture(t, {
		"src/core/projection/impl.ts": [
			'import { helper } from "../document.ts";',
			'import { sub } from "../document-path.ts";',
			"export const value = helper + sub;",
		].join("\n"),
		"src/core/document.ts": "export const helper = 1;\n",
		"src/core/document-path.ts": "export const sub = 1;\n",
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
	const found = violations(root);
	assert.equal(found.length, 1);
	assert.match(found[0], /browser-safe and may not reach Node builtins/);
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
		"src/viewmodel/index.ts": 'import type { Document } from "../core/types.ts";\nexport type D = Document;\n',
		"src/viewmodel/projection.ts": 'import type { Document } from "../core/types.ts";\nexport const project = (d: Document) => d;\n',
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
