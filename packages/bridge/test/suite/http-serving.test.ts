// HTTP serving tests. The daemon owns a small asset surface: a request whose
// first path segment names a top-level entry of the web build is a resource
// (miss -> 404, traversal -> 403); every other path is a client address and
// gets the shell. Covered for both asset sources — the disk web root and the
// embedded (single-file binary) map — which share the routing and differ only
// in I/O.

import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { Daemon, type DaemonOptions } from "../../src/host/index.ts";

interface Reply {
	status: number | undefined;
	contentType: string | undefined;
	cacheControl: string | undefined;
	location: string | undefined;
	body: string;
}

const daemons: Daemon[] = [];
const cleanups: Array<() => void> = [];

afterEach(async () => {
	while (daemons.length) {
		const d = daemons.pop();
		if (d) await d.dispose();
	}
	while (cleanups.length) cleanups.pop()?.();
});

function makeTempDir(label: string): string {
	const dir = join(tmpdir(), `pi-bridge-http-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

async function startDaemon(opts: DaemonOptions): Promise<number> {
	const daemon = new Daemon();
	daemons.push(daemon);
	await daemon.start(opts);
	const addr = daemon.address;
	if (!addr) throw new Error("daemon not listening");
	return addr.port;
}

/** Raw request (no fetch normalization) so path-escape cases hit the server
 * with the literal bytes a hostile client would send. */
function request(port: number, path: string): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const req = http.get({ host: "127.0.0.1", port, path }, (res) => {
			let body = "";
			res.on("data", (chunk) => {
				body += chunk;
			});
			res.on("end", () => {
				resolve({
					status: res.statusCode,
					contentType: res.headers["content-type"],
					cacheControl: res.headers["cache-control"],
					location: res.headers.location,
					body,
				});
			});
		});
		req.on("error", reject);
	});
}

/** Address-shaped paths (the client resolves them): the Project home, one
 * session with a nested stem, both alias scopes, and an unknown first
 * segment. */
const addressRoutes = (pid: string) => [
	"/",
	`/${pid}`,
	`/${pid}/2026-01-01T00-00-00-000Z_sess`,
	`/${pid}/nested/stem`,
	"/@latest",
	"/%40latest",
	`/${pid}/@latest`,
	"/not-a-project",
	"///",
];

describe("HTTP serving", () => {
	it("mounts the embedded shell, assets, manifest and browser socket at the configured path", async () => {
		const agentDir = makeTempDir("mount-agent");
		mkdirSync(join(agentDir, "bridge"));
		writeFileSync(join(agentDir, "bridge", "settings.json"), '{"basePath":"/tools/pi"}');
		const port = await startDaemon({
			port: 0,
			agentDir,
			workerModes: [],
			webRoot: makeTempDir("mount-web"),
			embeddedAssets: {
				"index.html": readFileSync(new URL("../../web/index.html", import.meta.url)).toString("base64"),
				"manifest.webmanifest": readFileSync(
					new URL("../../web/public/manifest.webmanifest", import.meta.url),
				).toString("base64"),
				"assets/app.js": Buffer.from("app").toString("base64"),
			},
		});
		expect(await request(port, "/tools/pi?x=1")).toMatchObject({ status: 308, location: "/tools/pi/?x=1" });
		for (const path of ["/", "/tools/pi2/", "/assets/app.js", "/tools/pi/assets/missing.js"]) {
			expect((await request(port, path)).status, path).toBe(404);
		}
		for (const route of [...addressRoutes("pi"), "/index.html"]) {
			const shell = await request(port, `/tools/pi${route}`);
			expect(shell.body, route).toContain('<base href="/tools/pi/">');
			expect(shell.cacheControl).toBe("no-cache");
		}
		expect(await request(port, "/tools/pi/assets/app.js?v=2")).toMatchObject({
			status: 200,
			body: "app",
			cacheControl: expect.stringContaining("immutable"),
		});
		const manifest = await request(port, "/tools/pi/manifest.webmanifest");
		expect(JSON.parse(manifest.body)).toMatchObject({
			id: "/tools/pi/",
			start_url: "/tools/pi/",
			scope: "/tools/pi/",
			icons: expect.arrayContaining([expect.objectContaining({ src: "/tools/pi/icons/pi-192.png" })]),
		});
		const origin = `ws://127.0.0.1:${port}`;
		const ws = new WebSocket(`${origin}/tools/pi/`);
		try {
			await once(ws, "open");
		} finally {
			ws.close();
		}
		for (const path of ["/", "/tools/pi2/", "/tools/pi/project"]) {
			const rejected = new WebSocket(origin + path);
			await expect(once(rejected, "open")).rejects.toThrow(/Unexpected server response/);
		}
	});

	it("lets an explicit listener path override the file, including a return to root", async () => {
		const agentDir = makeTempDir("override-agent");
		mkdirSync(join(agentDir, "bridge"));
		writeFileSync(join(agentDir, "bridge", "settings.json"), '{"basePath":"/other"}');
		const webRoot = makeTempDir("override-web");
		writeFileSync(join(webRoot, "index.html"), '<head><base href="/"></head>');
		mkdirSync(join(webRoot, "assets"));
		for (const basePath of ["/pi/", "/"]) {
			const port = await startDaemon({ port: 0, agentDir, workerModes: [], webRoot, basePath });
			expect((await request(port, `${basePath}p/a/b`)).body).toContain(`<base href="${basePath}">`);
			expect((await request(port, `${basePath}assets/../../escape`)).status).toBe(403);
		}
	});

	it("rejects invalid paths before binding instead of silently serving the root", async () => {
		const agentDir = makeTempDir("invalid-agent");
		mkdirSync(join(agentDir, "bridge"));
		writeFileSync(join(agentDir, "bridge", "settings.json"), '{"basePath":42}');
		await expect(startDaemon({ agentDir, workerModes: [] })).rejects.toThrow(/basePath in/);
		for (const basePath of ["", "pi", "//host", "/a//b", "/./", "/a/..", "/%2f", "/a?b", "/a#b", '/a"b', "/a\\b"]) {
			await expect(startDaemon({ agentDir, workerModes: [], basePath })).rejects.toThrow(/--base-path/);
		}
	});

	it("serves the shell for addresses and files for resources from the disk web root", async () => {
		const project = makeTempDir("disk-proj");
		const webRoot = makeTempDir("disk-web");
		writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>DISK-SHELL</title>");
		writeFileSync(join(webRoot, "app.js"), "console.log(1)");
		writeFileSync(join(webRoot, "sw.js"), "// sw");
		// Install metadata: the manifest must be a real resource (the shell is HTML,
		// and a manifest that parses as HTML silently kills installability) served
		// with a manifest MIME type and revalidated like the shell.
		writeFileSync(join(webRoot, "manifest.webmanifest"), '{"name":"pi-bridge"}');
		writeFileSync(join(webRoot, "favicon.svg"), "<svg/>");
		mkdirSync(join(webRoot, "icons"));
		writeFileSync(join(webRoot, "icons", "pi-192.png"), "png");
		mkdirSync(join(webRoot, "assets"));
		writeFileSync(join(webRoot, "assets", "index-abc.js"), "console.log(2)");
		const port = await startDaemon({ agentDir: makeTempDir("disk-agent"), allow: [project], webRoot });
		const pid = basename(project).toLowerCase();

		const shell = await request(port, `/${pid}`);
		expect(shell.body).toContain("DISK-SHELL");
		expect(shell.cacheControl).toBe("no-cache");
		for (const path of addressRoutes(pid)) {
			const res = await request(port, path);
			expect(res.status, path).toBe(200);
			expect(res.contentType, path).toContain("text/html");
			expect(res.body, path).toContain("DISK-SHELL");
			expect(res.cacheControl, path).toBe("no-cache");
		}

		const rootFile = await request(port, "/app.js");
		expect(rootFile.status).toBe(200);
		expect(rootFile.contentType).toContain("text/javascript");
		expect(rootFile.body).toBe("console.log(1)");

		const hashed = await request(port, "/assets/index-abc.js");
		expect(hashed.status).toBe(200);
		expect(hashed.body).toBe("console.log(2)");
		expect(hashed.cacheControl).toContain("immutable");

		// The service worker must revalidate so update checks see a new worker.
		const sw = await request(port, "/sw.js");
		expect(sw.status).toBe(200);
		expect(sw.cacheControl).toBe("no-cache");

		const manifest = await request(port, "/manifest.webmanifest");
		expect(manifest.status).toBe(200);
		expect(manifest.contentType).toBe("application/manifest+json");
		expect(manifest.body).toContain("pi-bridge");
		expect(manifest.cacheControl).toBe("no-cache");

		const favicon = await request(port, "/favicon.svg");
		expect(favicon.contentType).toBe("image/svg+xml");
		expect(favicon.cacheControl).toBe("no-cache");

		// Unhashed icon output: cacheable, but not immutable.
		const icon = await request(port, "/icons/pi-192.png");
		expect(icon.status).toBe(200);
		expect(icon.contentType).toBe("image/png");
		expect(icon.cacheControl).toContain("max-age=86400");
		expect((await request(port, "/icons/missing.png")).status).toBe(404);

		expect((await request(port, "/assets/missing.js")).status).toBe(404);
	});

	it("serves the shell for addresses and files for resources from embedded assets (single-file binary path)", async () => {
		const project = makeTempDir("emb-proj");
		// An empty web root isolates the test from any real dist/web on disk.
		const webRoot = makeTempDir("emb-web");
		const embeddedAssets = {
			"index.html": Buffer.from("<!doctype html><title>EMBEDDED-SHELL</title>").toString("base64"),
			"assets/index-abc.js": Buffer.from("console.log(3)").toString("base64"),
			"sw.js": Buffer.from("// sw").toString("base64"),
		};
		const port = await startDaemon({
			agentDir: makeTempDir("emb-agent"),
			allow: [project],
			webRoot,
			embeddedAssets,
		});
		const pid = basename(project).toLowerCase();

		for (const path of addressRoutes(pid)) {
			const res = await request(port, path);
			expect(res.status, path).toBe(200);
			expect(res.contentType, path).toContain("text/html");
			expect(res.body, path).toContain("EMBEDDED-SHELL");
			expect(res.cacheControl, path).toBe("no-cache");
		}

		const hashed = await request(port, "/assets/index-abc.js");
		expect(hashed.status).toBe(200);
		expect(hashed.body).toBe("console.log(3)");
		expect(hashed.cacheControl).toContain("immutable");

		const sw = await request(port, "/sw.js");
		expect(sw.status).toBe(200);
		expect(sw.cacheControl).toBe("no-cache");

		expect((await request(port, "/assets/missing.js")).status).toBe(404);
	});

	it("rejects a Project id that collides with the generated icon directory", async () => {
		// `icons/` is build output, so it is a top-level asset surface entry and a
		// reserved Project id (daemon.ts `staticRoots`). Reserving one name is the
		// price of serving installing metadata from the web root.
		const parent = makeTempDir("icon-parent");
		const project = join(parent, "icons");
		mkdirSync(project, { recursive: true });
		const webRoot = makeTempDir("icon-web");
		writeFileSync(join(webRoot, "index.html"), "<!doctype html>SHELL");
		mkdirSync(join(webRoot, "icons"));
		const daemon = new Daemon();
		daemons.push(daemon);
		await expect(daemon.start({ agentDir: makeTempDir("icon-agent"), allow: [project], webRoot })).rejects.toThrow(
			/is reserved/,
		);
	});

	it("rejects traversal under a resource root and 404s resource misses", async () => {
		const project = makeTempDir("bound-proj");
		const rootParent = makeTempDir("bound-parent");
		const webRoot = join(rootParent, "web");
		mkdirSync(join(webRoot, "assets"), { recursive: true });
		writeFileSync(join(webRoot, "index.html"), "<!doctype html>SHELL");
		writeFileSync(join(webRoot, "assets", "app.js"), "ok");
		writeFileSync(join(rootParent, "secret.txt"), "outside");
		const port = await startDaemon({
			agentDir: makeTempDir("bound-agent"),
			allow: [project],
			webRoot,
		});

		// A resource miss inside the server's surface is a 404.
		expect((await request(port, "/assets/missing.js")).status).toBe(404);
		// Literal `..` under a root resolves outside the web root — containment
		// must reject it before any read (architecture.md §2 security boundary).
		expect((await request(port, "/assets/../../secret.txt")).status).toBe(403);
		// A plain string-prefix pass would also leak sibling directories whose
		// names extend the root's (`web-x` vs `web`).
		mkdirSync(join(rootParent, "web-x"));
		writeFileSync(join(rootParent, "web-x", "secret.txt"), "outside");
		expect((await request(port, "/assets/../../web-x/secret.txt")).status).toBe(403);
		// Outside the asset surface there is no file read: a path outside every
		// root (including a literal `..`) is just an address and gets the shell.
		for (const path of ["/secret.txt", "/../secret.txt"]) {
			const res = await request(port, path);
			expect(res.status, path).toBe(200);
			expect(res.body, path).toContain("SHELL");
		}
	});
});
