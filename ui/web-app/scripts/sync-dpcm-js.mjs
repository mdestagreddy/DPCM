// Sync the vendored javascript/dpcm.js copy in public/ from the
// monorepo source of truth (../../javascript/dpcm.js). The Player tab uses
// the real DPCMPlayer/DPCMDecoder/DPCMInspector classes from this file;
// the Rust backend (native core) remains authoritative for encode/decode
// file operations. public/ (not src/) on purpose: index.html loads it as a
// classic script, unminified — DPCMPlayer builds its AudioWorklet blob via
// Class.toString(), which bundler minification would break.
// Run after changing javascript/dpcm.js:
//   npm run sync-js
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");
const src = process.env.DPCM_JS || join(appRoot, "..", "..", "javascript", "dpcm.js");
const dst = join(appRoot, "public", "dpcm.js");

if (!existsSync(src)) {
  console.error(`dpcm.js not found at ${src} — set DPCM_JS or run inside the DPCM monorepo.`);
  process.exit(1);
}
copyFileSync(src, dst);
console.log(`✓ synced ${src} → public/dpcm.js`);
