#!/usr/bin/env python3
"""Rebuild everything from source: FFmpeg port, native tool, DPCM Studio.

Steps (each stops the build on failure):
  1. FFmpeg     MSYS2 MINGW64 configure (ffbuild/configure_full.sh) + make
                in C:\\ffbuild, then ffbuild/copy_deps.py into dist/
  2. Native     gcc compile of the native/Makefile sources ->
                native/dpcm.exe, copied to dist/dpcm.exe
  3. DPCM Studio (Tauri)
                ui/web-app/build_web_app.py for the host target
                (Windows x64: NSIS + MSI), collected into
                ui/web-app/dist-installers/windows-x64/ and copied flat
                into ui/web-app/installers/ and ui/web-app/installer/

Prerequisites (see AGENTS.md): MSYS2 MinGW64 at C:\\msys64, Rust via rustup
(~/.cargo/bin), Node.js 18+, and the space-free junctions
C:\\ffsrc -> ffmpeg/ and C:\\ffbuild -> ffbuild/ (created automatically
when missing on Windows).

Usage:
    python build_all.py                  # all steps
    python build_all.py --skip-ffmpeg    # native + UI only
    python build_all.py --only native    # just one step
    python build_all.py --jobs 8         # FFmpeg make parallelism
"""

import argparse
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
NATIVE_SRC = ["main.c", "wav.c", "player.c", "dpcm_file.c", "dpcm_meta.c",
              "dpcm_dec.c", "dpcm_enc.c", "dynpcm_common.c", "dynpcm_mdct.c"]


def run(cmd, cwd=None, env=None, label=""):
    shown = " ".join(f'"{c}"' if " " in c else c for c in cmd)
    print(f"$ {shown}", flush=True)
    try:
        rc = subprocess.run(cmd, cwd=cwd, env=env).returncode
    except OSError as e:
        print(f"  ERROR: cannot run {cmd[0]}: {e}")
        raise SystemExit(1)
    if rc != 0:
        print(f"  ERROR: step failed ({label or cmd[0]}, exit {rc})")
        raise SystemExit(rc if 0 < rc < 256 else 1)
    return rc


def augment_path(env):
    """rustup shims and the MinGW gcc dir are often absent from PATH in
    fresh shells (gcc silently fails to spawn cc1/ld without its own
    bin dir on PATH); add the standard locations."""
    extra = []
    rb = Path.home() / ".cargo" / "bin"
    if rb.is_dir():
        extra.append(str(rb))
    if sys.platform == "win32":
        msys = Path(r"C:\msys64\mingw64\bin")
        if msys.is_dir():
            extra.append(str(msys))
    if extra:
        env["PATH"] = os.pathsep.join(extra + [env.get("PATH", "")])
    return env


def ensure_junctions():
    """C:\\ffsrc -> ffmpeg/ and C:\\ffbuild -> ffbuild/ (space-free paths
    the FFmpeg makefiles require, see AGENTS.md)."""
    if sys.platform != "win32":
        return
    for link_name, target in [("ffsrc", ROOT / "ffmpeg"), ("ffbuild", ROOT / "ffbuild")]:
        link = Path("C:\\") / link_name
        if link.exists():
            continue
        print(f"creating junction {link} -> {target}")
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=False)


def step_ffmpeg(jobs, env):
    if sys.platform != "win32":
        raise SystemExit("error: the FFmpeg step needs Windows + MSYS2 "
                         "(C:\\msys64); use --skip-ffmpeg elsewhere")
    bash = Path(r"C:\msys64\usr\bin\bash.exe")
    if not bash.exists():
        found = shutil.which("bash")
        if not found:
            raise SystemExit("error: MSYS2 bash not found (C:\\msys64\\usr\\bin\\bash.exe)")
        bash = Path(found)
    ensure_junctions()
    env2 = dict(env, MSYSTEM="MINGW64")
    print("\n=== FFmpeg (configure + make) ===")
    run([str(bash), "-lc",
         f"cd /c/ffbuild && ./configure_full.sh && make -j{jobs}"],
        cwd=ROOT, env=env2, label="ffmpeg build")
    print("\n=== FFmpeg (copy binaries + DLLs to dist/) ===")
    run([sys.executable, str(ROOT / "ffbuild" / "copy_deps.py")],
        cwd=ROOT, env=env2, label="copy_deps")


def step_native(env):
    print("\n=== Native C tool ===")
    is_win = sys.platform == "win32"
    gcc = shutil.which("gcc") or shutil.which("cc") or shutil.which("clang")
    if is_win and not gcc:
        cand = Path(r"C:\msys64\mingw64\bin\gcc.exe")
        gcc = str(cand) if cand.exists() else None
    if not gcc:
        raise SystemExit("error: no C compiler found (install MSYS2 MinGW64 gcc)")
    out = "dpcm.exe" if is_win else "dpcm"
    cmd = [gcc, "-O2", "-std=gnu11", "-Wall", "-Wextra", "-pthread",
           "-o", out, *NATIVE_SRC, "-lm"]
    if is_win:
        cmd += ["-municode", "-lwinmm"]
    elif sys.platform.startswith("linux"):
        cmd += ["-ldl"]
    run(cmd, cwd=ROOT / "native", env=env, label="native build")
    dist = ROOT / "dist"
    dist.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / "native" / out, dist / out)
    print(f"  copied native/{out} -> dist/{out}")


def step_ui(env):
    print("\n=== DPCM Studio (Tauri installer, host target) ===")
    env2 = dict(env)
    env2.setdefault("CARGO_BUILD_JOBS", "4")  # release LTO link peaks RAM
    run([sys.executable, str(ROOT / "ui" / "web-app" / "build_web_app.py")],
        cwd=ROOT, env=env2, label="tauri build")
    src = ROOT / "ui" / "web-app" / "dist-installers"
    arch = {"x86_64": "x64", "amd64": "x64", "arm64": "arm64", "aarch64": "arm64"} \
        .get(platform.machine().lower(), platform.machine().lower())
    os_name = {"Windows": "windows", "Linux": "linux", "Darwin": "macos"} \
        .get(platform.system(), "unknown")
    bundle = src / f"{os_name}-{arch}"
    exts = {".exe", ".msi"} if os_name == "windows" else {".deb", ".AppImage", ".dmg"}
    artifacts = sorted(p for p in bundle.glob("*") if p.suffix in exts) if bundle.is_dir() else []
    if not artifacts:
        raise SystemExit(f"error: no installers collected under {bundle}")
    for dest_name in ("installers", "installer"):
        dest = ROOT / "ui" / "web-app" / dest_name
        dest.mkdir(parents=True, exist_ok=True)
        for a in artifacts:
            shutil.copy2(a, dest / a.name)
            print(f"  copied {a.name} -> ui/web-app/{dest_name}/")


def main():
    ap = argparse.ArgumentParser(
        description="Rebuild FFmpeg port + native tool + DPCM Studio installer.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    ap.add_argument("--only", choices=["ffmpeg", "native", "ui"], default=None,
                    help="run just this step")
    ap.add_argument("--skip-ffmpeg", action="store_true")
    ap.add_argument("--skip-native", action="store_true")
    ap.add_argument("--skip-ui", action="store_true")
    ap.add_argument("--jobs", type=int, default=16,
                    help="FFmpeg make parallelism")
    args = ap.parse_args()

    env = augment_path(dict(os.environ))
    steps = []
    if args.only == "ffmpeg" or (args.only is None and not args.skip_ffmpeg):
        steps.append(lambda: step_ffmpeg(args.jobs, env))
    if args.only == "native" or (args.only is None and not args.skip_native):
        steps.append(lambda: step_native(env))
    if args.only == "ui" or (args.only is None and not args.skip_ui):
        steps.append(lambda: step_ui(env))
    if not steps:
        print("nothing to do (all steps skipped)")
        return 1
    for s in steps:
        s()
    print("\nbuild_all: all requested steps OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
