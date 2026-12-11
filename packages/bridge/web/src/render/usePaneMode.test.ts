// usePaneMode — the pane mode policy, tested at the transition level. One
// contract: dismissing the fullscreen overlay closes the pane, on every
// viewport, so a maximized rail never reappears behind the window the reader
// just closed.

import { describe, expect, test } from "vitest";
import { modeAfterDismiss } from "./usePaneMode.ts";

describe("modeAfterDismiss", () => {
	test("closing the overlay hides the pane", () => {
		expect(modeAfterDismiss("fullscreen")).toBe("hidden");
	});

	test("a hidden or rail pane is left as it is", () => {
		expect(modeAfterDismiss("hidden")).toBe("hidden");
		expect(modeAfterDismiss("rail")).toBe("rail");
	});
});
