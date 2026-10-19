// ADR 17 commit 4 (bridge side): when pi abandons an exposed reservation, the
// Manager removes the provisional it mapped to that reserved id and restores
// the leaf, before the fallback attempt's events are applied. The abandoned
// entry never appears durably and never re-appears.

import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { BridgeHarness, BridgeHarnessOptions } from "./harness.ts";
import { createBridgeHarness } from "./harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);

type StreamFn = NonNullable<BridgeHarnessOptions["streamFn"]>;
type Stream = ReturnType<StreamFn>;

/** Emit a partial start, then throw before message_end: the attempt is exposed
 * on the wire but never appended. */
const failingStream: StreamFn = () => {
	const partial = fauxAssistantMessage("partial");
	return {
		async *[Symbol.asyncIterator]() {
			yield { type: "start", partial } as const;
			throw new Error("stream exploded");
		},
		result: async () => {
			throw new Error("stream exploded");
		},
	} as unknown as Stream;
};

describe("Manager abandonment (ADR 17)", () => {
	const harnesses: BridgeHarness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("removes the abandoned provisional and restores the leaf", async () => {
		const h = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname, streamFn: failingStream });
		harnesses.push(h);

		await h.manager.prompt("hi").catch(() => {});

		// The abandoned pending assistant — held under its reserved id (ADR 17:
		// pending is `ord === undefined`) — was removed by an emitted patch, and
		// no ord-less entry survives.
		expect(h.hasOp((op) => op.op === "remove" && /^\/entries\/[^/]+$/.test(op.path))).toBe(true);
		const pendingAfter = Object.values(h.manager.document.entries).filter((e) => e.ord === undefined);
		expect(pendingAfter).toEqual([]);
		expect(h.manager.document.status.leafId).toBeTruthy();
		expect(h.manager.document.entries[h.manager.document.status.leafId as string]).toBeDefined();

		// The session continues cleanly: a later turn appends and seals.
		h.faux.setResponses([fauxAssistantMessage("recovered")]);
		await h.manager.prompt("again");
		expect(Object.values(h.manager.document.entries).filter((e) => e.ord === undefined)).toEqual([]);
		expect(h.manager.document.status.isStreaming).toBe(false);
	});
});
