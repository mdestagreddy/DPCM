# DPCM — Dynamic PCM

**English** | [Bahasa Indonesia](README.md)

**DPCM (Dynamic PCM)** is a flexible audio codec that supports 8 modes —
adpcm3, adpcm4, uint8, int16, int24, int32, float32, and mdct — and includes
features not found in popular codecs.

Below is a porting of that codec from the JavaScript implementation
([`javascript/dpcm.js`](javascript/dpcm.js)) to **FFmpeg** as a native codec
and format (`libavcodec` + `libavformat`), with **byte-compatible** results
in both directions:

- `.dpcm` files produced by the JS encoder can be played/decoded by ffmpeg, and vice versa.
- ffmpeg encoding produces files identical byte-for-byte to the JS encoder
  in bit-exact mode (`-use_avtx 0`); the one deliberate difference is the
  encoder tag in the INFO frame (see below). The default AVTX fast mode
  deviates at the last-ulp level (see the `-use_avtx` option).

There are three implementations: the FFmpeg port here, a standalone C port
in [`native/`](native/) (the `dpcm` CLI tool, no FFmpeg dependency, always
bit-exact), and the **DPCM Studio** desktop app (Tauri) in
[`ui/web-app/`](ui/web-app/) — an encode/decode/player/inspector/tagger GUI
that FFI-links the native C core, with its Player tab running the original
JS `DPCMPlayer` class. All three share the format and are verified against
the same JS reference vectors.

Prebuilt `ffmpeg`, `ffprobe`, and `ffplay` binaries (full build: all native
FFmpeg codecs + major external libraries) are in [`dist/`](dist/), plus
Windows installers for the DPCM Studio desktop app (.exe/.msi) in ui/web-app/dist-installers/.
Windows installers for the DPCM Studio desktop app (.exe/.msi) in ui/web-app/dist-installers/.

## Project layout

| Location | Contents |
| --- | --- |
| `javascript/` | Original `dpcm.js` implementation (encoder, decoder, MDCT, metadata, JS player/inspector) |
| `ffmpeg/` | FFmpeg master source + the DPCM codec port |
| `dist/` | `ffmpeg.exe`, `ffprobe.exe`, `ffplay.exe`, `dpcm.exe` (native) + all runtime DLLs |
| `native/` | Standalone C port: `dpcm_enc.c`, `dpcm_dec.c`, `dpcm_file.c`, `dpcm_meta.c`, `wav.c`, `main.c` (CLI), `dynpcm_mdct.c`, `dynpcm_common.c`, `dpcm.h`, `Makefile`, `verify_native.py`, `build_native.py`, `README.md` |
| `ui/web-app/` | **DPCM Studio** desktop app (Tauri v2 + TypeScript): Rust backend FFI-links the `native/` C core; the Player tab uses the original JS `DPCMPlayer`; multi-arch installer builds via `build_web_app.py` |
| `.cache/dpcm-web/` | Cargo build cache for the Tauri app (outside the app folder, deletable any time; see `ui/web-app/.cargo/config.toml`) |
| `tests/` | Interop verification harness vs JS references (`verify.py`, `verify_meta.py`, `ref/`) |

Port files in the FFmpeg tree:

- `libavcodec/dynpcm.h`, `dynpcm_common.c` — format constants, CRC16/32, ADPCM, sinc table, frame validation/resync
- `libavcodec/dynpcm_mdct.h`, `dynpcm_mdct.c` — PureMDCTCore, FastDCT4, range coder, psychoacoustic masking, intensity stereo
- `libavcodec/dynpcmenc.c` — encoder (all JS modes)
- `libavcodec/dynpcmdec.c` — decoder (stereo float output at base sample rate)
- `libavformat/dynpcmdec.c` — demuxer (INFO/META → metadata, chapters, cover art; seeking; corrupt-file resync)
- `libavformat/dynpcmenc.c` — muxer (header + INFO + META + audio frames; statistics patched in trailer; LIVE header for pipes)
- `libavformat/dynpcmmeta.c` — META payload codec (schema v1)
- Registration: `codec_id.h`, `codec_desc.c`, `allcodecs.c`, `allformats.c`, `configure`, `Makefile` ×2

## Usage

```bash
# Encode (default: adaptive int16, same as the JS default)
dist\ffmpeg.exe -i song.wav -c:a dpcm song.dpcm

# MDCT mode at a target bitrate
dist\ffmpeg.exe -i song.wav -c:a dpcm -sample_format mdct -max_bitrate 128 song.dpcm

# Decode / play / inspect
dist\ffmpeg.exe -i song.dpcm song.wav
dist\ffplay.exe song.dpcm
dist\ffprobe.exe song.dpcm

# Playback rate & volume are applied in the dpcm decoder output stage
# (codec options): signed float rate in [-16,16] (negative = reverse),
# linear volume gain 0..unlimited. Defaults (1/1) are byte-identical.
dist\ffmpeg.exe -playback_rate 2 -volume 2.5 -i song.dpcm song-fast.wav
dist\ffmpeg.exe -playback_rate -1 -i song.dpcm song-reverse.wav
dist\dpcm.exe play --playback-rate -0.5 --volume 3 song.dpcm

# Standalone native tool (no FFmpeg): equivalent options, identical output
dist\dpcm.exe enc --sample-format mdct --max-bitrate 128 song.wav song.dpcm
dist\dpcm.exe dec song.dpcm song.wav
dist\dpcm.exe info song.dpcm
```

### Encoder options (`-sample_format` etc.)

All JS encoder options are exposed as ffmpeg codec options:

| Option | Values | Notes |
| --- | --- | --- |
| `-sample_format` | `auto`, `uint8`, `int16`, `int24`, `int32`, `float32`, `adpcm3`, `adpcm4`, `adpcm` (auto), `mdct` | Default `int16` |
| `-max_bitrate` | kbit/s, `0` = unlimited | **Note:** `-b:a` is deliberately ignored by this codec (the fftools 128k default would override the JS unlimited semantics) |
| `-frame_mode` | `auto`, `fixed` (+ `-fixed_frame_size`) | |
| `-min_frame_size` / `-max_frame_size` | samples | Default 256 / 2048 |
| `-overlap_samples` | 0–255 | Default 64 |
| `-enable_crc16` | 0/1 | |
| `-min_sample_rate`, `-nyquist_headroom`, `-release_time_ms` | | Adaptive sample-rate control |
| `-stereo_mode` | `auto`, `joint`, `lr` | |
| `-stereo_threshold` | side/mid energy ratio | |
| `-psychoacoustic`, `-intensity_stereo`, `-bit_reservoir` | 0/1 | MDCT only |
| `-mdct_block_size` | 0 = auto | |
| `-min_bit_depth`, `-max_bit_depth`, `-allow_float32` | | `auto`/`adpcm` modes |
| `-allow_format_switch` | 0/1 | AUTO global header + explicit per-frame format |
| `-encoder_tag` | max 14 chars | Default **`DPCM v1.1`** (ffmpeg-specific); JS files use `DPCM-JS v1.1`. Stream copy preserves the source tag |
| `-use_avtx` | `0` scalar, `1` AVTX float FFT, `2` AVTX double FFT | MDCT-core acceleration via FFmpeg `av_tx_init` (default `1`). AVTX modes differ from the JS reference at the last-ulp level (decode max ~2e-07, MDCT encodes sometimes differ by a few bytes); use `0` for **bit-exact** JS-compatible output |

The decoder supports `-suppress_noise 0/1` (default 1, same as JS `suppressNoise`) and the same `-use_avtx`, plus playback options applied in the decoder output stage (after the bit-exact decode): `-playback_rate`, a signed float clamped to `[-16, 16]` (negative = reverse; a negative rate buffers the whole stream and emits it reversed at EOF), and `-volume`, a linear gain `0..unlimited`. Both default to `1.0` and bypass the stage entirely, so default output stays byte-identical to the JS decoder.

### Metadata

JS format metadata maps bidirectionally to standard ffmpeg metadata, e.g.:

```bash
dist\ffmpeg.exe -i song.wav -c:a dpcm -sample_format mdct -max_bitrate 96 \
  -metadata title="Title" -metadata artist="Artist" -metadata album="Album" \
  -metadata album_artist="Album Artist" -metadata composer="Composer" \
  -metadata date=2026-01-01 -metadata track=3/12 -metadata disc=1/2 \
  -metadata genre="Electronic" -metadata bpm=128 -metadata isrc="XX-000-00" \
  -metadata comment="a comment" -metadata lyrics="line one\nline two" \
  -metadata replaygain_track_gain=-3.25 -metadata replaygain_track_peak=0.99 \
  -metadata rating=200 -metadata CUSTOM_KEY="free value" \
  song.dpcm
dist\ffprobe.exe song.dpcm   # all tags above read back
```

Fully supported: ID3 text fields (title through publisher URLs), `TRCK`/`TPOS`
(`n/total` strings or `track`+`track_total`), comments (`COMM`), lyrics
(`USLT`), synced lyrics (`SYLT`, via the `synced_lyrics` key in LRC form
`[mm:ss.mmm]text`), free text (`TXXX` both ways), ReplayGain (`RVA2`), POPM
(`rating`/`play_count`/`popm_email`), cover art (`APIC` — from an attached-pic
video stream, e.g. `-i cover.png -map 1:v -c:v copy`), chapters (`CHAP` from
ffmpeg chapter metadata), and unknown raw frames (the demuxer exposes them as
`dpcm_raw_<ID>`; the muxer writes them back).

INFO-frame statistics (`dpcm_encoder_tag`, `dpcm_total_output_samples`) are
exposed by the demuxer as format metadata. The muxer computes total frames,
total samples, min/max/average rate, mono/stereo frame counts, audio stream
bytes, and audio CRC32 exactly like the JS batch encoder.

## Build

Requires [MSYS2](https://www.msys2.org) with the MinGW64 toolchain
(`mingw-w64-x86_64-toolchain`), SDL2 (for ffplay), NASM, and whichever
external libraries you want (x264, x265, libvpx, dav1d, aom, rav1e, svt-av1,
opus, lame, vorbis, theora, webp, openjpeg, ass/freetype/fontconfig, srt, ssh,
gnutls, libxml2, zlib, lzma, bzip2, libiconv, openh264, snappy, gsm, bluray).
Packages that are unavailable are skipped/rejected by configure according to
their flags.

Build in a path without spaces (FFmpeg makefiles are space-sensitive).
`ffsrc` (a junction to `ffmpeg/`) and `ffbuild/` live inside this repo;
junctions `C:\ffsrc` and `C:\ffbuild` outside the repo point into them as
space-free access paths for the build:

```powershell
New-Item -ItemType Junction -Path .\ffsrc -Target .\ffmpeg
New-Item -ItemType Junction -Path C:\ffsrc -Target .\ffsrc
mkdir .\ffbuild
New-Item -ItemType Junction -Path C:\ffbuild -Target .\ffbuild
```

Then, in an MSYS2 **MINGW64** shell:

```bash
cd /c/ffbuild
/c/ffsrc/configure \
  --prefix=/c/ffbuild/install \
  --disable-doc \
  --enable-gpl \
  --enable-ffplay --enable-sdl2 \
  --enable-libx264 --enable-libx265 --enable-libvpx --enable-libdav1d \
  --enable-libaom --enable-librav1e --enable-libsvtav1 --enable-libopus \
  --enable-libmp3lame --enable-libvorbis --enable-libtheora --enable-libwebp \
  --enable-libopenjpeg --enable-libass --enable-libfreetype \
  --enable-libfontconfig --enable-libfribidi --enable-libsrt --enable-libssh \
  --enable-libbluray --enable-gnutls --enable-libxml2 --enable-zlib \
  --enable-lzma --enable-bzlib --enable-iconv --enable-libopenh264 \
  --enable-libgsm --enable-libsnappy
make -j16
# copy ffmpeg.exe ffprobe.exe ffplay.exe + all connected DLLs from
# C:\msys64\mingw64\bin (check with objdump -p) into dist/
```

`--enable-gpl` is required for x264/x265. `--disable-doc` only skips HTML
documentation; it does not affect the binaries. Libraries that fail
detection (`libplacebo`, `vulkan`, `libvmaf`, `librist`, `libzmq`, `vid.stab`)
can be dropped from the `--enable-*` list; everything else still builds.

Rebuild everything (FFmpeg → `dist/`, native tool → `dist/dpcm.exe`,
Tauri installers -> ui/web-app/dist-installers/
with one script, and remove build remnants with its companion:

```bash
python build_all.py                    # all steps (--only/--skip-*, --jobs N)
python build_all.py --only native
python clean_build.py                  # delete build remnants (--dry-run to preview)
```

When upstream FFmpeg moves, update by taking the new base, running
`python patch_ffmpeg.py`, and rebuilding — the port always lives as local
changes in this repository and is **never committed/pushed to FFmpeg
upstream** (see [`AGENTS.md`](AGENTS.md) for the exact procedure).

## Performance

Benchmark: sawtooth sweep 60→120 Hz over 60 s (stereo 48 kHz), single thread,
full build:

| Format | Encode | Decode |
| --- | --- | --- |
| PCM int16 | 108× realtime | 515× realtime |
| MDCT lossless | 63× realtime | 277× realtime |
| MDCT 128 kbit/s | 37× realtime | 319× realtime |
| MDCT 64 kbit/s | 59× realtime | 323× realtime |

AVTX acceleration (`-use_avtx 1/2`) only lifts MDCT decode by ~1–8% because
the true bottlenecks are the quantizer `pow()`, the serial range coder, and
psychoacoustic masking — not the FFT. Output sizes on the same signal:
PCM int16 5.67 MB, MDCT lossless 3.02 MB, 128 kbit/s → 937 KB,
64 kbit/s → 465 KB.

## Verification

All suites live in [`tests/`](tests/) and run against the patched binaries:

```bash
python tests/verify.py          # 62 cases: JS->ffmpeg decode float-exact,
                                # ffmpeg encode byte-identical (outside the 14-byte tag);
                                # this suite runs with -use_avtx 0 (bit-exact mode)
python tests/verify_meta.py     # metadata: -metadata & SYLT encodes byte-identical,
                                # chapters+cover stream copy byte-identical,
                                # pipe encode (LIVE header) decoded correctly by JS
python native/verify_native.py  # native tool: 14 encodes byte-identical + 6 decodes exact
cargo test --manifest-path ui/web-app/src-tauri/Cargo.toml
                                # Tauri app: encode/decode/inspect/metadata-patch roundtrips
                                # (incl. byte-compare vs the native CLI), MDCT smoke, cancel
```

References are generated by `tests/gen_ref.js` / `tests/gen_meta_ref.js`
from `javascript/dpcm.js` and stored in `tests/ref/` (test signals at
48 kHz stereo, 44.1 kHz, mono 22.05 kHz, and hi-res 96 kHz).

## Limitations

- `DPCMPlayer`, `DPCMInspector`, and `DPCMLrcHelper` are browser-only JS
  UI/player classes and are not ported to C/FFmpeg; their ffmpeg counterparts
  are `ffplay` (playback), `ffprobe` (inspection + metadata), and the
  `synced_lyrics` mapping above. The Tauri desktop app
  ([`ui/web-app/`](ui/web-app/)) runs the original JS classes directly in its
  Player tab (AudioWorklet), with the deep-inspect report computed by
  `DPCMPlayer` itself on load.
- Runtime format switching (`setFormat` in JS) is not exposed through the
  AVCodec API — the format is chosen statically per encode via
  `-sample_format` (both MDCT and PCM/ADPCM modes remain byte-compatible).
- Seeking follows FFmpeg packet semantics (frame boundaries); PCM decode
  from a seek point reproduces the corresponding slice of a full JS decode.
- The encoder tag deliberately differs: ffmpeg writes `DPCM v1.1`, JS writes
  `DPCM-JS v1.1` — override with `-encoder_tag`.
- Negative `playbackRate` limits: the native player reverses only within
  the retained ring-buffer window (up to 2^18 samples behind the current
  position; past it the output stays silent until the rate is positive
  again), the FFmpeg decoder buffers the entire stream before emitting
  it reversed at EOF, and JS stream mode reverses only within the
  buffered history (JS file mode seeks back, so full-file reverse works).

## Standalone native implementation

[`native/`](native/) contains the same port as plain C (no FFmpeg
dependency): a library plus the `dpcm` CLI tool (`enc`/`dec`/`play`/`info`),
built with just `make`, verified byte-identical against the JS references
(the scalar path is always bit-exact; there is no AVTX in the native port).
The native encoder-tag default is `DPCM v1.1`, same as the FFmpeg port.

The `play` command supports `--volume` (linear gain 0..unlimited, `0` =
mute) and `--playback-rate` (signed varispeed float in [-16,16], negative
= reverse) applied in the ring-buffer consumer path, plus full keyboard
control while playing (dedicated thread): Space/K/P pause, Q/Esc quit,
Up/Down or +/- volume, Left/Right seek ±10s, PgUp/PgDn ±60s, `[`/`]` rate,
R rate=1, 0 volume=1, M mute, L loop, H/? help — see the full table in
[`native/README.md`](native/README.md).

```bash
make -C native                 # produces native/dpcm(.exe)
python native/build_native.py  # alternative: Windows/Linux/Android (Android needs the NDK)
python native/verify_native.py # 14 encodes byte-identical + 6 decodes exact
```

See [`native/README.md`](native/README.md) for details.

## Desktop application (Tauri)

[`ui/web-app/`](ui/web-app/) contains **DPCM Studio**, a desktop app
(Tauri v2 + TypeScript; the Rust backend FFI-links the `native/` C core
directly, so output stays byte-compatible with no sidecar binary):

| Tab | JS counterpart |
| --- | --- |
| **Encode** | `DPCMEncoder` — every option (8 modes, bitrate, frame mode/size, overlap, CRC16, stereo, MDCT psychoacoustics, encoder tag) + presets and a metadata form |
| **Decode** | `DPCMDecoder` — PCM16/float32 WAV out, noise suppression, sample-accurate seek |
| **Player** | the original `DPCMPlayer` (AudioWorklet): transport + playlist (add/clear/shuffle/repeat, next/prev, multi-file drop, persisted in localStorage), volume 0..unlimited & signed playback rate [-16,16] (negative = reverse) applied inside `process()`, keyboard shortcuts, direct OS media control (system tray menu, Windows SMTC media session with title/tags & timeline, hardware media keys), live telemetry, tags/chapters/synced lyrics, cover art — plus the `DPCMInspector` deep-inspect report the player computes on load |
| **Inspector** | `DPCMInspector` (shallow/deep scan, sample-rate/bit-depth/channel distributions, `formatSummary()` text) |
| **Metadata** | `DPCMMetadata` read/write/update/remove (in-place patch, no re-encode) + LRC import/export (`DPCMLrcHelper`) |

Installers can only be bundled on their own OS; other architectures within
`.dpcm` file opens DPCM Studio with a chooser — **Decode | Play Audio
(starts playing immediately) | Inspect | Edit Metadata** — even when the
app is already running (single-instance forwarding).

```bash
cd ui/web-app
npm install
npm run tauri dev     # development
npm run tauri build   # installers for this OS

# Multi-arch builds + installers (Windows x64/x86/ARM64, Linux x64/ARM64,
# macOS x64/ARM64/universal); artifacts collected in dist-installers/<os>-<arch>/:
python build_web_app.py --targets all
python build_web_app.py --list-targets   # print the plan without building
```

Installers can only be bundled on their own OS; other architectures within
an OS can be cross-built when the matching linker is available (details and
caveats in [`ui/web-app/README.md`](ui/web-app/README.md), including the
warning that the **first build compiles the whole Tauri dependency tree
(~300 crates) — several minutes at full CPU and several GB of RAM,
peaking at the final LTO link**; later incremental builds reuse the cache
and are fast).

## License

FFmpeg is licensed under LGPLv2.1+ (this build is GPLv2+ because of
x264/x265). See `ffmpeg/COPYING.*` for the full texts.
