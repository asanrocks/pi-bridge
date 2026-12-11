// The single-file build stages its version and web-asset modules outside tsc's
// outputs and redirects the compiled stub imports to them. This is the guard
// against a binary build poisoning a later `npm run dev` (the dev run would
// otherwise serve the binary's frozen web bundle and build stamp).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { generatedModulePlugin, stageGeneratedModules } from "./bundle-generated.mjs";

test("stages generated modules and redirects the stubs without rewriting them", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bridge-bundle-"));
	try {
		const app = join(dir, "app");
		mkdirSync(app);
		writeFileSync(
			join(app, "entry.js"),
			'import embedded from "./embedded-assets.js";\nimport { commit } from "./version.js";\nexport default { assets: Object.keys(embedded), commit };\n',
		);
		// The compiled stubs a plain build would have emitted.
		writeFileSync(join(app, "embedded-assets.js"), "const embeddedAssets = {};\nexport default embeddedAssets;\n");
		writeFileSync(join(app, "version.js"), 'export const commit = "dev";\n');

		const generated = stageGeneratedModules({
			dir: join(dir, "gen"),
			stamp: { version: "1.2.3", commit: "abc123", date: "2026-01-02" },
			piCore: "9.9.9",
			assets: { "index.html": "aGk=" },
		});
		const outfile = join(dir, "out.mjs");
		await esbuild.build({
			entryPoints: [join(app, "entry.js")],
			bundle: true,
			platform: "node",
			format: "esm",
			outfile,
			plugins: [
				generatedModulePlugin({
					generated,
					stubs: {
						versionPath: join(app, "version.js"),
						embeddedAssetsPath: join(app, "embedded-assets.js"),
					},
				}),
			],
		});

		const bundled = await import(pathToFileURL(outfile).href);
		assert.deepEqual(bundled.default, { assets: ["index.html"], commit: "abc123" });
		// The stubs the checkout keeps are untouched, so the next plain build and
		// dev run serve dist/web and the development stamp.
		assert.equal(
			readFileSync(join(app, "embedded-assets.js"), "utf8"),
			"const embeddedAssets = {};\nexport default embeddedAssets;\n",
		);
		assert.equal(readFileSync(join(app, "version.js"), "utf8"), 'export const commit = "dev";\n');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
