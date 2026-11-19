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
// The shape is read with `tsc --showConfig`, so this check needs neither a
// build nor the built `pi-*` declarations that `npm run check` must not
// require. `tsc -b .../tsconfig.build.json` still enforces the resolution error
// for the real tree, and `check-bridge-layers.test.mjs` proves the mechanism on
// a fixture pair.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

/** Every TypeScript file under `src/`, which the projects must cover exactly
 * once between them. */
function sourceFiles(packageRoot) {
	const out = [];
	const walk = (directory) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const child = join(directory, entry.name);
			if (entry.isDirectory()) walk(child);
			else if (/\.tsx?$/.test(entry.name)) out.push(resolve(child));
		}
	};
	walk(join(packageRoot, "src"));
	return out;
}

/** Check one bridge package's layer partition. Returns the failures as
 * messages; an empty list means the partition is sound. */
export function checkLayerGraph(packageRoot) {
	const failures = [];
	const configPath = (layer) => join(packageRoot, `tsconfig.${layer}.json`);
	const projects = LAYERS.map(({ layer }) => ({ layer, ...readProject(configPath(layer)) }));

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
	for (const file of sourceFiles(packageRoot)) {
		if (!claims.has(file)) failures.push(`${relative(ROOT, file)}: listed by no layer project`);
	}

	// The layer projects must stay independent of the `pi-*` sources: a path
	// that reaches `../*/src/` would put another package's sources in the
	// program (and fail `rootDir`), while a declaration keeps them declarations.
	// `--showConfig` prints the effective option, so an override in one project
	// is caught as well as the shared config.
	const sourceTargets = new Set();
	for (const project of projects) {
		for (const [specifier, targets] of Object.entries(project.options.paths ?? {})) {
			for (const target of targets) {
				if (!target.endsWith(".d.ts")) {
					sourceTargets.add(`${specifier} resolves to ${target}, which is not a declaration`);
				}
			}
		}
	}
	for (const failure of sourceTargets) failures.push(failure);

	return failures;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
	const packageRoot = join(ROOT, "packages", "bridge");
	const failures = checkLayerGraph(packageRoot);
	if (failures.length > 0) {
		for (const failure of failures) console.error(failure);
		console.error(`\n${failures.length} layer partition violation(s).`);
		process.exit(1);
	}
	console.log(`packages/bridge: ${LAYERS.length} layer projects are disjoint, ordered, and composite.`);
}
