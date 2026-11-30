// Agent paths as a reader sees them. The projection stores the canonical path
// (the spawn-card join needs it) and the renderer shortens it with the one rule
// below; the envelope's payload is tested through the projection itself
// (viewmodel-unit), because `agent-mail.ts` is not part of the public surface.

import { describe, expect, it } from "vitest";
import { displayAgentPath } from "../../src/viewmodel/index.ts";

describe("displayAgentPath", () => {
	it("drops the tree root and joins the task names", () => {
		expect(displayAgentPath("/root")).toBe("root");
		expect(displayAgentPath("/root/scout")).toBe("scout");
		expect(displayAgentPath("/root/task1/task_3")).toBe("task1 / task_3");
	});

	it("accepts the path without its leading slash", () => {
		expect(displayAgentPath("root/scout")).toBe("scout");
	});

	it("does not invent a tree for a path outside it", () => {
		expect(displayAgentPath("/elsewhere/x")).toBe("elsewhere/x");
		expect(displayAgentPath("")).toBe("");
	});
});
