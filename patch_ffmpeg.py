#!/usr/bin/env python3
"""Apply the Dynamic PCM (.dpcm) port to an FFmpeg checkout.

Copies the port's source files (libavcodec/libavformat dynpcm*) from a
patched FFmpeg tree into a target FFmpeg tree and applies the small
registration edits (codec id/descriptor, codec/format lists, configure
selects, Makefile object lists). Intended use: keep developing the codec
in this repo (native/ is the standalone sibling implementation) and patch
a pristine FFmpeg checkout with:

    python patch_ffmpeg.py --ffmpeg-dir ../ffmpeg-fresh

Modes:
    (default)   apply the port to the target tree
    --check     verify the target tree matches the source port exactly
    --revert    remove the port from the target tree
    --dry-run   print what would change, write nothing

This script is pure-stdlib and platform-neutral (Windows/Linux/macOS).
After patching on a Mac, build natively with e.g.:

    python3 patch_ffmpeg.py --ffmpeg-dir ../ffmpeg
    python3 build_ffmpeg.py --platform macos --arch arm64 --src-dir ../ffmpeg

All edits are anchor-based and idempotent: re-running apply on an
already-patched tree is a no-op. If any anchor is missing the script
aborts before writing anything.
"""

import argparse
import hashlib
import os
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))

# Port source files: (relative path under the FFmpeg tree)
PORT_FILES = [
    "libavcodec/dynpcm.h",
    "libavcodec/dynpcm_common.c",
    "libavcodec/dynpcm_mdct.h",
    "libavcodec/dynpcm_mdct.c",
    "libavcodec/dynpcmenc.c",
    "libavcodec/dynpcmdec.c",
    "libavformat/dynpcm.h",
    "libavformat/dynpcmenc.c",
    "libavformat/dynpcmdec.c",
    "libavformat/dynpcmmeta.c",
]

CODEC_DESC_BLOCK = """    {
        .id        = AV_CODEC_ID_DPCM,
        .type      = AVMEDIA_TYPE_AUDIO,
        .name      = "dpcm",
        .long_name = NULL_IF_CONFIG_SMALL("Dynamic PCM (.dpcm)"),
        .props     = 0,
    },
"""

# (file, anchor, insertion, mode) -- mode "after": insert after anchor line;
# "before": insert before anchor line. `present` is the marker that must
# exist iff the edit is applied.
EDITS = [
    ("libavcodec/codec_id.h",
     "    AV_CODEC_ID_CBD2_DPCM,\n",
     "    AV_CODEC_ID_DPCM,\n", "after"),
    ("libavcodec/allcodecs.c",
     "extern const FFCodec ff_cbd2_dpcm_decoder;\n",
     "extern const FFCodec ff_dpcm_encoder;\n"
     "extern const FFCodec ff_dpcm_decoder;\n", "before"),
    ("libavformat/allformats.c",
     "extern const FFInputFormat  ff_dts_demuxer;\n",
     "extern const FFInputFormat  ff_dpcm_demuxer;\n"
     "extern const FFOutputFormat ff_dpcm_muxer;\n", "before"),
    ("configure",
     'dirac_demuxer_select="dirac_parser"\n',
     'dpcm_demuxer_select="dpcm_decoder"\n'
     'dpcm_muxer_select="dpcm_encoder"\n', "before"),
    ("libavcodec/Makefile",
     "OBJS-$(CONFIG_CBD2_DPCM_DECODER)",
     "OBJS-$(CONFIG_DPCM_DECODER)            += dynpcmdec.o dynpcm_common.o dynpcm_mdct.o\n"
     "OBJS-$(CONFIG_DPCM_ENCODER)            += dynpcmenc.o dynpcm_common.o dynpcm_mdct.o\n",
     "before"),
    ("libavformat/Makefile",
     "OBJS-$(CONFIG_DFPWM_MUXER)",
     "OBJS-$(CONFIG_DPCM_DEMUXER)              += dynpcmdec.o dynpcmmeta.o\n"
     "OBJS-$(CONFIG_DPCM_MUXER)                += dynpcmenc.o dynpcmmeta.o\n",
     "before"),
]


def read_text(path):
    data = open(path, "rb").read()
    crlf = b"\r\n" in data
    return data.decode("utf-8").replace("\r\n", "\n"), crlf


def write_text(path, text, crlf):
    if crlf:
        text = text.replace("\n", "\r\n")
    open(path, "wb").write(text.encode("utf-8"))


def desc_insert_pos(text):
    """Index just after the CBD2 descriptor block (for codec_desc.c)."""
    i = text.find("AV_CODEC_ID_CBD2_DPCM")
    if i < 0:
        return -1
    j = text.find("\n    },\n", i)
    if j < 0:
        return -1
    return j + len("\n    },\n")


def edit_state(text, relpath, anchor, insertion, mode):
    """Return 'applied', 'missing' (not applied) or 'no-anchor'."""
    if relpath.endswith("codec_desc.c"):
        return "applied" if desc_insert_pos(text) >= 0 and \
            "AV_CODEC_ID_DPCM," in text else "missing"
    if insertion in text:
        return "applied"
    if anchor not in text:
        return "no-anchor"
    return "missing"


def apply_edit(text, relpath, anchor, insertion, mode):
    if relpath.endswith("codec_desc.c"):
        if CODEC_DESC_BLOCK in text:
            return text, "already"
        pos = desc_insert_pos(text)
        if pos < 0:
            return text, "no-anchor"
        return text[:pos] + CODEC_DESC_BLOCK + text[pos:], "inserted"
    if insertion in text:
        return text, "already"
    if anchor not in text:
        return text, "no-anchor"
    if mode == "after":
        return text.replace(anchor, anchor + insertion, 1), "inserted"
    return text.replace(anchor, insertion + anchor, 1), "inserted"


def revert_edit(text, relpath, anchor, insertion, mode):
    if relpath.endswith("codec_desc.c"):
        if CODEC_DESC_BLOCK in text:
            return text.replace(CODEC_DESC_BLOCK, "", 1), "removed"
        return text, "already"
    if insertion in text:
        return text.replace(insertion, "", 1), "removed"
    return text, "already"


def sha256(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Patch an FFmpeg tree with the Dynamic PCM port.")
    ap.add_argument("--ffmpeg-dir", default=os.path.join(SCRIPT_DIR, "ffmpeg"),
                    help="target FFmpeg checkout (default: ./ffmpeg)")
    ap.add_argument("--from-ffmpeg", default=os.path.join(SCRIPT_DIR, "ffmpeg"),
                    help="patched tree to copy dynpcm* sources from "
                         "(default: ./ffmpeg)")
    ap.add_argument("--check", action="store_true",
                    help="verify target matches the port; write nothing")
    ap.add_argument("--revert", action="store_true",
                    help="remove the port from the target tree")
    ap.add_argument("--dry-run", action="store_true",
                    help="print planned changes only")
    args = ap.parse_args(argv)

    src_root = os.path.abspath(args.from_ffmpeg)
    dst_root = os.path.abspath(args.ffmpeg_dir)
    in_place = src_root == dst_root

    # --- validate source files ---
    missing_src = [f for f in PORT_FILES
                   if not os.path.exists(os.path.join(src_root, f))]
    if missing_src:
        print(f"error: source tree {src_root} is missing port files:",
              ", ".join(missing_src))
        return 1
    if not os.path.isdir(dst_root):
        print(f"error: target FFmpeg tree not found: {dst_root}")
        return 1

    # --- validate anchors up front (apply mode) ---
    edit_files = sorted(set(e[0] for e in EDITS) | {"libavcodec/codec_desc.c"})
    texts = {}
    crlf_flags = {}
    for rel in edit_files:
        p = os.path.join(dst_root, rel.replace("/", os.sep))
        if not os.path.exists(p):
            print(f"error: target file not found: {rel}")
            return 1
        texts[rel], crlf_flags[rel] = read_text(p)

    if args.check:
        problems = []
        for rel in PORT_FILES:
            sp = os.path.join(src_root, rel.replace("/", os.sep))
            dp = os.path.join(dst_root, rel.replace("/", os.sep))
            if not os.path.exists(dp):
                problems.append(f"missing file: {rel}")
            elif sha256(sp) != sha256(dp):
                problems.append(f"file differs from source: {rel}")
        for rel, anchor, insertion, mode in EDITS:
            st = edit_state(texts[rel], rel, anchor, insertion, mode)
            if st != "applied":
                problems.append(f"registration not applied in {rel} ({st})")
        st = edit_state(texts["libavcodec/codec_desc.c"],
                        "libavcodec/codec_desc.c", "", "", "after")
        if st != "applied":
            problems.append(f"descriptor not applied in libavcodec/codec_desc.c ({st})")
        if problems:
            print("check FAILED:")
            for p in problems:
                print("  -", p)
            return 1
        print(f"check OK: {dst_root} matches the DPCM port from {src_root}")
        return 0

    if args.revert:
        for rel in PORT_FILES:
            dp = os.path.join(dst_root, rel.replace("/", os.sep))
            sp = os.path.join(src_root, rel.replace("/", os.sep))
            if os.path.exists(dp) and sha256(dp) == sha256(sp):
                print(f"remove {rel}")
                if not args.dry_run:
                    os.remove(dp)
            elif os.path.exists(dp):
                print(f"keep {rel} (differs from source; not removing)")
        for rel, anchor, insertion, mode in EDITS:
            new, st = revert_edit(texts[rel], rel, anchor, insertion, mode)
            print(f"{st:9s} {rel}")
            if st == "removed" and not args.dry_run:
                write_text(os.path.join(dst_root, rel.replace("/", os.sep)),
                           new, crlf_flags[rel])
        # codec_desc.c descriptor block
        rel = "libavcodec/codec_desc.c"
        new, st = revert_edit(texts[rel], rel, "", "", "after")
        print(f"{st:9s} {rel}")
        if st == "removed" and not args.dry_run:
            write_text(os.path.join(dst_root, rel.replace("/", os.sep)),
                       new, crlf_flags[rel])
        return 0

    # --- apply mode: validate anchors first ---
    bad = []
    for rel, anchor, insertion, mode in EDITS:
        text = texts[rel]
        if insertion in text:
            continue
        if rel.endswith("codec_desc.c"):
            continue
        if anchor not in text:
            bad.append(f"{rel}: anchor not found: {anchor.strip()[:60]!r}")
    if "AV_CODEC_ID_CBD2_DPCM" not in texts["libavcodec/codec_desc.c"]:
        bad.append("libavcodec/codec_desc.c: CBD2 anchor not found")
    if bad:
        print("error: cannot apply patch, missing anchors:")
        for b in bad:
            print("  -", b)
        return 1

    # --- copy port files ---
    for rel in PORT_FILES:
        sp = os.path.join(src_root, rel.replace("/", os.sep))
        dp = os.path.join(dst_root, rel.replace("/", os.sep))
        if in_place and sha256(sp) == sha256(dp):
            print(f"unchanged {rel}")
            continue
        print(f"copy      {rel}")
        if not args.dry_run:
            os.makedirs(os.path.dirname(dp), exist_ok=True)
            with open(sp, "rb") as fsrc, open(dp, "wb") as fdst:
                fdst.write(fsrc.read())

    # --- registration edits ---
    for rel, anchor, insertion, mode in EDITS:
        new, st = apply_edit(texts[rel], rel, anchor, insertion, mode)
        print(f"{st:9s} {rel}")
        if st == "inserted" and not args.dry_run:
            write_text(os.path.join(dst_root, rel.replace("/", os.sep)),
                       new, crlf_flags[rel])
    rel = "libavcodec/codec_desc.c"
    new, st = apply_edit(texts[rel], rel, "", "", "after")
    print(f"{st:9s} {rel}")
    if st == "inserted" and not args.dry_run:
        write_text(os.path.join(dst_root, rel.replace("/", os.sep)),
                   new, crlf_flags[rel])

    print("done." + (" (dry run)" if args.dry_run else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
