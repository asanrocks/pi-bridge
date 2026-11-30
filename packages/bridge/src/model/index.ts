// The shared model (ADR 26): the browser-safe surface a Node placement and a
// browser placement must agree on.
//
// This is a door, not a second model. It re-exports the two pure layers whole,
// so the shared kernel has one entry instead of a choice among `core`'s and
// `viewmodel`'s submodules, and its surface keeps exactly one declaration: the
// layers' own entries. The star is deliberate — restating ~280 names here would
// be the transcription ADR 26 forbids, and it would drift from what it mirrors.
//
// Purity is held by two mechanisms, because one compiler flag cannot hold both:
// `tsconfig.model.json` compiles this directory with `lib` without `dom`, so a
// DOM reference fails here even though the host project would accept it, and
// the layer table in `scripts/bridge-manifest.mjs` declares
// `allowNodeBuiltins: false`, so a `node:` import fails the boundary gate (an
// import resolves through `@types/node` whatever `types` says).
//
// Today `src/index.ts` is this door's only consumer; who may name it, and the
// migration of each placement onto it, is the rest of ADR 26.
export * from "../core/index.ts";
export * from "../viewmodel/index.ts";
