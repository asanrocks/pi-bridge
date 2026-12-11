// The development stub. The single-file build stages a generated base64 asset
// map and redirects this module's import to it at bundle time
// (scripts/bundle-single.mjs); the compiled stub is never overwritten, so a
// later `npm run dev` keeps serving dist/web instead of a stale bundle.
//
// WARNING: npm run build alone produces this stub — the resulting CLI serves
// an empty page. Run npm run build:binary for a working distribution.
const embeddedAssets: Record<string, string> = {};
export default embeddedAssets;
