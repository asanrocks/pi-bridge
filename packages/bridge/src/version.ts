// The development stub. The single-file build stages a generated copy with the
// real metadata and redirects this module's import to it at bundle time
// (scripts/bundle-single.mjs); dist/version.js is never overwritten, so a plain
// build and a later dev run keep reporting the stub.
//
// WARNING: npm run build alone produces these stubs — the resulting CLI reports
// "0.0.0 (dev, 1970-01-01)" and advertises the development build, which is what
// switches the browser's build check off. Run npm run build:binary for a real
// version, or npm run build:web for a stamped web bundle.
export const version = "0.0.0";
export const commit = "dev";
export const date = "1970-01-01";
// The pi runtime (@earendil-works/pi-coding-agent) version this build embeds.
export const piCore = "0.0.0";
// The wire identity every peer compares (core/build-identity.ts). Same shape as
// the generated module, so a checkout and a packaged build read one field.
export const buildStamp = { version, commit, date };
