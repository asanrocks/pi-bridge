// The component door rule, run against the configuration the gate runs.
//
// The rule is a lint pattern over specifier text, so these cases are the rule
// itself: a private file is refused from outside, every declared entry is
// allowed, a component keeps reaching its own files, and two components in one
// file are both refused (Biome replaces, rather than merges, the options of
// matching overrides — one rule with every pattern is what keeps them).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createComponents } from "./bridge-manifest.mjs";
import { checkDoorTable, doorConfiguration, doorSources, findDoorViolations } from "./check-bridge-doors.mjs";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const COMPONENTS = createComponents(`${ROOT}/packages/bridge`);
const PREFIX = "packages/bridge/src";

const violationsFor = (path, content) =>
	findDoorViolations({ root: ROOT, components: COMPONENTS, files: [{ path, content }] });

describe("the component table as a door rule", () => {
	it("names one door per component, and no two share it", () => {
		assert.deepEqual(checkDoorTable(COMPONENTS), []);
		const patterns = doorConfiguration(COMPONENTS).linter.rules.style.noRestrictedImports.options.patterns;
		assert.equal(patterns.length, COMPONENTS.length);
		assert.equal(new Set(patterns.map((pattern) => pattern.group[0])).size, COMPONENTS.length);
	});

	it("negates every declared entry of the component it closes", () => {
		for (const component of COMPONENTS) {
			const group = doorConfiguration([component]).linter.rules.style.noRestrictedImports.options.patterns[0].group;
			for (const entry of component.publicEntries) {
				assert.ok(group.includes(`!${group[0].slice(0, -1)}${entry}`), `${component.name}: ${entry} stays open`);
			}
		}
	});

	it("rejects a declared entry that is not a file in its directory", () => {
		// A declared entry the directory does not have would negate a path the rule
		// never sees, so the door silently stays open. This table check is the one
		// owner of that rule: the boundary scan builds doors from the same entries
		// and no longer repeats the existence check.
		const [component] = COMPONENTS;
		const missing = {
			...component,
			publicEntries: new Set([...component.publicEntries, "absent.ts"]),
		};
		assert.match(checkDoorTable([missing])[0], /declared entry "absent\.ts" is not a file in its directory/);
	});

	it("keeps test files out of the rule, whose doors the boundary scan owns", () => {
		assert.ok(doorSources().length > 0);
		assert.ok(doorSources().every((path) => !/\.test\.tsx?$/.test(path)));
	});
});

describe("a component's private files", () => {
	it("are refused from another component", () => {
		const violations = violationsFor(
			`${PREFIX}/core/replication/probe.ts`,
			'import { applyPatch } from "../document/document.ts";\nexport const probe = applyPatch;\n',
		);
		assert.equal(violations.length, 1);
		assert.match(violations[0], /core\/replication\/probe\.ts:1:\d+ Document internals are private/);
	});

	it("are refused from the browser client, which has no layer project", () => {
		const violations = violationsFor(
			"packages/bridge/web/src/features/probe.ts",
			'import { useStore } from "../infra/state/protocol.ts";\nexport const probe = useStore;\n',
		);
		assert.equal(violations.length, 1);
		assert.match(violations[0], /Browser state internals are private/);
	});

	it("are refused in every specifier form, not only a static import", () => {
		const violations = violationsFor(
			`${PREFIX}/core/replication/probe.ts`,
			'import "../document/document.ts";\n' +
				'export * from "../document/document.ts";\n' +
				'const loaded = await import("../document/document.ts");\n' +
				"export const probe = loaded;\n",
		);
		assert.equal(violations.length, 3);
	});

	it("are refused from a .tsx consumer as well", () => {
		const violations = violationsFor(
			"packages/bridge/web/src/features/Probe.tsx",
			'import { useStore } from "../infra/state/protocol.ts";\nexport const Probe = () => useStore;\n',
		);
		assert.equal(violations.length, 1);
		assert.match(violations[0], /features\/Probe\.tsx:1:\d+ Browser state internals are private/);
	});

	it("do not treat a shared directory prefix as a door", () => {
		// `session-extra` shares a component directory's name prefix but is not
		// inside it; a prefix match would close a directory no component owns.
		const violations = violationsFor(
			"packages/bridge/web/src/features/Probe.tsx",
			'import { value } from "../features/session-extra/impl.ts";\nexport const Probe = () => value;\n',
		);
		assert.deepEqual(violations, []);
	});

	it("close every component at once, not only the last one configured", () => {
		const violations = violationsFor(
			`${PREFIX}/host/probe.ts`,
			'import { applyPatch } from "../core/document/document.ts";\n' +
				'import { mirror } from "../core/replication/mirror.ts";\n' +
				"export const probe = [applyPatch, mirror];\n",
		);
		assert.equal(violations.length, 2);
		assert.match(violations[0], /Document internals are private/);
		assert.match(violations[1], /Replication internals are private/);
	});
});

describe("a component's declared entries", () => {
	it("stay open to other components, including type-only imports", () => {
		const violations = violationsFor(
			`${PREFIX}/core/replication/probe.ts`,
			'import type { Document } from "../document/contract.ts";\n' +
				'import { applyPatch } from "../document/index.ts";\n' +
				"export const probe = (doc: Document) => applyPatch(doc, []);\n",
		);
		assert.deepEqual(violations, []);
	});

	it("stay open to the component itself, which imports its files directly", () => {
		const violations = violationsFor(
			`${PREFIX}/core/document/probe.ts`,
			'import { applyPatch } from "./document.ts";\nexport const probe = applyPatch;\n',
		);
		assert.deepEqual(violations, []);
	});

	it("stay open through a component's own react entry", () => {
		const violations = violationsFor(
			"packages/bridge/web/src/features/probe.ts",
			'import { useSession } from "../infra/state/react.ts";\nexport const probe = useSession;\n',
		);
		assert.deepEqual(violations, []);
	});
});
