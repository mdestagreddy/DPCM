#!/usr/bin/env python3
"""Native standalone dpcm tool verification vs JS references.
Encode must be byte-identical apart from the INFO encoder tag
(native default 'DPCM v1.1' == ffmpeg port; JS refs use 'DPCM-JS v1.1');
decode must be float-exact."""
import json
import os
import struct
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REF = os.path.join(ROOT, "tests", "ref")
WORK = os.path.join(ROOT, "tests", "work")
TOOL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dpcm.exe")
ENV = dict(os.environ)
ENV["PATH"] = r"C:\msys64\mingw64\bin;" + ENV.get("PATH", "")
os.makedirs(WORK, exist_ok=True)

def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, env=ENV, **kw)

def mask_tag(data):
    """Zero the 14-byte INFO encoder tag (native/ffmpeg write
    'DPCM v1.1', JS references write 'DPCM-JS v1.1')."""
    if len(data) < 16 or data[:4] != b"DPCM":
        return data
    is24 = (data[5] & 0xC0) == 0xC0
    rb = 3 if is24 else 2
    off = (13 if is24 else 12) + (15 if is24 else 14) + (28 + 3 * rb + 16)
    b = bytearray(data)
    if off + 14 <= len(b):
        b[off:off + 14] = b"\0" * 14
    return bytes(b)

fails = []
def check(name, ok, msg=""):
    print(("PASS" if ok else "FAIL"), name, msg[:180])
    if not ok:
        fails.append(name)

# ensure wavs exist (same generation as tests/verify.py)
sig_info = json.load(open(os.path.join(REF, "signal_info.json")))
wav_of = {}
for name, info in sig_info.items():
    src = os.path.join(REF, f"sig{name}.f32")
    dst = os.path.join(WORK, f"sig{name}.wav")
    ac = 1 if name == "C" else 2
    if ac == 1 and not os.path.exists(dst):
        raw = open(src, "rb").read()
        vals = struct.unpack("<%df" % (len(raw) // 4), raw)
        mono = vals[0::2]
        msrc = os.path.join(WORK, "sigC_mono.f32")
        open(msrc, "wb").write(struct.pack("<%df" % len(mono), *mono))
        src = msrc
    if not os.path.exists(dst):
        r = run(["ffmpeg", "-y", "-v", "error", "-f", "f32le", "-ar", str(info["sr"]),
                 "-ac", str(ac), "-i", src, "-c:a", "pcm_f32le", dst])
        assert r.returncode == 0, r.stderr[-300:]
    wav_of[name] = dst

enc_cases = [
    ("A_int16", "A", []),
    ("A_uint8", "A", ["--sample-format", "uint8"]),
    ("A_int24", "A", ["--sample-format", "int24"]),
    ("A_adpcm4", "A", ["--sample-format", "adpcm4"]),
    ("A_adpcm_auto", "A", ["--sample-format", "adpcm"]),
    ("A_auto", "A", ["--sample-format", "auto"]),
    ("A_mdct_128", "A", ["--sample-format", "mdct", "--max-bitrate", "128"]),
    ("A_mdct_64", "A", ["--sample-format", "mdct", "--max-bitrate", "64"]),
    ("A_pcm_32k", "A", ["--max-bitrate", "32"]),
    ("B_int16", "B", []),
    ("C_mono_int16", "C", []),
    ("C_mono_mdct_48", "C", ["--sample-format", "mdct", "--max-bitrate", "48"]),
    ("D_hires_int16", "D", []),
    ("D_hires_mdct_128", "D", ["--sample-format", "mdct", "--max-bitrate", "128"]),
]
for name, sig, opts in enc_cases:
    out = os.path.join(WORK, name + ".native.dpcm")
    r = run([TOOL, "enc", *opts, wav_of[sig], out])
    if r.returncode != 0:
        check(f"encode {name}", False, r.stderr.decode(errors="replace")[-300:])
        continue
    a = mask_tag(open(os.path.join(REF, name + ".dpcm"), "rb").read())
    b = mask_tag(open(out, "rb").read())
    if a == b:
        check(f"encode {name}", True, f"byte-identical {len(a)}B")
    else:
        n = min(len(a), len(b))
        fd = next((i for i in range(n) if a[i] != b[i]), n)
        check(f"encode {name}", False, f"len js={len(a)} nat={len(b)} firstdiff@{fd}")

def wav_floats(path):
    d = open(path, "rb").read()
    assert d[:4] == b"RIFF" and d[8:12] == b"WAVE"
    pos = 12
    fmt = None
    while pos + 8 <= len(d):
        cid = d[pos:pos+4]
        csize = struct.unpack("<I", d[pos+4:pos+8])[0]
        body = d[pos+8:pos+8+csize]
        if cid == b"fmt ":
            fmt = struct.unpack("<HHIIHH", body[:16])
        elif cid == b"data":
            tag, ch, rate = fmt[0], fmt[1], fmt[2]
            assert ch == 2
            if tag == 3:
                return struct.unpack("<%df" % (len(body)//4), body[:len(body)//4*4])
            elif tag == 1:
                vals = struct.unpack("<%dh" % (len(body)//2), body[:len(body)//2*2])
                return tuple(v / 32768.0 for v in vals)
        pos += 8 + csize + (csize & 1)
    raise AssertionError("no data chunk")

for name in ["A_int16", "A_mdct_64", "A_adpcm3", "A_uint8", "C_mono_mdct_48", "D_hires_auto"]:
    out = os.path.join(WORK, name + ".native.wav")
    r = run([TOOL, "dec", "--wav-format", "float32", os.path.join(REF, name + ".dpcm"), out])
    if r.returncode != 0:
        check(f"decode {name}", False, r.stderr.decode(errors="replace")[-300:])
        continue
    ref_dec = open(os.path.join(REF, name + ".jsdec.f32"), "rb").read()
    exp = struct.unpack("<%df" % (len(ref_dec)//4), ref_dec)
    got = wav_floats(out)
    if len(got) != len(exp):
        check(f"decode {name}", False, f"len exp={len(exp)} got={len(got)}")
    else:
        d = sum(1 for x, y in zip(exp, got) if x != y)
        check(f"decode {name}", d == 0, f"exact {len(exp)} floats" if d == 0 else f"diffs={d}")

# metadata encode vs JS refs
r = run(["node", os.path.join(ROOT, "tests", "gen_meta_ref.js")], text=True)
check("gen_meta_ref", r.returncode == 0, (r.stdout + r.stderr)[:150])
meta_args = [
    "--title", "Test Title é中", "--artist", "The Artist", "--album", "Album X",
    "--album-artist", "Album Artist", "--composer", "Composer", "--genre", "Electronic",
    "--date", "2026-03-04", "--track", "3/12", "--disc", "1/2", "--bpm", "128",
    "--isrc", "XX-123-45", "--comment", "A comment here",
    "--lyrics", "Line one\nLine two",
    "--custom", "CUSTOM_KEY=custom value", "--custom", "MOOD2=happy",
    "--replaygain-track-gain", "-3.25", "--replaygain-track-peak", "0.99",
    "--replaygain-album-gain", "-4.5", "--replaygain-album-peak", "1.0",
    "--rating", "200",
]
out = os.path.join(WORK, "meta_audio.native.dpcm")
r = run([TOOL, "enc", *meta_args, wav_of["A"], out])
a = mask_tag(open(os.path.join(WORK, "meta_audio.js.dpcm"), "rb").read()) if os.path.exists(out) else b""
b = mask_tag(open(out, "rb").read()) if os.path.exists(out) else b""
check("meta_audio encode byte-identical", r.returncode == 0 and a == b,
      f"rc={r.returncode} len js={len(a)} nat={len(b)} " + (r.stderr.decode(errors="replace")[-200:] if r.returncode else ""))

sync_path = os.path.join(WORK, "sync.lrc")
open(sync_path, "w").write("[00:00.100]first line\n[00:01.250]second line\n[00:09.870]third\n")
out2 = os.path.join(WORK, "meta_synced.native.dpcm")
r = run([TOOL, "enc", "--synced-lyrics", sync_path, wav_of["A"], out2])
a = mask_tag(open(os.path.join(WORK, "meta_synced.js.dpcm"), "rb").read()) if os.path.exists(out2) else b""
b = mask_tag(open(out2, "rb").read()) if os.path.exists(out2) else b""
check("meta_synced encode byte-identical", r.returncode == 0 and a == b,
      f"rc={r.returncode} len js={len(a)} nat={len(b)}")

# info command
r = run([TOOL, "info", os.path.join(REF, "A_mdct_96_meta.dpcm")])
txt = (r.stdout or b"").decode("utf-8", errors="replace")
check("info command", r.returncode == 0 and "Test Title" in txt and "48000" in txt
      and "chp1" in txt and "image/png" in txt, txt[:160].replace("\n", " | "))

print(f"\n{'ALL PASS' if not fails else 'FAILURES: ' + str(fails)}")
sys.exit(1 if fails else 0)
