#!/usr/bin/env python3
"""Cross-platform build script for the standalone dpcm native tool.

Targets:
  windows  host build (MinGW gcc/clang, or MSVC cl via vcvarsall)
  linux    host build (gcc/cc/clang)
  macos    host build on macOS (cc/clang; run on a Mac)
  android  cross-compile with the Android NDK clang (arm64-v8a default)

Examples:
  python build_native.py
  python build_native.py --target android
  python build_native.py --target android --arch armeabi-v7a --api 24
  python build_native.py --compiler gcc --build-type Debug
  python build_native.py --dry-run          # print the command, don't run it
  python build_native.py --clean            # remove the target build dir

Android builds need the NDK: install via Android Studio's SDK Manager or
`sdkmanager "ndk;27.0.12077973"`, or set ANDROID_NDK_HOME / ANDROID_HOME.
"""

import argparse
import glob
import os
import platform
import shutil
import subprocess
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
SOURCES = [
    "main.c", "wav.c", "player.c", "dpcm_file.c", "dpcm_meta.c",
    "dpcm_dec.c", "dpcm_enc.c", "dynpcm_common.c", "dynpcm_mdct.c",
]
ANDROID_TRIPLES = {
    "arm64-v8a": "aarch64-linux-android",
    "armeabi-v7a": "armv7a-linux-androideabi",
    "x86": "i686-linux-android",
    "x86_64": "x86_64-linux-android",
}


def log(*a):
    print("[build_native]", *a, flush=True)


def find_on_path(names):
    for n in names:
        p = shutil.which(n)
        if p:
            return p
    return None


def find_gcc_like_windows():
    p = find_on_path(["gcc", "clang"])
    if p:
        return p
    for cand in [
        r"C:\msys64\mingw64\bin\gcc.exe",
        r"C:\msys64\mingw64\bin\clang.exe",
        r"C:\mingw64\bin\gcc.exe",
        r"C:\mingw\bin\gcc.exe",
    ]:
        if os.path.exists(cand):
            return cand
    return None


def find_vcvarsall():
    """Locate vcvarsall.bat via vswhere (MSVC)."""
    vswhere = r"C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe"
    if not os.path.exists(vswhere):
        return None
    try:
        out = subprocess.run(
            [vswhere, "-latest", "-products", "*",
             "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
             "-property", "installationPath"],
            capture_output=True, text=True, timeout=30).stdout.strip()
    except Exception:
        return None
    if not out:
        return None
    p = os.path.join(out, "VC", "Auxiliary", "Build", "vcvarsall.bat")
    return p if os.path.exists(p) else None


def find_ndk():
    """Return the newest NDK root, or None."""
    cands = []
    for var in ("ANDROID_NDK_HOME", "ANDROID_NDK_ROOT"):
        if os.environ.get(var):
            cands.append(os.environ[var])
    roots = []
    for var in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        if os.environ.get(var):
            roots.append(os.environ[var])
    local = os.environ.get("LOCALAPPDATA")
    if local:
        roots.append(os.path.join(local, "Android", "Sdk"))
    roots.append(os.path.expanduser("~/Android/Sdk"))
    roots += ["/opt/android-sdk", "/usr/lib/android-sdk", r"C:\Android\Sdk"]
    for r in roots:
        cands.append(os.path.join(r, "ndk"))
    for cand in cands:
        if os.path.isdir(cand):
            # cand may be the NDK itself or a parent containing versions
            if os.path.isdir(os.path.join(cand, "toolchains")):
                return cand
            versions = [d for d in glob.glob(os.path.join(cand, "*"))
                        if os.path.isdir(os.path.join(d, "toolchains"))]
            if versions:
                def ver_key(p):
                    parts = os.path.basename(p).split(".")
                    out = []
                    for x in parts:
                        out.append(int(x) if x.isdigit() else 0)
                    return out
                return sorted(versions, key=ver_key)[-1]
    return None


def host_tag():
    s = platform.system().lower()
    if s == "windows":
        return "windows-x86_64"
    if s == "darwin":
        return "darwin-x86_64"
    return "linux-x86_64"


def android_clang(ndk_root, triple, api):
    bindir = os.path.join(ndk_root, "toolchains", "llvm", "prebuilt",
                          host_tag(), "bin")
    base = f"{triple}{api}-clang"
    for suffix in ("", ".exe", ".cmd"):
        p = os.path.join(bindir, base + suffix)
        if os.path.exists(p):
            return p
    return None


def shell_join(args):
    parts = []
    for a in args:
        if any(c in a for c in ' \t"'):
            parts.append('"' + a.replace('"', '\\"') + '"')
        else:
            parts.append(a)
    return " ".join(parts)


def run(cmd, cwd, dry=False, shell=False, env_extra_path=None):
    shown = cmd if shell else shell_join(cmd)
    log(shown)
    if dry:
        return 0
    env = None
    if env_extra_path:
        env = dict(os.environ)
        env["PATH"] = env_extra_path + os.pathsep + env.get("PATH", "")
    r = subprocess.run(cmd, cwd=cwd, shell=shell, env=env,
                       capture_output=True, text=True)
    if r.returncode != 0:
        tail = (r.stderr or r.stdout or "").strip().splitlines()
        for line in tail[-15:]:
            print(line)
    return r.returncode


def build_host(target_os, compiler_arg, build_type, out_dir, binary_name, dry):
    srcs = [os.path.join(SCRIPT_DIR, s) for s in SOURCES]
    out = os.path.join(out_dir, binary_name)
    opt = ["-O2"] if build_type == "Release" else ["-O0", "-g"]

    def gcc_cmd(cc):
        cmd = [cc, "-std=gnu11", *opt, "-Wall", "-Wextra", "-pthread",
               "-o", out, *srcs, "-lm"]
        if target_os == "windows":
            cmd.append("-municode")  # wide argv entry (wmain) on MinGW
            cmd.append("-lwinmm")    # player audio backend
        elif target_os == "linux":
            cmd.append("-ldl")       # player loads ALSA via dlopen
        elif target_os == "macos":
            cmd += ["-framework", "CoreAudio", "-framework", "AudioUnit"]
        return cmd

    def cl_cmd(vcvars):
        flags = ["/nologo", "/std:c11", "/O2" if build_type == "Release" else "/Od",
                 "/W3", "/MD", f"/Fe:{out}", *srcs, "winmm.lib"]
        inner = f'cl {" ".join(flags)}'
        # vcvarsall sets INCLUDE/LIB; run through cmd.exe
        return (f'cmd.exe /c ""{vcvars}" x64 && {inner}"'), True

    chosen = None
    if compiler_arg and compiler_arg != "auto":
        if compiler_arg == "cl":
            chosen = ("cl", find_on_path(["cl"]))
            if not chosen[1]:
                vc = find_vcvarsall()
                if vc:
                    chosen = ("cl", vc)
        else:
            chosen = (compiler_arg, find_gcc_like_windows()
                      if target_os == "windows" else find_on_path([compiler_arg]))
    else:
        if target_os == "windows":
            gcc = find_gcc_like_windows()
            if gcc:
                chosen = ("gcc", gcc)
            else:
                vc = find_vcvarsall()
                if vc:
                    chosen = ("cl", vc)
                else:
                    cl = find_on_path(["cl"])
                    if cl:
                        chosen = ("cl", cl)
        else:
            # Linux/macOS host compiler. (Deliberately no MSYS2-MinGW
            # fallback here: that gcc targets Windows, not Linux.)
            cc = find_on_path(["cc", "gcc", "clang",
                               "x86_64-linux-gnu-gcc", "aarch64-linux-gnu-gcc"])
            if cc:
                chosen = ("gcc", cc)

    if not chosen or not chosen[1]:
        if dry:
            log("warning: no C compiler found on this host; showing the "
                "command that would run (install gcc/clang to build)")
            chosen = ("gcc", "cc")
        else:
            log(f"error: no C compiler found for target '{target_os}'.")
            if target_os == "windows":
                log("Install MSYS2 MinGW64 (https://www.msys2.org) or Visual Studio")
                log("with the 'Desktop development with C++' workload, then retry.")
            else:
                log("Install gcc/clang (e.g. apt install build-essential; "
                    "on macOS: xcode-select --install).")
            return 1

    kind, path = chosen
    log(f"compiler: {path}")
    if kind == "cl":
        if path.lower().endswith("vcvarsall.bat"):
            cmd_str, use_shell = cl_cmd(path)
            return run(cmd_str, SCRIPT_DIR, dry=dry, shell=True)
        cmd = [path, "/nologo", "/std:c11",
               "/O2" if build_type == "Release" else "/Od", "/W3", "/MD",
               f"/Fe:{out}", *srcs, "winmm.lib"]
        return run(cmd, SCRIPT_DIR, dry=dry)
    # MinGW/MSYS2 gcc needs its own bin dir on PATH to spawn cc1/as/ld
    # when invoked from a process without the MSYS2 environment.
    cc_dir = os.path.dirname(os.path.abspath(path))
    return run(gcc_cmd(path), SCRIPT_DIR, dry=dry, env_extra_path=cc_dir)


def build_android(arch, api, build_type, out_dir, dry, ndk_cc=None):
    triple = ANDROID_TRIPLES[arch]
    srcs = [os.path.join(SCRIPT_DIR, s) for s in SOURCES]
    out = os.path.join(out_dir, "dpcm")
    opt = ["-O2"] if build_type == "Release" else ["-O0", "-g"]

    if ndk_cc:
        cc = ndk_cc
    else:
        ndk = find_ndk()
        if not ndk:
            if dry:
                cc = (f"<ndk>/toolchains/llvm/prebuilt/{host_tag()}/bin/"
                      f"{triple}{api}-clang")
                log("warning: Android NDK not found; showing the command "
                    "that would run (install an NDK to build for real)")
            else:
                log("error: Android NDK not found.")
                log("Install it via Android Studio (SDK Manager > NDK) or:")
                log('  sdkmanager "ndk;27.0.12077973"')
                log("or set ANDROID_NDK_HOME / ANDROID_HOME, then retry.")
                return 1
        else:
            cc = android_clang(ndk, triple, api)
            if not cc:
                if dry:
                    cc = (f"{ndk}/toolchains/llvm/prebuilt/{host_tag()}/bin/"
                          f"{triple}{api}-clang")
                else:
                    log(f"error: NDK clang for {triple}{api} not found under {ndk}.")
                    return 1
    log(f"compiler: {cc}")
    cmd = [cc, "-std=gnu11", *opt, "-Wall", "-Wextra", "-pthread",
           "-o", out, *srcs, "-lm"]
    cc_dir = os.path.dirname(os.path.abspath(cc)) if os.path.sep in cc else None
    # .cmd wrappers (legacy NDK) are launched directly: modern Python
    # subprocess handles .bat/.cmd via cmd.exe internally.
    return run(cmd, SCRIPT_DIR, dry=dry, env_extra_path=cc_dir)


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Build the standalone dpcm native tool "
                    "(Windows / Linux / Android).")
    ap.add_argument("--target",
                    choices=["auto", "windows", "linux", "macos", "android"],
                    default="auto")
    ap.add_argument("--arch", default="arm64-v8a",
                    choices=sorted(ANDROID_TRIPLES),
                    help="Android ABI (default arm64-v8a)")
    ap.add_argument("--api", type=int, default=26,
                    help="Android API level (default 26)")
    ap.add_argument("--compiler", default="auto",
                    help="auto|gcc|clang|cc|cl")
    ap.add_argument("--build-type", choices=["Release", "Debug"], default="Release")
    ap.add_argument("--out-dir", default=None,
                    help="output directory (default: build/<target>/)")
    ap.add_argument("--ndk-cc", default=None,
                    help="explicit Android clang path (overrides NDK search)")
    ap.add_argument("--dry-run", action="store_true",
                    help="print the build command without running it")
    ap.add_argument("--no-smoke", action="store_true",
                    help="skip running the built binary (host targets)")
    ap.add_argument("--clean", action="store_true",
                    help="remove the target build directory first")
    args = ap.parse_args(argv)

    host = platform.system().lower()
    target = args.target
    if target == "auto":
        if host == "windows":
            target = "windows"
        elif host == "darwin":
            target = "macos"
        else:
            target = "linux"

    if target == "android":
        label = f"android-{args.arch}-api{args.api}"
        binary = "dpcm"
    elif target == "windows":
        label = f"windows-{platform.machine().lower() or 'x64'}"
        binary = "dpcm.exe"
    elif target == "macos":
        label = f"macos-{platform.machine().lower() or 'arm64'}"
        binary = "dpcm"
    else:
        label = f"linux-{platform.machine().lower() or 'x86_64'}"
        binary = "dpcm"

    out_dir = args.out_dir or os.path.join(SCRIPT_DIR, "build", label)
    if args.clean and os.path.isdir(out_dir):
        import shutil as _sh
        _sh.rmtree(out_dir)
        log(f"cleaned {out_dir}")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, binary)
    log(f"target={label} out={out_path}")

    if target == "android":
        rc = build_android(args.arch, args.api, args.build_type, out_dir,
                           args.dry_run, ndk_cc=args.ndk_cc)
    else:
        rc = build_host(target, args.compiler, args.build_type, out_dir,
                        binary, args.dry_run)
    if rc != 0:
        log("build FAILED")
        return rc

    if not args.dry_run and os.path.exists(out_path):
        size = os.path.getsize(out_path)
        log(f"built {out_path} ({size} bytes)")
        if target == "windows":
            # Copy MinGW runtime DLLs next to the binary so it runs
            # standalone (winpthreads is needed for the player threads).
            cc = None
            if args.compiler in ("gcc", "clang"):
                cc = find_on_path([args.compiler])
            if not cc and args.compiler in ("auto", "gcc", "clang"):
                cc = find_gcc_like_windows()
            if cc:
                for dll in ("libwinpthread-1.dll", "libgcc_s_seh-1.dll"):
                    src_dll = os.path.join(os.path.dirname(cc), dll)
                    if os.path.exists(src_dll):
                        shutil.copy2(src_dll, os.path.join(out_dir, dll))
        if target == "android":
            with open(out_path, "rb") as f:
                magic = f.read(4)
            if magic == b"\x7fELF":
                log("verified ELF binary (Android)")
            else:
                log("warning: output is not an ELF binary")
        elif not args.no_smoke:
            smoke_env = dict(os.environ)
            smoke_env["PATH"] = out_dir + os.pathsep + smoke_env.get("PATH", "")
            r = subprocess.run([out_path, "--help"], capture_output=True,
                               text=True, env=smoke_env)
            if r.returncode == 0 and "dpcm" in (r.stdout + r.stderr).lower():
                log("smoke test: binary runs (--help OK)")
            else:
                log(f"warning: smoke test failed (rc={r.returncode})")
                return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
