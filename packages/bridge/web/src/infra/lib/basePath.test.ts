// A nested deployment with a Project whose name repeats the mount's last segment.
import { afterEach, describe, expect, it, vi } from "vitest";
import { reloadFromDaemon } from "./appUpgrade.ts";
import { appWorker, BASE_PATH, storageKey } from "./basePath.ts";
import { aliasPath, launcherPath, parseRoute, projectPath, sessionPath, writeRoute } from "./routes.ts";

vi.hoisted(() => {
	vi.stubGlobal("document", { baseURI: "https://example.test/tools/pi/" });
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("browser base path", () => {
	it("reads one prefix before decoding addresses and writes it exactly once", () => {
		expect(BASE_PATH).toBe("/tools/pi/");
		expect(launcherPath()).toBe("/tools/pi/");
		expect(projectPath("pi")).toBe("/tools/pi/pi");
		expect(aliasPath("latest")).toBe("/tools/pi/@latest");
		expect(parseRoute(aliasPath("latest", "pi"))).toEqual({ kind: "alias", alias: "latest", projectId: "pi" });
		expect(parseRoute("/tools/pi2/proj")).toEqual({ kind: "launcher" });
		const path = sessionPath("my proj", "x/y%2Fz");
		expect(path).toBe("/tools/pi/my%20proj/x/y%252Fz");
		const route = parseRoute(path);
		expect(route).toEqual({ kind: "session", projectId: "my proj", stem: "x/y%2Fz" });
		const replaceState = vi.fn();
		vi.stubGlobal("window", { location: { pathname: launcherPath() }, history: { replaceState } });
		writeRoute(route);
		expect(replaceState).toHaveBeenCalledWith(null, "", path);
	});

	it("leaves the parent registration and unrelated caches alone at upgrade", async () => {
		const origin = "https://example.test";
		const reload = vi.fn();
		const update = vi.fn();
		const remove = vi.fn();
		vi.stubGlobal("window", { location: { origin, reload } });
		vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ scope: `${origin}/`, update }) } });
		vi.stubGlobal("caches", {
			keys: async () => [
				"other",
				"pi-bridge-shell-v1",
				"/tools/pi/:pi-bridge-shell-v1",
				"/tools/pi2/:pi-bridge-shell-v1",
			],
			delete: remove,
		});
		expect(storageKey("pi-bridge:auth-password")).toBe("/tools/pi/:pi-bridge:auth-password");
		expect(await appWorker()).toBeUndefined();
		await reloadFromDaemon();
		expect(remove.mock.calls).toEqual([["/tools/pi/:pi-bridge-shell-v1"]]);
		expect(update).not.toHaveBeenCalled();
		expect(reload).toHaveBeenCalledOnce();
	});
});
