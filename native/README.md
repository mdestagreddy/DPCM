# dpcm — implementasi native standalone codec Dynamic PCM

Porting mandiri (tanpa dependensi FFmpeg) dari `../javascript/dpcm.js` ke C90/C11
biasa: encoder, decoder, MDCT + psikoakustik, range coder, dan container
`.dpcm` (global header, INFO, META) yang **byte-compatible** dengan implementasi
JS maupun port FFmpeg di `../ffmpeg/`. Jalur scalar di sini selalu bit-exact
terhadap JS (tidak ada jalur AVTX seperti di port FFmpeg).

## Build

```bash
make            # menghasilkan ./dpcm (gcc/cc + libm saja)
make clean
```

Di Windows uji build memakai MSYS2 MinGW64 (`gcc -std=gnu11`); di Linux/macOS
`make` biasa juga bekerja.

Alternatifnya, script Python `build_native.py` (hanya butuh Python 3 stdlib)
mendeteksi OS host dan compiler lalu membangun ke `build/<target>/`:

```bash
python build_native.py                            # Windows (MinGW gcc atau MSVC via vcvars) / Linux
python build_native.py --build-type Debug
python build_native.py --target android           # cross-compile via NDK (arm64-v8a, API 26)
python build_native.py --target android --arch armeabi-v7a --api 24
python build_native.py --dry-run                  # tampilkan perintahnya saja
```

Android membutuhkan NDK (install via SDK Manager, mis.
`sdkmanager "ndk;27.0.12077973"`, atau set `ANDROID_NDK_HOME`/`ANDROID_HOME`);
tanpanya script berhenti dengan pesan yang jelas. Binary Android tidak
dijalankan saat build (hanya build host yang di-smoke-test).

## Pakai

```bash
./dpcm enc [options] input.wav output.dpcm
./dpcm dec [options] input.dpcm output.wav
./dpcm play [options] input.dpcm
./dpcm info input.dpcm
```

Pemutar (`play`) memakai backend audio platform: WinMM di Windows, ALSA
(dimuat via `dlopen`, hanya perlu runtime `libasound2` di Linux), dan
CoreAudio di macOS. Opsi: `--start SECONDS`, `--loop`,
`--volume X` (gain linear 0..tak terbatas, tanpa plafon),
`--playback-rate X` (varispeed float bertanda [-16,16]; negatif =
putar mundur), `--no-suppress-noise`. Volume & rate diterapkan langsung
di jalur konsumen ring buffer (interpolasi linear antar sampel).

Kontrol keyboard saat bermain (thread keyboard khusus, bila stdin
terminal — tetap responsif saat ring penuh/paused):

| Tombol | Fungsi |
| --- | --- |
| Space / K / P | jeda/lanjut |
| Q / Esc | berhenti |
| ↑ / ↓, `+`/`-` | volume ±0,10 (0..tak terbatas) |
| → / ← | seek +10 dtk / −10 dtk |
| PgDn / PgUp | seek +60 dtk / −60 dtk |
| `]` / `.`, `[` / `,` | playback rate naik/turun (signed −16..16) |
| R | rate = 1 |
| 0 | volume = 1 |
| M | mute toggle |
| L | loop toggle |
| H / ? | tampilkan bantuan ini |

Rate negatif memutar mundur di dalam jendela sampel ring yang tertahan
(hingga 2^18 sampel di belakang posisi saat ini); di luar jendela itu
output diam sampai rate kembali positif.

Input/output `-` berarti stdin/stdout biner (encode ke pipe menghasilkan
header LIVE_STREAM tanpa INFO, sama seperti mode streaming JS).

Opsi encode (`--sample-format`, `--max-bitrate`, `--frame-mode`,
`--overlap`, `--no-crc16`, `--stereo-mode`, `--no-psychoacoustic`,
`--mdct-block-size`, `--encoder-tag`, dst.) dan opsi metadata
(`--title`, `--artist`, `--track`, `--custom K=V`, `--cover FILE`,
`--synced-lyrics FILE.lrc`, `--chapter START,END,TITLE`, replaygain, rating)
mengikuti nama dan semantik port FFmpeg — jalankan `./dpcm enc --help`
untuk daftar lengkap. Default tag encoder adalah `DPCM v1.1`
(sama seperti port FFmpeg; file JS memakai `DPCM-JS v1.1`).

Decode mendukung `--wav-format pcm16|float32` (default `pcm16`),
`--no-suppress-noise`, dan `--start SECONDS` (seek akurat per sampel).

## Struktur

| File | Isi |
| --- | --- |
| `dpcm_enc.{c,h}` | Encoder: config, antrian sampel, driver frame PCM/MDCT, FIFO frame keluar |
| `dpcm_dec.{c,h}` | Decoder: state lengkap, rekonstruksi MDCT, supresi noise, bridge PCM↔MDCT |
| `dynpcm_mdct.{c,h}` | PureMDCTCore, FastDCT4, range coder, masking psikoakustik |
| `dynpcm_common.c`, `dpcm.h` | CRC16/32, ADPCM, tabel sinc, validasi frame, shim alokasi mini |
| `dpcm_file.{c,h}` | Container `.dpcm`: writer (global/INFO/META + statistik + patch) dan reader (scan, resync, seek) |
| `dpcm_meta.{c,h}` | Codec payload META schema v1 (teks, COMM/USLT/SYLT, TXXX, RVA2, POPM, APIC, CHAP, PRIV) |
| `wav.{c,h}` | WAV reader (PCM 8/16/24/32 + float) dan writer (PCM16/float32) |
| `main.c` | CLI `enc`/`dec`/`play`/`info` |
| `player.c` | Pemutar audio: ring buffer decode→device (WinMM/ALSA/CoreAudio) |
| `verify_native.py` | Verifikasi vs referensi JS di `../tests/ref/` |

## Verifikasi

```bash
python verify_native.py
```

Menguji: encode 14 mode byte-identical dengan referensi JS, decode 6 file
float-exact, metadata (teks + synced lyrics) byte-identical, dan perintah `info`.
