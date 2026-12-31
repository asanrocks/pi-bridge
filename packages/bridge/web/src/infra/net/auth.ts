// ============================================================================
// auth — the browser half of the optional daemon password handshake.
//
// The password is a plaintext bearer credential, remembered per deployment in
// localStorage and sent on every WebSocket reconnect. A magic URL carries it in
// the fragment (`#auth=<password>`), which browsers do not send to the server;
// the fragment is removed with replaceState once captured.
// ============================================================================

import { storageKey } from "../lib/basePath.ts";

const STORAGE_KEY = storageKey("pi-bridge:auth-password");

/** Split an auth magic fragment out of a URL hash. Other hash parameters stay
 * in the returned `hash`; an empty result means no hash. */
export function parseAuthFragment(hash: string): { password: string | null; hash: string } {
	const raw = hash.startsWith("#") ? hash.slice(1) : hash;
	if (raw === "") return { password: null, hash };
	const params = new URLSearchParams(raw);
	const password = params.get("auth");
	if (password === null) return { password: null, hash };
	params.delete("auth");
	const rest = params.toString();
	return { password, hash: rest === "" ? "" : `#${rest}` };
}

/** Read the remembered password, or null when none is stored. */
export function readRememberedPassword(): string | null {
	try {
		return localStorage.getItem(STORAGE_KEY);
	} catch {
		return null;
	}
}

/** Remember a password that the daemon accepted. */
export function rememberPassword(password: string): void {
	try {
		localStorage.setItem(STORAGE_KEY, password);
	} catch {
		// Private mode or disabled storage: auth still works for this socket.
	}
}

/** Drop a rejected remembered password. */
export function forgetRememberedPassword(): void {
	try {
		localStorage.removeItem(STORAGE_KEY);
	} catch {
		// Nothing to clear when storage is unavailable.
	}
}

/** Take the password from a magic URL and clean it out of the address bar.
 * Returns null when the URL carries no auth fragment. */
export function takeAuthPasswordFromUrl(): string | null {
	const { password, hash } = parseAuthFragment(window.location.hash);
	if (password === null) return null;
	const next = `${window.location.pathname}${window.location.search}${hash}`;
	window.history.replaceState(null, "", next);
	return password;
}
