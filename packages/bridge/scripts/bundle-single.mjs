// Build step: embed built web assets + build metadata into the CLI bundle,
// producing dist/pi-bridge — a single-file, standalone node runner.
//
// Strategy:
//   1. Read the build stamp (scripts/build-stamp.mjs) and refuse a web bundle
//      built for development.
//   2. Read all built web assets (dist/web/) and base64-encode them.
//   3. Write the real asset map and build stamp as generated modules under
//      dist/.bundle/, and redirect the two stub imports to them in esbuild.
//      The compiled stubs (dist/host/embedded-assets.js, dist/version.js) are
//      left untouched: a later `npm run dev` must keep serving dist/web, not
//      a stale copy of this binary's web bundle.
//   4. Bundle the CLI entrypoint with esbuild — npm deps are inlined so
//      the .mjs is self-contained: chmod +x and run anywhere node is.
//   5. Embed the Photon wasm so image reads keep working in the bundle (see
//      the banner comment in step 4).

import { chmodSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { buildBundleBanner, readPhotonWasmBase64 } from "./bundle-banner.mjs";
import { generatedModulePlugin, stageGeneratedModules } from "./bundle-generated.mjs";
import { readBuildStamp } from "./build-stamp.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const webDir = join(root, "dist", "web");
const bundleDataDir = join(root, "dist", ".bundle");
const versionStubPath = join(root, "dist", "version.js");
const embeddedAssetsStubPath = join(root, "dist", "host", "embedded-assets.js");
const outFile = join(root, "dist", "pi-bridge");

// 0. Refuse a web bundle built for development. Its stamp is the marker that
//    switches the browser's build check off, so shipping one would silently
//    disable the check for every reader of this binary — the failure would be
//    invisible, which is exactly what the check exists to prevent.
if (existsSync(join(webDir, ".dev-build"))) {
	console.error(
		"refusing to bundle: dist/web was built by `npm run build:web:dev` (no build stamp). " +
			"Run `npm run build:web` first.",
	);
	process.exit(1);
}

const stamp = readBuildStamp(root);

// The pi runtime the bridge embeds. Resolve the installed package (what esbuild
// actually inlines) rather than trusting the declared range; fall back to the
// dependency pin if resolution fails (e.g. an unbuilt checkout).
function resolveBundledVersion(name) {
	try {
		let dir = dirname(fileURLToPath(import.meta.resolve(name)));
		while (true) {
			const candidate = join(dir, "package.json");
			if (existsSync(candidate)) {
				const pkg = JSON.parse(readFileSync(candidate, "utf8"));
				if (pkg.name === name) return pkg.version ?? "unknown";
			}
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	} catch {
		// fall through to the declared dependency pin
	}
	const declared = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies?.[name];
	return typeof declared === "string" ? declared : "unknown";
}

const piCoreVersion = resolveBundledVersion("@earendil-works/pi-coding-agent");

console.log(
	`version: ${stamp.version}, commit: ${stamp.commit}, date: ${stamp.date}, pi-core: ${piCoreVersion}`,
);

// 1. Read all web assets and base64-encode them.
function collectFiles(dir) {
	const result = {};
	if (!existsSync(dir)) {
		console.warn("web assets directory not found:", dir);
		return result;
	}
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			Object.assign(result, collectFiles(full));
		} else {
			const key = relative(webDir, full).replace(/\\/g, "/");
			result[key] = readFileSync(full).toString("base64");
		}
	}
	return result;
}

const assets = collectFiles(webDir);
console.log(`embedded ${Object.keys(assets).length} web assets`);

// 2. Stage the generated modules under dist/.bundle/. The redirect plugin
//    makes esbuild read these instead of the compiled stubs, so the checkout's
//    dist keeps the stubs a plain build emits.
const generated = stageGeneratedModules({ dir: bundleDataDir, stamp, piCore: piCoreVersion, assets });

// 3. Bundle the CLI entrypoint with esbuild — inline all npm deps so the
//    .mjs is self-contained. The banner (see bundle-banner.mjs) sets up a
//    global `require` for packages that use dynamic require() of node builtins
//    (cross-spawn) and installs the in-memory Photon wasm read.
await esbuild.build({
	entryPoints: [join(root, "dist", "cli.js")],
	bundle: true,
	platform: "node",
	format: "esm",
	outfile: outFile,
	external: ["node:*"],
	plugins: [
		generatedModulePlugin({
			generated,
			stubs: { versionPath: versionStubPath, embeddedAssetsPath: embeddedAssetsStubPath },
		}),
	],
	minify: true,
	banner: {
		js: buildBundleBanner(readPhotonWasmBase64()),
	},
	logOverride: {
		"ignored-bare-import": "silent",
	},
});

chmodSync(outFile, 0o755);
rmSync(bundleDataDir, { recursive: true, force: true });
console.log("bundled ->", outFile);
