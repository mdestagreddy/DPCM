# DPCM Studio — Tauri desktop app

Desktop application for the **Dynamic PCM (`.dpcm`)** codec — encoder, decoder,
player, inspector and ID3v2.4-style metadata tagger — with the same feature set
as `javascript/dpcm.js`, built as a single native binary per OS:

| Platform | Installer |
| --- | --- |
| Windows | `*.msi` and `*-setup.exe` |
| Linux | `*.deb` and `*.AppImage` |
| macOS | `*.dmg` |

## Architecture

```
ui/web-app/
├─ public/dpcm.js           Vendored javascript/dpcm.js (classic script, sync: `npm run sync-js`)
├─ src/                     TypeScript frontend (Vite, no framework)
│  ├─ encode.ts             DPCMEncoder tab (all encoder options + presets + tag form)
│  ├─ decode.ts             DPCMDecoder tab (WAV out, noise suppression, sample-accurate seek)
│  ├─ player.ts             Real DPCMPlayer (AudioWorklet) + its deep-inspect report,
│  │                        tags/chapters/lyrics panels, waveform from JS DPCMDecoder
│  ├─ inspector.ts          DPCMInspector report (deep/shallow scan, distributions, summary)
│  ├─ metadata.ts           DPCMMetadata read/write/update/remove (in-place patch)
│  ├─ metadata-form.ts      shared tag editor (text fields, TXXX, CHAP, APIC, RVA2, POPM, SYLT/LRC)
│  └─ lrc.ts                DPCMLrcHelper parseLrc/toLrc port
└─ src-tauri/
   ├─ src/ffi.rs            FFI to the C core
   ├─ src/core.rs           encode/decode/inspect/patch/probe on top of the C core
   ├─ src/commands.rs       Tauri commands + `dpcm://progress` events + job cancel
   ├─ build.rs              compiles the C core with the `cc` crate
   └─ native-core/          vendored copy of ../../native (sync: `npm run sync-native`)
```

**Why FFI to the existing C core instead of a JS or Rust re-implementation?**
`native/` is already the byte-compatible scalar port of `dpcm.js`. Linking it
directly (encoder, decoder, MDCT + range coder, container + META codec, WAV IO)
means every `.dpcm` file this app writes is byte-identical to the JS/native
tools (modulo the deliberate `DPCM v1.1` encoder tag), and every stream they
write plays here. No sidecar binary is shipped — the core is statically linked
into the Tauri binary. Inside the monorepo `build.rs` compiles
`../../../native/` directly; the vendored `native-core/` copy is only a
fallback for standalone builds of this folder.

### Feature ↔ dpcm.js mapping

| dpcm.js | App |
| --- | --- |
| `DPCMEncoder` (8 modes: auto, uint8, int16, int24, int32, float32, adpcm3, adpcm4, mdct; maxBitrate; frameMode auto/fixed; overlap; CRC16; stereo modes/threshold; psychoacoustic/intensity-stereo/bit-reservoir; MDCT block size; min/max bit depth; encoderTag; format switching) | **Encode** tab — every option from the JS constructor is exposed, with presets (Lossless PCM16, MDCT ~128 kbps psycho, ADPCM3 tiny, 32f, Auto) |
| `DPCMEncoder.encodeFromPCM` inputs | WAV files (PCM 8/16/24/32 + float32, mono/stereo) probed before encoding |
| `DPCMDecoder` (+`setSuppressNoise`, `seekToSample`) | **Decode** tab (PCM16/float32 WAV out, `--start` sample-accurate seek) and Player re-decode |
| `DPCMPlayer` (AudioWorklet streaming decode; `load/play/pause/stop/seek/setVolume/setSuppressNoise`, telemetry callbacks; internally `DPCMMetadata.read()` + deep `DPCMInspector.inspect()`) | **Player** tab: the actual `DPCMPlayer` class from `dpcm.js` (vendored unminified in `public/dpcm.js` — its worklet blob is built from `Class.toString()`, so it must not be bundled/minified) driving transport/volume/loop/noise-suppression, with its deep-inspect report rendered in full (stat cards, rate/bit-depth/channel distributions, `formatSummary()` text), live telemetry line (active rate, frame format, channel mode, instant kbps, buffer/health, recovered frames), tags, cover art, chapters, synced-lyrics karaoke, waveform click-seek, LRC export, WAV export (native decoder) |
| `DPCMInspector` (`inspect(deepScan)`, `formatSummary()`) | **Inspector** tab: validity + corruption recovery counts, duration/frames/bitrate cards, sample-rate & bit-depth & channel-folding distributions, header/INFO/stream tables, the exact `formatSummary()` text |
| `DPCMMetadata` (`encodePayload/decodePayload/read/write/update/remove`) | **Metadata** tab: load tags, edit all ID3v2.4 text fields (TIT2…WCOP), TRCK/TPOS numbers, COMM, USLT, SYLT, TXXX custom fields, WXXX URL, RVA2 replaygain, POPM rating/play-count, CHAP chapters, APIC cover art (type/description), PRIV + raw frames preserved — then **Write** (replace), **Update** (merge only touched fields, empty = delete, mirroring JS null-deletes) or **Remove** (strip), all patched in place: only the META frame and the global `totalFrames` change, audio bytes are copied verbatim |
| `DPCMLrcHelper` (`parseLrc`, `toLrc`) | LRC import/export in the metadata form and the player (`.lrc` → SYLT on encode/patch, SYLT → `.lrc` on export) |

Extras beyond the JS API surface: drag & drop files anywhere (`.wav` → Encode,
`.dpcm` → Player), live encode/decode progress with cancel, one-click
Encode → Inspect and Decode → Player hand-offs.

**File association:** the installers register `.dpcm` with the app
(`bundle.fileAssociations` in `tauri.conf.json` — ProgID “DPCM Audio” on
Windows, `MimeType=audio/x-dpcm` in the Linux `.desktop` entry, document type
on macOS). Double-clicking a `.dpcm` file opens/leaves DPCM Studio running and
shows a chooser — **Decode | Play Audio | Inspect | Edit Metadata** — routed
in the running instance even when the app was already open
(`tauri-plugin-single-instance` argv forwarding on Windows/Linux, `Opened`
run event on macOS; cold start passes the path via argv/`take_pending_open_file`).

### Inherited core limitations (same as native/ + FFmpeg port)

- COMM/USLT/SYLT frames are written with language `eng` and empty description
  (the native META codec's fixed behaviour).
- Extra WXXX URLs beyond the primary `url` round-trip as TXXX user-text fields
  (the native dict model has a single `url` key).
- Encode input is WAV only (the native WAV reader); other containers go
  through FFmpeg (`ffmpeg -i in.mp3 -f wav work.wav`, then encode).
- Format switching during a single encode is decided by the core
  (`allow-format-switch` option), not by the UI mid-stream.

## Build & run

Prerequisites: [Node.js](https://nodejs.org/) 18+, [Rust](https://www.rustup.rs/)
stable. Platform extras: Windows — WebView2 runtime (the NSIS/MSI bundles offer
to download it); Linux — `libwebkit2gtk-4.1`, `libgtk-3` (dev packages
`libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev
patchelf` for building); macOS — Xcode command line tools.

```bash
cd ui/web-app
npm install

npm run tauri dev          # dev window (Vite on :1420 + cargo)
npm run tauri build        # release installers for this OS
```

> **First build is heavy — expect a long, resource-intensive compile.**
> The initial `tauri dev`/`tauri build` (and the first `cargo test`) compile
> the full Tauri/wry/WebView2 dependency tree (300+ crates) from scratch:
> plan on **several minutes at 100% CPU on all cores** and **several GB of
> RAM**, peaking during the final link — the release profile in
> `src-tauri/Cargo.toml` uses `lto = true` + `codegen-units = 1`, which
> trades slower, heavier links for a smaller/faster binary. On low-RAM
> machines this can cause swapping or an OOM-killed link: close other heavy
> applications first, keep a few GB of free disk for the cargo cache (see
> below), or cap parallelism (lower peak RAM, longer wall-clock) with
> `CARGO_BUILD_JOBS=4 npm run tauri -- build`. Every additional target triple
> (`build_web_app.py --targets all`) compiles the dependency tree again for
> that triple, so budget proportionally more time for a full multi-arch run.
> Afterwards, incremental builds reuse the cache and typically take seconds
> to ~2 minutes.

> **Where build artifacts live:** `.cargo/config.toml` redirects cargo's
> `target-dir` to `../../.cache/dpcm-web/target` (in the monorepo:
> `<DPCM>/.cache/dpcm-web/target` — outside this app folder). Cargo's target
> dir otherwise grows by gigabytes across dev/test/release builds and is
> never pruned automatically; keeping it outside `ui/web-app/` keeps this
> folder at ~70 MB (mostly `node_modules/`). Installers from `tauri build`
> land in `<cache>/target/release/bundle/<os>/`; copies of the current
> Windows installers are kept in `installers/` (gitignored). Reclaim space
> any time with `npm run clean` (artifacts only) or `npm run clean:all`
> (also `node_modules/`).

### Multi-arch builds (`build_web_app.py`)

`build_web_app.py` builds release binaries **and installers** for every
architecture of the host OS, installing missing Rust targets automatically
and collecting finished installers into `dist-installers/<os>-<arch>/`:

```bash
python build_web_app.py                    # host arch only (default)
python build_web_app.py --targets all      # all arches for this OS
python build_web_app.py --targets windows-x86,windows-arm64
python build_web_app.py --list-targets     # dry plan, builds nothing
python build_web_app.py --dry-run          # print commands only
python build_web_app.py --bundles nsis     # override bundle types
python build_web_app.py --clean            # npm run clean first
```

| Host OS | Targets | Bundles |
| --- | --- | --- |
| Windows | `windows-x64`, `windows-x86`, `windows-arm64` | NSIS `*-setup.exe`, MSI |
| Linux | `linux-x64`, `linux-arm64` | `.deb`, `.AppImage` |
| macOS | `macos-x64`, `macos-arm64`, `macos-universal` | `.dmg` |

Installers can only be bundled on their own OS, so other-OS targets are
skipped with a note (use CI for those). Cross-arch within an OS needs the
matching linker (VS Build Tools x86/ARM64 components for MSVC triples;
MinGW cross gcc for GNU triples — auto-detected from your rustc host ABI;
`gcc-aarch64-linux-gnu` + ARM64 sysroot libs for Linux ARM64 — a native
ARM64 host is strongly recommended there). The GitHub Actions matrix
(`.github/workflows/build.yml`) mirrors this table; cross-arch entries are
marked `experimental` (continue-on-error) until proven green.

Windows (from this machine's MSYS2 setup, where the default Rust host is
`x86_64-pc-windows-gnu` — note: for `--no-bundle` runs, copy
`WebView2Loader.dll` from the `webview2-com-sys` build output
(`target/**/out/x64/`) next to the exe first; the bundler includes it
automatically):

```powershell
npm run tauri -- build --bundles nsis,msi
# → ../../.cache/dpcm-web/target/release/bundle/nsis/DPCM Studio_*_setup.exe
# → ../../.cache/dpcm-web/target/release/bundle/msi/DPCM Studio_*.msi
```

Build all bundles for the current OS (Tauri only builds bundles valid for the
host platform — use the CI matrix below for the others):

```bash
npm run tauri -- build --bundles msi,nsis,deb,appimage,dmg
```

Sync the vendored C core after changing `../../native`:

```bash
npm run sync-native        # copies native/*.c|h (core only) → src-tauri/native-core/
```

## CI (GitHub Actions)

`.github/workflows/build.yml` builds all three platforms × architectures
(Windows x64/x86/ARM64, Linux x64/ARM64, macOS x64/ARM64/universal; cross-arch
entries are `experimental`). In the DPCM monorepo copy it to
`<repo-root>/.github/workflows/` (it already targets `projectPath: ui/web-app`);
when `ui/web-app/` is pushed as its own repository, drop the copied workflow
in its `.github/workflows/` unchanged. Each run uploads
`dpcm-studio-<os>-<arch>` artifacts containing the installers.

## Notes on behaviour

- **Progress & cancel:** encode/decode stream `dpcm://progress` events
  (samples + bytes in/out); the Cancel buttons set a per-job flag checked by
  the chunk loops. A cancelled job leaves the partial output file on disk.
- **Player:** playback is the JS `DPCMPlayer` decoding in an AudioWorklet
  thread (no preview WAV, no asset protocol on this path). *Suppress noise*
  calls `player.setSuppressNoise()` live in the worklet. The tab also runs the
  JS `DPCMDecoder` once per file to compute waveform peaks. Note the worklet
  blob is generated from `Class.toString()` of the unminified classes, which
  is why `dpcm.js` ships as a classic script from `public/` instead of being
  bundled — keep it that way (sync with `npm run sync-js` after editing
  `javascript/dpcm.js`).
- **Inspector fidelity:** the Rust inspector mirrors JS `inspect()` —
  including the MDCT exact-sample cursor, corruption resync scanning, and the
  shallow-scan early return when an INFO frame is present — using the core's
  own frame validator (`ff_dpcm_validate_frame`) for frame checks.
- **Patch fidelity:** metadata patching mirrors JS `DPCMMetadata.write()` —
  including its deliberate quirk of **not** rewriting the INFO `hasMetadata`
  flag (only `totalFrames` is adjusted) — and recomputes the META frame CRC16
  exactly when the source stream used frame CRC16 (detected from INFO flags /
  stored CRCs, or forced by the caller).
