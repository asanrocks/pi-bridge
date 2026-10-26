// ============================================================================
// Worker transport — the smallest duplex message channel the protocol needs.
//
// One contract, two adapters: a WebSocket (a remote Worker) and an in-memory
// pair (deterministic ordering and failure tests). Nothing above this file
// knows which one it holds.
// ============================================================================

/** A bidirectional frame channel. Frames are already JSON-shaped; ordering is
 * the transport's responsibility and is preserved (reliable ordered delivery,
 * like the browser WebSocket). */
export interface Link {
	send(frame: Record<string, unknown>): void;
	onMessage(listener: (frame: Record<string, unknown>) => void): void;
	onClose(listener: (reason?: Error) => void): void;
	close(): void;
}

/**
 * Backlog at which a peer that stopped reading loses its link. Document frames
 * are large and can arrive faster than a stalled peer drains them, so an
 * unbounded buffer would grow without limit. Closing is the recovery path: it
 * releases the observations, accesses, and lazy demand that link owned, and the
 * owner reconnects. The budget is deliberately generous — a healthy initial
 * sync of a large Session must never trip it.
 */
export const MAX_DELIVERY_BACKLOG_BYTES = 8 * 1024 * 1024;

/** Adapt a `ws` socket. A malformed frame is dropped: the protocol layer
 * rejects anything it cannot route, and one bad frame must not kill a link
 * that carries a live Document. */
export function webSocketLink(ws: {
	send(data: string): void;
	on(event: "message", cb: (data: unknown) => void): void;
	on(event: "close", cb: () => void): void;
	close(): void;
	/** Queued-but-unwritten bytes, when the socket exposes them. */
	bufferedAmount?: number;
}): Link {
	const messageListeners = new Set<(frame: Record<string, unknown>) => void>();
	const closeListeners = new Set<(reason?: Error) => void>();
	let closed = false;
	let notified = false;
	// Notify once: an overflow closes the link itself, and the socket's own close
	// event follows.
	const notifyClose = (reason?: Error) => {
		if (notified) return;
		notified = true;
		for (const listener of closeListeners) listener(reason);
	};
	ws.on("message", (data) => {
		let frame: unknown;
		try {
			frame = JSON.parse(String(data));
		} catch {
			return;
		}
		if (frame === null || typeof frame !== "object" || Array.isArray(frame)) return;
		for (const listener of messageListeners) listener(frame as Record<string, unknown>);
	});
	ws.on("close", () => {
		closed = true;
		notifyClose();
	});
	return {
		send(frame) {
			if (closed) return;
			// A peer that stops reading must end its link, not accumulate a backlog
			// nobody will drain (ADR 18).
			if ((ws.bufferedAmount ?? 0) > MAX_DELIVERY_BACKLOG_BYTES) {
				closed = true;
				notifyClose(new Error("Worker link closed: delivery backlog exceeded"));
				try {
					ws.close();
				} catch {
					// Already closing.
				}
				return;
			}
			try {
				ws.send(JSON.stringify(frame));
			} catch {
				// A send on a closing socket is a disconnect, not a protocol error.
			}
		},
		onMessage(listener) {
			messageListeners.add(listener);
		},
		onClose(listener) {
			closeListeners.add(listener);
		},
		close() {
			if (closed) return;
			closed = true;
			ws.close();
		},
	};
}

/**
 * An in-memory link pair with socket-like delivery: a frame is delivered on a
 * later microtask, never during `send`. Tests need that for the same reason the
 * real link has it — a request may arrive while the sender is still in the
 * middle of its own call, and neither side may re-enter.
 */
export function createLinkPair(): [Link, Link] {
	let leftClosed = false;
	let rightClosed = false;
	const make = (
		send: (frame: Record<string, unknown>) => void,
		isClosed: () => boolean,
		markClosed: () => void,
	): { link: Link; messages: Set<(frame: Record<string, unknown>) => void>; closes: Set<(r?: Error) => void> } => {
		const messages = new Set<(frame: Record<string, unknown>) => void>();
		const closes = new Set<(r?: Error) => void>();
		const link: Link = {
			send(frame) {
				if (isClosed()) return;
				const delivered = structuredClone(frame);
				queueMicrotask(() => {
					if (isClosed()) return;
					send(delivered);
				});
			},
			onMessage(listener) {
				messages.add(listener);
			},
			onClose(listener) {
				closes.add(listener);
			},
			close() {
				if (isClosed()) return;
				markClosed();
				for (const listener of closes) listener();
			},
		};
		return { link, messages, closes };
	};

	const a = make(
		(frame) => {
			for (const listener of b.messages) listener(frame);
		},
		() => leftClosed,
		() => {
			leftClosed = true;
		},
	);
	const b = make(
		(frame) => {
			for (const listener of a.messages) listener(frame);
		},
		() => rightClosed,
		() => {
			rightClosed = true;
		},
	);
	return [a.link, b.link];
}
