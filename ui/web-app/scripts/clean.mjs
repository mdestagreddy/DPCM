// Clean build artifacts. Default: dist/, the legacy in-tree
// src-tauri/target/ (pre-redirect builds), and the redirected cargo cache
// (../../.cache/dpcm-web/target — see .cargo/config.toml).
//   npm run clean        build artifacts only
//   npm run clean:all    + node_modules (full reset; needs npm install)
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");

function du(p) {
  let total = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return total;
    }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else {
        try {
          total += statSync(full).size;
        } catch {}
      }
    }
  }
  return total;
}

const targets = [
  join(appRoot, "dist"),
  join(appRoot, "src-tauri", "target"),
  join(appRoot, "..", "..", ".cache", "dpcm-web", "target"),
];
if (process.argv.includes("--all")) {
  targets.push(join(appRoot, "node_modules"));
}

let freed = 0;
for (const t of targets) {
  if (!existsSync(t)) continue;
  const size = du(t);
  rmSync(t, { recursive: true, force: true });
  freed += size;
  console.log(`removed ${t} (${(size / 1e6).toFixed(1)} MB)`);
}
console.log(freed > 0 ? `✓ freed ${(freed / 1e6).toFixed(1)} MB` : "✓ nothing to clean");
console.log("Kept: installers/, public/dpcm.js, src-tauri/native-core/ (vendored sources)");
