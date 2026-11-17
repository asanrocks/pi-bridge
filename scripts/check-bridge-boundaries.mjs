// Enforce every component's public entry points and dependency direction.
//
// A component boundary that only prose protects is not a boundary. Outside a
// component's directory, production code may import its public entry
// (`index.ts`) or its type-only contract (`contract.ts`); every other file in
// the directory is an implementation detail. A component that needs an
// outside world names it: `allowedDependencies` is the exhaustive list of
// non-relative imports its files may reach, so a component cannot quietly
// grow a dependency on the store, the socket, or a feature module.
//
// Tests are covered by the same rule so a cross-component test cannot grow a
// private dependency on an implementation. Each component names its sanctioned
// test doors explicitly: a test double that installs fixtures through the
// production binding path, or a unit test of a mechanism that has no public
// entry of its own.
//
// The table is the source of truth for both the directories and the messages.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const packageRoot = resolve(import.meta.dirname, "..", "packages", "bridge");
const sourceRoot = join(packageRoot, "src");
const testRoot = join(packageRoot, "test");
const webRoot = join(packageRoot, "web", "src");

const components = [
	{
		name: "Entry projection",
		directory: join(sourceRoot, "core", "projection"),
		publicEntries: new Set(["index.ts", "contract.ts"]),
		testDoors: new Set(),
		// The persisted conversion boundary and the generic Document tools it
		// composes: no host, store, socket, cache, or feature module.
		allowedDependencies: [
			"../document.ts",
			"../document-path.ts",
			"../types.ts",
			"@earendil-works/pi-coding-agent",
		],
	},
	{
		name: "Session runtime",
		directory: join(sourceRoot, "host", "session-runtime"),
		publicEntries: new Set(["index.ts", "contract.ts"]),
		testDoors: new Set([join(testRoot, "suite", "runtime-stub.ts")]),
		// Execution and the wire-safe model, plus the host seams it composes
		// today: the tool service, the observation scope, listing previews, the
		// git-stamp writer, and the process-title formatter.
		allowedDependencies: [
			"../../core/",
			"../agent-control.ts",
			"../lifecycle-scope.ts",
			"../preview.ts",
			"../git-stamp-extension.ts",
			"../process-title.ts",
		],
	},
	{
		name: "Session listings",
		directory: join(sourceRoot, "host", "listings"),
		publicEntries: new Set(["index.ts", "contract.ts"]),
		testDoors: new Set([join(testRoot, "suite", "session-locations.test.ts")]),
		allowedDependencies: [
			"../../core/",
			"../preview.ts",
			"../projects.ts",
			"../session-runtime/",
			"../worker-contract.ts",
		],
	},
	{
		name: "Browser Session",
		directory: join(webRoot, "infra", "session"),
		publicEntries: new Set(["index.ts", "contract.ts"]),
		testDoors: new Set(),
		// Pure selection and replication: the browser-safe core, and no store,
		// socket, cache adapter, or feature module. Those enter as values.
		allowedDependencies: ["../../../../src/core/", "vitest"],
	},
];

function collect(directory) {
	const files = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			files.push(...collect(join(directory, entry.name)));
		} else if (entry.isFile() && entry.name.endsWith(".ts")) {
			files.push(join(directory, entry.name));
		}
	}
	return files;
}

const specifierPattern = /\bfrom\s+["']([^"']+)["']/g;
const failures = [];
const sourceFiles = [...collect(sourceRoot), ...collect(testRoot), ...collect(webRoot)];

for (const component of components) {
	for (const file of sourceFiles) {
		// The component's own files are allowed to reach each other.
		if (file.startsWith(`${component.directory}${sep}`)) continue;
		if (component.testDoors.has(file)) continue;
		const source = readFileSync(file, "utf8");
		for (const match of source.matchAll(specifierPattern)) {
			const specifier = match[1];
			if (!specifier.startsWith(".")) continue;
			const target = resolve(join(file, ".."), specifier);
			if (!target.startsWith(component.directory)) continue;
			if (target === component.directory) continue;
			const entry = relative(component.directory, target);
			if (component.publicEntries.has(entry)) continue;
			failures.push(
				`${relative(packageRoot, file)} imports "${specifier}" — ${component.name} internals are private; ` +
					`import ${relative(packageRoot, component.directory)}/index.ts or .../contract.ts`,
			);
		}
	}
}

// Dependency direction: a component's own files may reach only its declared
// outside world. Relative entries are resolved against the component
// directory; bare entries are package prefixes. Node builtins and the pi
// packages a component executes are always allowed. Test files are included:
// a component's test harness names its own dependencies and may not borrow
// production reach.
for (const component of components) {
	const declared = component.allowedDependencies ?? [];
	const allowedPaths = declared.filter((d) => d.startsWith(".")).map((d) => resolve(component.directory, d));
	const allowedPackages = declared.filter((d) => !d.startsWith("."));
	for (const file of collect(component.directory)) {
		const source = readFileSync(file, "utf8");
		for (const match of source.matchAll(specifierPattern)) {
			const specifier = match[1];
			if (!specifier.startsWith(".")) {
				if (specifier.startsWith("node:") || specifier.startsWith("@earendil-works/")) continue;
				if (allowedPackages.some((prefix) => specifier.startsWith(prefix))) continue;
				failures.push(
					`${relative(packageRoot, file)} imports "${specifier}" — ${component.name} may reach only: ` +
						`${declared.join(", ") || "nothing"}`,
				);
				continue;
			}
			const target = resolve(join(file, ".."), specifier);
			if (target.startsWith(`${component.directory}${sep}`)) continue;
			if (allowedPaths.some((allowed) => target === allowed || target.startsWith(allowed + sep) || target.startsWith(allowed))) continue;
			failures.push(
				`${relative(packageRoot, file)} imports "${specifier}" — ${component.name} may reach only: ` +
					`${declared.join(", ") || "nothing"}`,
			);
		}
	}
}

if (failures.length > 0) {
	console.error("Component boundary violations:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}
