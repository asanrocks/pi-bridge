# pi-bridge

pi-bridge runs pi Sessions behind a localhost daemon so browser and CLI clients
can observe and steer them. The browser is the primary UI; the protocol is UI-neutral.
Repository-wide development, Git, dependency, and release rules live in
[the root guide](../../AGENTS.md).

## Read for the task

Start with the [glossary](docs/glossary.md) and
[architecture](docs/architecture.md), including its invariants and test design.
Then read the docs for the area being changed:

| Area | Required documentation |
| --- | --- |
| `src/core/` | [Data model](docs/core/data-model.md), [protocol](docs/core/protocol.md), [sync](docs/core/sync.md) |
| `src/viewmodel/` | [Web architecture](docs/web/architecture.md); [sync](docs/core/sync.md) for pull/cache changes |
| `src/host/` | [Runtime](docs/host/runtime.md); [git stamps](docs/host/git-stamps.md) for stamp changes; [architecture](docs/architecture.md) §2 for Projects and Session addresses |
| `web/src/` | [Web architecture](docs/web/architecture.md) and [design](docs/web/design.md) |
| A boundary or placement change | [Component boundaries](docs/boundaries.md): what is a component, a placement, or a crossing |
| A proposed change | Relevant records in `docs/adr/`; proposals do not define current behavior |

## Package constraints

- Keep bridge as one package with browser-safe `core`, `viewmodel`, and the
  `model` door over them, Node-only `host`, and the web client. No pure layer may
  depend on filesystem, network, DOM, terminal, or Node runtime APIs.
- A component directory (`src/core/document/`, `src/core/projection/`,
  `src/core/replication/`, `src/core/protocol/`, `src/viewmodel/`, `src/host/session-runtime/`,
  `src/host/git-stamps/`, `src/host/agent-control/`, `src/host/listings/`,
  `src/host/repository/`, `src/host/storage/`, `src/host/transport/`,
  `src/host/worker/`, `web/src/infra/session/`,
  `web/src/infra/net/`, `web/src/infra/state/`, `web/src/infra/persist/`)
  exposes only its declared
  entries: `index.ts`, a type-only `contract.ts` where the component has one, and `react.ts` for the
  state component's React bindings. Importing any other file in it is an error:
  `scripts/check-bridge-doors.mjs` fails the root `npm run check` for a
  production import of a private file (every specifier form), and
  `scripts/check-bridge-boundaries.mjs`
  holds the rest — each door's declared re-exports, the layers, each component's
  outside world, and the sanctioned test door tests may use. A component also
  declares its outside world: its files may import only the dependencies listed
  for it in `scripts/bridge-manifest.mjs`, the one policy module both gates
  read. Inside a component, state belongs to the instance: no module-level
  mutable state, and dependencies enter through the contract's injected seams.
  The same gate orders the layers for the files
  no component owns: `core` imports nothing above it, `viewmodel` only `core`,
  `model` only those two, and `host` and the web client both name `model` or the
  pure layers beneath it but never each other; `node:*` is the host's alone.
  `src/model/index.ts` is the shared kernel's door
  ([ADR 26](docs/adr/0026-logical-components-and-physical-deployment.md)): it
  re-exports `core` and `viewmodel` whole, so do not restate its exports beside
  it, and keep `tsconfig.model.json` on `lib` without `dom`. The browser
  aggregates there: reaching `core/index.ts` or `viewmodel/index.ts` from a web
  file fails the layer gate, which declares `model` as that layer's aggregate
  (a component that composes the model may still name the narrower component
  door it needs).
  `src/core/`, `src/host/`, and `web/src/infra/` are component roots —
  every immediate subdirectory is a declared component or a declared shared
  leaf (`web/src/infra/lib/`), so a new directory there is a table entry, not an
  accident.
- The Protocol component (`src/core/protocol/`) owns the wire contract. Its
  `contract.ts` is type-only: a component that only names wire envelopes
  imports that file, never the component entry, which carries the client and
  the replica it composes (Replication would otherwise close a runtime cycle).
  The server half of the same contract — refusing a client frame — stays the
  transport's socket boundary (`host/transport/decode.ts`): a refusal is
  Connection policy, and a handler runs only on an admitted payload.
- Agent control (`src/host/agent-control/`) owns the collaboration tools, the
  live agent tree with its capacity, wait, and residency policies, the task-path
  grammar, the inter-agent envelope, and the role briefs. Creation, delivery,
  probing, and the path-to-stem mapping are the Worker's, injected as
  `AgentControlDeps`; a Session runtime receives only the type-only
  `AgentToolProvider` contract from `contract.ts`, never the component entry or
  a concrete service.
- The browser Session component owns selection, the replica, lazy demand, and
  cache consequences. `web/src/infra/net/sessionApp.ts` is its only production
  wiring: it holds the current socket, owns the application instance (released
  by the last React owner), and implements the boot policy. Session verbs go
  through `sessionCommands` and exist only for the committed attachment;
  directory, repository, and credential verbs are connection-scoped RPCs.
- A package entry compiles in the project of the environment it ships to, and
  that listing is the rule: the browser-safe `.` entry (`src/index.ts`) is in
  `tsconfig.model.json` (no DOM, `types: []`), and `node.ts`/`cli.ts` are in
  `tsconfig.shell.json`. Do not move `src/index.ts` back under the shell project
  to "fix" a compile error there — the error is the boundary. Because neither the
  compiler nor the layer scan can refuse a `node:` import in that entry, the
  boundary gate holds the manifest's `browserSafe` list to no Node builtins;
  declaring a new browser-safe entry is an edit to `createEnvironmentEntries`.
  The manifest's per-layer `mayImport` must equal the project references
  (`check-bridge-layers.mjs` fails when either side is widened alone).
- New browser-safe modules must be exported from `src/index.ts` and exercised
  in the root `scripts/browser-smoke-entry.ts` so tree-shaking cannot hide them.
  The curated smoke gate resolves exports from `dist/`; changed exports need
  rebuilt output. Follow the root build-authorization rule.
- The web client names the shared model door through a source-relative path for
  HMR; a component that composes the model still names the narrower component
  door its manifest row allows. Symbols the web consumes must also be public
  package exports. `./node` and `./cli` remain Node-only.
- Keep browser code under `web/src/`. Root TypeScript checking excludes `web/`;
  `check:bridge-web`, included in root `npm run check`, checks it separately. That
  project is composite and references the shared model alone, so a browser file
  that names the host, the daemon, or the CLI shell fails `TS6307`. Because a
  reference is consumed through declarations, run
  `tsc -b tsconfig.model.json` first — `check:bridge-web` does, and a bare
  `tsc -p web/tsconfig.json` on an unbuilt tree reports `TS6305`.
- Always pass `streamingBehavior: "steer"` to `AgentSession.prompt()` so a
  prompt can be admitted while a turn is in flight.
- Store selectors return a primitive or an object the store already holds. Never
  build an object inside a selector: `useSyncExternalStore` compares the result
  by `Object.is`, so a fresh object fails its snapshot-cache check and loops.
  Build arguments inside the selector body and return a number/string/boolean,
  or select each primitive separately.
- Read the web design rules before adding buttons, chips, or Markdown hosts.
  Use the shared styling tokens and rendering primitives; the root
  `scripts/check-bridge-styling-tokens.mjs` enforces the token boundary.
- Dictation credentials are daemon-held. The web client asks for
  `asrCredentials` and receives a registered device or a minted token, never an
  access key; do not add a browser-side minting path or an HTTP route for it.
- Use the glossary's vocabulary. Add new coined terms there first, respect
  its domain-composition rule, and do not reintroduce retired words.
- A test file that mocks modules, stubs globals, uses fake timers, or writes
  process env/cwd must be listed in `ISOLATED_TESTS` in `vitest.config.ts`; the
  suite otherwise shares one module graph per worker.

## Documentation ownership

Update owning docs in the same change:

| Changed source | Owning docs |
| --- | --- |
| `src/core/**` | `docs/core/` |
| `src/viewmodel/**` | `docs/core/` for sync; `docs/web/architecture.md` for projection |
| `src/host/**` | `docs/host/` |
| `web/src/{infra,app,render}/**` | `docs/web/architecture.md` |
| `web/src/infra/session/**` | [Web architecture](docs/web/architecture.md) (the browser Session component) |
| `web/src/features/**` | `docs/web/design.md` |
| `scripts/bridge-manifest.mjs` | [Component boundaries](docs/boundaries.md) (the classification of every area it lists) |

Permanent docs state current mechanisms and invariants; refresh them in place.
Keep file inventories in code headers, and status or planned work in ADRs or
issues. Do not add feature summaries to this guide.

ADRs progress through Proposed → Accepted → Implemented → Merged. Merge only
after implementation and verification: fold current behavior into permanent
docs, then delete the ADR. Git history retains rationale and alternatives;
deleted ADRs must not be cited as specifications of current behavior.
Choose a new ADR number after inspecting existing records.

Code and permanent docs cite permanent docs by their path relative to
`docs/` (`core/sync.md`, `architecture.md §7`, `host/git-stamps.md`), adding
the section that carries the rule on one line, so a wrapped sentence cannot
split a section name. `ADR nn` names a file that exists.
`npm run check:bridge-doc-refs` enforces both: a dead record number, a missing
document, an unknown section, or a broken markdown link fails the check.
Renaming a section therefore means updating its citations in the same change.

## Verification

After code changes confined to `packages/bridge/`, run `npm run check` from
`packages/bridge/` and do not run the root check or test other packages. Changes
outside `packages/bridge/` (including shared-package changes) run `npm run check`
from the repository root. The pre-commit hook runs a bridge-scoped subset when
every staged path is under `packages/bridge/` (`.husky/pre-commit`); anything
outside that directory still gets the full check. Bridge changes use the bridge
suite; do not run the root `./test.sh` unless a shared package changed or a
failure points outside bridge. Builds and `npm test` require user authorization
under the root guide.

From `packages/bridge/`:

| Purpose | Command |
| --- | --- |
| Focused test | `node ../../node_modules/vitest/dist/cli.js --run test/suite/<name>.test.ts` |
| Shared-module-graph order canary | `npm run test:shuffle` |
| Faster local reruns (disk transform cache, `node_modules/.experimental-vitest-cache`) | add `--experimental.fsModuleCache` to the focused-test command |
| Web types only | `node ../../node_modules/.bin/tsc -b tsconfig.model.json && node ../../node_modules/.bin/tsc --noEmit -p web/tsconfig.json` |
| Bridge suite, including web tests (when authorized) | `npm test` |
| Core/host/CLI build (when authorized) | `npm run build` |
| Web build (when authorized) | `npm run build:web` |
| Standalone binary (when authorized) | `npm run build:binary` |

Use `test/suite/harness.ts` for integration tests: fixture-resumed pi Sessions,
injected memory services, and a faux provider. No real provider APIs or paid
tokens. Pure unit tests use hand-built inputs. Manager patch callbacks are
the raw-object seam; initial replace is emitted through `addConnection`, not
a separate `onReplace` callback. See architecture's test design for convergence
and event-ordering checks.

## Debugging

`--log <path>` captures WebSocket frames as JSONL `{ ts, d: "in"|"out", frame }`.
`--dev` also relays browser `console.log`/`warn`/`error` calls through `console`
RPC frames when daemon information reports `devMode: true`.
