# DPCM — Dynamic PCM

**Bahasa Indonesia** | [English](README.en.md)

**DPCM (Dynamic PCM)** adalah codec audio fleksibel yang mendukung 8 mode —
adpcm3, adpcm4, uint8, int16, int24, int32, float32, dan mdct — serta
mencakup fitur-fitur yang tidak ditemukan pada codec populer.

Berikut adalah porting codec tersebut dari implementasi JavaScript
([`javascript/dpcm.js`](javascript/dpcm.js)) ke **FFmpeg** sebagai codec dan
format native (`libavcodec` + `libavformat`), dengan hasil yang
**byte-compatible** dua arah:

- File `.dpcm` yang dibuat encoder JS dapat diputar/didecode ffmpeg, dan sebaliknya.
- Encode ffmpeg menghasilkan file yang identik byte-per-byte dengan encoder JS
  pada mode bit-exact (`-use_avtx 0`); satu-satunya perbedaan disengaja adalah
  tag encoder di INFO frame (lihat bawah). Mode akselerasi AVTX default
  menyimpang pada level ulp terakhir (lihat opsi `-use_avtx`).

Ada tiga implementasi: port FFmpeg di sini, port C mandiri di
[`native/`](native/) (tool CLI `dpcm`, tanpa dependensi FFmpeg, selalu
bit-exact), dan aplikasi desktop **DPCM Studio** berbasis Tauri di
[`ui/web-app/`](ui/web-app/) (encode/decode/player/inspector/tagger GUI yang
me-link langsung core C native, dengan tab Player memakai kelas
`DPCMPlayer` JS asli). Ketiganya berbagi format dan terverifikasi terhadap
referensi JS yang sama.

Termasuk binary `ffmpeg`, `ffprobe`, dan `ffplay` build penuh
(semua codec native FFmpeg + library eksternal utama) di [`dist/`](dist/),
serta installer Windows aplikasi DPCM Studio (`.exe`/`.msi`) di
| `ui/web-app/installers/` | (removed - installer artifacts now only in `dist-installers/`)

## Isi proyek

| Lokasi | Isi |
| --- | --- |
| `javascript/` | Implementasi asli `dpcm.js` (encoder, decoder, MDCT, metadata, player/inspector JS) |
| `ffmpeg/` | Source FFmpeg (master) + port codec DPCM |
| `dist/` | `ffmpeg.exe`, `ffprobe.exe`, `ffplay.exe`, `dpcm.exe` (native) + semua DLL runtime |
| `native/` | Porting C standalone: library + CLI `dpcm` (`dpcm_enc/dec`, `dpcm_file`, `dpcm_meta`, WAV IO, `Makefile`, `verify_native.py`) |
| `ui/web-app/` | Aplikasi desktop **DPCM Studio** (Tauri v2 + TypeScript): backend Rust me-link core C `native/` via FFI, tab Player memakai `DPCMPlayer` JS asli; build multi-arch lewat `build_web_app.py` |
| `.cache/dpcm-web/` | Cache build cargo aplikasi Tauri (di luar folder aplikasi, bisa dihapus kapan saja; lihat `ui/web-app/.cargo/config.toml`) |
| `tests/` | Harness verifikasi interop vs referensi JS (`verify.py`, `verify_meta.py`, `ref/`) |

File port di tree FFmpeg:

- `libavcodec/dynpcm.h`, `dynpcm_common.c` — konstanta format, CRC16/32, ADPCM, tabel sinc, validasi/resync frame
- `libavcodec/dynpcm_mdct.h`, `dynpcm_mdct.c` — PureMDCTCore, FastDCT4, range coder, psychoacoustic masking, intensity stereo
- `libavcodec/dynpcmenc.c` — encoder (semua mode JS)
- `libavcodec/dynpcmdec.c` — decoder (output stereo float di base sample rate)
- `libavformat/dynpcmdec.c` — demuxer (INFO/META → metadata, chapters, cover; seeking; resync file korup)
- `libavformat/dynpcmenc.c` — muxer (header + INFO + META + frame audio; patch statistik di trailer; header LIVE untuk pipe)
- `libavformat/dynpcmmeta.c` — codec payload META schema v1
- Registrasi: `codec_id.h`, `codec_desc.c`, `allcodecs.c`, `allformats.c`, `configure`, `Makefile`

## Pemakaian

```bash
# Encode (default: int16 adaptif, seperti default JS)
dist\ffmpeg.exe -i lagu.wav -c:a dpcm lagu.dpcm

# Mode MDCT pada bitrate tertentu
dist\ffmpeg.exe -i lagu.wav -c:a dpcm -sample_format mdct -max_bitrate 128 lagu.dpcm

# Decode / putar / periksa
dist\ffmpeg.exe -i lagu.dpcm lagu.wav
dist\ffplay.exe lagu.dpcm
dist\ffprobe.exe lagu.dpcm

# Playback rate & volume diterapkan di tahap output decoder dpcm
# (opsi codec): rate float bertanda [-16,16] (negatif = reverse),
# volume gain linear 0..tak terbatas. Default (1/1) byte-identical.
dist\ffmpeg.exe -playback_rate 2 -volume 2.5 -i lagu.dpcm lagu-cepat.wav
dist\ffmpeg.exe -playback_rate -1 -i lagu.dpcm lagu-reverse.wav
dist\dpcm.exe play --playback-rate -0.5 --volume 3 lagu.dpcm

# Tool native standalone (tanpa FFmpeg): opsi setara, hasil identik
dist\dpcm.exe enc --sample-format mdct --max-bitrate 128 lagu.wav lagu.dpcm
dist\dpcm.exe dec lagu.dpcm lagu.wav
dist\dpcm.exe info lagu.dpcm
```

### Opsi encoder (`-sample_format` dkk.)

Semua opsi encoder JS tersedia sebagai opsi codec ffmpeg:

| Opsi | Nilai | Keterangan |
| --- | --- | --- |
| `-sample_format` | `auto`, `uint8`, `int16`, `int24`, `int32`, `float32`, `adpcm3`, `adpcm4`, `adpcm` (auto), `mdct` | Default `int16` |
| `-max_bitrate` | kbit/s, `0` = tanpa batas | **Catatan:** `-b:a` sengaja diabaikan codec ini (default fftools 128k akan menimpa semantik unlimited JS) |
| `-frame_mode` | `auto`, `fixed` (+ `-fixed_frame_size`) | |
| `-min_frame_size` / `-max_frame_size` | sampel | Default 256 / 2048 |
| `-overlap_samples` | 0–255 | Default 64 |
| `-enable_crc16` | 0/1 | |
| `-min_sample_rate`, `-nyquist_headroom`, `-release_time_ms` | | Adaptasi sample rate |
| `-stereo_mode` | `auto`, `joint`, `lr` | |
| `-stereo_threshold` | rasio energi side/mid | |
| `-psychoacoustic`, `-intensity_stereo`, `-bit_reservoir` | 0/1 | Khusus MDCT |
| `-mdct_block_size` | 0 = auto | |
| `-min_bit_depth`, `-max_bit_depth`, `-allow_float32` | | Mode `auto`/`adpcm` |
| `-allow_format_switch` | 0/1 | Header global AUTO + format eksplisit per frame |
| `-encoder_tag` | maks 14 karakter | Default **`DPCM v1.1`** (khusus ffmpeg); file JS memakai `DPCM-JS v1.1`. Stream-copy mempertahankan tag sumber |
| `-use_avtx` | `0` scalar, `1` AVTX float FFT, `2` AVTX double FFT | Akselerasi inti MDCT via `av_tx_init` FFmpeg (default `1`). Mode AVTX berbeda dari referensi JS pada level ulp terakhir (decode maks ~2e-07, encode MDCT kadang beda beberapa byte); gunakan `0` untuk output **bit-exact** terhadap JS |

Decoder mendukung `-suppress_noise 0/1` (default 1, sama seperti `suppressNoise` JS) dan `-use_avtx` yang sama, plus opsi playback yang diterapkan di tahap output decoder (setelah decode bit-exact): `-playback_rate` float bertanda yang di-clamp ke `[-16, 16]` (negatif = reverse; rate negatif mem-buffer seluruh stream lalu memancarkannya terbalik saat EOF) dan `-volume` gain linear `0..tak terbatas`. Default keduanya `1.0` dan melewatkan tahap ini sepenuhnya, sehingga output default tetap byte-identical dengan decoder JS.

### Metadata

Metadata format JS dipetakan dua arah ke metadata ffmpeg standar, misalnya:

```bash
dist\ffmpeg.exe -i lagu.wav -c:a dpcm -sample_format mdct -max_bitrate 96 \
  -metadata title="Judul" -metadata artist="Artis" -metadata album="Album" \
  -metadata album_artist="Album Artist" -metadata composer="Komposer" \
  -metadata date=2026-01-01 -metadata track=3/12 -metadata disc=1/2 \
  -metadata genre="Electronic" -metadata bpm=128 -metadata isrc="XX-000-00" \
  -metadata comment="komentar" -metadata lyrics="baris 1\nbaris 2" \
  -metadata replaygain_track_gain=-3.25 -metadata replaygain_track_peak=0.99 \
  -metadata rating=200 -metadata CUSTOM_KEY="nilai bebas" \
  lagu.dpcm
dist\ffprobe.exe lagu.dpcm   # semua tag di atas terbaca kembali
```

Yang terdukung penuh: field teks ID3 (judul s.d. URL penerbit), `TRCK`/`TPOS`
(string `n/total` atau `track`+`track_total`), komentar (`COMM`), lirik (`USLT`),
lirik tersinkron (`SYLT`, via key `synced_lyrics` dalam format LRC `[mm:ss.mmm]teks`),
teks bebas (`TXXX` dua arah), ReplayGain (`RVA2`), POPM (`rating`/`play_count`/`popm_email`),
cover art (`APIC` — dari stream video attached-pic, mis. `-i cover.png -map 1:v -c:v copy`),
chapters (`CHAP` dari metadata chapter ffmpeg), dan frame mentah tak dikenal
(demuxer mengeksposnya sebagai `dpcm_raw_<ID>`, muxer menulisnya kembali).

Statistik INFO frame (`dpcm_encoder_tag`, `dpcm_total_output_samples`) diekspos
demuxer sebagai metadata format. Muxer menghitung total frame, total sampel,
rate min/maks/rata-rata, jumlah frame mono/stereo, byte stream audio, dan
CRC32 audio persis seperti encoder JS batch.

## Build

Butuh [MSYS2](https://www.msys2.org) dengan toolchain MinGW64
(`mingw-w64-x86_64-toolchain`), SDL2 (untuk ffplay), NASM, dan library
eksternal yang diinginkan (x264, x265, libvpx, dav1d, aom, rav1e, svt-av1,
opus, lame, vorbis, theora, webp, openjpeg, ass/freetype/fontconfig, srt, ssh,
gnutls, libxml2, zlib, lzma, bzip2, libiconv, openh264, snappy, gsm, bluray).
Paket yang tidak tersedia akan otomatis dilewati/ditolak configure sesuai flag-nya.

Disarankan build di direktori tanpa spasi pada path (makefile FFmpeg sensitif
terhadap spasi). Contoh di Windows memakai junction:

```powershell
# `ffsrc` (junction ke ffmpeg/) dan `ffbuild/` tinggal di dalam repo ini;
# junction C:\ffsrc dan C:\ffbuild di luar repo menunjuk ke keduanya
# sebagai jalan pintas bebas spasi untuk build.
New-Item -ItemType Junction -Path .\ffsrc -Target .\ffmpeg
New-Item -ItemType Junction -Path C:\ffsrc -Target .\ffsrc
mkdir .\ffbuild
New-Item -ItemType Junction -Path C:\ffbuild -Target .\ffbuild
```

Lalu di shell **MINGW64** MSYS2:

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
# salin ffmpeg.exe ffprobe.exe ffplay.exe + semua DLL di C:\msys64\mingw64\bin
# yang terhubung (cek dengan objdump -p) ke dist/
```

`--enable-gpl` diperlukan untuk x264/x265. `--disable-doc` hanya melewati
dokumentasi HTML, tidak memengaruhi binary. Library yang gagal deteksi
(mis. `libplacebo`, `vulkan`, `libvmaf`, `librist`, `libzmq`, `vid.stab`)
dapat dilepas dari daftar `--enable-*`-nya; sisanya tetap ter-build.

Build ulang semuanya (FFmpeg → `dist/`, tool native → `dist/dpcm.exe`,
installer Tauri -> `ui/web-app/installers/` dan `ui/web-app/installer/` (both now point to dist-installers/)
cukup dengan satu skrip, dan sisa build dibersihkan oleh skrip pasangannya:

```bash
python build_all.py                    # semua tahap (--only/--skip-*, --jobs N)
python build_all.py --only native
python clean_build.py                  # hapus sisa build (--dry-run untuk pratinjau)
```

Bila FFmpeg upstream merilis commit baru, pembaruan dilakukan dengan
mengambil basis baru lalu menjalankan `python patch_ffmpeg.py` dan build
ulang — port selalu disimpan sebagai perubahan lokal di repo ini dan
**tidak pernah di-commit/push ke FFmpeg upstream** (detail alur di
[`AGENTS.md`](AGENTS.md)).

## Performa

Benchmark sawtooth sweep 60→120 Hz selama 60 detik (stereo 48 kHz), single
thread, build penuh:

| Format | Encode | Decode |
| --- | --- | --- |
| PCM int16 | 108× realtime | 515× realtime |
| MDCT lossless | 63× realtime | 277× realtime |
| MDCT 128 kbps | 37× realtime | 319× realtime |
| MDCT 64 kbps | 59× realtime | 323× realtime |

Akselerasi AVTX (`-use_avtx 1/2`) hanya mengangkat decode MDCT ~1–8% karena
bottleneck sebenarnya adalah `pow()` saat kuantisasi, range coder, dan masking
psikoakustik — bukan FFT. Ukuran keluaran pada sinyal yang sama: PCM int16
5,67 MB, MDCT lossless 3,02 MB, 128 kbps → 937 KB, 64 kbps → 465 KB.

## Verifikasi

Seluruh suite ada di [`tests/`](tests/) dan dijalankan terhadap binary patched:

```bash
python tests/verify.py          # 62 kasus: decode JS->ffmpeg float-exact,
                                # encode ffmpeg byte-identical (di luar 14 byte tag);
                                # suite ini berjalan dengan -use_avtx 0 (mode bit-exact)
python tests/verify_meta.py     # metadata: encode -metadata & SYLT byte-identical,
                                # stream-copy chapters+cover byte-identical,
                                # encode ke pipe (header LIVE) terdecode JS dengan benar
python native/verify_native.py    # tool native: encode byte-identical & decode exact vs JS
cargo test --manifest-path ui/web-app/src-tauri/Cargo.toml
                                    # aplikasi Tauri: roundtrip encode/decode/inspect/patch
                                    # metadata (termasuk byte-compare vs native CLI), MDCT, cancel
```

Referensi dibuat oleh `tests/gen_ref.js` / `tests/gen_meta_ref.js` dari
`javascript/dpcm.js` dan disimpan di `tests/ref/` (sinyal uji 48 kHz stereo,
44.1 kHz, mono 22.05 kHz, dan hires 96 kHz).

## Catatan & batasan

- `DPCMPlayer`, `DPCMInspector`, dan `DPCMLrcHelper` adalah UI/player khusus
  browser pada implementasi JS dan tidak diport ke C/FFmpeg; padanannya di
  ffmpeg adalah `ffplay` (pemutaran), `ffprobe` (inspeksi + metadata), dan
  pemetaan `synced_lyrics` di atas. Di aplikasi desktop Tauri
  ([`ui/web-app/`](ui/web-app/)), kelas JS aslinya dipakai langsung oleh tab
  Player (AudioWorklet), dengan report deep-inspect dari `DPCMPlayer`
  sendiri.
- Perpindahan format di tengah stream saat runtime (`setFormat` JS) tidak
  terekspos lewat AVCodec API; format dipilih statis per encode lewat
  `-sample_format` (mode MDCT maupun PCM/ADPCM penuh tetap byte-compatible).
- Seeking mengikuti semantik packet FFmpeg (frame-boundary); hasil decode
  dari titik seek untuk PCM mendapatkan kembali sampel yang sama dengan
  decode penuh JS pada irisan tersebut.
- Tag encoder sengaja berbeda: ffmpeg menulis `DPCM v1.1`, JS menulis
  `DPCM-JS v1.1` — dapat diubah dengan `-encoder_tag`.
- Batasan `playbackRate` negatif: player native memutar mundur hanya di
  dalam jendela ring buffer yang tertahan (hingga 2^18 sampel di belakang
  posisi saat ini; di luar itu output diam sampai rate positif lagi),
  decoder FFmpeg mem-buffer seluruh stream sebelum memancarkannya
  terbalik saat EOF, dan mode stream JS memutar mundur hanya di dalam
  riwayat yang ter-buffer (mode file JS seek kembali sehingga reverse
  satu file penuh bekerja).

## Implementasi native standalone

Di [`native/`](native/) ada porting mandiri yang sama dalam C biasa
(tanpa dependensi FFmpeg): library + tool CLI `dpcm` (`enc`/`dec`/`play`/`info`),
build dengan `make` saja, dan terverifikasi byte-identical terhadap
referensi JS (jalur scalar selalu bit-exact; tidak ada AVTX di versi native).
Tag encoder default native sama seperti port FFmpeg: `DPCM v1.1`.

Pemutar `play` mendukung `--volume` (gain linear 0..tak terbatas, `0` =
mute) dan `--playback-rate` (varispeed float bertanda [-16,16], negatif =
reverse) yang diterapkan di jalur konsumen ring buffer, serta kontrol
keyboard lengkap saat bermain (thread khusus): Space/K/P pause, Q/Esc
quit, ↑/↓ atau +/− volume, ←/→ seek ±10 dtk, PgUp/PgDn ±60 dtk, `[`/`]`
rate, R rate=1, 0 volume=1, M mute, L loop, H/? bantuan — tabel lengkapnya
di [`native/README.md`](native/README.md).

```bash
make -C native                 # menghasilkan native/dpcm(.exe)
python native/build_native.py  # alternatif: Windows/Linux/Android (butuh NDK untuk Android)
python native/verify_native.py # 14 encode byte-identical + 6 decode exact
```

Lihat [`native/README.md`](native/README.md) untuk detailnya.

## Aplikasi desktop (Tauri)

Di [`ui/web-app/`](ui/web-app/) ada aplikasi desktop **DPCM Studio**
(Tauri v2 + TypeScript; backend Rust me-link langsung core C dari `native/`
via FFI sehingga hasilnya byte-compatible, tanpa binary sidecar):

| Tab | Padanan JS |
| --- | --- |
| **Encode** | `DPCMEncoder` — semua opsi (8 mode, bitrate, frame mode/ukuran, overlap, CRC16, stereo, psikoakustik MDCT, tag encoder) + preset dan form metadata |
| **Decode** | `DPCMDecoder` — WAV PCM16/float32, suppress-noise, seek sample-accurate |
| **Player** | `DPCMPlayer` asli (AudioWorklet): transport + playlist (add/clear/shuffle/repeat, next/prev, drop banyak file, tersimpan di localStorage), volume 0..tak terbatas & playback rate bertanda [-16,16] (negatif = reverse) langsung di `process()`, shortcut keyboard, kontrol media langsung dari OS (menu tray sistem, sesi media SMTC Windows dengan judul/tag & timeline, media keys hardware), telemetri live, tags/chapters/lirik tersinkron, cover art — dan report deep-inspect `DPCMInspector` yang dihitung player saat load |
| **Inspector** | `DPCMInspector` (scan dangkal/dalam, distribusi rate/bit-depth/channel, ringkasan `formatSummary()`) |
| **Metadata** | `DPCMMetadata` read/write/update/remove (patch in-place tanpa re-encode) + impor/ekspor LRC (`DPCMLrcHelper`) |

Installer mendaftarkan asosiasi file `.dpcm`: klik dua kali file `.dpcm` di
explorer membuka DPCM Studio dengan dialog pilihan **Decode | Play Audio
(langsung memutar) | Inspect | Edit Metadata** — termasuk saat aplikasi
sudah berjalan (single-instance forwarding).

```bash
cd ui/web-app
npm install
npm run tauri dev     # pengembangan
npm run tauri build   # installer OS ini

# Build multi-arch + installer (Windows x64/x86/ARM64, Linux x64/ARM64,
# macOS x64/ARM64/universal), hasil terkumpul di dist-installers/<os>-<arch>/:
python build_web_app.py --targets all
python build_web_app.py --list-targets   # lihat rencana tanpa build
```

Installer hanya bisa dibundel di OS-nya sendiri; arsitektur lain dalam satu
OS bisa di-cross-build bila linker-nya tersedia (detail dan batasan di
[`ui/web-app/README.md`](ui/web-app/README.md), termasuk catatan bahwa
**build awal meng-compile seluruh dependency tree Tauri (±300 crate) —
beberapa menit pada CPU 100% dengan RAM beberapa GB, terutama saat link LTO
terakhir**; build berikutnya inkremental dan cepat).

## Lisensi

FFmpeg dilisensikan di bawah LGPLv2.1+ (build ini GPLv2+ karena x264/x265).
Lihat `ffmpeg/COPYING.*` untuk teks lengkap.
