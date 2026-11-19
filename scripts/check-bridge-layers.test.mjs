#!/usr/bin/env node
// Tests for the bridge layer partition check, and for the resolution error the
// partition exists to produce.
//
// The fixtures copy the shape of `packages/bridge/tsconfig.<layer>.json` rather
// than its contents: the point is that the *mechanism* (composite project
// references, disjoint includes) turns a cross-layer import into an error, so a
// future edit cannot keep the configs while losing the enforcement.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { TSC_PATH, checkLayerBindings, checkLayerGraph } from "./check-bridge-layers.mjs";

const FIXTURES = mkdtempSync(join(tmpdir(), "pi-bridge-layers-test-"));
after(() => rmSync(FIXTURES, { recursive: true, force: true }));

function write(root, path, contents) {
	const file = join(root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, contents);
}

function writeJson(root, path, value) {
	write(root, path, `${JSON.stringify(value, null, 2)}\n`);
}

/** A package root shaped like `packages/bridge`: one project per layer, each
 * composite, plus the shared config they extend. */
function fixture(name, { layers, paths = {} }) {
	const root = join(FIXTURES, name);
	writeJson(root, "package.json", { type: "module" });
	writeJson(root, "tsconfig.layer.json", {
		compilerOptions: {
			target: "ES2024",
			module: "Node16",
			moduleResolution: "Node16",
			strict: true,
			composite: true,
			rootDir: "./src",
			outDir: "./dist",
			declaration: true,
			allowImportingTsExtensions: true,
			rewriteRelativeImportExtensions: true,
			paths,
		},
	});
	for (const layer of layers) {
		writeJson(root, `tsconfig.${layer.layer}.json`, {
			extends: "./tsconfig.layer.json",
			compilerOptions: {
				composite: layer.composite ?? true,
				tsBuildInfoFile: `./dist/${layer.layer}.tsbuildinfo`,
			},
			include: layer.include,
			references: (layer.references ?? []).map((path) => ({ path: `./tsconfig.${path}.json` })),
		});
		for (const file of layer.files ?? [`src/${layer.layer}/index.ts`]) {
			write(root, file, `export const ${layer.layer} = 1;\n`);
		}
	}
	return root;
}

/** The layer fixture the repository itself uses: one directory per layer, with
 * the shared model door between the pure layers and the placements, plus the
 * package entries the shell project owns by name. */
const repositoryLayers = () => [
	{ layer: "core", references: [], include: ["src/core/**/*.ts"], files: ["src/core/index.ts"] },
	{
		layer: "viewmodel",
		references: ["core"],
		include: ["src/viewmodel/**/*.ts"],
		files: ["src/viewmodel/index.ts"],
	},
	{
		layer: "model",
		// The browser-safe package entry is compiled here, not by the Node
		// project: an entry must be checked in the environment it is published for.
		references: ["core", "viewmodel"],
		include: ["src/model/**/*.ts", "src/index.ts"],
		files: ["src/model/index.ts", "src/index.ts"],
	},
	{ layer: "host", references: ["core", "viewmodel"], include: ["src/host/**/*.ts"], files: ["src/host/index.ts"] },
	{
		layer: "shell",
		references: ["core", "viewmodel", "model", "host"],
		include: ["src/node.ts", "src/cli.ts", "src/cli-args.ts", "src/cli-banner.ts"],
		files: ["src/node.ts", "src/cli.ts", "src/cli-args.ts", "src/cli-banner.ts"],
	},
];

describe("the repository's layer partition", () => {
	test("is disjoint, ordered, and composite", () => {
		assert.deepEqual(checkLayerGraph(join(import.meta.dirname, "..", "packages", "bridge")), []);
	});
});

describe("the partition check", () => {
	test("accepts a partition that covers every source file once", () => {
		assert.deepEqual(checkLayerGraph(fixture("clean", { layers: repositoryLayers() })), []);
	});

	test("rejects a file listed by two projects", () => {
		const layers = repositoryLayers();
		// A second include on the core project claims a file the viewmodel
		// project already covers, which is how a partition stops being disjoint.
		layers[0].include.push("src/viewmodel/shared.ts");
		layers[0].files = ["src/core/index.ts", "src/viewmodel/shared.ts"];
		const failures = checkLayerGraph(fixture("overlap", { layers }));
		assert.equal(failures.length, 1);
		assert.match(failures[0], /src\/viewmodel\/shared\.ts: listed by core and viewmodel/);
	});

	test("rejects a file no project lists", () => {
		const layers = repositoryLayers();
		layers[0].files = ["src/core/index.ts", "src/core/orphan.ts"];
		const root = fixture("orphan", { layers });
		write(root, "src/loose.ts", "export const loose = 1;\n");
		const failures = checkLayerGraph(root);
		assert.equal(failures.length, 1);
		assert.match(failures[0], /src\/loose\.ts: listed by no layer project/);
	});

	test("rejects a reference to a layer above", () => {
		const layers = repositoryLayers();
		layers[0].references = ["host"];
		const failures = checkLayerGraph(fixture("upward", { layers }));
		assert.equal(failures.length, 1);
		assert.match(failures[0], /tsconfig\.core\.json: references host, which is not a lower layer/);
	});

	test("rejects a missing reference", () => {
		const layers = repositoryLayers();
		// `host` sits at index 3 now that the shared model owns index 2.
		layers[3].references = ["core"];
		const failures = checkLayerGraph(fixture("missing", { layers }));
		assert.equal(failures.length, 1);
		assert.match(failures[0], /tsconfig\.host\.json: missing reference to viewmodel/);
	});

	test("rejects the browser-safe entry owned by the Node project", () => {
		const layers = repositoryLayers();
		// Moving the `.` entry back under the Node project would compile it with
		// Node's `types`, which is where a DOM-free browser surface stops being a
		// property of the build.
		layers[2].include = ["src/model/**/*.ts"];
		layers[2].files = ["src/model/index.ts"];
		layers[4].include.push("src/index.ts");
		layers[4].files.push("src/index.ts");
		const failures = checkLayerGraph(fixture("entry-in-shell", { layers }));
		assert.equal(failures.length, 1);
		assert.match(
			failures[0],
			/src\/index\.ts: is a browser-safe entry but tsconfig\.shell\.json lists it/,
		);
	});

	test("rejects a manifest layer that claims more than the compiler grants", () => {
		// The host project references core and viewmodel; a manifest that also
		// allows `model` would bless an import the compiler refuses.
		const failures = checkLayerBindings([{ name: "host", mayImport: ["core", "viewmodel", "model"] }]);
		assert.equal(failures.length, 1);
		assert.match(failures[0], /manifest: the host layer may import model/);
	});

	test("rejects a project reference the manifest does not allow", () => {
		const failures = checkLayerBindings([{ name: "host", mayImport: [] }]);
		assert.equal(failures.length, 2);
		assert.match(failures[0], /tsconfig\.host\.json references core, but the host layer's mayImport omits it/);
	});

	test("rejects a project that is not composite", () => {
		const layers = repositoryLayers();
		layers[1].composite = false;
		const failures = checkLayerGraph(fixture("not-composite", { layers }));
		assert.equal(failures.length, 1);
		assert.match(failures[0], /tsconfig\.viewmodel\.json: must set "composite": true/);
	});

	test("rejects a package path that resolves to sources", () => {
		const root = fixture("paths", {
			layers: repositoryLayers(),
			paths: { "@earendil-works/pi-ai": ["../ai/src/index.ts"] },
		});
		const failures = checkLayerGraph(root);
		assert.equal(failures.length, 1);
		assert.match(failures[0], /@earendil-works\/pi-ai resolves to \.\.\/ai\/src\/index\.ts, which is not a declaration/);
	});
});

describe("the resolution error the partition relies on", () => {
	const tsc = (configPath) =>
		spawnSync(
			process.execPath,
			[TSC_PATH, "-p", configPath, "--noEmit", "--pretty", "false", "--tsBuildInfoFile", `${configPath}.tsbuildinfo`],
			{ encoding: "utf8" },
		);

	test("rejects an import from a project to its unreferenced neighbour", () => {
		const root = fixture("tsc-illegal", { layers: repositoryLayers() });
		write(root, "src/core/index.ts", 'import { viewmodel } from "../viewmodel/index.ts";\nexport const core = viewmodel;\n');
		const result = tsc(join(root, "tsconfig.core.json"));
		const output = `${result.stdout}${result.stderr}`;
		assert.notEqual(result.status, 0);
		assert.match(output, /not listed within the file list of project/);
		assert.match(output, /viewmodel\/index\.ts/);
	});

	test("does not confine a referenced project's private files", () => {
		// A reference makes the import legal and exposes every file the referenced
		// project lists, private ones included: a file inside a project list is not
		// "outside" that list. Two components in one layer are one project, so they
		// are even less confined. This is why component doors stay in
		// `scripts/check-bridge-boundaries.mjs` (ADR 25); the test pins the limit so
		// a TypeScript change that would confine them is noticed.
		const root = fixture("tsc-referenced-private", { layers: repositoryLayers() });
		write(root, "src/core/private.ts", "export const secret = 1;\n");
		write(
			root,
			"src/viewmodel/index.ts",
			'import { secret } from "../core/private.ts";\nexport const viewmodel = secret;\n',
		);
		const result = spawnSync(process.execPath, [TSC_PATH, "-b", join(root, "tsconfig.viewmodel.json")], {
			encoding: "utf8",
		});
		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
	});

	test("accepts an import in the referenced direction", () => {
		const root = fixture("tsc-legal", { layers: repositoryLayers() });
		write(root, "src/viewmodel/index.ts", 'import { core } from "../core/index.ts";\nexport const viewmodel = core;\n');
		// A referenced project is consumed through its declarations, so the legal
		// direction is the build (`tsc -b`), which builds the reference first.
		const result = spawnSync(process.execPath, [TSC_PATH, "-b", join(root, "tsconfig.viewmodel.json")], {
			encoding: "utf8",
		});
		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
	});
});
