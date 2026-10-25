// The launcher's failure surface must remain application chrome: endpoint
// configuration is how the user leaves a failed backend.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { ClientStore } from "../../infra/state/store.ts";
import type * as StoreModule from "../../infra/state/store.tsx";
import { getStore } from "../../infra/state/store.tsx";
import { Launcher } from "./Launcher.tsx";

vi.mock("../../infra/state/store.tsx", async (importOriginal) => {
	const actual = await importOriginal<typeof StoreModule>();
	return {
		...actual,
		useStore: <T>(selector: (state: ClientStore) => T): T => selector(actual.getStore().getState()),
	};
});

afterEach(() => {
	getStore().getState().setCurrentEndpoint(null);
	getStore().getState().clearCurrentSession();
	getStore().getState().setConnectionState({ kind: "connecting" });
});

it("keeps endpoint switching reachable when the selected daemon is unreachable", () => {
	const store = getStore();
	store.getState().setCurrentEndpoint("failed");
	store.getState().setConnectionState({ kind: "unreachable", attempt: 5 });

	const html = renderToStaticMarkup(createElement(Launcher, { retry: () => {}, switchEndpoint: () => {} }));

	expect(html).toContain("Can&#x27;t reach pi-bridge");
	expect(html).toContain("Daemons");
	expect(html).toContain("Retry now");
});
