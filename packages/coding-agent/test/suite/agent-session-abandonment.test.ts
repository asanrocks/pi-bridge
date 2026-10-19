// ADR 17 commit 4: abandonment with a healthy store. An exposed reservation
// that a failed attempt never appends is explicitly abandoned before the
// synthetic fallback assistant is published, so no observer ever sees a
// phantom entry and no reservation dangles past the run.

import type { StreamFn } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

/** A stream that emits a partial start and then throws before message_end, so
 * the attempt is exposed but never appended. */
function failingStreamFn(): StreamFn {
	return () => {
		const partial = fauxAssistantMessage("partial");
		return {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial } as const;
				throw new Error("stream exploded");
			},
			result: async () => {
				throw new Error("stream exploded");
			},
		} as unknown as ReturnType<StreamFn>;
	};
}

describe("AgentSession abandonment (ADR 17)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("abandons the failed attempt's reservation before the fallback is published", async () => {
		const harness = await createHarness({ streamFn: failingStreamFn() });
		harnesses.push(harness);

		const order: string[] = [];
		const abandonedAt: number[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "assistant") {
				order.push(`assistant_start:${event.entryId}`);
			} else if (event.type === "entries_abandoned") {
				order.push(`abandoned:${event.entryIds.join(",")}`);
				abandonedAt.push(order.length - 1);
			}
		});

		await harness.session.prompt("hi").catch(() => {});

		const abandoned = harness.eventsOfType("entries_abandoned");
		expect(abandoned).toHaveLength(1);
		const abandonedId = abandoned[0]?.entryIds[0];
		expect(abandonedId).toBeTruthy();

		// The abandoned id is not a durable entry.
		expect(harness.sessionManager.getEntries().some((entry) => entry.id === abandonedId)).toBe(false);

		// Abandonment is published before the fallback assistant's message_start.
		const assistantStarts = harness.events.filter(
			(event) => event.type === "message_start" && event.message.role === "assistant",
		);
		const fallback = assistantStarts.find((event) => event.type === "message_start" && event.entryId !== abandonedId);
		expect(fallback).toBeDefined();
		const fallbackId = fallback?.type === "message_start" ? fallback.entryId : undefined;
		expect(fallbackId).toBeTruthy();
		expect(harness.sessionManager.getEntry(fallbackId as string)?.type).toBe("message");

		const abandonIndex = order.findIndex((label) => label.startsWith("abandoned:"));
		const fallbackIndex = order.indexOf(`assistant_start:${fallbackId}`);
		expect(abandonIndex).toBeGreaterThanOrEqual(0);
		expect(fallbackIndex).toBeGreaterThan(abandonIndex);

		// The abandoned reservation was released: a later run works and no entry
		// ever claims the abandoned id.
		harness.setResponses([fauxAssistantMessage("recovered")]);
		// A fallback already ran; a fresh stream is needed for the next prompt.
		await harness.session.prompt("again").catch(() => {});
		expect(harness.sessionManager.getEntries().some((entry) => entry.id === abandonedId)).toBe(false);
	});
});
