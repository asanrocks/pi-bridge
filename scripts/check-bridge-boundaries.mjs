// Enforce every component's public entry points.
//
// A component boundary that only prose protects is not a boundary. Outside a
// component's directory, production code may import its public entry
// (`index.ts`) or its type-only contract (`contract.ts`); every other file in
// the directory is an implementation detail.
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
		name: "Session runtime",
		directory: join(sourceRoot, "host", "session-runtime"),
		publicEntries: new Set(["index.ts", "contract.ts"]),
		testDoors: new Set([join(testRoot, "suite", "runtime-stub.ts")]),
	},
	{
		name: "Session listings",
		directory: join(sourceRoot, "host", "listings"),
		publicEntries: new Set(["index.ts", "contract.ts"]),
		testDoors: new Set([join(testRoot, "suite", "session-locations.test.ts")]),
	},
	{
		name: "Browser Session",
		directory: join(webRoot, "infra", "session"),
		publicEntries: new Set(["index.ts", "contract.ts"]),
		testDoors: new Set(),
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

if (failures.length > 0) {
	console.error("Component boundary violations:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}
