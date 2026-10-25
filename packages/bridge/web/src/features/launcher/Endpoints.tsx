// ============================================================================
// Endpoints — the daemon picker on the global launcher (ADR 18).
//
// The page's own daemon is always listed and always first: it is where the app
// came from, and it cannot be removed. Adding one stores an absolute ws:// or
// wss:// URL; selecting one routes the store to that daemon, which scopes every
// Project, model, draft, and cache key. The sockets of the daemons already
// visited stay open, so switching back is one init round trip.
//
// The list is client configuration, not daemon state: it survives a daemon
// restart, and a stale entry costs one failed connect, never correctness — the
// Projects and models it shows always come from the daemon that answered.
// ============================================================================

import { useCallback, useMemo, useState } from "react";
import {
	DEFAULT_ENDPOINT_ID,
	defaultEndpoint,
	type Endpoint,
	endpointDisplayName,
	findEndpoint,
	isValidEndpointId,
	loadEndpoints,
	removeEndpoint,
	saveEndpoint,
} from "../../infra/net/endpoints.ts";
import { useStore } from "../../infra/state/store.tsx";
import styles from "./Endpoints.module.css";

export function Endpoints({ onSwitch }: { onSwitch: (endpointId: string) => void }) {
	const currentEndpointId = useStore((s) => s.currentEndpointId) ?? DEFAULT_ENDPOINT_ID;
	const [endpoints, setEndpoints] = useState<Endpoint[]>(() => loadEndpoints());
	const [adding, setAdding] = useState(false);
	const [id, setId] = useState("");
	const [url, setUrl] = useState("");
	const [error, setError] = useState<string | null>(null);

	const current = useMemo(() => findEndpoint(currentEndpointId) ?? defaultEndpoint(), [currentEndpointId]);

	const add = useCallback(() => {
		const result = saveEndpoint({ id: id.trim(), label: id.trim(), url: url.trim() });
		if (!result.ok) {
			setError(result.error);
			return;
		}
		setEndpoints(loadEndpoints());
		setAdding(false);
		setId("");
		setUrl("");
		setError(null);
	}, [id, url]);

	const drop = useCallback(
		(endpointId: string) => {
			removeEndpoint(endpointId);
			setEndpoints(loadEndpoints());
			// Removing the endpoint being shown lands on the default one rather
			// than leaving the app pointed at an address it no longer knows.
			if (endpointId === currentEndpointId) onSwitch(DEFAULT_ENDPOINT_ID);
		},
		[currentEndpointId, onSwitch],
	);

	return (
		<>
			<div className={styles.header}>
				<span className={styles.headerTitle}>Daemons</span>
				{!adding && (
					<button type="button" className={styles.addBtn} onClick={() => setAdding(true)}>
						Add
					</button>
				)}
			</div>
			<div className={styles.rows}>
				{endpoints.map((endpoint) => {
					const selected = endpoint.id === currentEndpointId;
					return (
						<div key={endpoint.id} className={styles.row}>
							<span className={styles.dot} aria-hidden="true" data-selected={selected} />
							<button
								type="button"
								className={styles.rowMain}
								onClick={() => onSwitch(endpoint.id)}
								disabled={selected}
								title={endpoint.url || "the daemon that served this page"}
							>
								<span className={styles.name}>{endpointDisplayName(endpoint)}</span>
								<span className={styles.address}>
									<bdi>{endpoint.url || "this page"}</bdi>
								</span>
							</button>
							{endpoint.id !== DEFAULT_ENDPOINT_ID && (
								<button
									type="button"
									className={styles.removeBtn}
									onClick={() => drop(endpoint.id)}
									title={`Forget ${endpointDisplayName(endpoint)}`}
								>
									Forget
								</button>
							)}
						</div>
					);
				})}
			</div>
			{adding ? (
				<div className={styles.form}>
					<input
						className={styles.input}
						placeholder="name"
						value={id}
						onChange={(event) => setId(event.target.value)}
						aria-label="Daemon name"
					/>
					<input
						className={styles.input}
						placeholder="ws://host:port"
						value={url}
						onChange={(event) => setUrl(event.target.value)}
						aria-label="Daemon WebSocket URL"
					/>
					<button type="button" className={styles.addBtn} onClick={add} disabled={!isValidEndpointId(id.trim())}>
						Add
					</button>
					<button
						type="button"
						className={styles.removeBtn}
						onClick={() => {
							setAdding(false);
							setError(null);
						}}
					>
						Cancel
					</button>
					{error && <div className={styles.error}>{error}</div>}
				</div>
			) : (
				<div className={styles.hint}>
					Showing <bdi>{endpointDisplayName(current)}</bdi>. Switching connects to that daemon; Projects, models,
					drafts, and cached history stay scoped to it.
				</div>
			)}
		</>
	);
}
