#!/usr/bin/env node
// Make every component's private files unreachable except through its door.
//
// The component table in `check-bridge-boundaries.mjs` already says which
// modules a component publishes; this check turns that table into a lint rule
// so an import of a private file fails `npm run check` as a lint error with the
// import's location, instead of only as a boundary-scan line. TypeScript cannot
// express the rule:
// project references confine a component's files to one project, and inside a
// project every file is visible (`docs/adr/0025-component-doors-and-the-compiler.md`).
//
// The rule matches specifier text, not resolved paths, so it needs one glob per
// component directory (`**/document/*`) with the declared entries negated.
// Self-imports are written `./document.ts` and match no directory glob, which
// is what keeps a component free to reach its own files. Test files are outside
// the rule: their sanctioned doors stay the boundary scan's business.
//
// The configuration lives in memory instead of a generated file. Biome applies
// the last matching override's rule options, so per-component overrides would
// silently collapse into one; a single rule with every pattern is both correct
// and impossible to drift from the table, because it is built from the table on
// every run.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryFileSystem, Workspace, main } from "@biomejs/wasm-nodejs";
import { createComponents } from "./check-bridge-boundaries.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_ROOT = join(ROOT, "packages", "bridge");
const RULE = "lint/style/noRestrictedImports";

/** A component is identified by its directory name, the only stable part of a
 * specifier that reaches into it. */
function directoryName(component) {
	return component.directory.split(/[\\/]/).at(-1);
}

/** The glob group that makes one component's private files unreachable.
 * Biome matches the specifier as written, so relative depth cannot be part of
 * the pattern: the directory name is the only stable part. */
function patternFor(component) {
	const door = `**/${directoryName(component)}/*`;
	const entries = [...component.publicEntries].map((entry) => `!${door.slice(0, -1)}${entry}`);
	return { group: [door, ...entries], message: `${component.name} internals are private; import a declared entry.` };
}

/** Reject a table this rule cannot express: two components with the same
 * directory name would each negate the other's door, and a declared entry that
 * is not a file in the directory would negate a path the rule never sees. */
export function checkDoorTable(components) {
	const failures = [];
	const seen = new Map();
	for (const component of components) {
		const name = directoryName(component);
		const owner = seen.get(name);
		if (owner !== undefined) failures.push(`${component.name}: shares the directory name "${name}" with ${owner}`);
		else seen.set(name, component.name);
		for (const entry of component.publicEntries) {
			if (!readdirSync(component.directory).includes(entry)) {
				failures.push(`${component.name}: declared entry "${entry}" is not a file in its directory`);
			}
		}
	}
	return failures;
}

/** Everything the rule needs, built from the component table. */
export function doorConfiguration(components) {
	return {
		linter: {
			enabled: true,
			rules: { style: { noRestrictedImports: { level: "error", options: { patterns: components.map(patternFor) } } } },
		},
	};
}

/** Production sources the rule covers. Tests are the boundary scan's: it holds
 * their sanctioned doors, which a specifier glob cannot express. */
export function doorSources(packageRoot = PACKAGE_ROOT) {
	const files = [];
	const walk = (directory) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) files.push(path);
		}
	};
	for (const root of [join(packageRoot, "src"), join(packageRoot, "web", "src")]) walk(root);
	return files;
}

/** Line and column of a byte offset, 1-based, for a diagnostic report. */
function positionAt(text, offset) {
	const before = Buffer.from(text, "utf8").subarray(0, offset).toString("utf8");
	const line = before.split("\n").length;
	return `${line}:${before.length - before.lastIndexOf("\n")}`;
}

/** Run the rule over `files` (relative path and content) and return its
 * violations. Exported so the test runs the configuration the gate runs. */
export function findDoorViolations({ root, components, files }) {
	main();
	const workspace = Workspace.withFileSystem(new MemoryFileSystem());
	try {
		const { projectKey } = workspace.openProject({ path: root, openUninitialized: true });
		workspace.updateSettings({ projectKey, configuration: doorConfiguration(components), workspaceDirectory: "./" });
		const violations = [];
		for (const { path, content } of files) {
			workspace.openFile({ projectKey, path, content: { type: "fromClient", content, version: 0 } });
			try {
				const { diagnostics } = workspace.pullDiagnostics({
					projectKey,
					path,
					categories: ["lint"],
					pullCodeActions: false,
				});
				for (const diagnostic of diagnostics) {
					if (diagnostic.category !== RULE) continue;
					const [offset] = diagnostic.location.span ?? [];
					const where = offset === undefined ? path : `${path}:${positionAt(content, offset)}`;
					violations.push(`${where} ${diagnostic.description}`);
				}
			} finally {
				workspace.closeFile({ projectKey, path });
			}
		}
		return violations;
	} finally {
		workspace.free();
	}
}

/** Check the repository. Returns the failures as messages; an empty list means
 * every component file outside a door is private. */
export function checkBridgeDoors({ root = ROOT, packageRoot = PACKAGE_ROOT } = {}) {
	const components = createComponents(packageRoot);
	const tableFailures = checkDoorTable(components);
	if (tableFailures.length > 0) return tableFailures;
	const files = doorSources(packageRoot).map((path) => ({
		path: path.slice(root.length + 1),
		content: readFileSync(path, "utf8"),
	}));
	return findDoorViolations({ root, components, files });
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	const failures = checkBridgeDoors();
	if (failures.length > 0) {
		for (const failure of failures) console.error(failure);
		console.error(`\n${failures.length} component door violation(s).`);
		process.exit(1);
	}
	console.log(`packages/bridge: component doors are closed.`);
}
