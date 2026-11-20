// Enforce that a bridge documentation citation resolves.
//
// The bridge docs have two tiers: permanent docs state current mechanisms and
// invariants, and `docs/adr/` holds change records that are deleted once merged
// (git history keeps the rationale). A citation of a deleted change record is a
// pointer at nothing, and a citation of a renamed section is the same failure
// one level down. Documentation rot is not a review problem: it is checkable,
// so it is checked here instead of being remembered.
//
// Three rules:
//
//   - A document reference is a path relative to `docs/` (`core/sync.md`,
//     `host/git-stamps.md`, `web/design.md`, `architecture.md`, `glossary.md`,
//     `boundaries.md`) or another package's doc
//     (`packages/asr/docs/protocol.md`). It must exist. A file name in prose
//     (`design.md`, `README.md`) is not a reference: the convention is the
//     docs-relative path.
//   - A path is checked whole. A reference that repeats a docs root
//     (`docs/web/web/design.md`, `web/web/design.md`) is malformed, not a
//     citation of whichever inner substring happens to exist.
//   - A `§Section` qualifier immediately after a reference must name a heading
//     in that document. Punctuation and case are ignored, a trailing ` #N`
//     qualifier is dropped, and a number matches the heading it numbers
//     (`§7` → `## 7. Invariants`).
//   - `ADR nn` names a file in `docs/adr/`. Outside `docs/adr/` a number with no
//     file is an error; inside it a record's citations are history and are left
//     as written.
//
// History is scoped, not blanket: a merged change record is history, and so is
// a *released* changelog section — the text that shipped. `## [Unreleased]` is
// not: it is the next release being written, so its citations must resolve
// today.
//
// Markdown links are checked as links: a local target must exist, resolved
// against the citing file. Fenced code blocks are examples, not references.
//
// The check is exported so `check-bridge-doc-refs.test.mjs` can run fixture
// trees through the same code path the repository uses.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaultPackageRoot = resolve(import.meta.dirname, "..", "packages", "bridge");
const sourceExtensions = [".ts", ".tsx", ".css"];
const ignoredDirectories = new Set(["node_modules", "dist", "log-raw"]);

const changelogName = "CHANGELOG.md";

/** Line numbers inside a *released* changelog section: what shipped is history,
 * exactly as a merged change record is. `## [Unreleased]` is the next release
 * under construction, so its citations are checked like any other prose. */
function releasedChangelogLines(text) {
	const released = new Set();
	let inReleased = false;
	for (const [index, line] of text.split("\n").entries()) {
		const heading = /^## (?!#)(.*)$/.exec(line);
		if (heading !== null) {
			inReleased = /^\[(?!Unreleased\])/.test(heading[1].trim());
			continue;
		}
		if (inReleased) released.add(index + 1);
	}
	return released;
}

/** The names of the permanent docs at the top of `docs/`, which a citation may
 * use bare because their home needs no subdirectory. A new one is added here,
 * or its citations are unchecked. */
const rootDocs = ["architecture", "boundaries", "glossary"];

/** `core/sync.md`, `web/design.md`, `architecture.md`, `glossary.md`,
 * `boundaries.md`, and `packages/asr/docs/protocol.md` are references. A
 * leading `./` or `../` belongs to a markdown link and is not part of the
 * reference. */
const docReference = new RegExp(
	`(?<![\\w./-])(?:\\.{1,2}/)*(?:packages/[a-z0-9-]+/docs/[a-z0-9-]+\\.md|(?:core|host|web)/[a-z0-9-]+\\.md|(?:${rootDocs.join("|")})\\.md)`,
	"g",
);

/** A maximal path ending in `.md` that starts at a docs root. `docReference`
 * above deliberately cannot match inside a longer path, so this is what sees a
 * malformed one and reports it whole instead of validating its inner tail. */
const docPath = /(?<![\w./-])(?:\.{1,2}\/)*(?:docs|core|host|web|packages)\/[\w./-]*\.md/g;
const docsRoots = new Set(["docs", "core", "host", "web"]);
const legacyRoots = new Set(["core", "host", "web", "adr"]);
const sectionQualifier = /^ §([^\n)。;,:(—.]+)/;
const adrReference = /\bADR[ -]?(\d{2,4})\b/g;

function collect(directory, extensions, files = []) {
	if (!existsSync(directory)) return files;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (ignoredDirectories.has(entry.name)) continue;
		const path = join(directory, entry.name);
		if (entry.isDirectory()) collect(path, extensions, files);
		else if (extensions.some((extension) => entry.name.endsWith(extension))) files.push(path);
	}
	return files;
}

/** Fenced blocks are examples: a doc path inside one is illustration, not a
 * reference, so it is blanked rather than removed to keep line numbers. */
function withoutFences(text) {
	return text.replace(/^```[^\n]*\n[\s\S]*?^```/gm, (block) => block.replace(/[^\n]/g, " "));
}

function normalizeHeading(text) {
	return text
		.toLowerCase()
		.replace(/`/g, "")
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

/** The headings of one document, normalized, with their raw text for messages. */
function headingsOf(text) {
	const headings = [];
	for (const line of withoutFences(text).split("\n")) {
		const match = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
		if (match === null) continue;
		headings.push({ raw: match[1], normalized: normalizeHeading(match[1]) });
	}
	return headings;
}

/** A qualifier names a heading when it is the heading, or the number the
 * heading opens with (`7` → `7. Invariants`), ignoring a trailing list index
 * (`Styling Invariants #1`). A numbered section may be followed by prose
 * (`§7 explains why`): the number is the anchor, so the rest is not part of the
 * name. A named section is matched whole, because a renamed heading is what this
 * check exists to catch. */
function namesHeading(qualifier, headings) {
	const wanted = normalizeHeading(qualifier.replace(/\s*#[\d/#]+$/, ""));
	if (wanted === "") return true;
	const number = /^\d+/.exec(wanted)?.[0];
	if (number !== undefined) {
		return headings.some((heading) => new RegExp(`^${number}( |$)`).test(heading.normalized));
	}
	return headings.some((heading) => heading.normalized === wanted);
}

/** The qualifier after a reference. A section reference is one line: wrapped
 * prose keeps the section name whole, because a name split across lines is not
 * checkable and would rot silently. */
function sectionAfter(line, end) {
	const match = sectionQualifier.exec(line.slice(end));
	return match === null ? null : match[1].trim();
}

/** Every failure in one package root. Empty means every reference resolves. */
export function checkDocRefs({ packageRoot = defaultPackageRoot } = {}) {
	const failures = [];
	const docsRoot = join(packageRoot, "docs");
	const adrRoot = join(docsRoot, "adr");
	const adrDirectory = `${adrRoot}${sep}`;
	const repositoryRoot = resolve(packageRoot, "..", "..");
	const recordNumbers = new Set(
		readdirSync(adrRoot).map((entry) => /^(\d{4})-/.exec(entry)?.[1]).filter((number) => number !== undefined),
	);
	const headingCache = new Map();

	const headingsFor = (path) => {
		let headings = headingCache.get(path);
		if (headings === undefined) {
			headings = headingsOf(readFileSync(path, "utf8"));
			headingCache.set(path, headings);
		}
		return headings;
	};

	const resolveReference = (whole) => {
		const bare = whole.replace(/^(?:\.{1,2}\/)+/, "");
		return bare.startsWith("packages/") ? join(repositoryRoot, bare) : join(docsRoot, bare);
	};

	// Prose and source cite docs; the package guide and changelog are ours too.
	const sources = [
		...collect(join(packageRoot, "src"), sourceExtensions),
		...collect(join(packageRoot, "test"), sourceExtensions),
		...collect(join(packageRoot, "web", "src"), sourceExtensions),
		...collect(docsRoot, [".md"]),
		...collect(packageRoot, [".md"]).filter((path) => dirname(path) === packageRoot),
	];

	for (const path of sources) {
		const text = withoutFences(readFileSync(path, "utf8"));
		const name = relative(packageRoot, path);
		// A change record is history; so is a released changelog section, but not
		// the Unreleased one.
		const record = path.startsWith(adrDirectory);
		const released = name === changelogName ? releasedChangelogLines(text) : null;
		const lines = text.split("\n");

		for (const [index, line] of lines.entries()) {
			const lineNumber = index + 1;

			// A whole path first: a repeated docs root is malformed however its
			// tail reads, and the explicit `docs/` form must resolve as written.
			docPath.lastIndex = 0;
			const isHistory = record || released?.has(lineNumber) === true;
			for (let match = docPath.exec(line); isHistory === false && match !== null; match = docPath.exec(line)) {
				if (line.slice(0, match.index).endsWith("](")) continue;
				const whole = match[0];
				const segments = whole.replace(/^(?:\.{1,2}\/)+/, "").split("/");
				const roots = segments.filter((segment) => docsRoots.has(segment));
				const repeated = roots.find((root, position) => roots.indexOf(root) !== position);
				if (repeated !== undefined) {
					failures.push(
						`${name}:${lineNumber}: cites "${whole}", which repeats the docs root "${repeated}/" — cite the path once, relative to docs/`,
					);
					continue;
				}
				// Only the legacy explicit citation form is resolved: `docs/core/sync.md`
				// or a named record. `./docs/x.md` is an example of a file link, not a
				// citation, and a test's string literals are fixtures.
				if (segments[0] !== "docs" || legacyRoots.has(segments[1]) === false) continue;
				if (name.endsWith(".test.ts") || name.endsWith(".test.tsx")) continue;
				const target = join(packageRoot, whole);
				if (!existsSync(target)) {
					failures.push(
						`${name}:${lineNumber}: cites "${whole}", which does not exist (cite the path relative to docs/)`,
					);
				}
			}

			docReference.lastIndex = 0;
			for (let match = docReference.exec(line); match !== null; match = docReference.exec(line)) {
				// A markdown link is reported by the link rule below, so one broken
				// target is one failure.
				if (line.slice(0, match.index).endsWith("](")) continue;
				const whole = match[0];
				const target = resolveReference(whole);
				if (!existsSync(target)) {
					failures.push(`${name}:${lineNumber}: cites "${whole}", which does not exist`);
					continue;
				}
				const section = sectionAfter(line, match.index + whole.length);
				if (section === null) continue;
				const headings = headingsFor(target);
				if (namesHeading(section, headings) === false) {
					const known = headings.map((heading) => heading.raw).join(" | ");
					failures.push(
						`${name}:${lineNumber}: cites "${whole} §${section}", which names no heading in ${relative(packageRoot, target)} (has: ${known})`,
					);
				}
			}

			// Every file but history must name a change record that still exists.
			adrReference.lastIndex = 0;
			for (let match = adrReference.exec(line); isHistory === false && match !== null; match = adrReference.exec(line)) {
				const number = match[1].padStart(4, "0");
				if (recordNumbers.has(number)) continue;
				failures.push(
					`${name}:${lineNumber}: cites "${match[0]}", which names no file in docs/adr/ (a deleted record is history, not a spec)`,
				);
			}
		}

		if (path.endsWith(".md") === false) continue;
		for (const [index, line] of lines.entries()) {
			const linkPattern = /\[[^\]]*\]\(([^)\s]+)\)/g;
			for (let match = linkPattern.exec(line); match !== null; match = linkPattern.exec(line)) {
				const target = match[1];
				if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
				const resolved = resolve(dirname(path), target.split("#")[0]);
				if (existsSync(resolved) === false) {
					failures.push(`${name}:${index + 1}: link "${target}" does not resolve`);
				}
			}
		}
	}

	return failures;
}

function main() {
	const rootArgument = process.argv.indexOf("--root");
	const packageRoot =
		rootArgument === -1 ? defaultPackageRoot : resolve(process.argv[rootArgument + 1] ?? defaultPackageRoot);
	const failures = checkDocRefs({ packageRoot });
	if (failures.length === 0) return;
	console.error("Documentation reference violations:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
