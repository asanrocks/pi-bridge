import { describe, expect, it } from "vitest";
import { classifyHref, resolveMarkdownPath, resolveMarkdownPaths } from "./links.ts";

describe("classifyHref", () => {
	it("classifies URL schemes as urls", () => {
		expect(classifyHref("https://example.com")).toEqual({ kind: "url", url: "https://example.com" });
		expect(classifyHref("http://a.b/c?d=e")).toEqual({ kind: "url", url: "http://a.b/c?d=e" });
		expect(classifyHref("mailto:a@b.c")).toEqual({ kind: "url", url: "mailto:a@b.c" });
		expect(classifyHref("HTTPS://EXAMPLE.COM")).toEqual({ kind: "url", url: "HTTPS://EXAMPLE.COM" });
	});

	it("classifies relative and absolute paths as files", () => {
		expect(classifyHref("./README.md")).toEqual({ kind: "file", path: "./README.md" });
		expect(classifyHref("docs/guide.md")).toEqual({ kind: "file", path: "docs/guide.md" });
		expect(classifyHref("/home/u/notes.md")).toEqual({ kind: "file", path: "/home/u/notes.md" });
		expect(classifyHref("~/notes.md")).toEqual({ kind: "file", path: "~/notes.md" });
	});

	it("treats Windows drive letters as paths, not schemes", () => {
		expect(classifyHref("C:\\Users\\u\\file.md")).toEqual({ kind: "file", path: "C:\\Users\\u\\file.md" });
		expect(classifyHref("c:/src/file.ts")).toEqual({ kind: "file", path: "c:/src/file.ts" });
	});

	it("unwraps file:// URIs", () => {
		expect(classifyHref("file:///home/u/a.md")).toEqual({ kind: "file", path: "/home/u/a.md" });
		expect(classifyHref("file:///home/u/a%20b.md")).toEqual({ kind: "file", path: "/home/u/a b.md" });
		// Malformed percent-escapes must not throw — the raw path is kept.
		expect(classifyHref("file:///home/u/%zz.md")).toEqual({ kind: "file", path: "/home/u/%zz.md" });
	});

	it("parses trailing line anchors from paths", () => {
		expect(classifyHref("src/foo.ts:98")).toEqual({ kind: "file", path: "src/foo.ts", line: 98 });
		expect(classifyHref("src/foo.ts:98:12")).toEqual({ kind: "file", path: "src/foo.ts", line: 98 });
		expect(classifyHref("/abs/file.md#L7")).toEqual({ kind: "file", path: "/abs/file.md", line: 7 });
		expect(classifyHref("file:///home/u/a.md#L3")).toEqual({ kind: "file", path: "/home/u/a.md", line: 3 });
		// Line-only anchor, no path — nothing to open.
		expect(classifyHref(":98")).toBeNull();
	});

	it("keeps ports on URLs even when they look like line anchors", () => {
		expect(classifyHref("http://host:8080")).toEqual({ kind: "url", url: "http://host:8080" });
	});

	it("keeps markdown heading fragments on file links", () => {
		expect(classifyHref("README.md#section")).toEqual({ kind: "file", path: "README.md", heading: "section" });
		expect(classifyHref("docs/a.md#my%20heading")).toEqual({
			kind: "file",
			path: "docs/a.md",
			heading: "my heading",
		});
	});

	it("classifies fragment-only links as heading jumps", () => {
		expect(classifyHref("#section")).toEqual({ kind: "heading", heading: "section" });
		expect(classifyHref("#My-Heading")).toEqual({ kind: "heading", heading: "My-Heading" });
	});

	it("resolves relative markdown links against the containing file", () => {
		expect(resolveMarkdownPath("/repo/docs/README.md", "../src/a.ts")).toBe("/repo/src/a.ts");
		expect(resolveMarkdownPath("/repo/docs/README.md", "guide.md")).toBe("/repo/docs/guide.md");
		expect(resolveMarkdownPath("/repo/docs/README.md", "/abs/a.md")).toBe("/abs/a.md");
		expect(resolveMarkdownPath("/repo/docs/README.md", "~/a.md")).toBe("~/a.md");
	});

	it("treats /-rooted links as relative to the browser root, topmost first", () => {
		const source = "/repo/packages/bridge/docs/README.md";
		expect(resolveMarkdownPaths(source, "/AGENTS.md", "/repo")).toEqual([
			"/repo/AGENTS.md",
			"/repo/packages/AGENTS.md",
			"/repo/packages/bridge/AGENTS.md",
			"/repo/packages/bridge/docs/AGENTS.md",
		]);
		expect(resolveMarkdownPath(source, "/AGENTS.md", "/repo")).toBe("/repo/AGENTS.md");
	});

	it("returns null for empty and streaming-incomplete hrefs", () => {
		expect(classifyHref("")).toBeNull();
		expect(classifyHref("   ")).toBeNull();
		expect(classifyHref("streamdown:incomplete-link")).toBeNull();
	});
});
