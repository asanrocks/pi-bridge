// ============================================================================
// AuthDialog — the password prompt for a daemon started with `--auth`.
//
// The daemon challenges every socket before its Connection exists; the
// connection hook remembers an accepted password and retries it automatically
// on reconnect, so this dialog appears only when there is no accepted password
// yet or the remembered one was rejected.
// ============================================================================

import { useEffect, useRef, useState } from "react";
import { useStore } from "../infra/state/react.ts";
import dialogStyles from "../render/Dialog.module.css";
import { Dialog } from "../render/Dialog.tsx";
import styles from "./AuthDialog.module.css";

export function AuthDialog({ onSubmit }: { onSubmit: (password: string) => void }) {
	const connection = useStore((s) => s.connection);
	const [password, setPassword] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	const open = connection.kind === "auth_required";
	const failed = connection.kind === "auth_required" && connection.failed;

	useEffect(() => {
		if (open) inputRef.current?.focus();
	}, [open]);

	if (!open) return null;
	return (
		<Dialog label="Password required" onClose={() => {}}>
			<div className={dialogStyles.title}>Password required</div>
			<p className={styles.lead}>This pi-bridge daemon requires a password.</p>
			<form
				className={styles.form}
				onSubmit={(e) => {
					e.preventDefault();
					if (password !== "") onSubmit(password);
				}}
			>
				<input
					ref={inputRef}
					className={styles.input}
					type="password"
					value={password}
					onChange={(e) => setPassword(e.target.value)}
					aria-label="Password"
					autoComplete="current-password"
				/>
				{failed && <div className={styles.error}>That password was rejected. Try again.</div>}
				<div className={dialogStyles.actions}>
					<button type="submit" className={dialogStyles.primary} disabled={password === ""}>
						Unlock
					</button>
				</div>
			</form>
		</Dialog>
	);
}
