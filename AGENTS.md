# AGENTS.md — Panduan agen untuk repo DPCM

## Gambaran proyek

Porting codec **Dynamic PCM (.dpcm)** dari `javascript/dpcm.js` (9.642 baris:
encoder, decoder, MDCT + psikoakustik, range coder, metadata) ke **FFmpeg**
sebagai codec/format native, di dalam checkout FFmpeg master pada `ffmpeg/`,
ditambah porting C mandiri (tanpa FFmpeg) di `native/`.

Tujuan utamanya **byte-compatibility** dengan implementasi JS: file `.dpcm`
dari JS dapat diputar ffmpeg dan sebaliknya; encode ffmpeg identik
byte-per-byte dengan encoder JS (satu pengecualian disengaja: tag encoder,
lihat di bawah). Source of truth untuk format selalu `javascript/dpcm.js` —
baca bagian JS yang bersangkutan sebelum mengubah padanannya di C.

Ruang kerja adalah `D:\Project Coding\DPCM` (bukan repo git). `ffmpeg/` adalah
checkout git FFmpeg (shallow master) dengan perubahan port yang **belum
di-commit** — dan memang harus tetap begitu: repo DPCM inilah rumah permanen
port ini, bukan upstream FFmpeg (lihat "Pembaruan FFmpeg upstream").

## Tata letak

| Lokasi | Isi |
| --- | --- |
| `javascript/dpcm.js` | Implementasi asli (referensi kebenaran format) |
| `ffmpeg/libavcodec/dynpcm*.{c,h}` | Codec: `dynpcmenc.c` (encoder), `dynpcmdec.c` (decoder), `dynpcm_mdct.c` (PureMDCTCore + FastDCT4 + range coder), `dynpcm_common.c` (CRC, ADPCM, tabel sinc, validasi frame) |
| `ffmpeg/libavformat/dynpcm*.{c,h}` | Format: `dynpcmdec.c` demuxer, `dynpcmenc.c` muxer, `dynpcmmeta.c` codec payload META |
| `ffmpeg/libavcodec/codec_id.h`, `codec_desc.c`, `allcodecs.c`; `libavformat/allformats.c`; `configure`; `Makefile` ×2 | Registrasi codec/format |
| `dist/` | `ffmpeg.exe`/`ffprobe.exe`/`ffplay.exe`/`dpcm.exe` (native) + seluruh DLL runtime (66 file) |
| `native/` | Porting C standalone: `dpcm_enc.c`, `dpcm_dec.c`, `dpcm_file.c`, `dpcm_meta.c`, `wav.c`, `main.c` (CLI), `dynpcm_mdct.c`, `dynpcm_common.c`, `dpcm.h`, `Makefile`, `verify_native.py`, `build_native.py`, `README.md` |
| `tests/` | Harness verifikasi + vektor referensi (`ref/`, hasil generate — jangan edit manual, regenerate dari JS) |

Nama file sengaja `dynpcm*` karena `libavcodec/dpcm.c` sudah dipakai codec
game DPCM lain. Nama codec/format yang diekspos tetap `dpcm`
(simbol C harus `ff_dpcm_encoder`/`ff_dpcm_decoder`/`ff_dpcm_muxer`/
`ff_dpcm_demuxer` agar cocok dengan `CONFIG_DPCM_*` yang digenerate configure).

Pemetaan kelas JS → C: `DPCMEncoder`→`dynpcmenc.c`,
`DPCMDecoder`→`dynpcmdec.c`, `PureMDCTCore`/`FastDCT4`/`DPCMRangeCoder`→
`dynpcm_mdct.c`, `DPCMMetadata`→`dynpcmmeta.c`, helper global→`dynpcm_common.c`.
Di `native/` padanannya bernama `dpcm_enc.c`, `dpcm_dec.c`, `dpcm_meta.c`
(+ `dpcm_file.c` untuk container, `wav.c` untuk WAV IO, `main.c` untuk CLI);
inti DSP (`dynpcm_mdct.c`, `dynpcm_common.c`) disalin dari port FFmpeg dengan
dependensi `libavutil` diganti shim di `dpcm.h`.
`DPCMPlayer`, `DPCMInspector`, `DPCMLrcHelper` **tidak** diport (UI browser;
padanannya ffplay/ffprobe dan pemetaan metadata).

## Build

Toolchain: MSYS2 MinGW64 (`C:\msys64`). Path proyek mengandung spasi
(`Project Coding`) yang merusak makefile FFmpeg, jadi build dilakukan lewat
junction bebas spasi:

```
C:\ffsrc   -> D:\Project Coding\DPCM\ffmpeg   (junction)
C:\ffbuild -> direktori build (out-of-tree)
```

Configure penuh (autodetect + GPL untuk x264/x265 + ffplay/SDL2 + semua
`--enable-lib*` yang terinstal) — script persisnya ada di
`C:\ffbuild\configure_full.sh`; ringkasannya:

```bash
# shell MINGW64, di C:\ffbuild, setelah make distclean bila perlu
/c/ffsrc/configure --prefix=/c/ffbuild/install --disable-doc \
  --enable-gpl --enable-ffplay --enable-sdl2 \
  --enable-libx264 --enable-libx265 --enable-libvpx --enable-libdav1d \
  --enable-libaom --enable-librav1e --enable-libsvtav1 --enable-libopus \
  --enable-libmp3lame --enable-libvorbis --enable-libtheora --enable-libwebp \
  --enable-libopenjpeg --enable-libass --enable-libfreetype \
  --enable-libfontconfig --enable-libfribidi --enable-libsrt --enable-libssh \
  --enable-libbluray --enable-gnutls --enable-libxml2 --enable-zlib \
  --enable-lzma --enable-bzlib --enable-iconv --enable-libopenh264 \
  --enable-libgsm --enable-libsnappy
make -j16
```

`--enable-libplacebo` dan `--enable-vulkan` sengaja **tidak** dipakai
(gagal deteksi di lingkungan ini; bukan codec). Library yang tidak ada di
repo MSYS2 (`libvmaf`, `librist`, `libzmq`, `vid.stab`) dilewati.

Binary build membutuhkan DLL MinGW di PATH (`C:\msys64\mingw64\bin`) kecuali
saat dijalankan dari `dist/` yang sudah berisi semua DLL. Untuk menyalin
dependensi baru ke `dist/`: ambil daftar `DLL Name` dari
`objdump -p <exe>` secara transitif dari `C:\msys64\mingw64\bin`
(script bantuannya ada di `C:\ffbuild\copy_deps.py`).

Build native (mandiri, tanpa FFmpeg): cukup `make` di `native/` (gcc/cc +
libm; di Windows perlu `-municode` yang sudah ada di Makefile agar `wmain`
ter-link benar), atau `python native/build_native.py` untuk Windows/Linux/
Android (NDK clang untuk Android; output ke `native/build/<target>/`).
Tidak ada jalur AVTX di native — selalu scalar bit-exact —
dan tag encoder default-nya `DPCM v1.1` sama seperti port FFmpeg.

## Pembaruan FFmpeg upstream

**Jangan pernah commit atau push ke remote FFmpeg upstream** (`origin` =
github.com/FFmpeg/FFmpeg hanya untuk fetch). Port selalu hidup sebagai
perubahan uncommitted di working tree `ffmpeg/` repo DPCM ini; verifikasi
dengan `git rev-list --count origin/master..HEAD` harus tetap 0.

Alur memperbarui basis FFmpeg:

1. `git -C ffmpeg fetch origin`
2. Pindahkan basis ke upstream terbaru — cara aman: buat worktree bersih
   dari `origin/master`, terapkan patch di sana, build + tes; bila hijau,
   pindahkan basis tree utama (stash perubahan registrasi → checkout
   -B master → pop stash). File `dynpcm*` untracked tidak ikut terpengaruh.
3. `python patch_ffmpeg.py [--ffmpeg-dir <tree>]` — menyalin file port dan
   menerapkan edit registrasi secara idempotent. Bila anchor berubah di
   upstream, script berhenti sebelum menulis apa pun: perbaiki anchor di
   script (bukan edit manual diam-diam), lalu ulangi.
4. Rebuild penuh (`C:\ffbuild\configure_full.sh`) dan jalankan semua suite.
5. Salin binary + DLL dependensi ke `dist/` (`C:\ffbuild\copy_deps.py`).

Tidak ada langkah commit/push ke upstream dalam alur ini, kapan pun.

## Tes (selalu jalankan setelah perubahan codec)

```bash
python tests/verify.py            # 62 kasus interop vs referensi JS
python tests/verify_meta.py       # metadata, stream-copy, pipe
python tests/test_full_codecs.py  # smoke test codec eksternal build penuh
python native/verify_native.py    # tool native: 14 encode byte-identical (termasuk tag) + 6 decode exact + metadata
node tests/gen_ref.js             # regenerate referensi di tests/ref/ (hanya jika JS berubah)
node tests/gen_meta_ref.js        # regenerate referensi metadata
```

`verify.py` meneruskan **`-use_avtx 0`** agar jalur scalar bit-exact yang
diverifikasi (`verify_meta.py` kebanyakan PCM/stream-copy sehingga tidak
terpengaruh AVTX); perbandingan encode menormalisasi **hanya**
14 byte tag encoder di INFO (`DPCM v1.1` vs `DPCM-JS v1.1`). Jangan longgarkan
toleransi ini diam-diam — perubahan apa pun di jalur exact harus tetap lulus
byte-compare/float-exact.

## Invariant kritis (jangan dilanggar tanpa sadar)

Semantik JS yang wajib direplikasi persis di C:

1. **Aritmetika**: buffer `Float32Array` = `float` C, tetapi semua komputasi
   skalar memakai `double` (angka JS) dengan cast ke `float` hanya saat
   *store*. Khususnya `_writeSample`, penjumlahan joint-MS (mid±side), dan
   filter Butterworth DF2T beroperasi pada double.
2. **`Math.round` JS** = `floor(x+0.5)` (setengah ke +∞), **bukan** `round()`
   C. Pakai `ff_dpcm_js_round()`.
3. **Tabel sinc**: simpan dulu sebagai `float`, baru kalikan `invSum`
   (double rounding seperti JS), dan hitung `sin(π·tapDist)` dengan
   `dynpcm_sin_pi_arg()` (Cody-Waite long double, split π/2 eksak) — `sin()`
   libm platform berbeda pada tap nyaris-nol dan itu mengubah output decode
   di level 1e-19. Tabel C dan JS harus tetap identik (0 diff).
4. **`glideLen`**: jalur PCM memakai `actualOverlap`, jalur filter MDCT
   memakai `min(64, baseFrameLen)` — asimetri yang disengaja dari JS.
5. **Encoder tag**: default ffmpeg = `DPCM v1.1` (opsi `-encoder_tag`).
   Stream-copy mempertahankan tag file sumber (travel via extradata:
   `[flags][tag 14][totalOutput u32]` setelah global header).
6. **`max_bitrate`**: hanya dari opsi privat codec. **Jangan** fallback ke
   `avctx->bit_rate` — fftools mengisinya 128000 secara default dan itu
   akan membatasi encode yang seharusnya unlimited. Konsekuensinya `-b:a`
   diabaikan codec ini (dokumentasikan bila menyentuh area ini).
7. **Global header totalFrames** (JS) = `1(INFO) + (META?1:0) + audioFrames`
   untuk output seekable; muxer menambalnya di trailer. INFO `audioFrames`
   hanya menghitung frame audio.
8. **Statistik MDCT di muxer**: `decOut` = availableBaseLen. Untuk paket
   hasil encode, nilainya ada di `pkt->duration`; untuk stream-copy
   (duration = decoder-net) muxer menghitung ulang dari header memakai
   exact-cursor dan total dari extradata (frame terakhir = flush = 0,
   frame data terakhir = sisa terhadap total INFO sumber).
9. **Demuxer**: setiap paket audio wajib `AV_PKT_FLAG_KEY` dan
   `attached_pic` wajib `AV_PKT_FLAG_KEY` — tanpa itu fftools membuang
   semua paket saat stream-copy (`of_streamcopy` menunggu keyframe pertama).
10. **Muxer menulis META secara lazy** pada paket pertama, dengan paket
    audio awal ditahan (maks 64) bila ada stream pic yang belum tiba —
    paket pic dari CLI bisa datang *setelah* paket audio pertama.
11. **AVTX** (`-use_avtx`): `1`=float FFT (default), `2`=double FFT,
    `0`=scalar bit-exact. Packing ke AVTX harus **urutan alami**
    (AVTX bit-reverses internal; jangan beri input bit-reversed), forward
    (`inv=0`). AVTX mengubah hasil decode ±2e-07 dan kadang beberapa byte
    encode MDCT (lossless/128k) — itu perilaku yang diterima untuk mode
    cepat; mode `0` adalah jalur yang menjaga kompatibilitas byte.
    Di luar FastDCT4, AVTX sengaja tidak dipakai (FFT analisis encoder PCM
    tetap scalar agar keputusan rate tidak berubah).
12. **Descriptor codec** di `codec_desc.c` terurut menaik menurut
    `codec_id` (binary search) — entri `AV_CODEC_ID_DPCM` harus berada di
    blok DPCM (setelah `AV_CODEC_ID_CBD2_DPCM`); posisi salah menyebabkan
    `codec_descriptor == NULL` dan crash.
13. **Native (`native/`)**: inti DSP harus tetap identik dengan port FFmpeg
    (perubahan algoritma dilakukan di kedua tempat, lalu kedua suite tes
    dijalankan). Hal khusus native: deteksi seekable memakai `fstat`
    (S_IFREG) — `fseek`/`_lseek` CRT MinGW/MSVCRT *berbohong* pada pipe;
    argumen CLI Windows masuk lewat `wmain` + konversi eksplisit ke UTF-8
    (argv ANSI memotong non-ASCII); seek pembaca akurat-sampel lewat
    pending-tail frame batas. Bug yang pernah diperbaiki di kedua tree:
    buffer teks SYLT wajib diinisialisasi `'\0'` sebelum `av_strlcat`
    pertama (heap reuse bisa berisi sampah).

## Konvensi kode

- Ikuti gaya FFmpeg di sekitarnya (indentasi 4, `av_malloc_array` +
  `ff_dpcm_mallocz_array` untuk versi zero-init — *nama* `av_mallocz_array`
  tidak ada di versi ini, begitu pula `av_reallocarray` → `av_realloc_array`,
  `av_once` → `ff_thread_once`, `avio_write` void (cek `s->pb->error`),
  `avio_seekable` tidak ada (pakai field `s->pb->seekable`),
  `close` codec bertipe `int`, `AVChapter` memakai `avpriv_new_chapter`
  dengan kali `time_base` sendiri (ms di demuxer kita), entri
  `AVDictionary` bersifat `const`).
- Nama/simbol publik kodek diawali `ff_dpcm_` / `ff_dynpcm_` untuk internal
  format; jangan tabrakan dengan codec DPCM game yang sudah ada.
- Komentar secukupnya, utamakan menjelaskan *mengapa* (terutama di tempat
  yang mereplikasi keanehan JS: quirk hitung frame, double rounding, dsb.).

## Batasan yang diketahui

- Perpindahan format runtime ala JS (`setFormat`) tidak terekspos lewat
  AVCodec API — format dipilih statis per encode.
- Build penuh saat ini melewatkan `libvmaf`, `librist`, `libzmq`,
  `vid.stab`, `libplacebo`, `vulkan`, FDK-AAC (nonfree/tidak tersedia di
  MSYS2) — hanya memengaruhi filter/protocol/hwa terkait, bukan codec inti.
- Kecepatan: codec sudah 37–519× realtime (tergantung mode); AVTX hanya
  mengangkat decode MDCT ~6–8% karena `pow()` kuantisasi dan range coder
  adalah bottleneck sebenarnya, bukan FFT.
