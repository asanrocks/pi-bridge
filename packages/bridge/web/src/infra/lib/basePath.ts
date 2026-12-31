// The Daemon supplies a slash-terminated <base> before any asset or script.
// The current pathname can be a nested Session and never tells us the mount.
export const BASE_PATH = globalThis.document?.baseURI ? new URL(document.baseURI).pathname : "/";

/** Browser storage is shared by origin. Keep deployment data separate even
 * when two Daemons serve Projects and Sessions with the same names. */
export function storageKey(name: string): string {
	return BASE_PATH === "/" ? name : `${BASE_PATH}:${name}`;
}

/** A parent site's worker can control this page before ours activates. */
export async function appWorker(): Promise<ServiceWorkerRegistration | undefined> {
	const registration = await navigator.serviceWorker?.getRegistration();
	return registration?.scope === window.location.origin + BASE_PATH ? registration : undefined;
}
