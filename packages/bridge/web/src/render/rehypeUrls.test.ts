import { describe, expect, it } from "vitest";
import { isSafeMarkdownHref, isSafeMarkdownImageSrc } from "./rehypeUrls.ts";

describe("Markdown URL policy", () => {
	it("allows repository paths and safe link schemes", () => {
		for (const href of ["foo/bar.md", "./baz.md", "../qux.md", "/root.md", "~/notes.md", "C:\\x.md"]) {
			expect(isSafeMarkdownHref(href), href).toBe(true);
		}
		expect(isSafeMarkdownHref("https://example.com")).toBe(true);
		expect(isSafeMarkdownHref("mailto:a@b.c")).toBe(true);
		expect(isSafeMarkdownHref("javascript:alert(1)")).toBe(false);
		expect(isSafeMarkdownHref("java\nscript:alert(1)")).toBe(false);
		expect(isSafeMarkdownHref("data:text/html,x")).toBe(false);
	});

	it("restricts images to paths and safe image sources", () => {
		for (const src of [
			"img/pic.png",
			"./pic.png",
			"../pic.png",
			"/img/pic.png",
			"https://example.com/a.png",
			"file:///tmp/a.png",
			"blob:abc",
			"data:image/png;base64,AA==",
		]) {
			expect(isSafeMarkdownImageSrc(src), src).toBe(true);
		}
		expect(isSafeMarkdownImageSrc("javascript:alert(1)")).toBe(false);
		expect(isSafeMarkdownImageSrc("data:text/html,x")).toBe(false);
		expect(isSafeMarkdownImageSrc("ftp://example.com/a.png")).toBe(false);
	});
});
