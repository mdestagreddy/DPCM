#!/usr/bin/env python3
"""Interop verification: patched ffmpeg vs javascript/dpcm.js references."""
import json
import os
import struct
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REF = os.path.join(ROOT, "tests", "ref")
WORK = os.path.join(ROOT, "tests", "work")
FF = r"C:\ffbuild\ffmpeg.exe"
ENV = dict(os.environ)
ENV["PATH"] = r"C:\msys64\mingw64\bin;" + ENV.get("PATH", "")
os.makedirs(WORK, exist_ok=True)

def run(cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, env=ENV, **kw)
    return r

# 1) wavs from f32 raws using system ffmpeg
sig_info = json.load(open(os.path.join(REF, "signal_info.json")))
wav_of = {}
for name, info in sig_info.items():
    src = os.path.join(REF, f"sig{name}.f32")
    dst = os.path.join(WORK, f"sig{name}.wav")
    ac = 1 if name == "C" else 2
    if ac == 1:
        raw = open(src, "rb").read()
        vals = struct.unpack("<%df" % (len(raw) // 4), raw)
        mono = vals[0::2]
        src = os.path.join(WORK, "sigC_mono.f32")
        open(src, "wb").write(struct.pack("<%df" % len(mono), *mono))
    r = run(["ffmpeg", "-y", "-v", "error", "-f", "f32le", "-ar", str(info["sr"]),
             "-ac", str(ac), "-i", src, "-c:a", "pcm_f32le", dst])
    if r.returncode != 0:
        print("WAV FAIL", name, r.stderr[-500:]); sys.exit(1)
    wav_of[name] = dst

def floats_exact(a_path, b_path):
    a = open(a_path, "rb").read(); b = open(b_path, "rb").read()
    if len(a) != len(b):
        return (False, f"len js={len(a)} ff={len(b)}")
    fa = struct.unpack("<%df" % (len(a) // 4), a)
    fb = struct.unpack("<%df" % (len(b) // 4), b)
    diffs = [i for i in range(len(fa)) if fa[i] != fb[i]]
    if diffs:
        i = diffs[0]
        return (False, f"diffs={len(diffs)} first@{i} js={fa[i]!r} ff={fb[i]!r}")
    return (True, f"exact {len(fa)} floats")

def mask_tag(data):
    """Zero the 14-byte encoder tag in the INFO frame (ffmpeg writes
    'DPCM v1.1', JS writes 'DPCM-JS v1.1'; everything else must match)."""
    if len(data) < 16 or data[:4] != b"DPCM":
        return data
    is24 = (data[5] & 0xC0) == 0xC0
    rb = 3 if is24 else 2
    off = (13 if is24 else 12) + (15 if is24 else 14) + (28 + 3 * rb + 16)
    b = bytearray(data)
    if off + 14 <= len(b):
        b[off:off + 14] = b"\0" * 14
    return bytes(b)

manifest = json.load(open(os.path.join(REF, "manifest.json")))
results = []

# 2) decode JS -> ffmpeg (exact float compare)
for case in manifest:
    name = case["name"]
    src = os.path.join(REF, name + ".dpcm")
    ref_dec = os.path.join(REF, name + ".jsdec.f32")
    out = os.path.join(WORK, name + ".ffdec.f32")
    r = run([FF, "-y", "-v", "error", "-use_avtx", "0", "-i", src, "-f", "f32le", out])
    if r.returncode != 0 or not os.path.exists(out):
        results.append((name, "decode", False, r.stderr[-400:]))
        continue
    ok, msg = floats_exact(ref_dec, out)
    results.append((name, "decode", ok, msg))

# 3) encode ffmpeg -> compare bytes vs JS encode
enc_opts = {
    "A_int16": [], "A_uint8": ["-sample_format", "uint8"],
    "A_int24": ["-sample_format", "int24"], "A_int32": ["-sample_format", "int32"],
    "A_float32": ["-sample_format", "float32"],
    "A_adpcm4": ["-sample_format", "adpcm4"], "A_adpcm3": ["-sample_format", "adpcm3"],
    "A_adpcm_auto": ["-sample_format", "adpcm"], "A_auto": ["-sample_format", "auto"],
    "A_mdct_lossless": ["-sample_format", "mdct"],
    "A_mdct_128": ["-sample_format", "mdct", "-max_bitrate", "128"],
    "A_mdct_64": ["-sample_format", "mdct", "-max_bitrate", "64"],
    "A_mdct_32": ["-sample_format", "mdct", "-max_bitrate", "32"],
    "A_mdct_64_lr": ["-sample_format", "mdct", "-max_bitrate", "64", "-stereo_mode", "lr"],
    "A_mdct_64_nopsy": ["-sample_format", "mdct", "-max_bitrate", "64", "-psychoacoustic", "0"],
    "A_mdct_64_nointensity": ["-sample_format", "mdct", "-max_bitrate", "64", "-intensity_stereo", "0"],
    "A_pcm_96k": ["-max_bitrate", "96"], "A_pcm_32k": ["-max_bitrate", "32"],
    "A_int16_fixed512": ["-frame_mode", "fixed", "-fixed_frame_size", "512"],
    "A_int16_nocrc": ["-enable_crc16", "0"],
    "B_int16": [], "B_auto": ["-sample_format", "auto"],
    "B_mdct_64": ["-sample_format", "mdct", "-max_bitrate", "64"],
    "B_adpcm_auto": ["-sample_format", "adpcm"],
    "C_mono_int16": [], "C_mono_mdct_48": ["-sample_format", "mdct", "-max_bitrate", "48"],
    "C_mono_adpcm4": ["-sample_format", "adpcm4"],
    "D_hires_int16": [], "D_hires_mdct_128": ["-sample_format", "mdct", "-max_bitrate", "128"],
    "D_hires_auto": ["-sample_format", "auto"],
}
sig_of = {}
for name in enc_opts:
    sig_of[name] = name[0]

for name, opts in enc_opts.items():
    wav = wav_of[sig_of[name]]
    out = os.path.join(WORK, name + ".ff.dpcm")
    ref = os.path.join(REF, name + ".dpcm")
    r = run([FF, "-y", "-v", "error", "-i", wav, "-c:a", "dpcm", *opts, "-use_avtx", "0", out])
    if r.returncode != 0 or not os.path.exists(out):
        results.append((name, "encode", False, r.stderr[-400:]))
        continue
    a = mask_tag(open(ref, "rb").read()); b = mask_tag(open(out, "rb").read())
    if a == b:
        results.append((name, "encode", True, f"byte-identical {len(a)}B"))
    else:
        # first diff offset
        n = min(len(a), len(b))
        fd = next((i for i in range(n) if a[i] != b[i]), n)
        results.append((name, "encode", False,
                        f"len js={len(a)} ff={len(b)} firstdiff@{fd} js={a[fd:fd+8].hex()} ff={b[fd:fd+8].hex()}"))

# 4) metadata cases: encode with -metadata, compare via JS parser (done in js_check_meta.py)
fails = 0
for name, kind, ok, msg in results:
    print(("PASS" if ok else "FAIL"), name, kind, msg[:180])
    if not ok: fails += 1
print(f"\n{len(results)-fails}/{len(results)} passed")
sys.exit(1 if fails else 0)
