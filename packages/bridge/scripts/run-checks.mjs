// Runs the bridge package's checks side by side instead of one after another.
// The web type check waits for the model build it references; every other
// check is independent. A step's output is printed in one piece once it ends,
// under its name; the run fails if any step failed.
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSC = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
const TEST_FILES = readdirSync(join(ROOT, "scripts"))
	.filter((name) => name.endsWith(".test.mjs"))
	.sort()
	.map((name) => join("scripts", name));

const STEPS = [
	["tests", [process.execPath, "--test", ...TEST_FILES]],
	["boundaries", [process.execPath, "scripts/check-bridge-boundaries.mjs"]],
	["doors", [process.execPath, "scripts/check-bridge-doors.mjs"]],
	["layers", [process.execPath, "scripts/check-bridge-layers.mjs"]],
	["doc refs", [process.execPath, "scripts/check-bridge-doc-refs.mjs"]],
	["model types", [process.execPath, TSC, "-b", "tsconfig.model.json"]],
];

const results = await Promise.all(STEPS.map(([name, [executable, ...args]]) => run(name, executable, args)));
if (results.every(({ name, code }) => name !== "model types" || code === 0)) {
	results.push(await run("web types", process.execPath, [TSC, "--noEmit", "-p", "web/tsconfig.json"]));
}
const failed = results.filter(({ code }) => code !== 0);
for (const { name, code } of failed) console.error(`check failed: ${name} (exit ${code})`);
process.exit(failed.length === 0 ? 0 : 1);

/** Runs one step, printing its output in one piece when it ends. */
function run(name, executable, args) {
	const started = performance.now();
	return new Promise((done) => {
		const child = spawn(executable, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
		const output = [];
		child.stdout.on("data", (chunk) => output.push(chunk));
		child.stderr.on("data", (chunk) => output.push(chunk));
		child.on("close", (code) => {
			const seconds = ((performance.now() - started) / 1000).toFixed(1);
			const text = Buffer.concat(output).toString().trimEnd();
			console.log(`── ${name} (${seconds} s)${code === 0 ? "" : `: exit ${code}`}${text === "" ? "" : `\n${text}`}`);
			done({ name, code: code ?? 1 });
		});
	});
}
