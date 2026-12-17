import { describe, expect, it } from "vitest";
import { classifyMarkdownImage, headingSlugs, markdownImageTargets, slugifyHeading } from "./markdown.ts";

describe("markdown heading slugs", () => {
	it("slugs headings like GitHub", () => {
		expect(slugifyHeading("Hello, World!")).toBe("hello-world");
		expect(slugifyHeading("API v2.0 — Overview")).toBe("api-v20-overview");
		expect(slugifyHeading("Unicode 数学")).toBe("unicode-数学");
	});

	it("suffixes duplicate headings in document order", () => {
		expect(headingSlugs(["Intro", "Usage", "Usage", "Usage"])).toEqual(["intro", "usage", "usage-1", "usage-2"]);
	});
});

describe("classifyMarkdownImage", () => {
	it("keeps remote, data, and blob images as URLs", () => {
		expect(classifyMarkdownImage("https://example.com/a.png", "/repo/README.md")).toEqual({
			kind: "url",
			url: "https://example.com/a.png",
		});
		expect(classifyMarkdownImage("data:image/png;base64,AA==", null)).toEqual({
			kind: "url",
			url: "data:image/png;base64,AA==",
		});
		expect(classifyMarkdownImage("blob:abc", "/repo/README.md")).toEqual({ kind: "url", url: "blob:abc" });
	});

	it("resolves relative and file:// paths against the containing file", () => {
		expect(classifyMarkdownImage("./diagram.png", "/repo/docs/README.md")).toEqual({
			kind: "file",
			path: "/repo/docs/diagram.png",
		});
		expect(classifyMarkdownImage("../img/a%20b.png", "/repo/docs/README.md")).toEqual({
			kind: "file",
			path: "/repo/img/a b.png",
		});
		expect(classifyMarkdownImage("file:///repo/a.png", "/repo/docs/README.md")).toEqual({
			kind: "file",
			path: "/repo/a.png",
		});
	});

	it("keeps relative src as a URL without a source path", () => {
		expect(classifyMarkdownImage("./diagram.png", null)).toEqual({ kind: "url", url: "./diagram.png" });
		expect(classifyMarkdownImage("", "/repo/README.md")).toBeNull();
	});

	it("treats /-rooted images as relative to the browser root, topmost first", () => {
		expect(markdownImageTargets("/diagram.png", "/repo/packages/bridge/docs/README.md", "/repo")).toEqual({
			kind: "file",
			paths: [
				"/repo/diagram.png",
				"/repo/packages/diagram.png",
				"/repo/packages/bridge/diagram.png",
				"/repo/packages/bridge/docs/diagram.png",
			],
		});
		expect(classifyMarkdownImage("/diagram.png", "/repo/packages/bridge/docs/README.md", "/repo")).toEqual({
			kind: "file",
			path: "/repo/diagram.png",
		});
	});
});
