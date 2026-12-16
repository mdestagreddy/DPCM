/*
 * dpcm -- standalone Dynamic PCM (.dpcm) encoder/decoder tool.
 *
 * Usage:
 *   dpcm enc [options] input.wav output.dpcm
 *   dpcm dec [options] input.dpcm output.wav
 *   dpcm info input.dpcm
 *
 * Input/output "-" means stdin/stdout (binary).
 */

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

#include "dpcm.h"
#include "dpcm_dec.h"
#include "dpcm_enc.h"
#include "dpcm_file.h"
#include "dpcm_meta.h"
#include "player.h"
#include "wav.h"

static void usage(FILE *f)
{
    fprintf(f,
        "Usage:\n"
        "  dpcm enc [options] input.wav output.dpcm\n"
        "  dpcm dec [options] input.dpcm output.wav\n"
        "  dpcm play [options] input.dpcm\n"
        "  dpcm info input.dpcm\n"
        "\n"
        "Encode options:\n"
        "  --sample-format FMT   auto|uint8|int16|int24|int32|float32|adpcm3|adpcm4|adpcm|mdct (default int16)\n"
        "  --max-bitrate KBPS    max bitrate in kbit/s, 0=unlimited (default 0)\n"
        "  --frame-mode auto|fixed, --fixed-frame-size N, --min-frame-size N, --max-frame-size N\n"
        "  --overlap N           overlap samples (default 64)\n"
        "  --no-crc16            disable per-frame CRC16\n"
        "  --min-sample-rate N, --nyquist-headroom X, --release-time-ms N\n"
        "  --stereo-mode auto|joint|lr, --stereo-threshold X\n"
        "  --no-psychoacoustic, --no-intensity-stereo, --no-bit-reservoir\n"
        "  --allow-format-switch\n"
        "  --mdct-block-size N   (0=auto)\n"
        "  --min-bit-depth N, --max-bit-depth N, --no-float32\n"
        "  --encoder-tag STR     INFO encoder tag (default \"DPCM v1.1\")\n"
        "Metadata:\n"
        "  --title --subtitle --grouping --artist --album --album-artist --composer\n"
        "  --lyricist --conductor --remixer --genre --date --year --release-date\n"
        "  --original-year --bpm --initial-key --isrc --copyright --publisher\n"
        "  --encoded-by --language --mood --media-type --compilation\n"
        "  --comment STR, --lyrics STR, --url STR\n"
        "  --track N[/M], --track-total N, --disc N[/M], --disc-total N\n"
        "  --replaygain-track-gain X, --replaygain-track-peak X\n"
        "  --replaygain-album-gain X, --replaygain-album-peak X\n"
        "  --rating N, --play-count N, --popm-email STR\n"
        "  --custom KEY=VALUE  (repeatable, TXXX)\n"
        "  --synced-lyrics FILE  (LRC text file -> SYLT)\n"
        "  --cover FILE [--cover-type N] [--cover-desc STR] [--cover-mime STR]\n"
        "  --chapter START_MS,END_MS,TITLE[,SUBTITLE[,URL]]  (repeatable)\n"
        "Decode options:\n"
        "  --no-suppress-noise\n"
        "  --wav-format pcm16|float32 (default pcm16)\n"
        "  --start SECONDS       start decoding at position (seconds)\n"
        "Play options:\n"
        "  --start SECONDS, --loop, --no-suppress-noise\n"
        "  --volume X          linear gain, 0..unlimited (0=mute, 1=unity, 2.5=+8dB)\n"
        "  --playback-rate X   signed varispeed float in [-16,16] (negative=reverse,\n"
        "                      0.5=half, 2=double; out-of-range values are clamped)\n"
        "  Controls (keyboard thread, stdin terminal):\n"
        "    Space/K/P pause, Q/Esc quit, Up/Down or +/- volume (unlimited),\n"
        "    Right/Left seek +/-10s, PgDn/PgUp seek +/-60s,\n"
        "    ]/. rate up, [/ , rate down (signed -16..16), R rate=1, 0 volume=1,\n"
        "    M mute, L loop toggle, H/? help\n");
}

static FILE *xopen(const char *path, const char *mode)
{
    if (!strcmp(path, "-"))
        return !strcmp(mode, "rb") ? stdin : stdout;
    return fopen(path, mode);
}

static int xclose(FILE *f, const char *path)
{
    if (f != stdin && f != stdout)
        return fclose(f);
    (void)path;
    return 0;
}

static char *read_entire_file(const char *path_suffix, const char *path, size_t *out_len)
{
    FILE *f = fopen(path, "rb");
    char *buf;
    long size;
    if (!f) return NULL;
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
    size = ftell(f);
    if (size < 0) { fclose(f); return NULL; }
    if (fseek(f, 0, SEEK_SET) != 0) { fclose(f); return NULL; }
    buf = malloc((size_t)size + 1);
    if (!buf) { fclose(f); return NULL; }
    if (size > 0 && fread(buf, 1, (size_t)size, f) != (size_t)size) {
        free(buf);
        fclose(f);
        return NULL;
    }
    fclose(f);
    buf[size] = '\0';
    if (out_len) *out_len = (size_t)size;
    (void)path_suffix;
    return buf;
}

/* ---------------- encode ---------------- */

static int cmd_enc(int argc, char **argv)
{
    DPCMEncConfig cfg;
    DPCMMetadata meta;
    const char *in_path = NULL, *out_path = NULL;
    FILE *fin = NULL, *fout = NULL;
    WAVReader *wr = NULL;
    DPCMEncoder *enc = NULL;
    DPCMFileWriter *fw = NULL;
    float *lbuf = NULL, *rbuf = NULL;
    int cover_type = 3;
    const char *cover_desc = "", *cover_mime = NULL;
    char *cover_path = NULL, *synced_path = NULL;
    int i, ret = 1;

    dpcm_enc_config_defaults(&cfg);
    dpcm_meta_init(&meta);

    for (i = 0; i < argc; i++) {
        const char *a = argv[i];
        const char *v = (i + 1 < argc) ? argv[i + 1] : NULL;
#define NEEDVAL() do { if (!v) { fprintf(stderr, "option %s needs a value\n", a); return 1; } } while (0)
#define KV(keyname) do { NEEDVAL(); dpcm_meta_set(&meta, keyname, v); i++; } while (0)
        if (!strcmp(a, "--sample-format")) { NEEDVAL(); cfg.sample_format = v; i++; }
        else if (!strcmp(a, "--max-bitrate")) { NEEDVAL(); cfg.max_bitrate_kbps = atof(v); i++; }
        else if (!strcmp(a, "--frame-mode")) {
            NEEDVAL();
            if (!strcmp(v, "fixed")) cfg.frame_mode_fixed = 1;
            else if (!strcmp(v, "auto")) cfg.frame_mode_fixed = 0;
            else { fprintf(stderr, "bad --frame-mode %s\n", v); return 1; }
            i++;
        }
        else if (!strcmp(a, "--fixed-frame-size")) { NEEDVAL(); cfg.fixed_frame_size = atoi(v); i++; }
        else if (!strcmp(a, "--min-frame-size")) { NEEDVAL(); cfg.min_frame_size = atoi(v); i++; }
        else if (!strcmp(a, "--max-frame-size")) { NEEDVAL(); cfg.max_frame_size = atoi(v); i++; }
        else if (!strcmp(a, "--overlap")) { NEEDVAL(); cfg.overlap_samples = atoi(v); i++; }
        else if (!strcmp(a, "--no-crc16")) cfg.enable_crc16 = 0;
        else if (!strcmp(a, "--min-sample-rate")) { NEEDVAL(); cfg.min_sample_rate = atoi(v); i++; }
        else if (!strcmp(a, "--nyquist-headroom")) { NEEDVAL(); cfg.nyquist_headroom = atof(v); i++; }
        else if (!strcmp(a, "--release-time-ms")) { NEEDVAL(); cfg.release_time_ms = atoi(v); i++; }
        else if (!strcmp(a, "--stereo-mode")) {
            NEEDVAL();
            if (!strcmp(v, "joint")) cfg.stereo_mode = 1;
            else if (!strcmp(v, "lr")) cfg.stereo_mode = 2;
            else if (!strcmp(v, "auto")) cfg.stereo_mode = 0;
            else { fprintf(stderr, "bad --stereo-mode %s\n", v); return 1; }
            i++;
        }
        else if (!strcmp(a, "--stereo-threshold")) { NEEDVAL(); cfg.stereo_threshold = atof(v); i++; }
        else if (!strcmp(a, "--no-psychoacoustic")) cfg.psychoacoustic = 0;
        else if (!strcmp(a, "--no-intensity-stereo")) cfg.intensity_stereo = 0;
        else if (!strcmp(a, "--no-bit-reservoir")) cfg.bit_reservoir = 0;
        else if (!strcmp(a, "--allow-format-switch")) cfg.allow_format_switch = 1;
        else if (!strcmp(a, "--mdct-block-size")) { NEEDVAL(); cfg.mdct_block_size = atoi(v); i++; }
        else if (!strcmp(a, "--min-bit-depth")) { NEEDVAL(); cfg.min_bit_depth = atoi(v); i++; }
        else if (!strcmp(a, "--max-bit-depth")) { NEEDVAL(); cfg.max_bit_depth = atoi(v); i++; }
        else if (!strcmp(a, "--no-float32")) cfg.allow_float32 = 0;
        else if (!strcmp(a, "--encoder-tag")) { NEEDVAL(); cfg.encoder_tag = v; i++; }
        else if (!strcmp(a, "--title")) KV("title");
        else if (!strcmp(a, "--subtitle")) KV("subtitle");
        else if (!strcmp(a, "--grouping")) KV("grouping");
        else if (!strcmp(a, "--artist")) KV("artist");
        else if (!strcmp(a, "--album")) KV("album");
        else if (!strcmp(a, "--album-artist")) KV("album_artist");
        else if (!strcmp(a, "--composer")) KV("composer");
        else if (!strcmp(a, "--lyricist")) KV("lyricist");
        else if (!strcmp(a, "--conductor")) KV("conductor");
        else if (!strcmp(a, "--remixer")) KV("remixer");
        else if (!strcmp(a, "--genre")) KV("genre");
        else if (!strcmp(a, "--date")) KV("date");
        else if (!strcmp(a, "--year")) KV("year");
        else if (!strcmp(a, "--release-date")) KV("release_date");
        else if (!strcmp(a, "--original-year")) KV("originalyear");
        else if (!strcmp(a, "--bpm")) KV("bpm");
        else if (!strcmp(a, "--initial-key")) KV("initialkey");
        else if (!strcmp(a, "--isrc")) KV("isrc");
        else if (!strcmp(a, "--copyright")) KV("copyright");
        else if (!strcmp(a, "--publisher")) KV("publisher");
        else if (!strcmp(a, "--encoded-by")) KV("encodedby");
        else if (!strcmp(a, "--language")) KV("language");
        else if (!strcmp(a, "--mood")) KV("mood");
        else if (!strcmp(a, "--media-type")) KV("media_type");
        else if (!strcmp(a, "--compilation")) KV("compilation");
        else if (!strcmp(a, "--comment")) KV("comment");
        else if (!strcmp(a, "--lyrics")) KV("lyrics");
        else if (!strcmp(a, "--url")) KV("url");
        else if (!strcmp(a, "--track")) KV("track");
        else if (!strcmp(a, "--track-total")) KV("track_total");
        else if (!strcmp(a, "--disc")) KV("disc");
        else if (!strcmp(a, "--disc-total")) KV("disc_total");
        else if (!strcmp(a, "--replaygain-track-gain")) KV("replaygain_track_gain");
        else if (!strcmp(a, "--replaygain-track-peak")) KV("replaygain_track_peak");
        else if (!strcmp(a, "--replaygain-album-gain")) KV("replaygain_album_gain");
        else if (!strcmp(a, "--replaygain-album-peak")) KV("replaygain_album_peak");
        else if (!strcmp(a, "--rating")) KV("rating");
        else if (!strcmp(a, "--play-count")) KV("play_count");
        else if (!strcmp(a, "--popm-email")) KV("popm_email");
        else if (!strcmp(a, "--custom")) {
            NEEDVAL();
            {
                char *eq = strchr(v, '=');
                if (!eq || eq == v) { fprintf(stderr, "--custom needs KEY=VALUE\n"); return 1; }
                *eq = '\0';
                dpcm_meta_set(&meta, v, eq + 1);
                *eq = '=';
            }
            i++;
        }
        else if (!strcmp(a, "--synced-lyrics")) { NEEDVAL(); synced_path = (char *)v; i++; }
        else if (!strcmp(a, "--cover")) { NEEDVAL(); cover_path = (char *)v; i++; }
        else if (!strcmp(a, "--cover-type")) { NEEDVAL(); cover_type = atoi(v); i++; }
        else if (!strcmp(a, "--cover-desc")) { NEEDVAL(); cover_desc = v; i++; }
        else if (!strcmp(a, "--cover-mime")) { NEEDVAL(); cover_mime = v; i++; }
        else if (!strcmp(a, "--chapter")) {
            NEEDVAL();
            {
                DPCMChapter ch;
                char *p = (char *)v, *c1, *c2;
                memset(&ch, 0, sizeof(ch));
                c1 = strchr(p, ',');
                c2 = c1 ? strchr(c1 + 1, ',') : NULL;
                if (!c1 || !c2) { fprintf(stderr, "--chapter needs START_MS,END_MS,TITLE\n"); return 1; }
                ch.start_ms = (uint32_t)strtoul(p, NULL, 10);
                ch.end_ms = (uint32_t)strtoul(c1 + 1, NULL, 10);
                {
                    char *rest = c2 + 1;
                    char *c3 = strchr(rest, ',');
                    char *c4 = c3 ? strchr(c3 + 1, ',') : NULL;
                    if (c3) *c3 = '\0';
                    ch.title = rest;
                    if (c3 && c4) {
                        *c4 = '\0';
                        ch.subtitle = c3 + 1;
                        ch.url = c4 + 1;
                    } else if (c3) {
                        ch.subtitle = c3 + 1;
                    }
                    {
                        DPCMChapter copy = ch;
                        copy.id = NULL;
                        copy.title = strdup(ch.title);
                        copy.subtitle = ch.subtitle ? strdup(ch.subtitle) : NULL;
                        copy.url = ch.url ? strdup(ch.url) : NULL;
                        dpcm_meta_add_chapter(&meta, &copy);
                    }
                    if (c3) *c3 = ',';
                    if (c4) *c4 = ',';
                }
            }
            i++;
        }
        else if ((a[0] != '-' || !strcmp(a, "-")) && !in_path) in_path = a;
        else if ((a[0] != '-' || !strcmp(a, "-")) && !out_path) out_path = a;
        else { fprintf(stderr, "unknown option: %s\n", a); usage(stderr); return 1; }
    }
#undef NEEDVAL
#undef KV
    if (!in_path || !out_path) { usage(stderr); return 1; }

    if (synced_path) {
        char *txt = read_entire_file(NULL, synced_path, NULL);
        if (!txt) { fprintf(stderr, "cannot read synced lyrics file %s\n", synced_path); goto done; }
        dpcm_meta_set(&meta, "synced_lyrics", txt);
        free(txt);
    }
    if (cover_path) {
        size_t clen = 0;
        uint8_t *cdata = (uint8_t *)read_entire_file(NULL, cover_path, &clen);
        if (!cdata) { fprintf(stderr, "cannot read cover file %s\n", cover_path); goto done; }
        {
            DPCMPic pic;
            memset(&pic, 0, sizeof(pic));
            pic.data = cdata;
            pic.size = (int)clen;
            pic.type = cover_type;
            pic.desc = strdup(cover_desc);
            snprintf(pic.mime, sizeof(pic.mime), "%s",
                     cover_mime ? cover_mime
                                : dpcm_detect_mime(cdata, (int)clen, "image/jpeg"));
            dpcm_meta_add_pic(&meta, &pic);
        }
    }

    fin = xopen(in_path, "rb");
    if (!fin) { fprintf(stderr, "cannot open %s\n", in_path); goto done; }
    wr = wav_reader_open(fin);
    if (!wr) { fprintf(stderr, "cannot parse WAV: %s\n", in_path); goto done; }
    cfg.sample_rate = wav_reader_sample_rate(wr);
    cfg.channels = wav_reader_channels(wr);
    if (cfg.channels < 1 || cfg.channels > 2) {
        fprintf(stderr, "unsupported channel count %d\n", cfg.channels);
        goto done;
    }
    enc = dpcm_encoder_create(&cfg);
    if (!enc) { fprintf(stderr, "encoder init failed (bad config?)\n"); goto done; }
    fout = xopen(out_path, "wb");
    if (!fout) { fprintf(stderr, "cannot create %s\n", out_path); goto done; }
    fw = dpcm_file_writer_create(fout, enc, &meta);
    if (!fw) { fprintf(stderr, "file writer init failed\n"); goto done; }

    lbuf = malloc(8192 * sizeof(float));
    rbuf = malloc(8192 * sizeof(float));
    if (!lbuf || !rbuf) goto done;
    for (;;) {
        int n = wav_reader_read(wr, lbuf, rbuf, 8192);
        DPCMOutFrame *frames = NULL;
        int count = 0;
        if (n < 0) { fprintf(stderr, "wav read error\n"); goto done; }
        if (n == 0) break;
        if (dpcm_encoder_write(enc, lbuf, rbuf, n, &frames, &count) < 0 ||
            dpcm_file_writer_write(fw, frames, count) < 0) {
            dpcm_frames_free(frames, count);
            fprintf(stderr, "encode failed\n");
            goto done;
        }
        dpcm_frames_free(frames, count);
    }
    {
        DPCMOutFrame *frames = NULL;
        int count = 0;
        if (dpcm_encoder_finish(enc, &frames, &count) < 0 ||
            dpcm_file_writer_write(fw, frames, count) < 0 ||
            dpcm_file_writer_finish(fw) < 0) {
            dpcm_frames_free(frames, count);
            fprintf(stderr, "encode finish failed\n");
            goto done;
        }
        dpcm_frames_free(frames, count);
    }
    ret = 0;
done:
    free(lbuf); free(rbuf);
    if (fw) dpcm_file_writer_free(fw);
    if (enc) dpcm_encoder_destroy(enc);
    if (wr) wav_reader_close(wr);
    if (fin) xclose(fin, in_path);
    if (fout) xclose(fout, out_path);
    dpcm_meta_free(&meta);
    return ret;
}

/* ---------------- decode ---------------- */

static int cmd_dec(int argc, char **argv)
{
    DPCMDecConfig cfg;
    const char *in_path = NULL, *out_path = NULL;
    int use_float = 0;
    double start_sec = 0.0;
    FILE *fin = NULL, *fout = NULL;
    DPCMFileReader *r = NULL;
    WAVWriter *ww = NULL;
    int i, ret = 1;

    dpcm_dec_config_defaults(&cfg);
    for (i = 0; i < argc; i++) {
        const char *a = argv[i];
        const char *v = (i + 1 < argc) ? argv[i + 1] : NULL;
        if (!strcmp(a, "--no-suppress-noise")) cfg.suppress_noise = 0;
        else if (!strcmp(a, "--wav-format")) {
            if (!v) { fprintf(stderr, "--wav-format needs a value\n"); return 1; }
            if (!strcmp(v, "float32")) use_float = 1;
            else if (!strcmp(v, "pcm16")) use_float = 0;
            else { fprintf(stderr, "bad --wav-format %s\n", v); return 1; }
            i++;
        }
        else if (!strcmp(a, "--start")) {
            if (!v) { fprintf(stderr, "--start needs a value\n"); return 1; }
            start_sec = atof(v);
            i++;
        }
        else if ((a[0] != '-' || !strcmp(a, "-")) && !in_path) in_path = a;
        else if ((a[0] != '-' || !strcmp(a, "-")) && !out_path) out_path = a;
        else { fprintf(stderr, "unknown option: %s\n", a); usage(stderr); return 1; }
    }
    if (!in_path || !out_path) { usage(stderr); return 1; }

    fin = xopen(in_path, "rb");
    if (!fin) { fprintf(stderr, "cannot open %s\n", in_path); return 1; }
    r = dpcm_file_reader_open(fin, &cfg);
    if (!r) { fprintf(stderr, "cannot parse .dpcm: %s\n", in_path); goto done; }
    fout = xopen(out_path, "wb");
    if (!fout) { fprintf(stderr, "cannot create %s\n", out_path); goto done; }
    ww = wav_writer_create(fout, dpcm_file_reader_info(r)->base_rate, 2, use_float);
    if (!ww) goto done;
    {
        if (start_sec > 0) {
            int64_t target = (int64_t)(start_sec * dpcm_file_reader_info(r)->base_rate + 0.5);
            /* reader seek is sample-accurate via its pending tail */
            if (dpcm_file_reader_seek(r, target, NULL) < 0) {
                fprintf(stderr, "seek failed (input not seekable?)\n");
                goto done;
            }
        }
        for (;;) {
            const float *l, *rr;
            int samples = 0;
            int rc = dpcm_file_reader_read(r, &l, &rr, &samples);
            if (rc == 1) break;
            if (rc < 0) { fprintf(stderr, "decode failed\n"); goto done; }
            if (samples > 0 && wav_writer_write(ww, l, rr, samples) < 0) {
                fprintf(stderr, "wav write failed\n");
                goto done;
            }
        }
    }
    if (wav_writer_finish(ww) < 0) goto done;
    ret = 0;
done:
    if (ww) wav_writer_free(ww);
    if (r) dpcm_file_reader_close(r);
    if (fin) xclose(fin, in_path);
    if (fout) xclose(fout, out_path);
    return ret;
}

/* ---------------- play ---------------- */

static int cmd_play(int argc, char **argv)
{
    DPCMPlayOptions opts;
    const char *in_path = NULL;
    FILE *fin = NULL;
    int i, ret = 1;

    memset(&opts, 0, sizeof(opts));
    opts.suppress_noise = 1;
    opts.volume = -1.0f; /* <0 = player default (1.0); 0 = explicit mute */
    opts.playback_rate = 1.0;
    for (i = 0; i < argc; i++) {
        const char *a = argv[i];
        const char *v = (i + 1 < argc) ? argv[i + 1] : NULL;
        if (!strcmp(a, "--no-suppress-noise")) opts.suppress_noise = 0;
        else if (!strcmp(a, "--loop")) opts.loop = 1;
        else if (!strcmp(a, "--volume")) {
            double vol;
            if (!v) { fprintf(stderr, "--volume needs a value\n"); return 1; }
            vol = atof(v);
            if (isnan(vol)) { fprintf(stderr, "bad --volume %s\n", v); return 1; }
            if (vol < 0) vol = 0;
            /* no upper bound: volume is 0..unlimited */
            opts.volume = (float)vol;
            i++;
        }
        else if (!strcmp(a, "--playback-rate") || !strcmp(a, "--speed")) {
            double rate;
            if (!v) { fprintf(stderr, "--playback-rate needs a value\n"); return 1; }
            rate = atof(v);
            if (isnan(rate) || rate == 0.0) {
                fprintf(stderr, "--playback-rate must be a non-zero float in [-16,16]\n");
                return 1;
            }
            if (rate > 16.0) rate = 16.0;
            if (rate < -16.0) rate = -16.0;
            opts.playback_rate = rate;
            i++;
        }
        else if (!strcmp(a, "--start")) {
            if (!v) { fprintf(stderr, "--start needs a value\n"); return 1; }
            opts.start_seconds = atof(v);
            i++;
        }
        else if ((a[0] != '-' || !strcmp(a, "-")) && !in_path) in_path = a;
        else { fprintf(stderr, "unknown option: %s\n", a); usage(stderr); return 1; }
    }
    if (!in_path) { usage(stderr); return 1; }

    fin = xopen(in_path, "rb");
    if (!fin) { fprintf(stderr, "cannot open %s\n", in_path); return 1; }
    ret = dpcm_player_play_file(fin, &opts);
    if (ret < 0)
        fprintf(stderr, "playback failed (no audio device?)\n");
    xclose(fin, in_path);
    return ret == 1 ? 0 : (ret < 0 ? 1 : 0);
}

/* ---------------- info ---------------- */

static int cmd_info(int argc, char **argv)
{
    FILE *fin;
    DPCMFileReader *r;
    const DPCMFileInfo *info;
    const DPCMMetadata *m;
    int i;
    if (argc != 1) { usage(stderr); return 1; }
    fin = xopen(argv[0], "rb");
    if (!fin) { fprintf(stderr, "cannot open %s\n", argv[0]); return 1; }
    r = dpcm_file_reader_open(fin, NULL);
    if (!r) { fprintf(stderr, "cannot parse .dpcm: %s\n", argv[0]); xclose(fin, argv[0]); return 1; }
    info = dpcm_file_reader_info(r);
    m = info->metadata;
    printf("format: Dynamic PCM (.dpcm), version 1\n");
    printf("sample_rate: %d Hz\n", info->base_rate);
    printf("geometry: %s-bit rate field\n", info->is24 ? "24" : "16");
    if (info->has_info) {
        printf("audio_frames: %u\n", info->info_audio_frames);
        printf("total_output_samples: %u\n", info->info_total_output);
        printf("duration: %.3f s\n", info->base_rate ? (double)info->info_total_output / info->base_rate : 0.0);
        if (info->encoder_tag[0])
            printf("encoder_tag: %s\n", info->encoder_tag);
    }
    if (m && m->nb_kv > 0) {
        printf("metadata:\n");
        for (i = 0; i < m->nb_kv; i++)
            printf("  %s: %s\n", m->kv[i].key, m->kv[i].value);
    }
    if (m && m->nb_chapters > 0) {
        printf("chapters:\n");
        for (i = 0; i < m->nb_chapters; i++) {
            const DPCMChapter *ch = &m->chapters[i];
            printf("  #%d [%u-%u ms] %s%s%s%s%s%s%s\n", i + 1, ch->start_ms, ch->end_ms,
                   ch->id && ch->id[0] ? ch->id : "",
                   ch->id && ch->id[0] ? " " : "",
                   ch->title ? ch->title : "",
                   ch->subtitle && ch->subtitle[0] ? " / " : "",
                   ch->subtitle ? ch->subtitle : "",
                   ch->url && ch->url[0] ? " <" : "",
                   ch->url && ch->url[0] ? ch->url : "");
        }
    }
    if (m && m->nb_pics > 0) {
        printf("pictures:\n");
        for (i = 0; i < m->nb_pics; i++)
            printf("  #%d %s type=%d desc=\"%s\" (%d bytes)\n", i + 1,
                   m->pics[i].mime, m->pics[i].type,
                   m->pics[i].desc ? m->pics[i].desc : "", m->pics[i].size);
    }
    dpcm_file_reader_close(r);
    xclose(fin, argv[0]);
    return 0;
}

static int dpcm_main(int argc, char **argv)
{
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (argc < 2) {
        usage(stderr);
        return 2;
    }
    if (!strcmp(argv[1], "enc") || !strcmp(argv[1], "encode"))
        return cmd_enc(argc - 2, argv + 2);
    if (!strcmp(argv[1], "dec") || !strcmp(argv[1], "decode"))
        return cmd_dec(argc - 2, argv + 2);
    if (!strcmp(argv[1], "play"))
        return cmd_play(argc - 2, argv + 2);
    if (!strcmp(argv[1], "info"))
        return cmd_info(argc - 2, argv + 2);
    if (!strcmp(argv[1], "--help") || !strcmp(argv[1], "-h") || !strcmp(argv[1], "help")) {
        usage(stdout);
        return 0;
    }
    fprintf(stderr, "unknown command: %s\n", argv[1]);
    usage(stderr);
    return 2;
}

#ifdef _WIN32
#include <windows.h>
/* Convert wide argv to UTF-8 so metadata arguments with non-ASCII
   characters survive regardless of the ANSI codepage. */
int wmain(int argc, wchar_t **wargv)
{
    char **argv = malloc(argc * sizeof(char *));
    int i;
    if (!argv) return 1;
    for (i = 0; i < argc; i++) {
        int need = WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, NULL, 0, NULL, NULL);
        argv[i] = malloc(need ? need : 1);
        if (argv[i] && need)
            WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, argv[i], need, NULL, NULL);
        if (!argv[i]) argv[i] = "";
    }
    return dpcm_main(argc, argv);
}
#else
int main(int argc, char **argv)
{
    return dpcm_main(argc, argv);
}
#endif
