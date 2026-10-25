// draftSlot unit tests — a draft slot is one daemon's view of one address.

import { describe, expect, it } from "vitest";
import { draftSlot } from "./draftSlot.ts";

describe("draftSlot", () => {
	it("includes the endpoint, the Project, and the durable id", () => {
		expect(
			draftSlot({ currentEndpointId: null, currentProjectId: "proj", currentStem: "s", activeSessionId: "sid" }),
		).toBe("default:proj:s:sid");
		expect(
			draftSlot({ currentEndpointId: "remote", currentProjectId: "proj", currentStem: "s", activeSessionId: "sid" }),
		).toBe("remote:proj:s:sid");
	});

	it("gives two daemons serving one Project name distinct slots", () => {
		const base = { currentProjectId: "proj", currentStem: null, activeSessionId: null };
		const a = draftSlot({ ...base, currentEndpointId: null });
		const b = draftSlot({ ...base, currentEndpointId: "remote" });
		expect(a).not.toBe(b);
	});

	it("gates a session slot until its durable id is known", () => {
		expect(
			draftSlot({ currentEndpointId: null, currentProjectId: "proj", currentStem: "s", activeSessionId: null }),
		).toBeNull();
	});

	it("has no slot on the launcher", () => {
		expect(
			draftSlot({ currentEndpointId: null, currentProjectId: null, currentStem: null, activeSessionId: null }),
		).toBeNull();
	});
});
