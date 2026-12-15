#!/usr/bin/env python3
"""Build DPCM Studio (Tauri) release binaries + installers, multi-arch.

Supported (per host OS — installers can only be bundled on their own OS):

    Windows : x64, x86, ARM64        -> *-setup.exe (NSIS), *.msi
    Linux   : x64, ARM64             -> *.deb, *.AppImage
    macOS   : x64, ARM64, universal  -> *.dmg

Usage:
    python build_web_app.py                      # host arch only
    python build_web_app.py --targets all        # every arch for this OS
    python build_web_app.py --targets windows-x86,windows-arm64
    python build_web_app.py --list-targets       # print plan, build nothing
    python build_web_app.py --dry-run            # print commands, run nothing
    python build_web_app.py --bundles nsis       # override bundle types
    python build_web_app.py --clean              # wipe cargo cache first

Examples (from the DPCM repo root):
    python ui/web-app/build_web_app.py --targets all
    # artifacts are collected into ui/web-app/dist-installers/<os>-<arch>/

Prerequisites per target (the script installs Rust targets via rustup and
fails early with instructions when a linker/toolchain is missing):

  * Windows MSVC triples need Visual Studio Build Tools with the matching
    architecture compilers (x86 / ARM64 components for cross-arch).
    If your default rustc host is windows-gnu, gnu triples are used for the
    host arch instead; cross-arch gnu needs the matching MinGW cross gcc
    (MSYS2: mingw-w64-<arch>-gcc) on PATH.
  * Linux ARM64 cross needs gcc-aarch64-linux-gnu and ARM64 webkit/gtk
    sysroot libraries — in practice prefer a native ARM64 host (or CI).
  * macOS universal needs both apple-darwin targets installed (script does).

Cargo artifacts go to the redirected cache (../../.cache/dpcm-web/target,
see .cargo/config.toml); this script copies finished installers into
dist-installers/ so they survive `cargo clean` / `npm run clean`.
"""

import argparse
import os
import platform
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
# Mirrors .cargo/config.toml: APP_DIR/../../.cache/dpcm-web/target
CARGO_TARGET_DIR = (APP_DIR / ".." / ".." / ".cache" / "dpcm-web" / "target").resolve()

HOST_OS = {"Windows": "windows", "Linux": "linux", "Darwin": "macos"}.get(platform.system(), "unknown")
HOST_MACHINE = platform.machine().lower()  # amd64/x86_64, arm64/aarch64, ...

ALL_BUNDLES = {
    "windows": ["nsis", "msi"],
    "linux": ["deb", "appimage"],
    "macos": ["dmg"],
}

# Cross linkers to look for when the target arch differs from the host arch.
CROSS_LINKERS = {
    "aarch64-unknown-linux-gnu": "aarch64-linux-gnu-gcc",
    "i686-pc-windows-gnu": "i686-w64-mingw32-gcc",
    "aarch64-pc-windows-gnu": "aarch64-w64-mingw32-gcc",
}


@dataclass
class TargetSpec:
    key: str            # CLI name, e.g. "windows-arm64"
    os_name: str        # windows | linux | macos
    arch_label: str     # x64 | x86 | arm64 | universal
    triple: str         # rust target triple (ABI resolved at runtime)
    extra_targets: list = field(default_factory=list)  # e.g. universal needs both
    note: str = ""


def rustup_bin() -> Path | None:
    p = Path.home() / ".cargo" / "bin"
    return p if p.is_dir() else None


def augment_path() -> None:
    """rustup shims (and MSYS2 MinGW gcc/windres) are often not on PATH in
    fresh shells; add the standard locations so subprocesses find them."""
    extra = []
    rb = rustup_bin()
    if rb:
        extra.append(str(rb))
    if HOST_OS == "windows":
        msys = Path(r"C:\msys64\mingw64\bin")
        if msys.is_dir():
            extra.append(str(msys))
    if extra:
        os.environ["PATH"] = os.pathsep.join(extra + [os.environ.get("PATH", "")])


def host_is_windows_gnu() -> bool:
    candidates = [shutil.which("rustc")]
    rb = rustup_bin()
    if rb:
        candidates.append(str(rb / ("rustc.exe" if HOST_OS == "windows" else "rustc")))
    for cand in candidates:
        if not cand:
            continue
        try:
            out = subprocess.run([cand, "-vV"], capture_output=True, text=True, timeout=30)
            if "windows-gnu" in out.stdout:
                return True
            if "windows-msvc" in out.stdout:
                return False
        except Exception:
            continue
    return "gnu" in (os.environ.get("RUSTUP_TOOLCHAIN") or "")


def windows_triple(arch: str) -> str:
    """arch: x64|x86|arm64 -> windows triple honoring the GNU/MSVC host ABI."""
    prefix = {"x64": "x86_64", "x86": "i686", "arm64": "aarch64"}[arch]
    abi = "gnu" if host_is_windows_gnu() else "msvc"
    return f"{prefix}-pc-windows-{abi}"


def all_specs() -> list[TargetSpec]:
    specs = [
        TargetSpec("windows-x64", "windows", "x64", windows_triple("x64")),
        TargetSpec("windows-x86", "windows", "x86", windows_triple("x86"),
                   note="needs i686 linker (VS x86 tools or MinGW i686 gcc)"),
        TargetSpec("windows-arm64", "windows", "arm64", windows_triple("arm64"),
                   note="needs ARM64 linker (VS ARM64 tools or MinGW aarch64 gcc)"),
        TargetSpec("linux-x64", "linux", "x64", "x86_64-unknown-linux-gnu"),
        TargetSpec("linux-arm64", "linux", "arm64", "aarch64-unknown-linux-gnu",
                   note="cross needs gcc-aarch64-linux-gnu + ARM64 sysroot libs"),
        TargetSpec("macos-x64", "macos", "x64", "x86_64-apple-darwin"),
        TargetSpec("macos-arm64", "macos", "arm64", "aarch64-apple-darwin"),
        TargetSpec("macos-universal", "macos", "universal", "universal-apple-darwin",
                   extra_targets=["x86_64-apple-darwin", "aarch64-apple-darwin"],
                   note="fat binary: x64 + ARM64 slices"),
    ]
    return specs


def host_spec(specs: list[TargetSpec]) -> TargetSpec | None:
    arch = {"amd64": "x64", "x86_64": "x64", "arm64": "arm64", "aarch64": "arm64"}.get(HOST_MACHINE, "")
    for s in specs:
        if s.os_name == HOST_OS and s.arch_label == arch:
            return s
    return None


def resolve_specs(requested: str) -> tuple[list[TargetSpec], list[str]]:
    """Returns (specs to build, human-readable skip notes)."""
    specs = all_specs()
    by_key = {s.key: s for s in specs}
    notes: list[str] = []
    if requested == "host":
        hs = host_spec(specs)
        if hs is None:
            raise SystemExit(f"error: no target defined for host {HOST_OS}/{HOST_MACHINE}")
        return [hs], notes
    keys = [k.strip() for k in requested.split(",") if k.strip()]
    if keys == ["all"]:
        chosen = [s for s in specs if s.os_name == HOST_OS]
        skipped = [s.key for s in specs if s.os_name != HOST_OS]
        if skipped:
            notes.append(
                f"skipping {', '.join(skipped)}: installers for another OS must be "
                f"built on that OS (or via CI: .github/workflows/build.yml)"
            )
        return chosen, notes
    chosen = []
    for k in keys:
        if k not in by_key:
            raise SystemExit(
                f"error: unknown target '{k}'. Valid: {', '.join(by_key)} (or all|host)"
            )
        s = by_key[k]
        if s.os_name != HOST_OS:
            notes.append(f"skipping {k}: needs a {s.os_name} host (current: {HOST_OS})")
        else:
            chosen.append(s)
    return chosen, notes


def _resolve_cmd(cmd: list[str]) -> list[str]:
    """On Windows, npm/pnpm/yarn are .cmd shims that CreateProcess cannot
    exec directly; route them through cmd.exe /c with the resolved path."""
    if os.name == "nt":
        exe = shutil.which(cmd[0])
        if exe:
            if exe.lower().endswith((".cmd", ".bat")):
                return [os.environ.get("COMSPEC", "cmd.exe"), "/c", exe, *cmd[1:]]
            return [exe, *cmd[1:]]
    return cmd


def run(cmd, cwd=None, env=None, dry: bool = False, label: str = "") -> subprocess.CompletedProcess:
    shown = " ".join(f'"{c}"' if " " in c else c for c in cmd)
    print(f"$ {shown}", flush=True)
    if dry:
        return subprocess.CompletedProcess(cmd, 0)
    try:
        return subprocess.run(_resolve_cmd(cmd), cwd=cwd, env=env)
    except OSError as e:
        print(f"  ERROR: cannot run {cmd[0]}: {e}")
        return subprocess.CompletedProcess(cmd, 127)


def preflight() -> list[str]:
    errors = []
    for tool, hint in [
        ("node", "install Node.js 18+"),
        ("npm", "install Node.js 18+"),
        ("cargo", "install Rust via https://rustup.rs"),
        ("rustup", "install Rust via https://rustup.rs"),
    ]:
        if shutil.which(tool) is None:
            errors.append(f"missing '{tool}' - {hint}")
    return errors


def ensure_frontend_deps(dry: bool) -> None:
    if (APP_DIR / "node_modules").exists():
        return
    cmd = ["npm", "ci"] if (APP_DIR / "package-lock.json").exists() else ["npm", "install"]
    if shutil.which("npm") is None:
        raise SystemExit("error: npm not found (needed to install frontend deps)")
    # npm is a .cmd shim on Windows: go through the shell there.
    rc = run(cmd, cwd=APP_DIR, dry=dry)
    if not dry and rc.returncode != 0:
        raise SystemExit("error: npm install failed")


def target_env(spec: TargetSpec, host_arch_is_native: bool) -> dict:
    env = dict(os.environ)
    linker = CROSS_LINKERS.get(spec.triple)
    env_key = "CARGO_TARGET_" + spec.triple.upper().replace("-", "_") + "_LINKER"
    if linker and not host_arch_is_native:
        found = shutil.which(linker)
        if found:
            env[env_key] = found
            print(f"  linker[{spec.triple}] = {found}")
        else:
            print(f"  WARNING: cross linker '{linker}' not on PATH for {spec.triple} "
                  f"(set {env_key} manually if you have one)")
    if spec.os_name == "linux" and not host_arch_is_native:
        env.setdefault("PKG_CONFIG_ALLOW_CROSS", "1")
    return env


def collect_artifacts(spec: TargetSpec, out_dir: Path, dry: bool) -> list[Path]:
    bundle_root = CARGO_TARGET_DIR / spec.triple / "release" / "bundle"
    patterns = {"windows": ["*.exe", "*.msi"], "linux": ["*.deb", "*.AppImage"], "macos": ["*.dmg"]}[spec.os_name]
    found: list[Path] = []
    if not bundle_root.exists():
        print(f"  {'(dry-run) would collect from' if dry else 'no bundle output under'} {bundle_root}")
        return found
    dest = out_dir / f"{spec.os_name}-{spec.arch_label}"
    for pat in patterns:
        for f in sorted(bundle_root.rglob(pat)):
            found.append(f)
            print(f"  artifact: {f.name} ({f.stat().st_size / 1e6:.2f} MB)")
            if not dry:
                dest.mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, dest / f.name)
    return found


def build_spec(spec: TargetSpec, bundles: list[str], out_dir: Path, dry: bool) -> bool:
    print(f"\n=== {spec.key}  (target {spec.triple}) ===")
    if spec.note:
        print(f"  note: {spec.note}")
    host_arch_is_native = spec.arch_label in ("x64", "arm64") and (
        (spec.arch_label == "x64" and HOST_MACHINE in ("amd64", "x86_64"))
        or (spec.arch_label == "arm64" and HOST_MACHINE in ("arm64", "aarch64"))
    )
    env = target_env(spec, host_arch_is_native)

    # 1. Rust std for the triple(s).
    for t in [spec.triple, *spec.extra_targets]:
        if t == "universal-apple-darwin":
            continue  # virtual triple composed of the two arch targets
        if run(["rustup", "target", "add", t], env=env, dry=dry).returncode not in (0, None) and not dry:
            print(f"  ERROR: rustup target add {t} failed")
            return False

    # 2. Tauri build (runs `npm run build` via beforeBuildCommand itself).
    cmd = ["npm", "run", "tauri", "--", "build", "--target", spec.triple]
    if bundles:
        cmd += ["--bundles", ",".join(bundles)]
    rc = run(cmd, cwd=APP_DIR, env=env, dry=dry)
    if not dry and rc.returncode != 0:
        print(f"  ERROR: tauri build failed for {spec.key} (exit {rc.returncode})")
        return False

    # 3. Collect installers.
    artifacts = collect_artifacts(spec, out_dir, dry)
    if not dry and not artifacts:
        print(f"  ERROR: no installers produced for {spec.key}")
        return False
    return True


def main() -> int:
    ap = argparse.ArgumentParser(
        description="Build DPCM Studio installers for one or more OS/arch targets.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    ap.add_argument("--targets", default="host",
                    help="host | all | comma list: " + ",".join(s.key for s in all_specs()))
    ap.add_argument("--bundles", default="",
                    help="comma list overriding per-OS defaults (windows: nsis,msi; linux: deb,appimage; macos: dmg)")
    ap.add_argument("--output", default=str(APP_DIR / "dist-installers"),
                    help="artifact collection dir (by <os>-<arch> subdir)")
    ap.add_argument("--clean", action="store_true", help="run npm run clean before building")
    ap.add_argument("--list-targets", action="store_true", help="print the build plan and exit")
    ap.add_argument("--dry-run", action="store_true", help="print commands without executing builds")
    args = ap.parse_args()

    specs, notes = resolve_specs(args.targets)
    override = [b.strip() for b in args.bundles.split(",") if b.strip()]

    print("DPCM Studio - multi-arch build")
    print(f"host: {HOST_OS}/{HOST_MACHINE}   cargo target dir: {CARGO_TARGET_DIR}")
    for n in notes:
        print(f"  note: {n}")
    print("plan:")
    for s in specs:
        bundles = override or ALL_BUNDLES[s.os_name]
        valid = [b for b in bundles if b in ALL_BUNDLES[s.os_name]]
        print(f"  - {s.key:18s} triple={s.triple:32s} bundles={','.join(valid) or '(none valid!)'}"
              + (f"  ({s.note})" if s.note else ""))
    if args.list_targets:
        return 0
    if not specs:
        print("nothing to build")
        return 1

    augment_path()
    errors = preflight()
    if errors:
        for e in errors:
            print(f"{'warning' if args.dry_run else 'error'}: {e}")
        if not args.dry_run:
            return 1

    out_dir = Path(args.output)
    if args.clean and not args.dry_run:
        run(["npm", "run", "clean"], cwd=APP_DIR)
    ensure_frontend_deps(args.dry_run)

    results: dict[str, bool] = {}
    for spec in specs:
        bundles = override or ALL_BUNDLES[spec.os_name]
        bundles = [b for b in bundles if b in ALL_BUNDLES[spec.os_name]]
        if not bundles:
            print(f"=== {spec.key}: no valid bundles for this OS, skipping")
            results[spec.key] = False
            continue
        results[spec.key] = build_spec(spec, bundles, out_dir, args.dry_run)

    print("\nsummary:")
    ok = True
    for k, v in results.items():
        print(f"  {'OK  ' if v else 'FAIL'}  {k}")
        ok = ok and v
    if not args.dry_run and ok:
        print(f"installers collected under: {out_dir}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
