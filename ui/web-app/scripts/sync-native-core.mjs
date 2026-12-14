// Sync the vendored C core in src-tauri/native-core/ from the monorepo
// native/ directory (source of truth). Run after changing native/:
//   npm run sync-native
// build.rs prefers ../../../native inside the monorepo, so this copy is
// only needed for standalone builds of ui/web-app (e.g. CI from a copy).

import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");
// appRoot = ui/web-app → repo root is ../.. → <root>/native
const srcDir = process.env.DPCM_NATIVE_DIR || join(appRoot, "..", "..", "native");
const dstDir = join(appRoot, "src-tauri", "native-core");

const FILES = [
  "dpcm.h", "dynpcm_mdct.h",
  "dpcm_enc.c", "dpcm_enc.h",
  "dpcm_dec.c", "dpcm_dec.h",
  "dpcm_file.c", "dpcm_file.h",
  "dpcm_meta.c", "dpcm_meta.h",
  "dynpcm_common.c", "dynpcm_mdct.c",
  "wav.c", "wav.h",
];

if (!existsSync(join(srcDir, "dpcm_enc.c"))) {
  console.error(`native core not found at ${srcDir} — set DPCM_NATIVE_DIR or run inside the DPCM monorepo.`);
  process.exit(1);
}

for (const f of FILES) {
  copyFileSync(join(srcDir, f), join(dstDir, f));
  console.log(`synced ${f}`);
}
console.log(`✓ ${FILES.length} files → src-tauri/native-core/`);
