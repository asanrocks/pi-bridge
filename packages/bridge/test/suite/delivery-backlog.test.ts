// Bounded delivery (ADR 18): a client that stops reading must lose its socket
// instead of accumulating an unbounded backlog. Closing is the recovery path —
// it releases the observations and Worker accesses that socket held, and the
// browser reconnects and re-observes. The daemon↔worker link carries the same
// budget for its own socket; that half lands with the framed link.

import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { Connection, MAX_DELIVERY_BACKLOG_BYTES } from "../../src/host/connection.ts";
import type { SessionAccess } from "../../src/host/index.ts";
import { leaseOf, mockDaemonVerbs, mockSessionRef } from "./conn-helpers.ts";

/** A socket that never drains: `bufferedAmount` is whatever the test sets. */
class BackloggedSocket {
	bufferedAmount = 0;
	readonly sent: string[] = [];
	closedCode: number | null = null;
	private handlers = new Map<string, (data?: unknown) => void>();

	on(event: "message" | "close", cb: (data?: unknown) => void): void {
		this.handlers.set(event, cb);
	}

	send(data: string): void {
		this.sent.push(data);
	}

	close(code?: number): void {
		this.closedCode = code ?? 1000;
	}
}

function access(released: () => void): SessionAccess {
	return {
		ref: mockSessionRef,
		cwd: "/proj",
		observe: () => ({ pull: async () => [], release: () => {} }),
		prompt: async () => {},
		abort: async () => {},
		discardSteer: async () => {},
		setModel: async () => {},
		setThinkingLevel: async () => {},
		renameSession: async () => {},
		setLabel: async () => {},
		navigate: async () => {},
		recoverTurn: async () => "retry",
		release: released,
	};
}

describe("bounded delivery", () => {
	it("closes a client socket that stops reading and releases its observation", async () => {
		const ws = new BackloggedSocket();
		const conn = new Connection(ws as unknown as WebSocket, mockDaemonVerbs, null, false);
		const released = vi.fn();
		await conn.observe({
			authorization: "inc:1",
			observation: "obs-1",
			open: (_id, sink) => leaseOf(access(released), sink),
		});
		const written = ws.sent.length;
		expect(released).not.toHaveBeenCalled();

		// The tab stopped draining. The next push must end the socket rather than
		// grow a backlog nobody will read, and the access it held must be
		// released: a stalled browser cannot pin an Activation.
		ws.bufferedAmount = MAX_DELIVERY_BACKLOG_BYTES + 1;
		conn.push({ kind: "active_sessions_changed", sessions: [] });

		expect(ws.closedCode).toBe(1013);
		expect(conn.isDisposed).toBe(true);
		expect(released).toHaveBeenCalledTimes(1);
		expect(ws.sent).toHaveLength(written);
	});
});
