// Tests for the documentation reference gate (scripts/check-bridge-doc-refs.mjs).
//
// Each case builds a package tree in a temp directory and runs the same
// `checkDocRefs` the repository gate runs. The fixtures pin the three rules from
// both directions: a reference resolves or it does not, a section names a
// heading or it does not, and a change-record number has a file or it does not.
// They also pin where the rules do not apply — a merged record's own history,
// a released changelog, and a doc path inside a fenced example — because an
// over-broad gate would make the rule unlivable and get it turned off.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkDocRefs } from "./check-bridge-doc-refs.mjs";

const script = fileURLToPath(new URL("./check-bridge-doc-refs.mjs", import.meta.url));

/** The docs a fixture cites: one document with two sections, one child doc, and
 * one live change record. A case that is about a missing target omits it. */
const fixtureDocs = {
	"docs/architecture.md": "# Architecture\n\n## 2. Domain model\n\n## 7. Invariants\n\nThe owner rules.\n",
	"docs/boundaries.md":
		"# Component Boundaries\n\n## 3. Placements: where an instance runs\n\n## 8. Adding an area\n\nBody.\n",
	"docs/core/sync.md": "# Incremental Sync\n\n## PrefixCursor\n\n## Cache projection policy\n\nBody.\n",
	"docs/web/design.md": "# Web UI Design\n\n## Styling Invariants\n\n## Interaction\n",
	"docs/adr/0012-activation-lifetime.md": "# ADR 0012: Activation lifetime\n\nAmends ADR 0011.\n",
};

async function fixture(t, files) {
	const root = await mkdtemp(join(tmpdir(), "pi-bridge-doc-refs-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const directory of ["packages/bridge/src", "packages/bridge/web/src"]) {
		await mkdir(join(root, directory), { recursive: true });
	}
	for (const [path, content] of Object.entries({ ...fixtureDocs, ...files })) {
		// A `repo:` prefix names a file from the checkout root, which is where a
		// sibling package's docs live.
		const target = path.startsWith("repo:")
			? join(root, path.slice("repo:".length))
			: join(root, "packages", "bridge", path);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, content);
	}
	return join(root, "packages", "bridge");
}

test("accepts a docs-relative citation and its section", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// Cache policy is core/sync.md §Cache projection policy.\nexport const a = 1;\n",
	});
	assert.deepEqual(checkDocRefs({ packageRoot: root }), []);
});

test("accepts a numbered section, with or without following prose", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// See architecture.md §7 and architecture.md §2 for the model.\nexport const a = 1;\n",
	});
	assert.deepEqual(checkDocRefs({ packageRoot: root }), []);
});

test("accepts a citation of a permanent doc at the docs root", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// Where it runs is boundaries.md §3.\nexport const a = 1;\n",
		"docs/architecture.md": "# Architecture\n\nSee boundaries.md §8 for the checklist.\n",
	});
	assert.deepEqual(checkDocRefs({ packageRoot: root }), []);
});

test("rejects a root-doc section that names no heading", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// See boundaries.md §9.\nexport const a = 1;\n",
	});
	const [failure, ...rest] = checkDocRefs({ packageRoot: root });
	assert.equal(rest.length, 0);
	assert.match(failure, /src\/host\/a\.ts:1: cites "boundaries\.md §9", which names no heading/);
});

test("accepts a markdown link and a sibling package doc", async (t) => {
	const root = await fixture(t, {
		"repo:packages/asr/docs/protocol.md": "# ASR protocol\n\n## 1.4 Credential shapes\n",
		"docs/web/design.md": "# Web UI Design\n\nSee [sync](../core/sync.md).\n",
		"src/host/a.ts": "// Shapes are packages/asr/docs/protocol.md §1.4.\nexport const a = 1;\n",
	});
	assert.deepEqual(checkDocRefs({ packageRoot: root }), []);
});

test("rejects a citation of a document that does not exist", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// The rule is core/gone.md.\nexport const a = 1;\n",
	});
	const [failure, ...rest] = checkDocRefs({ packageRoot: root });
	assert.equal(rest.length, 0);
	assert.match(failure, /src\/host\/a\.ts:1: cites "core\/gone\.md", which does not exist/);
});

test("rejects a section that names no heading", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// The rule is core/sync.md §Cache Projection and Storage.\nexport const a = 1;\n",
	});
	const [failure, ...rest] = checkDocRefs({ packageRoot: root });
	assert.equal(rest.length, 0);
	assert.match(failure, /§Cache Projection and Storage", which names no heading/);
	assert.match(failure, /has: Incremental Sync \| PrefixCursor/);
});

test("rejects a renamed heading rather than accepting a prefix", async (t) => {
	// `Cache` alone is a prefix of a real heading but not the heading, so a
	// shorter name after a rename is still a broken reference.
	const root = await fixture(t, {
		"src/host/a.ts": "// The rule is core/sync.md §Cache projection.\nexport const a = 1;\n",
	});
	assert.match(checkDocRefs({ packageRoot: root })[0], /names no heading/);
});

test("rejects a numbered section the document does not have", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// See architecture.md §5.\nexport const a = 1;\n",
	});
	assert.match(checkDocRefs({ packageRoot: root })[0], /§5", which names no heading/);
});

test("rejects a reference that repeats a docs root, whole and not by its tail", async (t) => {
	// Luna's case: `docs/web/web/design.md` must not pass because `web/design.md`
	// exists. The whole path is the citation.
	for (const [cited, root] of [
		["docs/web/web/design.md", "web"],
		["web/web/design.md", "web"],
		["docs/docs/architecture.md", "docs"],
	]) {
		const root_ = await fixture(t, {
			"src/host/a.ts": `// See ${cited} for the rule.\nexport const a = 1;\n`,
		});
		const [failure, ...rest] = checkDocRefs({ packageRoot: root_ });
		assert.equal(rest.length, 0, `one failure for ${cited}`);
		assert.match(failure, new RegExp(`cites "${cited}", which repeats the docs root "${root}/"`));
	}
});

test("checks the explicit docs/ form as written", async (t) => {
	const accepted = await fixture(t, {
		"src/host/a.ts": "// The rule is docs/core/sync.md §PrefixCursor.\nexport const a = 1;\n",
	});
	assert.deepEqual(checkDocRefs({ packageRoot: accepted }), []);

	const rejected = await fixture(t, {
		"src/host/a.ts": "// The rule is docs/core/gone.md.\nexport const a = 1;\n",
	});
	assert.match(checkDocRefs({ packageRoot: rejected })[0], /cites "docs\/core\/gone\.md", which does not exist/);
});

test("leaves a test fixture path alone", async (t) => {
	// `docs/guide.md` is data a link test classifies, not a citation; a test
	// file's real citations are still checked by the docs-relative rule.
	const root = await fixture(t, {
		"web/src/links.test.ts": 'expect(classifyHref("docs/guide.md")).toEqual({ kind: "file" });\n',
	});
	assert.deepEqual(checkDocRefs({ packageRoot: root }), []);
});

test("rejects a dead change-record number outside the records", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// Ownership on the wire (ADR 19).\nexport const a = 1;\n",
	});
	assert.match(checkDocRefs({ packageRoot: root })[0], /ADR 19", which names no file in docs\/adr\//);
});

test("accepts a live change-record number in source and permanent docs", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// Three slices (ADR 12).\nexport const a = 1;\n",
		"docs/architecture.md": "# Architecture\n\n## 2. Domain model\n\nRecorded in ADR 0012.\n",
	});
	assert.deepEqual(checkDocRefs({ packageRoot: root }), []);
});

test("accepts a record citing a merged record, and a released changelog", async (t) => {
	// Both are history: the record's citations were valid when written and a
	// released section is not rewritten.
	const root = await fixture(t, {
		"docs/adr/0012-activation-lifetime.md": "# ADR 0012\n\nAmends ADR 0011 and ADR 19.\n",
		"CHANGELOG.md": "## [0.2.0]\n\n- Fixed the attachment rule (ADR 19).\n",
	});
	assert.deepEqual(checkDocRefs({ packageRoot: root }), []);
});

test("checks Unreleased while leaving a released section alone", async (t) => {
	// The next release is prose being written, not history: its citations must
	// resolve. A shipped section is frozen, so it keeps what it shipped with.
	const root = await fixture(t, {
		"CHANGELOG.md": [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"- Ownership on the wire (ADR 19).",
			"",
			"## [0.2.0]",
			"",
			"- Fixed the attachment rule (ADR 19) and retired `docs/adr/0019-actor-ownership.md`.",
			"",
		].join("\n"),
	});
	const [failure, ...rest] = checkDocRefs({ packageRoot: root });
	assert.equal(rest.length, 0, `only the Unreleased line fails: ${rest.join("; ")}`);
	assert.match(failure, /CHANGELOG\.md:5: cites "ADR 19"/);
});

test("finds a dead reference after Unreleased once a release section starts", async (t) => {
	// Scope is per section, not per file: a gap in the scan would read as clean.
	const root = await fixture(t, {
		"CHANGELOG.md": [
			"# Changelog",
			"",
			"## [0.2.0]",
			"",
			"- Shipped (ADR 19).",
			"",
			"## [Unreleased]",
			"",
			"- Being written (ADR 19).",
			"",
		].join("\n"),
	});
	assert.match(checkDocRefs({ packageRoot: root })[0], /CHANGELOG\.md:9: cites "ADR 19"/);
});

test("rejects a markdown link that does not resolve", async (t) => {
	const root = await fixture(t, {
		"docs/web/design.md": "# Web UI Design\n\nSee [sync](../core/missing.md).\n",
	});
	assert.match(checkDocRefs({ packageRoot: root })[0], /link "\.\.\/core\/missing\.md" does not resolve/);
});

test("ignores references inside fenced examples", async (t) => {
	const root = await fixture(t, {
		"docs/web/design.md": "# Web UI Design\n\n```md\ncore/gone.md §Nowhere\nADR 19\n```\n",
	});
	assert.deepEqual(checkDocRefs({ packageRoot: root }), []);
});

test("ignores a bare file name in prose", async (t) => {
	// `design.md` names a file the reader is looking at, not a citation; the
	// convention is the docs-relative path.
	const root = await fixture(t, {
		"docs/web/design.md": "# Web UI Design\n\nDocumented in design.md and README.md.\n",
	});
	assert.deepEqual(checkDocRefs({ packageRoot: root }), []);
});

test("the CLI reports the fixture failures and exits non-zero", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// The rule is core/gone.md.\nexport const a = 1;\n",
	});
	const result = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Documentation reference violations:/);
});

test("the CLI accepts a clean fixture root", async (t) => {
	const root = await fixture(t, {
		"src/host/a.ts": "// The rule is core/sync.md §PrefixCursor.\nexport const a = 1;\n",
	});
	const result = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
});
