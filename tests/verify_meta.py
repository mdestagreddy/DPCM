#!/usr/bin/env python3
"""Metadata interop: ffmpeg -metadata encode vs JS, stream-copy META roundtrip,
pipe (non-seekable) streaming encode/decode."""
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REF = os.path.join(ROOT, "tests", "ref")
WORK = os.path.join(ROOT, "tests", "work")
FF = r"C:\ffbuild\ffmpeg.exe"
ENV = dict(os.environ)
ENV["PATH"] = r"C:\msys64\mingw64\bin;" + ENV.get("PATH", "")

def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, env=ENV, **kw)

def mask_tag(data):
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

def check(name, cond, msg=""):
    print(("PASS" if cond else "FAIL"), name, msg[:200])
    if not cond:
        fails.append(name)

# --- generate JS meta refs
r = run(["node", os.path.join(ROOT, "tests", "gen_meta_ref.js")], text=True)
check("gen_meta_ref", r.returncode == 0, r.stdout + r.stderr)

wav = os.path.join(WORK, "sigA.wav")

# --- encode with -metadata (audio fields)
meta_args = [
    "-metadata", "title=Test Title é中",
    "-metadata", "artist=The Artist",
    "-metadata", "album=Album X",
    "-metadata", "album_artist=Album Artist",
    "-metadata", "composer=Composer",
    "-metadata", "genre=Electronic",
    "-metadata", "date=2026-03-04",
    "-metadata", "track=3/12",
    "-metadata", "disc=1/2",
    "-metadata", "bpm=128",
    "-metadata", "isrc=XX-123-45",
    "-metadata", "comment=A comment here",
    "-metadata", "lyrics=Line one\nLine two",
    "-metadata", "CUSTOM_KEY=custom value",
    "-metadata", "MOOD2=happy",
    "-metadata", "replaygain_track_gain=-3.25",
    "-metadata", "replaygain_track_peak=0.99",
    "-metadata", "replaygain_album_gain=-4.5",
    "-metadata", "replaygain_album_peak=1.0",
    "-metadata", "rating=200",
]
out = os.path.join(WORK, "meta_audio.ff.dpcm")
r = run([FF, "-y", "-v", "error", "-i", wav, "-c:a", "dpcm", *meta_args, out])
check("meta_audio encode runs", r.returncode == 0, r.stderr.decode(errors="replace"))
if os.path.exists(out):
    a = mask_tag(open(os.path.join(WORK, "meta_audio.js.dpcm"), "rb").read())
    b = mask_tag(open(out, "rb").read())
    if a == b:
        check("meta_audio byte-identical", True, f"{len(a)}B")
    else:
        n = min(len(a), len(b))
        fd = next((i for i in range(n) if a[i] != b[i]), n)
        check("meta_audio byte-identical", False,
              f"len js={len(a)} ff={len(b)} firstdiff@{fd} js={a[fd:fd+16].hex()} ff={b[fd:fd+16].hex()}")

# --- synced lyrics via LRC metadata string
out2 = os.path.join(WORK, "meta_synced.ff.dpcm")
lrc = "[00:00.100]first line\n[00:01.250]second line\n[00:09.870]third"
r = run([FF, "-y", "-v", "error", "-i", wav, "-c:a", "dpcm",
         "-metadata", f"synced_lyrics={lrc}", out2])
check("meta_synced encode runs", r.returncode == 0, r.stderr.decode(errors="replace"))
if os.path.exists(out2):
    a = mask_tag(open(os.path.join(WORK, "meta_synced.js.dpcm"), "rb").read())
    b = mask_tag(open(out2, "rb").read())
    if a == b:
        check("meta_synced byte-identical", True, f"{len(a)}B")
    else:
        n = min(len(a), len(b))
        fd = next((i for i in range(n) if a[i] != b[i]), n)
        check("meta_synced byte-identical", False,
              f"len js={len(a)} ff={len(b)} firstdiff@{fd} js={a[fd:fd+16].hex()} ff={b[fd:fd+16].hex()}")

# --- stream copy of full-meta JS file (chapters + cover + synced + all fields)
src = os.path.join(REF, "A_mdct_96_meta.dpcm")
out3 = os.path.join(WORK, "meta_copy.ff.dpcm")
r = run([FF, "-y", "-v", "error", "-i", src, "-map", "0", "-c", "copy", out3])
check("meta stream-copy runs", r.returncode == 0, r.stderr.decode(errors="replace"))
if os.path.exists(out3):
    a = open(src, "rb").read(); b = open(out3, "rb").read()
    check("meta stream-copy byte-identical", a == b,
          f"len js={len(a)} ff={len(b)}" if a != b else f"{len(a)}B")

# --- pipe (non-seekable) encode -> JS decode
r = run([FF, "-y", "-v", "error", "-i", wav, "-c:a", "dpcm", "-f", "dpcm", "-"])
check("pipe encode runs", r.returncode == 0, r.stderr.decode(errors="replace"))
if r.stdout:
    pipe_path = os.path.join(WORK, "pipe.ff.dpcm")
    open(pipe_path, "wb").write(r.stdout)
    hdr = r.stdout[:8]
    check("pipe LIVE header", r.stdout[8:12] == b"\xff\xff\xff\xff", hdr.hex())
    # JS decode the pipe file
    js_tpl = """
const fs=require('fs');
const {DPCMDecoder, DPCMInspector}=require(process.argv[2]);
const bytes=new Uint8Array(fs.readFileSync(process.argv[3]));
const insp=new DPCMInspector(); const rep=insp.inspect(bytes,true);
const dec=new DPCMDecoder(); const out=dec.decode(bytes);
const ref=dec.decode(new Uint8Array(fs.readFileSync(process.argv[4])));
let diff=0; const n=Math.min(out.left.length, ref.left.length);
for(let i=0;i<n;i++){ if(out.left[i]!==ref.left[i]||out.right[i]!==ref.right[i]) diff++; }
console.log(JSON.stringify({valid:rep.valid, samples:out.left.length, refSamples:ref.left.length, diffSamples:diff, errors:rep.errors}));
"""
    open(os.path.join(WORK, "js_pipe_check.js"), "w").write(js_tpl)
    r2 = run(["node", os.path.join(WORK, "js_pipe_check.js"),
              os.path.join(ROOT, "javascript", "dpcm.js"),
              pipe_path, os.path.join(REF, "A_int16.dpcm")], text=True)
    print("  pipe JS check:", r2.stdout.strip()[:300], r2.stderr.strip()[:200])
    check("pipe JS decode matches", '"diffSamples":0' in r2.stdout.replace(" ", ""), r2.stdout.strip()[:200])

print(f"\n{'ALL PASS' if not fails else 'FAILURES: ' + str(fails)}")
sys.exit(1 if fails else 0)
