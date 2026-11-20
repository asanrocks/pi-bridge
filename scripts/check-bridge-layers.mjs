#!/usr/bin/env node
// Keep the bridge's layer partition compiler-enforced.
//
// `packages/bridge/tsconfig.<layer>.json` splits `src/` into four TypeScript
// projects, which is what turns an import across layers into a resolution
// error instead of a rule only `scripts/check-bridge-boundaries.mjs` reads.
// That enforcement holds only while the projects keep their shape: a file
// listed by two projects makes the illegal import legal again, a project that
// references a higher layer lets it compile, and a non-composite project has no
// project-reference redirect to fail on.
//
// The browser project (`packages/bridge/web/tsconfig.json`) is the same
// mechanism across the environment boundary: composite, with the shared model
// as its only reference, so a browser file that names the host is `TS6307`.
// Its shape is held here for the same reason — the enforcement lives in the
// project, and a project that stops being composite stops failing.
//
// The shapes are read with `tsc --showConfig`, so this check needs neither a
// build nor the built `pi-*` declarations that `npm run check` must not
// require. Compiling the projects is another command's job: `tsc -b
// .../tsconfig.build.json` for the layers, and `check:bridge-web`, which builds
// the shared model because a reference is consumed through declarations.
// `check-bridge-layers.test.mjs` proves both mechanisms on fixture pairs.
import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createEnvironmentEntries, createLayers } from "./bridge-manifest.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSC = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");

/** Layer order, lowest first: a project may reference only a lower layer. The
 * expected reference sets are the partition this repository decided on, so
 * adding or dropping an edge is a decision this check reports rather than
 * absorbs. */
export const LAYERS = [
	{ layer: "core", references: [] },
	{ layer: "viewmodel", references: ["core"] },
	{ layer: "model", references: ["core", "viewmodel"] },
	{ layer: "host", references: ["core", "viewmodel"] },
	{ layer: "shell", references: ["core", "viewmodel", "model", "host"] },
];

/** The TypeScript command the gate's fixtures run. */
export const TSC_PATH = TSC;

/** Read one project as the compiler resolves it: options, the files it claims,
 * and the projects it references. `--showConfig` expands the includes without
 * resolving imports. */
function readProject(configPath) {
	const result = spawnSync(process.execPath, [TSC, "--showConfig", "-p", configPath], { encoding: "utf8" });
	const where = relative(ROOT, configPath);
	if (result.status !== 0) {
		const detail = `${result.stdout}${result.stderr}`.trim();
		return { configPath, error: `${where}: ${detail || `tsc --showConfig exited ${result.status}`}` };
	}
	let parsed;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		return { configPath, error: `${where}: --showConfig did not print JSON` };
	}
	const options = parsed.compilerOptions ?? {};
	return {
		configPath,
		options,
		files: (parsed.files ?? []).map((file) => resolve(dirname(configPath), file)),
		references: (parsed.references ?? []).map((reference) => resolve(dirname(configPath), reference.path)),
	};
}

/** Every TypeScript file under `directory`, which the projects covering it must
 * list exactly once between them. */
function sourceFiles(directory) {
	const out = [];
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const child = join(current, entry.name);
			if (entry.isDirectory()) walk(child);
			else if (/\.tsx?$/.test(entry.name)) out.push(resolve(child));
		}
	};
	walk(directory);
	return out;
}

/** The manifest's `mayImport` must be exactly the references the compiler
 * grants. It is compared against `LAYERS`, which `checkLayerGraph` has already
 * proven equal to the projects' real reference sets, so the two tables cannot
 * drift: a layer the scan allows but the compiler refuses is a rule with no
 * enforcement, and a layer the compiler allows but the scan forbids would make
 * a resolving path report as a violation. */
export function checkLayerBindings(layers) {
	const failures = [];
	const expected = new Map(LAYERS.map(({ layer, references }) => [layer, new Set(references)]));
	for (const layer of layers) {
		const references = expected.get(layer.name);
		// `web` is not in this equality for the reason its row exists: the manifest
		// states which doors the browser may name (`core` contracts through the
		// model aggregate), while its project states which placement it may reach
		// (`model` alone, transitively). `checkBrowserProject` holds that half.
		if (references === undefined) continue;
		const declared = new Set(layer.mayImport);
		for (const name of declared) {
			if (!references.has(name)) {
				failures.push(
					`manifest: the ${layer.name} layer may import ${name}, but tsconfig.${layer.name}.json does not reference it — ` +
						`a layer the scan permits must also be one the compiler permits`,
				);
			}
		}
		for (const name of references) {
			if (!declared.has(name)) {
				failures.push(
					`manifest: tsconfig.${layer.name}.json references ${name}, but the ${layer.name} layer's mayImport omits it — ` +
						`the scan would refuse a path the compiler resolves`,
				);
			}
		}
	}
	return failures;
}

/** Check one bridge package's layer partition. Returns the failures as
 * messages; an empty list means the partition is sound. */
export function checkLayerGraph(packageRoot) {
	const failures = [];
	const configPath = (layer) => join(packageRoot, `tsconfig.${layer}.json`);
	const projects = LAYERS.map(({ layer }) => ({ layer, ...readProject(configPath(layer)) }));
	const entries = createEnvironmentEntries(packageRoot);
	for (const project of projects) {
		if (project.error !== undefined) failures.push(project.error);
		else if (project.options.composite !== true) {
			failures.push(`${relative(ROOT, project.configPath)}: must set "composite": true to enforce references`);
		}
	}
	if (failures.length > 0) return failures;

	const configLayer = new Map(LAYERS.map(({ layer }) => [resolve(configPath(layer)), layer]));

	for (const [index, project] of projects.entries()) {
		const allowed = new Set(LAYERS[index].references.map((layer) => resolve(configPath(layer))));
		for (const reference of project.references) {
			if (!allowed.has(reference)) {
				const named = configLayer.get(reference) ?? relative(ROOT, reference);
				failures.push(
					`${relative(ROOT, project.configPath)}: references ${named}, which is not a lower layer in the expected order`,
				);
			}
		}
		for (const required of allowed) {
			if (!project.references.includes(required)) {
				failures.push(`${relative(ROOT, project.configPath)}: missing reference to ${configLayer.get(required)}`);
			}
		}
	}

	// A file claimed by two projects removes the resolution error for that file:
	// both projects list it, so importing it is not "outside the project list".
	const claims = new Map();
	for (const project of projects) {
		for (const file of project.files) {
			const owners = claims.get(file);
			if (owners === undefined) claims.set(file, [project.layer]);
			else owners.push(project.layer);
		}
	}
	for (const [file, owners] of claims) {
		if (owners.length > 1) {
			failures.push(`${relative(ROOT, file)}: listed by ${owners.join(" and ")}, so a cross-layer import is legal again`);
		}
	}
	for (const file of sourceFiles(join(packageRoot, "src"))) {
		if (!claims.has(file)) failures.push(`${relative(ROOT, file)}: listed by no layer project`);
	}

	// Each package entry belongs to the environment it is published for (ADR
	// 26). A project is the only place an environment is stated (`lib`, `types`),
	// so listing the entry there is what makes a DOM or Node reference in it a
	// compile error rather than a review question.
	for (const entry of [...entries.browserSafe, ...entries.node]) {
		if (!existsSync(entry.file)) {
			failures.push(`${relative(ROOT, entry.file)}: declared as a package entry but missing`);
			continue;
		}
		const owners = claims.get(resolve(entry.file));
		if (owners === undefined) {
			failures.push(`${relative(ROOT, entry.file)}: listed by no layer project, so it compiles in no environment`);
			continue;
		}
		if (owners.length === 1 && owners[0] !== entry.layer) {
			failures.push(
				`${relative(ROOT, entry.file)}: is a ${entry.layer === "model" ? "browser-safe" : "Node"} entry but ` +
					`tsconfig.${owners[0]}.json lists it; an entry must compile in its own environment's project`,
			);
		}
	}

	// The manifest's layer table decides what the boundary scan allows; the
	// project references decide what the compiler allows. A layer the scan
	// permits beyond its references is a rule with no enforcement behind it, so
	// the two tables are held equal instead of maintained side by side.
	for (const failure of checkLayerBindings(createLayers(packageRoot))) failures.push(failure);

	// The layer projects must stay independent of the `pi-*` sources: a path
	// that reaches `../*/src/` would put another package's sources in the
	// program (and fail `rootDir`), while a declaration keeps them declarations.
	// `--showConfig` prints the effective option, so an override in one project
	// is caught as well as the shared config.
	const sourceTargets = new Set();
	for (const project of projects) {
		for (const failure of pathFailures(project)) sourceTargets.add(failure);
	}
	for (const failure of sourceTargets) failures.push(failure);

	return failures;
}

/** A `paths` target that reaches another package's sources puts them in the
 * program; a declaration keeps them declarations. The message is unprefixed so
 * the layer projects, which share one set of paths, report one failure. */
function pathFailures(project) {
	const failures = [];
	for (const [specifier, targets] of Object.entries(project.options.paths ?? {})) {
		for (const target of targets) {
			if (!target.endsWith(".d.ts")) {
				failures.push(`${specifier} resolves to ${target}, which is not a declaration`);
			}
		}
	}
	return failures;
}

/** The browser project must stay the boundary it exists to be. A project that is
 * not composite has no file list to be outside of, a second reference opens a
 * placement the browser may not name, and a file the project does not list is a
 * file TypeScript already pulled in — the shape that let `store.tsx` sit outside
 * its own project and a host import stay legal. */
export function checkBrowserProject(packageRoot) {
	const project = readProject(join(packageRoot, "web", "tsconfig.json"));
	if (project.error !== undefined) return [project.error];
	const where = relative(ROOT, project.configPath);
	const failures = [];

	if (project.options.composite !== true) {
		failures.push(`${where}: must set "composite": true, or a browser file that names the host compiles clean`);
	}

	const model = resolve(join(packageRoot, "tsconfig.model.json"));
	if (project.references.length !== 1 || project.references[0] !== model) {
		const found = project.references.map((reference) => relative(ROOT, reference)).join(", ");
		failures.push(`${where}: must reference tsconfig.model.json alone; found ${found || "no project"}`);
	}

	// Every browser file, and nothing else, so the composite file list is the
	// project's own sources: an unlisted file would be "outside the project list"
	// for its own importers, and a listed host file would put the host in the
	// browser program by the other route.
	const browserRoot = join(packageRoot, "web", "src");
	const listed = new Set(project.files);
	for (const file of sourceFiles(browserRoot)) {
		if (!listed.has(file)) {
			failures.push(`${relative(ROOT, file)}: is not listed by the browser project, so its own importers see it as out of project`);
		}
	}
	for (const file of project.files) {
		if (relative(browserRoot, file).startsWith("..")) {
			failures.push(`${relative(ROOT, file)}: is outside web/src, which the browser project must not claim`);
		}
	}

	for (const failure of pathFailures(project)) failures.push(`${where}: ${failure}`);
	return failures;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
	const packageRoot = join(ROOT, "packages", "bridge");
	const failures = [...checkLayerGraph(packageRoot), ...checkBrowserProject(packageRoot)];
	if (failures.length > 0) {
		for (const failure of failures) console.error(failure);
		console.error(`\n${failures.length} layer partition violation(s).`);
		process.exit(1);
	}
	console.log(`packages/bridge: ${LAYERS.length} layer projects are disjoint, ordered, and composite.`);
	console.log("packages/bridge: the browser project references the shared model and lists all of web/src.");
}
