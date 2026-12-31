// pi-bridge service worker — two jobs.
//
// 1. Notification vehicle. Document-created Notification() does not display
//    while the browser is backgrounded on mobile (Firefox Android defers it
//    to foreground; most other mobile browsers throw TypeError).
//    ServiceWorkerRegistration.showNotification() goes through the OS channel
//    and displays regardless.
//
// 2. Offline app shell. The daemon serves the SPA, so a reload while it is
//    down would die on the network before the client's cache-first boot
//    could render anything. The fetch handler keeps the page loadable:
//      - navigations: network-first (deploy freshness — the shell is served
//        no-cache), falling back to the last cached shell;
//      - /assets/*: cache-first (vite content-hashes them and the daemon
//        serves them immutable);
//      - everything else (the WebSocket RPC is not a fetch at all): never
//        intercepted, never cached.
//    Requests are discriminated by mode and URL, never by re-implementing
//    the server's resource-vs-address path rule — the daemon stays the
//    single authority for what a path means. The vite dev server is
//    unaffected: it serves no /assets/* paths, and network-first
//    navigations pass through whenever it is up.
//
// clients.claim(): take control of the loading page immediately, so
// navigator.serviceWorker.controller is set on first visit without a
// reload — the page can then route notifications through this SW.
const BASE_PATH = new URL(self.registration.scope).pathname;
// CacheStorage spans the origin. Match storageKey() in the page's upgrade path.
const CACHE_PREFIX = BASE_PATH === "/" ? "pi-bridge-shell-v" : `${BASE_PATH}:pi-bridge-shell-v`;
const SHELL_CACHE = `${CACHE_PREFIX}1`;
const SHELL_KEY = `${BASE_PATH}index.html`;

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((names) => {
				const old = names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== SHELL_CACHE);
				return Promise.all(old.map((name) => caches.delete(name)));
			})
			.then(() => self.clients.claim()),
	);
});

// A completion notification names the Session it is about (ADR 23). A click
// therefore has to land on that Session, not merely on the app:
//   - an open client is focused and told which address to open (the page owns
//     navigation through its own open intent — the worker never writes a route);
//   - with no client, the address is a plain route, so opening it directly is
//     the same navigation the page would perform.
// The address is encoded segment by segment: a stem is a relative path, and a
// segment may contain characters that are not URL-safe.
function sessionUrl(projectId, stem) {
	if (typeof projectId !== "string" || typeof stem !== "string" || projectId === "" || stem === "") return null;
	const path = stem.split("/").map(encodeURIComponent).join("/");
	return `${BASE_PATH}${encodeURIComponent(projectId)}/${path}`;
}

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const data = event.notification.data || {};
	event.waitUntil(
		(async () => {
			const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			const client = clients.find((c) => "focus" in c && c.url.startsWith(self.registration.scope));
			if (client) {
				await client.focus();
				client.postMessage({
					type: "open-session",
					projectId: data.projectId,
					stem: data.stem,
				});
				return;
			}
			const url = sessionUrl(data.projectId, data.stem);
			if (url !== null) await self.clients.openWindow(url);
		})(),
	);
});

// The fetch policy as a directly testable function: `deps` injects `fetch`
// and the Cache API so unit tests can run this file with stubs. Returns a
// Response promise, or null when the request must pass through untouched.
function fetchPolicy(request, deps) {
	if (request.method !== "GET") return null;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE_PATH)) return null;

	if (request.mode === "navigate") {
		return deps.fetch(request).then((response) => {
			if (!response.ok) return response;
			// The daemon answers every navigation with the same shell; keep the
			// newest one for the offline fallback. A failed cache write must
			// not fail the navigation.
			const copy = response.clone();
			return deps.caches
				.open(SHELL_CACHE)
				.then((cache) => cache.put(SHELL_KEY, copy))
				.then(() => response, () => response);
		}, () =>
			deps.caches.open(SHELL_CACHE).then((cache) => cache.match(SHELL_KEY)).then((shell) => {
				if (shell) return shell;
				throw new Error("offline and no cached shell");
			}),
		);
	}

	if (url.pathname.startsWith(`${BASE_PATH}assets/`)) {
		return deps.caches.open(SHELL_CACHE).then((cache) =>
			cache.match(request).then((hit) => {
				if (hit) return hit;
				return deps.fetch(request).then((response) => {
					if (!response.ok) return response;
					const copy = response.clone();
					return cache.put(request, copy).then(() => response, () => response);
				});
			}),
		);
	}

	return null;
}

self.addEventListener("fetch", (event) => {
	// `fetch` is a WebIDL operation, not a plain function: extracted and
	// called unbound (deps.fetch(request)) its receiver is `deps`, and the
	// binding rejects it — "fetch called on an object that does not implement
	// interface WorkerGlobalScope" — so every cache miss failed. Bind it to
	// the worker global before handing it to the policy.
	const handler = fetchPolicy(event.request, { fetch: fetch.bind(self), caches });
	if (handler !== null) event.respondWith(handler);
});
