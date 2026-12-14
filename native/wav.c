/*
 * Minimal WAV (RIFF) reader/writer for the standalone dpcm tool.
 */

#include <math.h>
#include <string.h>

#ifdef _WIN32
#include <io.h>
#include <sys/stat.h>
#else
#include <sys/stat.h>
#include <unistd.h>
#endif

#include "dpcm.h"
#include "wav.h"

static int file_seekable(FILE *f)
{
#ifdef _WIN32
    struct _stat st;
    return _fstat(_fileno(f), &st) == 0 && (st.st_mode & _S_IFMT) == _S_IFREG;
#else
    struct stat st;
    return fstat(fileno(f), &st) == 0 && S_ISREG(st.st_mode);
#endif
}

static uint16_t rd16le(const uint8_t *p) { return p[0] | (p[1] << 8); }
static uint32_t rd32le(const uint8_t *p)
{
    return p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static void wr16le(uint8_t *p, uint16_t v) { p[0] = v & 0xFF; p[1] = (v >> 8) & 0xFF; }
static void wr32le(uint8_t *p, uint32_t v)
{
    p[0] = v & 0xFF; p[1] = (v >> 8) & 0xFF;
    p[2] = (v >> 16) & 0xFF; p[3] = (v >> 24) & 0xFF;
}

/* ================= reader ================= */

struct WAVReader {
    FILE *in;
    int channels;
    int sample_rate;
    int format_id; /* internal DPCM format id for sample conversion */
    int bytes_per_sample;
    int64_t frames_left;
};

static int wav_skip(FILE *in, int64_t n)
{
    if (n <= 0) return 0;
    if (fseek(in, (long)n, SEEK_CUR) == 0)
        return 0;
    {
        uint8_t buf[8192];
        while (n > 0) {
            int chunk = n > (int64_t)sizeof(buf) ? (int)sizeof(buf) : (int)n;
            if (fread(buf, 1, chunk, in) != (size_t)chunk)
                return -1;
            n -= chunk;
        }
    }
    return 0;
}

WAVReader *wav_reader_open(FILE *in)
{
    uint8_t hdr[12];
    int have_fmt = 0, fmt_tag = 0;
    WAVReader *r = calloc(1, sizeof(*r));
    if (!r) return NULL;
    r->in = in;
    if (fread(hdr, 1, 12, in) != 12 || memcmp(hdr, "RIFF", 4) || memcmp(hdr + 8, "WAVE", 4)) {
        free(r);
        return NULL;
    }
    for (;;) {
        uint8_t ch[8];
        uint32_t csize;
        if (fread(ch, 1, 8, in) != 8)
            break;
        csize = rd32le(ch + 4);
        if (!memcmp(ch, "fmt ", 4)) {
            uint8_t fmt[40];
            int need = csize < sizeof(fmt) ? (int)csize : (int)sizeof(fmt);
            if (need < 16 || fread(fmt, 1, need, in) != (size_t)need) {
                free(r);
                return NULL;
            }
            fmt_tag = rd16le(fmt);
            r->channels = rd16le(fmt + 2);
            r->sample_rate = (int)rd32le(fmt + 4);
            if (fmt_tag == 0xFFFE && csize >= 40) {
                /* WAVE_FORMAT_EXTENSIBLE: SubFormat GUID first 2 bytes */
                fmt_tag = rd16le(fmt + 24);
                if (fmt_tag == 0xFFFE)
                    fmt_tag = 1;
                /* GUID 00000001-... = PCM is stored little-endian-ish in
                   the first DWORD; bytes at offset 24 are 01 00 00 00 for
                   PCM and 03 00 00 00 for float in practice. */
            }
            {
                int bits = rd16le(fmt + 14);
                if (fmt_tag == 3 && bits == 32) {
                    r->format_id = FORMAT_FLOAT32;
                    r->bytes_per_sample = 4;
                } else if (fmt_tag == 1) {
                    switch (bits) {
                    case 8:  r->format_id = FORMAT_UINT8; break;
                    case 16: r->format_id = FORMAT_INT16; break;
                    case 24: r->format_id = FORMAT_INT24; break;
                    case 32: r->format_id = FORMAT_INT32; break;
                    default:
                        free(r);
                        return NULL;
                    }
                    r->bytes_per_sample = bits / 8;
                } else {
                    free(r);
                    return NULL;
                }
            }
            have_fmt = 1;
            if ((int)csize > need && wav_skip(in, (int64_t)csize - need) < 0) {
                free(r);
                return NULL;
            }
        } else if (!memcmp(ch, "data", 4)) {
            if (!have_fmt) {
                free(r);
                return NULL;
            }
            r->frames_left = r->channels > 0
                             ? (int64_t)(csize / (uint32_t)(r->channels * r->bytes_per_sample))
                             : 0;
            return r;
        } else {
            if (wav_skip(in, (int64_t)(csize & ~1u)) < 0) {
                /* try to continue anyway on padded odd sizes */
                wav_skip(in, (int64_t)(csize & 1u));
            }
            if (csize & 1u)
                wav_skip(in, 1);
        }
        if (csize & 1u) {
            /* RIFF chunks are word-aligned */
            if (memcmp(ch, "fmt ", 4)) {
                /* already skipped padding above for non-fmt chunks */
            }
        }
    }
    free(r);
    return NULL;
}

int wav_reader_channels(const WAVReader *r) { return r->channels; }
int wav_reader_sample_rate(const WAVReader *r) { return r->sample_rate; }

int wav_reader_read(WAVReader *r, float *l, float *rr, int max_frames)
{
    int n = 0;
    const int bps = r->bytes_per_sample;
    const int ch = r->channels;
    if (r->frames_left <= 0)
        return 0;
    if (max_frames > r->frames_left)
        max_frames = (int)r->frames_left;
    {
        uint8_t *buf = malloc((size_t)max_frames * ch * bps);
        size_t want = (size_t)max_frames * ch * bps;
        size_t got;
        int i;
        if (!buf) return -1;
        got = fread(buf, 1, want, r->in);
        if (got == 0) {
            free(buf);
            return 0;
        }
        n = (int)(got / (ch * bps));
        for (i = 0; i < n; i++) {
            const uint8_t *p = buf + (size_t)i * ch * bps;
            float v0 = (float)ff_dpcm_read_sample(p, r->format_id);
            l[i] = v0;
            if (rr)
                rr[i] = ch > 1 ? (float)ff_dpcm_read_sample(p + bps, r->format_id) : v0;
        }
        free(buf);
    }
    r->frames_left -= n;
    return n;
}

void wav_reader_close(WAVReader *r)
{
    free(r);
}

/* ================= writer ================= */

struct WAVWriter {
    FILE *out;
    int sample_rate;
    int channels;
    int use_float;
    int64_t data_bytes;
    long data_offset;
    int seekable;
};

WAVWriter *wav_writer_create(FILE *out, int sample_rate, int channels, int use_float)
{
    WAVWriter *w = calloc(1, sizeof(*w));
    uint8_t hdr[44];
    int bps = use_float ? 4 : 2;
    uint16_t fmt_tag = use_float ? 3 : 1;
    if (!w) return NULL;
    w->out = out;
    w->sample_rate = sample_rate;
    w->channels = channels;
    w->use_float = use_float;
    w->seekable = file_seekable(out);
    w->data_offset = ftell(out) + 44;

    memset(hdr, 0, sizeof(hdr));
    memcpy(hdr, "RIFF", 4);
    wr32le(hdr + 4, 0xFFFFFFFFu);
    memcpy(hdr + 8, "WAVE", 4);
    memcpy(hdr + 12, "fmt ", 4);
    wr32le(hdr + 16, 16);
    wr16le(hdr + 20, fmt_tag);
    wr16le(hdr + 22, (uint16_t)channels);
    wr32le(hdr + 24, (uint32_t)sample_rate);
    wr32le(hdr + 28, (uint32_t)(sample_rate * channels * bps));
    wr16le(hdr + 32, (uint16_t)(channels * bps));
    wr16le(hdr + 34, (uint16_t)(bps * 8));
    memcpy(hdr + 36, "data", 4);
    wr32le(hdr + 40, 0xFFFFFFFFu);
    if (fwrite(hdr, 1, 44, out) != 44) {
        free(w);
        return NULL;
    }
    return w;
}

int wav_writer_write(WAVWriter *w, const float *l, const float *r, int n)
{
    int i, fmt = w->use_float ? FORMAT_FLOAT32 : FORMAT_INT16;
    const int bps = w->use_float ? 4 : 2;
    uint8_t *buf = malloc((size_t)(n > 0 ? n : 1) * (w->channels == 2 ? 2 : 1) * bps);
    if (!buf) return -1;
    for (i = 0; i < n; i++) {
        uint8_t *p = buf + (size_t)i * (w->channels == 2 ? 2 : 1) * bps;
        ff_dpcm_write_sample(p, (double)l[i], fmt);
        if (w->channels == 2)
            ff_dpcm_write_sample(p + bps, (double)(r ? r[i] : l[i]), fmt);
    }
    if (n > 0 && fwrite(buf, 1, (size_t)n * (w->channels == 2 ? 2 : 1) * bps, w->out) !=
                        (size_t)n * (w->channels == 2 ? 2 : 1) * bps) {
        free(buf);
        return -1;
    }
    free(buf);
    w->data_bytes += (int64_t)n * (w->channels == 2 ? 2 : 1) * bps;
    return 0;
}

int wav_writer_finish(WAVWriter *w)
{
    if (w->seekable) {
        uint8_t tmp[4];
        if (fseek(w->out, 4, SEEK_SET) != 0) return -1;
        wr32le(tmp, (uint32_t)(36 + w->data_bytes));
        if (fwrite(tmp, 1, 4, w->out) != 4) return -1;
        if (fseek(w->out, 40, SEEK_SET) != 0) return -1;
        wr32le(tmp, (uint32_t)w->data_bytes);
        if (fwrite(tmp, 1, 4, w->out) != 4) return -1;
        fseek(w->out, w->data_offset + w->data_bytes, SEEK_SET);
    }
    return 0;
}

void wav_writer_free(WAVWriter *w)
{
    free(w);
}
