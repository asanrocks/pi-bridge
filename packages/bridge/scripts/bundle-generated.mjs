// ============================================================================
// Generated modules for the single-file build.
//
// The binary needs a version module and a base64 web-asset map, but both have
// compiled stubs in `dist/` that a plain build and `npm run dev` serve. Writing
// the generated data into those stubs poisons the checkout: the next dev run
// would serve the binary's old web bundle instead of its fresh `dist/web`, and
// report the binary's build stamp.
//
// So the generated modules are staged under `dist/.bundle/` and esbuild resolves
// the two stub imports to them for this bundle only. `bundle-single.mjs` owns
// the staging directory's lifetime; this module owns its contents and the
// resolver.
// ============================================================================

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { versionModuleSource } from "./build-stamp.mjs";

/**
 * Write the staged version and web-asset modules under `dir`, returning the
 * paths the resolver redirects to.
 * @param {{ dir: string, stamp: { version: string, commit: string, date: string }, piCore: string, assets: Record<string, string> }} options
 * @returns {{ versionPath: string, embeddedAssetsPath: string }}
 */
export function stageGeneratedModules({ dir, stamp, piCore, assets }) {
	mkdirSync(dir, { recursive: true });
	const versionPath = join(dir, "version.js");
	const embeddedAssetsPath = join(dir, "embedded-assets.js");
	writeFileSync(versionPath, versionModuleSource(stamp, piCore), "utf8");
	writeFileSync(
		embeddedAssetsPath,
		`const embeddedAssets = ${JSON.stringify(assets)};\nexport default embeddedAssets;\n`,
		"utf8",
	);
	return { versionPath, embeddedAssetsPath };
}

/**
 * Redirect the compiled stubs' imports to the staged modules. The filter names
 * the two files, and the resolve is checked against the exact stub paths, so a
 * dependency's own `version.js` is never hijacked. Nothing on disk is touched.
 * @param {{ generated: { versionPath: string, embeddedAssetsPath: string }, stubs: { versionPath: string, embeddedAssetsPath: string } }} paths
 * @returns {import("esbuild").Plugin}
 */
export function generatedModulePlugin({ generated, stubs }) {
	const redirect = (stubPath, generatedPath) => (args) =>
		resolve(dirname(args.importer), args.path) === stubPath ? { path: generatedPath } : null;
	return {
		name: "bundle-generated-modules",
		setup(build) {
			build.onResolve(
				{ filter: /(^|\/)version\.js$/ },
				redirect(stubs.versionPath, generated.versionPath),
			);
			build.onResolve(
				{ filter: /(^|\/)embedded-assets\.js$/ },
				redirect(stubs.embeddedAssetsPath, generated.embeddedAssetsPath),
			);
		},
	};
}
