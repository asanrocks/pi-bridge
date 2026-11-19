# ADR 25: Component Doors and the Compiler

**Status:** Proposed. This record measures what TypeScript can and cannot
enforce about a component's private files, and asks for a decision on where the
door rule lives. The enforcement mechanisms already exist; only the policy is
open.

## Context

[ADR 24](0024-compiler-visible-boundaries.md) split `src/` into four composite
TypeScript projects, so an import across layers is a resolution error rather
than a rule the component table has to remember. The layer projects are in
`npm run check` through `scripts/check-bridge-layers.mjs` (shape) and in the
build and editor through `tsc -b` (resolution).

That leaves the finer boundary — a component's private modules. The table in
`scripts/check-bridge-boundaries.mjs` says `src/core/document/document.ts` is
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

For the two real-tree probes, `scripts/check-bridge-boundaries.mjs` rejects the
same import in the same second with `Document internals are private`. Probes 3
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
| One linter rule with per-directory globs | Yes, at lint time (evidence 4) | `noRestrictedImports.patterns` plus overrides express declare-door rules; barrel re-export and test-door rules still need the script, and specifier text (not the resolved path) is matched |
| Keep the table | No | Already paid: one 1,330-line gate, one table entry per component |

## Decision

Pending. Two findings constrain the choice: TypeScript cannot express a door
inside one package (evidence 1–3), and a linter can (evidence 4). The
recommendation is therefore to keep one manifest and let each engine do what it
is good at:

- Layer direction, disjointness, and the `pi-*` declaration rule are compiler
  facts and stay in `check-bridge-layers.mjs` and `tsc -b`.
- Declare-door rules move to generated `noRestrictedImports` overrides, which
  run in the existing `biome-check` step: the table stays the source of truth,
  and a small generator writes the overrides from it.
- Barrel re-export rules, test doors, `node:*` placement, and the web client's
  layer rules stay in `check-bridge-boundaries.mjs`, which is what the linter
  cannot see. The web client has no project in the partition, so its layer
  rules have no compiler to move to.
- The table's `core`/`viewmodel`/`host` layer-order rules become redundant with
  the projects and can be deleted in the same change.

A package per component would make the door a resolution error, but it is a
repository-policy change (the bridge stays one package), not a refactor, so it
needs an explicit decision rather than a migration commit.

## Consequences

- A moved symbol across a door fails `npm run check` in the lint pass rather
  than in the editor. The feedback loop stays one run.
- The generator becomes the place a door rule is defined twice, so the gate
  must compare the generated overrides with the table and fail on drift — the
  same discipline ADR 24 asked of the projects and the table.
- Deleting the scanner half of `check-bridge-boundaries.mjs` is the measurable
  outcome: the import parser and its specifier-resolution tests go, the
  manifest and the re-export rules stay.
- The refactor in ADR 24's follow-ups (session ownership, smaller closures) can
  proceed on the gate's feedback; nothing here needs a package split.
