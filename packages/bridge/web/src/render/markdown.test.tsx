// Math support in the shared Markdown renderer: both display and inline forms
// become KaTeX markup instead of literal dollar text.

import { type AnchorHTMLAttributes, createElement, type ImgHTMLAttributes } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./markdown.tsx";

describe("Markdown math", () => {
	it("renders display and inline equations through KaTeX", () => {
		const html = renderToStaticMarkup(
			createElement(Markdown, { text: "Inline $E = mc^2$\n\n$$\na^2 + b^2 = c^2\n$$", mode: "static" }),
		);
		expect(html).toContain('class="katex"');
		expect(html).toContain("katex-display");
		expect(html).not.toContain("$$a^2");
	});
});

describe("Markdown URLs", () => {
	const components = {
		a: ({ href, children }: AnchorHTMLAttributes<HTMLAnchorElement>) =>
			createElement("a", { "data-href": href ?? null }, children),
		img: ({ src, alt }: ImgHTMLAttributes<HTMLImageElement>) =>
			createElement("img", { "data-src": src ?? null, alt }),
	};

	it("preserves relative repository paths verbatim instead of blocking them", () => {
		const html = renderToStaticMarkup(
			createElement(Markdown, {
				text:
					"[bare](foo/bar.md) [dot](./baz.md) [up](../qux.md) [root](/root.md) " +
					"![bare](img/pic.png) ![dot](./pic.png) ![root](/img/pic.png)",
				mode: "static",
				components,
			}),
		);
		expect(html).not.toContain("Blocked URL");
		expect(html).toContain('data-href="foo/bar.md"');
		expect(html).toContain('data-href="./baz.md"');
		expect(html).toContain('data-href="../qux.md"');
		expect(html).toContain('data-href="/root.md"');
		expect(html).toContain('data-src="img/pic.png"');
		expect(html).toContain('data-src="./pic.png"');
		expect(html).toContain('data-src="/img/pic.png"');
	});

	it("strips dangerous URL schemes", () => {
		const html = renderToStaticMarkup(
			createElement(Markdown, {
				text: "[js](javascript:alert(1)) [vb](vbscript:evil) [data](data:text/html,x) ![data](data:text/html,x)",
				mode: "static",
				components,
			}),
		);
		expect(html).not.toContain("javascript:");
		expect(html).not.toContain("vbscript:");
		expect(html).not.toContain("data:text/html");
	});
});
