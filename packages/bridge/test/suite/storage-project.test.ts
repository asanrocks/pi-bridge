// Session storage — Project configuration through the component's public door.
//
// These pin the rules the daemon relies on before a Worker serves anything:
// `--allow` spelling, the canonical id, and the all-or-nothing Project set
// (unique ids, no collision with the web-asset surface, one storage namespace
// per Project). They exercise the same entry the Worker imports, so a door that
// stops exposing a rule fails here instead of at startup.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildProjects,
	canonicalizeCwd,
	deriveProjectId,
	parseAllowEntry,
	validateProjectId,
} from "../../src/host/storage/index.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

function fixture(): { root: string; cwd: string } {
	const root = mkdtempSync(join(tmpdir(), "pi-bridge-project-"));
	roots.push(root);
	const cwd = join(root, "acme");
	mkdirSync(cwd);
	return { root, cwd };
}

describe("parseAllowEntry", () => {
	it("splits an explicit id at the first = so the path may contain one", () => {
		expect(parseAllowEntry("acme=/tmp/a=b")).toEqual({ id: "acme", path: "/tmp/a=b" });
	});

	it("keeps a bare path as the path, with no id", () => {
		expect(parseAllowEntry("/tmp/acme")).toEqual({ path: "/tmp/acme" });
	});
});

describe("deriveProjectId and validateProjectId", () => {
	it("derives the basename in NFC form, never a slug", () => {
		expect(deriveProjectId("/tmp/acme")).toBe("acme");
		// The composed and decomposed spellings name one directory.
		expect(deriveProjectId("/tmp/cafe\u0301")).toBe("caf\u00e9");
	});

	it("rejects the id shapes the URL layer cannot carry", () => {
		expect(() => validateProjectId("")).toThrow(/empty/);
		expect(() => validateProjectId(".")).toThrow(/relative path segment/);
		expect(() => validateProjectId("..")).toThrow(/relative path segment/);
		expect(() => validateProjectId("@latest")).toThrow(/alias namespace/);
	});

	it("returns the NFC form of an acceptable id", () => {
		expect(validateProjectId("cafe\u0301")).toBe("caf\u00e9");
	});
});

describe("canonicalizeCwd", () => {
	it("resolves a real directory", () => {
		const { cwd } = fixture();
		expect(canonicalizeCwd(cwd)).toBe(cwd);
	});

	it("rejects a missing path and a non-directory", () => {
		const { root, cwd } = fixture();
		expect(() => canonicalizeCwd(join(root, "missing"))).toThrow(/does not exist/);
		const file = join(cwd, "notes.txt");
		writeFileSync(file, "text");
		expect(() => canonicalizeCwd(file)).toThrow(/not a directory/);
	});
});

describe("buildProjects", () => {
	it("materializes the canonical cwd and its pi session directory", () => {
		const { root, cwd } = fixture();
		const [project] = buildProjects([`acme=${cwd}`], root);
		expect(project).toMatchObject({ id: "acme", cwd });
		expect(project.sessionDir).toContain("acme");
	});

	it("rejects a duplicate id before anything is served", () => {
		const { root, cwd } = fixture();
		expect(() => buildProjects([`acme=${cwd}`, `acme=${cwd}`], root)).toThrow(/Duplicate project id: acme/);
	});

	it("rejects an id that collides with a reserved web-asset path", () => {
		const { root, cwd } = fixture();
		expect(() => buildProjects([`assets=${cwd}`], root, ["assets"])).toThrow(/is reserved/);
	});

	it("rejects two ids over one canonical directory, so storage stays one owner's", () => {
		const { root, cwd } = fixture();
		const link = join(root, "alias");
		symlinkSync(cwd, link, "dir");
		expect(() => buildProjects([`one=${cwd}`, `two=${link}`], root)).toThrow(/share a session storage directory/);
	});

	it("derives an id from a bare path", () => {
		const { root, cwd } = fixture();
		expect(buildProjects([cwd], root)[0]?.id).toBe(basename(cwd));
	});
});
