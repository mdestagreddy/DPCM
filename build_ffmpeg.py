#!/usr/bin/env python3
"""Build FFmpeg with DPCM codec support for multiple platforms.

Targets:
  Windows : x64, x86, arm (armv7), arm64   (MinGW-w64; jalankan di MSYS2)
  Linux   : x64, x86, arm (armhf), arm64   (toolchain GNU; cross dari host apa pun)
  macOS   : x64, arm64                     (native di Mac; cross butuh osxcross,
                                            lihat --macos-prefix)
  Android : arm (32-bit), arm64 (64-bit)   (butuh Android NDK, lihat --ndk)

Penting (perilaku ffmpeg/configure):
  * Bila --cross-prefix diberikan, configure MENOLAK jalan tanpa
    --arch dan --target-os ("Must specify target arch ... when
    cross-compiling"). Keduanya karena itu selalu dikirim.
  * Android modern memakai clang wrapper NDK, mis.
    aarch64-linux-android21-clang -- prefix GCC lama
    (aarch64-linux-android-) tidak ada di NDK >= r17.
  * Build dilakukan OUT-OF-TREE di build/<platform>-<arch>/ agar
    beberapa target bisa dibangun bergantian tanpa saling menimpa.

Contoh:
  python build_ffmpeg.py --platform windows --arch x64
  python build_ffmpeg.py --platform linux   --arch arm64
  python build_ffmpeg.py --platform android --arch arm64 --ndk C:\\Android\\ndk\\27.0
  python build_ffmpeg.py --platform android --arch arm64 --dry-run
  python build_ffmpeg.py --platform macos --arch arm64   (di Mac Apple Silicon)
"""

import argparse
import os
import platform as host_platform
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

REPO_DIR = Path(__file__).resolve().parent
DEFAULT_SRC_DIR = REPO_DIR / "ffmpeg"

# Library eksternal sesuai README (build penuh). Default mati agar build
# minimal/native saja yang dihasilkan; aktifkan dengan --full-libs.
FULL_LIBS = [
    "--enable-libx264", "--enable-libx265", "--enable-libvpx",
    "--enable-libdav1d", "--enable-libaom", "--enable-librav1e",
    "--enable-libsvtav1", "--enable-libopus", "--enable-libmp3lame",
    "--enable-libvorbis", "--enable-libtheora", "--enable-libwebp",
    "--enable-libopenjpeg", "--enable-libass", "--enable-libfreetype",
    "--enable-libfontconfig", "--enable-libfribidi", "--enable-libsrt",
    "--enable-libssh", "--enable-libbluray", "--enable-gnutls",
    "--enable-libxml2", "--enable-zlib", "--enable-lzma",
    "--enable-bzlib", "--enable-iconv", "--enable-libopenh264",
    "--enable-libgsm", "--enable-libsnappy",
]

ARCH_CHOICES = ["x64", "x86", "arm", "arm64"]

# Nama arsitektur yang dikenal configure FFmpeg (--arch).
FFMPEG_ARCH = {"x64": "x86_64", "x86": "i686", "arm": "arm", "arm64": "aarch64"}

TARGET_OS = {"windows": "mingw32", "linux": "linux", "android": "android",
             "macos": "darwin"}

# Alias nama --arch configure vs platform.machine() host (deteksi native).
HOST_ARCH_ALIASES = {
    "x64": {"x86_64", "amd64"},
    "x86": {"i686", "i386", "x86"},
    "arm": {"arm", "armv7l", "armhf"},
    "arm64": {"aarch64", "arm64"},
}

# Prefix toolchain osxcross untuk cross-build ke macOS dari host lain
# (mis. x86_64-apple-darwin21-clang di Linux). Default tanpa nomor versi
# SDK; sesuaikan dengan --macos-prefix bila toolchain-mu berversi.
MACOS_PREFIX = {
    ("macos", "x64"): "x86_64-apple-darwin",
    ("macos", "arm64"): "aarch64-apple-darwin",
}

# Prefix toolchain GNU (ditambah '-' saat diberikan ke --cross-prefix).
GNU_PREFIX = {
    ("windows", "x64"): "x86_64-w64-mingw32",
    ("windows", "x86"): "i686-w64-mingw32",
    ("windows", "arm"): "armv7-w64-mingw32",     # toolchain langka; butuh MinGW ARM eksplisit
    ("windows", "arm64"): "aarch64-w64-mingw32",  # mis. MSYS2 CLANG64/ARM64
    ("linux", "x64"): "x86_64-linux-gnu",
    ("linux", "x86"): "i686-linux-gnu",
    ("linux", "arm"): "arm-linux-gnueabihf",      # armhf 32-bit
    ("linux", "arm64"): "aarch64-linux-gnu",
}

# Triple clang wrapper di dlm NDK (ditambah API level, mis. -android21-).
ANDROID_TRIPLE = {
    "arm": "armv7a-linux-androideabi",
    "arm64": "aarch64-linux-android",
}

VALID_COMBOS = {
    "windows": {"x64", "x86", "arm", "arm64"},
    "linux": {"x64", "x86", "arm", "arm64"},
    "macos": {"x64", "arm64"},
    "android": {"arm", "arm64"},
}


def host_ndk_tag():
    """Tag direktori prebuilt NDK sesuai OS host yang menjalankan skrip."""
    if sys.platform.startswith("win"):
        return "windows-x86_64"
    if sys.platform == "darwin":
        return "darwin-x86_64"
    return "linux-x86_64"


def get_configure_args(platform, arch, build_dir, ndk=None, api=21,
                       full_libs=False, extra=None, macos_prefix=None):
    """Susun argumen configure untuk satu target."""
    args = [
        "--disable-doc",
        "--enable-gpl",
        "--enable-version3",
        "--disable-shared",
        "--enable-static",
    ]

    # Satu-satunya --prefix: <build_dir>/install (out-of-tree).
    args.append(f"--prefix={Path(build_dir, 'install').as_posix()}")

    # WAJIB bersama --cross-prefix (configure:5038-5042).
    args.append(f"--arch={FFMPEG_ARCH[arch]}")
    args.append(f"--target-os={TARGET_OS[platform]}")

    if platform == "android":
        if ndk is None:
            raise ValueError(
                "build Android butuh --ndk <path Android NDK> "
                "(atau set env ANDROID_NDK_HOME)")
        if arch == "arm64" and api < 21:
            raise ValueError("--api untuk arm64 minimal 21")
        llvm_bin = Path(ndk, "toolchains", "llvm", "prebuilt",
                        host_ndk_tag(), "bin")
        sysroot = Path(ndk, "toolchains", "llvm", "prebuilt",
                       host_ndk_tag(), "sysroot")
        args.append("--enable-cross-compile")
        args.append(f"--cross-prefix={ANDROID_TRIPLE[arch]}{api}-")
        args.append(f"--sysroot={sysroot.as_posix()}")
        # ffplay butuh SDL2; NDK polos tidak menyediakannya.
        args.append("--disable-ffplay")
    else:
        host_arch = host_platform.machine().lower()
        is_host_os = (
            (platform == "linux" and sys.platform.startswith("linux"))
            or (platform == "macos" and sys.platform == "darwin")
            or (platform == "windows" and sys.platform.startswith("win")))
        native = is_host_os and host_arch in HOST_ARCH_ALIASES.get(arch, set())
        if not native:
            args.append("--enable-cross-compile")
            if platform == "macos":
                prefix = macos_prefix or MACOS_PREFIX[(platform, arch)]
            else:
                prefix = GNU_PREFIX[(platform, arch)]
            args.append(f"--cross-prefix={prefix}-")
        # ffplay butuh SDL2 (configure: ffplay_deps). Aktifkan hanya bila
        # SDL2 tersedia realistis: Windows (MSYS2) atau build native.
        if platform == "windows" or native:
            args.append("--enable-ffplay")
            args.append("--enable-sdl2")
        else:
            args.append("--disable-ffplay")

    if full_libs:
        args.extend(FULL_LIBS)
    if extra:
        args.extend(extra)
    return args


class Runner:
    def __init__(self, dry_run):
        self.dry_run = dry_run
        self.bash = "bash" if dry_run else self._find_bash()

    @staticmethod
    def _find_bash():
        bash = None
        if sys.platform.startswith("win"):
            cand = Path(r"C:\msys64\usr\bin\bash.exe")
            if cand.exists():  # utamakan MSYS2 daripada stub WSL di PATH
                bash = str(cand)
        bash = bash or shutil.which("bash") or shutil.which("sh")
        if not bash:
            sys.exit("Error: bash tidak ditemukan. Di Windows jalankan dari "
                     "shell MSYS2 (MINGW64) atau Git Bash.")
        return bash

    def run(self, cmd, cwd):
        print(f"$ {' '.join(shlex.quote(str(c)) for c in cmd)}", flush=True)
        if self.dry_run:
            return True
        result = subprocess.run(cmd, cwd=str(cwd))
        return result.returncode == 0


def main():
    parser = argparse.ArgumentParser(description="Build FFmpeg with DPCM codec")
    parser.add_argument("--platform",
                        choices=["windows", "linux", "macos", "android"],
                        required=True, help="Target platform")
    parser.add_argument("--arch", choices=ARCH_CHOICES, required=True,
                        help="Target architecture (arm=32-bit, arm64=64-bit)")
    parser.add_argument("--src-dir", type=Path, default=DEFAULT_SRC_DIR,
                        help="Direktori sumber FFmpeg (default: ./ffmpeg)")
    parser.add_argument("--build-dir", type=Path, default=None,
                        help="Direktori build out-of-tree "
                             "(default: build/<platform>-<arch>/)")
    parser.add_argument("--ndk", type=Path,
                        default=os.environ.get("ANDROID_NDK_HOME") or None,
                        help="Path Android NDK (Android saja; atau env "
                             "ANDROID_NDK_HOME)")
    parser.add_argument("--api", type=int, default=21,
                        help="Android API level (default: 21)")
    parser.add_argument("--macos-prefix", default=None,
                        help="Prefix toolchain osxcross untuk cross-build "
                             "ke macOS, mis. x86_64-apple-darwin21 "
                             "(macOS saja; default dari tabel bawaan)")
    parser.add_argument("--jobs", type=int, default=None,
                        help="Job paralel (default: jumlah CPU)")
    parser.add_argument("--full-libs", action="store_true",
                        help="Tambahkan library eksternal sesuai README "
                             "(x264, x265, opus, dst.)")
    parser.add_argument("--configure-only", action="store_true",
                        help="Hanya jalankan configure")
    parser.add_argument("--dry-run", action="store_true",
                        help="Cetak perintah tanpa menjalankan apa pun")
    parser.add_argument("--extra-configure", nargs=argparse.REMAINDER,
                        help="Argumen configure tambahan")
    args = parser.parse_args()

    if args.arch not in VALID_COMBOS[args.platform]:
        parser.error(f"kombinasi tidak valid: {args.platform}/{args.arch} "
                     f"(Android/macOS hanya arm/arm64 resp. x64/arm64)")

    src_dir = args.src_dir.resolve()
    configure_path = src_dir / "configure"
    if not configure_path.exists():
        sys.exit(f"Error: {configure_path} tidak ditemukan")
    if not (src_dir / "libavcodec" / "dynpcmenc.c").exists():
        sys.exit("Error: port DPCM tidak ditemukan di "
                 f"{src_dir / 'libavcodec'} (dynpcmenc.c hilang)")

    if " " in str(src_dir):
        print("Peringatan: path sumber mengandung spasi; Makefile FFmpeg "
              "sensitif terhadap ini (lihat README). Gunakan junction, "
              "mis. C:\\ffsrc, lalu --src-dir C:\\ffsrc.", file=sys.stderr)

    build_dir = args.build_dir or (REPO_DIR / "build"
                                   / f"{args.platform}-{args.arch}")
    build_dir = build_dir.resolve()

    try:
        conf_args = get_configure_args(
            args.platform, args.arch, build_dir,
            ndk=args.ndk, api=args.api,
            full_libs=args.full_libs, extra=args.extra_configure,
            macos_prefix=args.macos_prefix)
    except (KeyError, ValueError) as exc:
        parser.error(str(exc))

    if not args.dry_run:
        if not shutil.which("make"):
            sys.exit("Error: 'make' tidak ada di PATH (di Windows gunakan "
                     "MSYS2 MINGW64).")
        build_dir.mkdir(parents=True, exist_ok=True)

    runner = Runner(args.dry_run)
    jobs = args.jobs or os.cpu_count() or 4

    print(f"Configuring FFmpeg for {args.platform} {args.arch}"
          f" (build dir: {build_dir})")
    if not runner.run([runner.bash, str(configure_path)] + conf_args,
                      cwd=build_dir):
        sys.exit("Configure gagal (lihat output di atas).")
    if args.configure_only or args.dry_run:
        if args.dry_run:
            runner.run(["make", "-j", str(jobs)], cwd=build_dir)
            runner.run(["make", "install"], cwd=build_dir)
        print(f"Configure selesai untuk {args.platform} {args.arch}.")
        return

    print(f"Building FFmpeg for {args.platform} {args.arch} (-j{jobs})...")
    if not runner.run(["make", "-j", str(jobs)], cwd=build_dir):
        sys.exit("Build gagal (lihat output di atas).")

    print(f"Installing FFmpeg for {args.platform} {args.arch}...")
    if not runner.run(["make", "install"], cwd=build_dir):
        sys.exit("Install gagal (lihat output di atas).")

    print(f"FFmpeg {args.platform} {args.arch} terpasang di "
          f"{build_dir / 'install'}")


if __name__ == "__main__":
    main()
