# ADR 25: Component Doors and the Compiler

**Status:** Accepted. TypeScript cannot express a door inside one package
(evidence 1–3); a linter can (evidence 4), so declare-door rules moved to
`scripts/check-bridge-doors.mjs` in the same run as the boundary scan. The
plumbing differs from this record's first recommendation, for the reason given
under Decision, and is recorded there.

## Context

[ADR 24](0024-compiler-visible-boundaries.md) split `src/` into four composite
TypeScript projects, so an import across layers is a resolution error rather
than a rule the component table has to remember. The layer projects are in
`npm run check` through `scripts/check-bridge-layers.mjs` (shape) and in the
build and editor through `tsc -b` (resolution).

That leaves the finer boundary — a component's private modules. The manifest in
`scripts/bridge-manifest.mjs` says `src/core/document/document.ts` is
reachable only through `src/core/document/index.ts` or `contract.ts`. The
question this record answers: can a compiler project carry that rule instead,
so the door is a resolution error and the table can shrink?

The next step of the intended refactor (one owner per session fact, smaller
closures) depends on the answer: compiler-enforced doors would let a moved
symbol fail loudly at every call site, while table-enforced doors need a gate
run to find the same breakage.

## Evidence

Three probes with TypeScript 7.0.2 — two on this tree, one on a fixture pair —
show that no project or program in the repository confines a component's
private files. A fourth probe shows the mechanism that does work without
splitting the package.

1. **A layer project accepts a sibling component's private import.** With a
   probe file `src/core/replication/__probe.ts` importing
   `../document/document.ts`, `tsc -p tsconfig.core.json --noEmit` exits 0:
   both files belong to the same project, and TypeScript has no per-directory
   visibility inside one file list.
2. **The web client's program accepts any bridge source.** With a probe file
   `web/src/__probe_private.ts` importing
   `../../src/core/document/document.ts`, `tsc -p web/tsconfig.json --noEmit`
   exits 0. `web/tsconfig.json` lists only `web/src/**`, resolves the imported
   file as an out-of-project source, and has no `rootDir` to violate.
3. **A project reference does not confine the referenced project either.** A
   fixture pair where project `b` references project `a` and imports
   `a/src/private.ts` builds clean with `tsc -b`. A referenced project lists
   every one of its files, so a private file is "inside a project list" and the
   import is legal. Without the reference the same import fails (TS6305 here,
   TS6307 for a file claimed by another project), which is why references
   enforce direction and nothing else.
4. **A first-party linter rule confines the door.** With a throwaway
   `biome.json` whose override for `src/core/replication/**` enables
   `noRestrictedImports` with `patterns: [{ group: ["**/document/*",
   "!**/document/index.ts", "!**/document/contract.ts"] }]`, Biome 2.3.5
   reports `../document/document.ts` and accepts `../document/index.ts`.
   Gitignore negation expresses the door, and overrides scope it to the
   consumer's directory, so self-imports inside the component stay legal. It
   matches specifier text, not resolved paths.

For the two real-tree probes, the boundary gate rejected the
same import in the same second with `Document internals are private`; the door
lint owns that rule now. Probes 3
and 4 ran in temporary directories outside the repository; probe 3's
in-repository analogue is probe 1, which the table rejects. The probes were
deleted after measuring, and probe 3 is pinned by the test
`does not confine a referenced project's private files` in
`scripts/check-bridge-layers.test.mjs`.

## The options

| Option | Door is a resolution error | Cost |
| --- | --- | --- |
| Per-component TypeScript projects | No (evidence 3) | 20 projects, disjoint includes, and a build order; buys nothing for doors |
| Per-component workspace packages with `exports` | Yes | A package per component (~20), a lockfile change, and `web/` HMR imports move behind aliases; conflicts with the one-package rule in the package guide |
| One linter rule with per-directory globs | Yes, at lint time (evidence 4) | `noRestrictedImports.patterns` in one rule expresses declare-door rules; barrel re-export and test-door rules still need the script, and specifier text (not the resolved path) is matched |
| Keep the table | No | Already paid: one 1,330-line gate, one table entry per component |

## Decision

Declare-door rules are a lint rule built from the component manifest at run
time; layer direction, disjointness, and the `pi-*` declaration rule stay
compiler facts.

- `scripts/check-bridge-doors.mjs` turns the manifest
  (`scripts/bridge-manifest.mjs`, the one policy module both gates read) into
  one Biome `noRestrictedImports` configuration — one `**/<component>/*` glob
  per directory with the declared entries negated — and runs it over the
  bridge's production sources in `npm run check`. A private import fails the
  check with the import's location, and no second copy of the table exists to
  drift.
- The per-component `overrides` this record first recommended do not work:
  Biome applies the options of the last matching override rather than merging
  them, so a file matched by every component's override is policed by exactly
  one of them. A single rule holding every pattern is what makes all doors
  apply at once, and it needs no generated config file. The test
  `close every component at once, not only the last one configured` pins that.
- Barrel re-export rules, test doors, `node:*` placement, and the web client's
  layer rules stay in `check-bridge-boundaries.mjs`, which is what the linter
  cannot see: a test door is a file allowance, not a specifier glob, and the web
  client is outside the five `src/` layer projects. (The browser has since
  gained its own composite project, which is where its environment edge — may it
  name the host at all — is now refused; the aggregate and declared-module rows
  are what the scan still holds for it. See [ADR 26](0026-logical-components-and-physical-deployment.md)
  and `docs/boundaries.md`.)
- The table's `core`/`viewmodel`/`host` layer-order rules stay as well for this
  change. They are redundant with the projects for `src/`, but `npm run check`
  compiles no layer project, the `test/` trees belong to none, and deleting half
  a gate is not part of moving the doors.

A package per component would make the door a resolution error, but it is a
repository-policy change (the bridge stays one package), not a refactor, so it
needs an explicit decision rather than a migration commit.

## Consequences

- A moved symbol across a door fails `npm run check` in the lint pass rather
  than in the editor. The feedback loop stays one run.
- There is no generated copy of the rules, so there is nothing to compare for
  drift: the configuration is built from the table on every run and the table
  stays the single place a door is declared.
- The boundary scan still holds the rules the linter cannot express. Its
  private-import half overlapped the door rule, and that half has since been
  deleted: the scan now reads the production tree only for the component's
  declared surface, its dependency direction, and its layer position, while the
  door lint owns what may cross a door. The declared entry's existence moved the
  same way — `checkDoorTable` reports it, because it is the table the lint
  negations are built from.
- The refactor in ADR 24's follow-ups (session ownership, smaller closures) can
  proceed on the gate's feedback; nothing here needs a package split.
