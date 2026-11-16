// Enforce the Session runtime component's public entry points.
//
// A component boundary that only prose protects is not a boundary. Outside
// `src/host/session-runtime/`, code may import the component's public entry
// (`index.ts`) or its type-only contract (`contract.ts`); `manager.ts`,
// `actor.ts`, and `create.ts` are implementation details. Tests are exempt:
// component-internal tests are allowed to reach the implementation, and the
// cross-component tests use the public surface.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const packageRoot = resolve(import.meta.dirname, "..", "packages", "bridge");
const sourceRoot = join(packageRoot, "src");
const componentDirectory = join(sourceRoot, "host", "session-runtime");
const publicEntries = new Set(["index.ts", "contract.ts"]);

function collect(directory) {
	const files = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			files.push(...collect(join(directory, entry.name)));
		} else if (entry.isFile() && entry.name.endsWith(".ts")) {
			files.push(join(directory, entry.name));
		}
	}
	return files;
}

const specifierPattern = /\bfrom\s+["']([^"']+)["']/g;
const failures = [];

for (const file of collect(sourceRoot)) {
	// The component's own files are allowed to reach each other. Implementation
	// files never import outward into the component's internals anyway; the
	// rule exists for the rest of the package.
	if (file.startsWith(`${componentDirectory}${sep}`)) continue;
	const source = readFileSync(file, "utf8");
	for (const match of source.matchAll(specifierPattern)) {
		const specifier = match[1];
		if (!specifier.startsWith(".")) continue;
		const target = resolve(join(file, ".."), specifier);
		if (!target.startsWith(componentDirectory)) continue;
		if (target === componentDirectory) continue;
		const entry = relative(componentDirectory, target);
		if (publicEntries.has(entry)) continue;
		failures.push(
			`${relative(packageRoot, file)} imports "${specifier}" — Session runtime internals are private; import session-runtime/index.ts or session-runtime/contract.ts`,
		);
	}
}

if (failures.length > 0) {
	console.error("Session runtime boundary violations:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}
