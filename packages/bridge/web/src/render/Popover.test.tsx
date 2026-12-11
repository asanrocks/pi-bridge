// Popover — the anchored panel's chrome, tested at the markup level
// (renderToStaticMarkup). Two contracts beyond the chrome itself: the panel is
// the named region its host asked for, and the dismiss backdrop is a hit area
// rather than a control — out of the tab ring, so the keyboard never lands on a
// full-viewport invisible button between the panel's items and the page.

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Popover } from "./Popover.tsx";

const html = renderToStaticMarkup(
	<Popover anchor={null} onClose={() => {}} role="menu" label="Session menu">
		Rows
	</Popover>,
);

/** The backdrop's opening tag, whatever the CSS-module class prefix is. */
const backdropTag = html.match(/<button[^>]*class="[^"]*backdrop[^"]*"[^>]*>/)?.[0] ?? "";

describe("Popover", () => {
	test("the panel is the named region the host asked for", () => {
		expect(html).toContain('role="menu"');
		expect(html).toContain('aria-label="Session menu"');
	});

	test("the dismiss backdrop is not in the tab ring", () => {
		expect(backdropTag).toContain('tabindex="-1"');
	});

	test("the backdrop is the panel's sibling, so a press inside never dismisses", () => {
		// Without a document there is no portal: the chrome is rendered in place.
		const backdropAt = html.indexOf(backdropTag);
		expect(backdropAt).toBeGreaterThanOrEqual(0);
		expect(html.indexOf('role="menu"')).toBeGreaterThan(backdropAt);
	});
});
