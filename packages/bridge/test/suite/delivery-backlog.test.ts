// Bounded delivery (ADR 18): a peer that stops reading must lose its link
// instead of accumulating an unbounded backlog. Closing is the recovery path —
// it releases the observations, accesses, and pending requests that link owned,
// and the owner reconnects. Both transports are checked here: the browser
// Connection and the daemon↔worker link.

import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { Connection } from "../../src/host/connection.ts";
import type { SessionAccess } from "../../src/host/index.ts";
import { MAX_DELIVERY_BACKLOG_BYTES, webSocketLink } from "../../src/host/transport.ts";
import { LinkPeer } from "../../src/host/worker-protocol.ts";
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
		observe: () => ({ ready: Promise.resolve(), pull: async () => [], release: () => {} }),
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

	it("ends a Worker link whose peer stops reading", () => {
		const ws = new BackloggedSocket();
		const link = webSocketLink(ws);
		const reasons: Array<Error | undefined> = [];
		link.onClose((reason) => reasons.push(reason));

		ws.bufferedAmount = MAX_DELIVERY_BACKLOG_BYTES + 1;
		link.send({ kind: "frame" });

		// Closing is what releases the Worker-side demand: the link's close
		// handlers are the only cleanup path a dead peer leaves.
		expect(reasons).toHaveLength(1);
		expect(String(reasons[0])).toMatch(/backlog/);
		expect(ws.closedCode).not.toBeNull();

		// Nothing is buffered after the link closes.
		link.send({ kind: "frame" });
		expect(ws.sent).toEqual([]);
	});

	it("fails pending link requests when its backlog ends the link", async () => {
		const ws = new BackloggedSocket();
		const peer = new LinkPeer(webSocketLink(ws));
		const pending = peer.request({ verb: "openSession" });

		ws.bufferedAmount = MAX_DELIVERY_BACKLOG_BYTES + 1;
		peer.send({ kind: "event" });

		// A recoverable error, not a hang: the caller learns its operation did
		// not arrive instead of waiting for a reply that cannot come.
		await expect(pending).rejects.toThrow(/backlog/);
	});
});
