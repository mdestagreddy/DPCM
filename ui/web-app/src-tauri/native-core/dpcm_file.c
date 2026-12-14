/*
 * Dynamic PCM (.dpcm) container file writer/reader -- standalone native.
 * Adapted from the FFmpeg muxer/demuxer (libavformat/dynpcmenc.c,
 * dynpcmdec.c) with plain FILE* IO.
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
#include "dpcm_file.h"

/* Real seekability test: CRT fseek/_lseek on a pipe can spuriously
   succeed by only moving the buffer indicator; fstat mode is reliable. */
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

#define DYN_MAX_INPUT_SAMPLES 16640

/* ================= writer ================= */

typedef struct DPCMFrameInfo {
    int is_mdct;
    int rate;
    int channel_mode;
    uint32_t in_count;
    int missing;
    int overlap;
    int64_t duration;
} DPCMFrameInfo;

struct DPCMFileWriter {
    FILE *out;
    DPCMEncoder *enc;
    int is24, rate_bytes, frame_header_size, info_payload_size, global_header_size;
    int base_rate;
    int seekable;
    long info_payload_offset;
    long global_offset;
    int flag_crc16;
    int wrote_meta;
    DPCMFrameInfo *infos;
    int nb_infos, infos_cap;
    uint32_t crc_state;
    int64_t audio_stream_bytes;
};

static int wr_write(DPCMFileWriter *w, const void *buf, size_t len)
{
    return fwrite(buf, 1, len, w->out) == len ? 0 : -1;
}

static int wr_record(DPCMFileWriter *w, const DPCMOutFrame *fr)
{
    DPCMFrameHeader h;
    DPCMFrameInfo *info;
    if (fr->len < w->frame_header_size) return 0;
    ff_dpcm_parse_frame_header(fr->data, w->is24, &h);
    if (h.sync != FRAME_SYNC) return 0;
    if (w->nb_infos >= w->infos_cap) {
        int nc = w->infos_cap ? w->infos_cap * 2 : 64;
        DPCMFrameInfo *ni = av_realloc_array(w->infos, nc, sizeof(DPCMFrameInfo));
        if (!ni) return -1;
        w->infos = ni;
        w->infos_cap = nc;
    }
    info = &w->infos[w->nb_infos++];
    memset(info, 0, sizeof(*info));
    info->rate = (int)h.active_rate;
    info->channel_mode = h.channel_mode;
    info->in_count = h.sample_count;
    info->missing = h.missing_samples;
    info->overlap = h.overlap;
    info->duration = fr->duration;
    info->is_mdct = h.upper_fmt == FORMAT_MDCT;
    return 0;
}

DPCMFileWriter *dpcm_file_writer_create(FILE *out, DPCMEncoder *enc,
                                        const DPCMMetadata *meta)
{
    DPCMFileWriter *w = calloc(1, sizeof(*w));
    uint8_t hdr[GLOBAL_HEADER_SIZE_24];
    uint8_t *meta_payload = NULL;
    int meta_len = 0, ret;
    if (!w) return NULL;
    w->out = out;
    w->enc = enc;
    w->is24 = dpcm_encoder_is24(enc);
    w->rate_bytes = w->is24 ? 3 : 2;
    w->frame_header_size = dpcm_encoder_frame_header_size(enc);
    w->info_payload_size = dpcm_encoder_info_payload_size(enc);
    w->global_header_size = dpcm_encoder_global_header_size(enc);
    w->base_rate = dpcm_encoder_base_rate(enc);
    w->flag_crc16 = (dpcm_encoder_info_flags(enc) & 0x20) != 0;
    w->crc_state = 0xFFFFFFFFu;

    w->seekable = file_seekable(out);

    memset(hdr, 0, sizeof(hdr));
    hdr[0] = (DPCM_MAGIC >> 24) & 0xFF;
    hdr[1] = (DPCM_MAGIC >> 16) & 0xFF;
    hdr[2] = (DPCM_MAGIC >> 8) & 0xFF;
    hdr[3] = DPCM_MAGIC & 0xFF;
    hdr[4] = DPCM_VERSION;
    hdr[5] = dpcm_encoder_header_byte5(enc);
    ff_dpcm_write_rate(hdr + 6, (uint32_t)w->base_rate, w->is24);
    {
        uint32_t total = w->seekable ? 0 : LIVE_STREAM_FRAME_COUNT;
        hdr[6 + w->rate_bytes] = total & 0xFF;
        hdr[7 + w->rate_bytes] = (total >> 8) & 0xFF;
        hdr[8 + w->rate_bytes] = (total >> 16) & 0xFF;
        hdr[9 + w->rate_bytes] = (total >> 24) & 0xFF;
    }
    w->global_offset = ftell(out);
    if (wr_write(w, hdr, w->global_header_size) < 0)
        goto fail;

    if (w->seekable) {
        uint8_t fh[FRAME_HEADER_SIZE_24];
        uint8_t zero[INFO_PAYLOAD_SIZE_24];
        memset(fh, 0, sizeof(fh));
        memset(zero, 0, sizeof(zero));
        fh[0] = FRAME_SYNC & 0xFF;
        fh[1] = (FRAME_SYNC >> 8) & 0xFF;
        ff_dpcm_write_rate(fh + 2, 0, w->is24);
        fh[2 + w->rate_bytes] = CH_INFO & 0x0F;
        fh[3 + w->rate_bytes] = w->info_payload_size & 0xFF;
        fh[4 + w->rate_bytes] = (w->info_payload_size >> 8) & 0xFF;
        fh[5 + w->rate_bytes] = (w->info_payload_size >> 16) & 0xFF;
        fh[6 + w->rate_bytes] = (w->info_payload_size >> 24) & 0xFF;
        if (wr_write(w, fh, w->frame_header_size) < 0)
            goto fail;
        w->info_payload_offset = ftell(out);
        if (wr_write(w, zero, w->info_payload_size) < 0)
            goto fail;
    }

    if (meta) {
        ret = dpcm_meta_encode(meta, &meta_payload, &meta_len);
        if (ret < 0) goto fail;
    }
    if (meta_payload && meta_len > 0) {
        int total = w->frame_header_size + meta_len;
        uint8_t *frame = calloc(1, total ? total : 1);
        if (!frame) { free(meta_payload); goto fail; }
        frame[0] = FRAME_SYNC & 0xFF;
        frame[1] = (FRAME_SYNC >> 8) & 0xFF;
        ff_dpcm_write_rate(frame + 2, 0, w->is24);
        frame[2 + w->rate_bytes] = CH_META & 0x0F;
        frame[3 + w->rate_bytes] = meta_len & 0xFF;
        frame[4 + w->rate_bytes] = (meta_len >> 8) & 0xFF;
        frame[5 + w->rate_bytes] = (meta_len >> 16) & 0xFF;
        frame[6 + w->rate_bytes] = (meta_len >> 24) & 0xFF;
        memcpy(frame + w->frame_header_size, meta_payload, meta_len);
        if (w->flag_crc16) {
            uint16_t crc = ff_dpcm_frame_crc16(frame, (size_t)total, w->is24);
            frame[10 + w->rate_bytes] = crc & 0xFF;
            frame[11 + w->rate_bytes] = (crc >> 8) & 0xFF;
        }
        ret = wr_write(w, frame, total);
        free(frame);
        free(meta_payload);
        if (ret < 0) goto fail;
        w->wrote_meta = 1;
    }
    return w;
fail:
    free(meta_payload);
    dpcm_file_writer_free(w);
    return NULL;
}

int dpcm_file_writer_write(DPCMFileWriter *w, const DPCMOutFrame *frames, int count)
{
    int i;
    for (i = 0; i < count; i++) {
        if (wr_record(w, &frames[i]) < 0)
            return -1;
        w->crc_state = ff_dpcm_crc32_update(w->crc_state, frames[i].data,
                                            (size_t)frames[i].len);
        w->audio_stream_bytes += frames[i].len;
        if (wr_write(w, frames[i].data, frames[i].len) < 0)
            return -1;
    }
    return 0;
}

int dpcm_file_writer_finish(DPCMFileWriter *w)
{
    int i;
    int64_t total_output = 0, total_stored = 0;
    double duration_sec = 0.0, sum_hz_time = 0.0;
    int min_hz = 0, max_hz = 0, avg_hz = 0;
    uint32_t mono_frames = 0, stereo_frames = 0;
    uint32_t audio_crc32;
    uint8_t payload[INFO_PAYLOAD_SIZE_24];
    int tail;

    if (!w->seekable)
        return 0;

    for (i = 0; i < w->nb_infos; i++) {
        DPCMFrameInfo *in = &w->infos[i];
        int64_t dec_out;
        if (in->is_mdct) {
            dec_out = in->duration >= 0 ? in->duration : 0;
        } else {
            int base_decoded = in->rate == w->base_rate
                               ? (int)in->in_count
                               : FFMAX(1, (int)ff_dpcm_js_round(in->in_count / ((double)in->rate / w->base_rate)));
            dec_out = base_decoded + in->missing - in->overlap;
        }
        total_output += dec_out;
        total_stored += in->in_count;
        {
            double frame_dur = (double)dec_out / w->base_rate;
            duration_sec += frame_dur;
            sum_hz_time += in->rate * frame_dur;
        }
        if (i == 0) { min_hz = max_hz = in->rate; }
        else {
            if (in->rate < min_hz) min_hz = in->rate;
            if (in->rate > max_hz) max_hz = in->rate;
        }
        if (in->channel_mode == CH_MONO) mono_frames++;
        else stereo_frames++;
    }
    if (duration_sec > 0)
        avg_hz = (int)ff_dpcm_js_round(sum_hz_time / duration_sec);
    audio_crc32 = w->crc_state ^ 0xFFFFFFFFu;

    memset(payload, 0, sizeof(payload));
    payload[0] = (INFO_MAGIC >> 24) & 0xFF;
    payload[1] = (INFO_MAGIC >> 16) & 0xFF;
    payload[2] = (INFO_MAGIC >> 8) & 0xFF;
    payload[3] = INFO_MAGIC & 0xFF;
    payload[4] = 1; payload[5] = 0;
    {
        uint16_t flags = (uint16_t)(dpcm_encoder_info_flags(w->enc) |
                                    (w->wrote_meta ? 0x40 : 0));
        payload[6] = flags & 0xFF;
        payload[7] = (flags >> 8) & 0xFF;
    }
    payload[8] = w->nb_infos & 0xFF;
    payload[9] = (w->nb_infos >> 8) & 0xFF;
    payload[10] = (w->nb_infos >> 16) & 0xFF;
    payload[11] = (w->nb_infos >> 24) & 0xFF;
    payload[12] = total_output & 0xFF;
    payload[13] = (total_output >> 8) & 0xFF;
    payload[14] = (total_output >> 16) & 0xFF;
    payload[15] = (total_output >> 24) & 0xFF;
    payload[16] = total_stored & 0xFF;
    payload[17] = (total_stored >> 8) & 0xFF;
    payload[18] = (total_stored >> 16) & 0xFF;
    payload[19] = (total_stored >> 24) & 0xFF;
    {
        double d = duration_sec;
        uint64_t du;
        int b;
        memcpy(&du, &d, 8);
        for (b = 0; b < 8; b++)
            payload[20 + b] = (uint8_t)((du >> (8 * b)) & 0xFF);
    }
    ff_dpcm_write_rate(payload + 28, (uint32_t)min_hz, w->is24);
    ff_dpcm_write_rate(payload + 28 + w->rate_bytes, (uint32_t)max_hz, w->is24);
    ff_dpcm_write_rate(payload + 28 + w->rate_bytes * 2, (uint32_t)avg_hz, w->is24);
    tail = 28 + w->rate_bytes * 3;
    payload[tail] = mono_frames & 0xFF;
    payload[tail + 1] = (mono_frames >> 8) & 0xFF;
    payload[tail + 2] = (mono_frames >> 16) & 0xFF;
    payload[tail + 3] = (mono_frames >> 24) & 0xFF;
    payload[tail + 4] = stereo_frames & 0xFF;
    payload[tail + 5] = (stereo_frames >> 8) & 0xFF;
    payload[tail + 6] = (stereo_frames >> 16) & 0xFF;
    payload[tail + 7] = (stereo_frames >> 24) & 0xFF;
    payload[tail + 8] = w->audio_stream_bytes & 0xFF;
    payload[tail + 9] = (w->audio_stream_bytes >> 8) & 0xFF;
    payload[tail + 10] = (w->audio_stream_bytes >> 16) & 0xFF;
    payload[tail + 11] = (w->audio_stream_bytes >> 24) & 0xFF;
    payload[tail + 12] = audio_crc32 & 0xFF;
    payload[tail + 13] = (audio_crc32 >> 8) & 0xFF;
    payload[tail + 14] = (audio_crc32 >> 16) & 0xFF;
    payload[tail + 15] = (audio_crc32 >> 24) & 0xFF;
    memcpy(payload + tail + 16, dpcm_encoder_tag(w->enc), 14);

    if (fseek(w->out, w->info_payload_offset, SEEK_SET) != 0)
        return -1;
    if (wr_write(w, payload, w->info_payload_size) < 0)
        return -1;
    if (fseek(w->out, w->global_offset + 6 + w->rate_bytes, SEEK_SET) != 0)
        return -1;
    {
        uint32_t total_frames = (uint32_t)w->nb_infos + 1u + (w->wrote_meta ? 1u : 0u);
        uint8_t fc[4];
        fc[0] = total_frames & 0xFF;
        fc[1] = (total_frames >> 8) & 0xFF;
        fc[2] = (total_frames >> 16) & 0xFF;
        fc[3] = (total_frames >> 24) & 0xFF;
        if (wr_write(w, fc, 4) < 0)
            return -1;
    }
    fseek(w->out, 0, SEEK_END);
    return 0;
}

void dpcm_file_writer_free(DPCMFileWriter *w)
{
    if (!w) return;
    free(w->infos);
    free(w);
}

/* ================= reader ================= */

struct DPCMFileReader {
    FILE *in;
    DPCMDecoder *dec;
    DPCMDecConfig dec_cfg;
    uint8_t *buf;
    int len, cap;
    int64_t buf_filepos;
    int eof;
    int is24, rate_bytes, frame_header_size, info_payload_size, global_header_size;
    int base_rate, global_fmt;
    int64_t audio_start;
    DPCMFileInfo info;
    DPCMMetadata metadata;
    int64_t produced_samples;
    float *pend_l, *pend_r;
    int pend_count, pend_pos;
};

static int rd_fill(DPCMFileReader *r, int target)
{
    while (r->len < target && !r->eof) {
        int want = 65536;
        size_t got;
        if (r->len + want > r->cap) {
            int nc = r->cap ? r->cap : 131072;
            uint8_t *nb;
            while (nc < r->len + want) nc *= 2;
            nb = av_realloc_array(r->buf, nc, 1);
            if (!nb) return -1;
            r->buf = nb;
            r->cap = nc;
        }
        got = fread(r->buf + r->len, 1, want, r->in);
        if (got == 0) {
            r->eof = 1;
            break;
        }
        r->len += (int)got;
    }
    return 0;
}

static void rd_consume(DPCMFileReader *r, int n)
{
    if (n <= 0) return;
    if (n >= r->len) {
        r->buf_filepos += r->len;
        r->len = 0;
        return;
    }
    memmove(r->buf, r->buf + n, r->len - n);
    r->len -= n;
    r->buf_filepos += n;
}

static void rd_reset_buffer(DPCMFileReader *r, int64_t filepos)
{
    r->len = 0;
    r->buf_filepos = filepos;
    r->eof = 0;
}

static void rd_parse_info(DPCMFileReader *r, const uint8_t *p, int len)
{
    int tail;
    if (len < r->info_payload_size) return;
    if (memcmp(p, "INFO", 4)) return;
    r->info.has_info = 1;
    r->info.info_audio_frames = (uint32_t)p[8] | ((uint32_t)p[9] << 8) |
                                ((uint32_t)p[10] << 16) | ((uint32_t)p[11] << 24);
    r->info.info_total_output = (uint32_t)p[12] | ((uint32_t)p[13] << 8) |
                                ((uint32_t)p[14] << 16) | ((uint32_t)p[15] << 24);
    tail = 28 + r->rate_bytes * 3;
    memcpy(r->info.encoder_tag, p + tail + 16, 14);
    r->info.encoder_tag[14] = '\0';
}

DPCMFileReader *dpcm_file_reader_open(FILE *in, const DPCMDecConfig *dec_cfg)
{
    DPCMFileReader *r = calloc(1, sizeof(*r));
    DPCMByte5Info fmt;
    uint8_t global_hdr[GLOBAL_HEADER_SIZE_24];
    if (!r) return NULL;
    r->in = in;
    r->dec_cfg = dec_cfg ? *dec_cfg : (DPCMDecConfig){ 1, 0 };
    dpcm_meta_init(&r->metadata);

    rd_reset_buffer(r, 0);
    if (rd_fill(r, GLOBAL_HEADER_SIZE_16) < 0 || r->len < GLOBAL_HEADER_SIZE_16)
        goto fail;
    if (memcmp(r->buf, "DPCM", 4) || r->buf[4] != DPCM_VERSION)
        goto fail;
    ff_dpcm_decode_byte5(r->buf[5], &fmt);
    r->is24 = fmt.is24;
    r->rate_bytes = r->is24 ? 3 : 2;
    r->global_header_size = r->is24 ? GLOBAL_HEADER_SIZE_24 : GLOBAL_HEADER_SIZE_16;
    r->frame_header_size = r->is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    r->info_payload_size = r->is24 ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;
    r->global_fmt = fmt.format_id;
    if (rd_fill(r, r->global_header_size) < 0 || r->len < r->global_header_size)
        goto fail;
    memcpy(global_hdr, r->buf, r->global_header_size);
    r->base_rate = (int)ff_dpcm_read_rate(global_hdr + 6, r->is24);
    if (r->base_rate < 256)
        goto fail;
    rd_consume(r, r->global_header_size);

    for (;;) {
        DPCMFrameCheck chk;
        int total;
        if (rd_fill(r, r->frame_header_size) < 0)
            goto fail;
        if (r->len < r->frame_header_size) break;
        ff_dpcm_validate_frame(r->buf, r->len, 0, r->base_rate, r->global_fmt,
                               r->is24, DYN_MAX_INPUT_SAMPLES, &chk);
        if (!chk.valid && chk.incomplete && chk.total_bytes > r->len && !r->eof) {
            if (rd_fill(r, chk.total_bytes) < 0) goto fail;
            ff_dpcm_validate_frame(r->buf, r->len, 0, r->base_rate, r->global_fmt,
                                   r->is24, DYN_MAX_INPUT_SAMPLES, &chk);
        }
        if (!chk.valid || !chk.is_system) break;
        total = chk.total_bytes;
        if (rd_fill(r, total) < 0) goto fail;
        if (r->len < total) break;
        if (chk.is_info) {
            rd_parse_info(r, r->buf + r->frame_header_size, total - r->frame_header_size);
        } else if (chk.is_meta) {
            dpcm_meta_parse(r->buf + r->frame_header_size,
                            total - r->frame_header_size, &r->metadata);
        }
        rd_consume(r, total);
    }
    r->audio_start = r->buf_filepos;

    {
        DPCMDecConfig cfg = r->dec_cfg;
        if (r->info.has_info && cfg.info_total_output == 0)
            cfg.info_total_output = r->info.info_total_output;
        r->dec = dpcm_decoder_create(&cfg, global_hdr, r->global_header_size);
        if (!r->dec) goto fail;
    }

    r->info.base_rate = r->base_rate;
    r->info.is24 = r->is24;
    r->info.frame_header_size = r->frame_header_size;
    r->info.global_format_id = r->global_fmt;
    r->info.metadata = &r->metadata;
    return r;
fail:
    dpcm_file_reader_close(r);
    return NULL;
}

const DPCMFileInfo *dpcm_file_reader_info(const DPCMFileReader *r)
{
    return &r->info;
}

/* Read next audio packet's bytes into a malloc'd buffer (internal). */
static int rd_next_packet(DPCMFileReader *r, uint8_t **data, int *len)
{
    for (;;) {
        DPCMFrameCheck chk;
        if (rd_fill(r, r->frame_header_size) < 0)
            return -1;
        if (r->len < r->frame_header_size)
            return 1; /* EOF */
        ff_dpcm_validate_frame(r->buf, r->len, 0, r->base_rate, r->global_fmt,
                               r->is24, DYN_MAX_INPUT_SAMPLES, &chk);
        if (chk.valid && chk.is_system) {
            int total = chk.total_bytes;
            if (rd_fill(r, total) < 0) return -1;
            if (r->len < total) return 1;
            if (chk.is_meta)
                dpcm_meta_parse(r->buf + r->frame_header_size,
                                total - r->frame_header_size, &r->metadata);
            else if (chk.is_info && !r->info.has_info)
                rd_parse_info(r, r->buf + r->frame_header_size,
                              total - r->frame_header_size);
            rd_consume(r, total);
            continue;
        }
        if (chk.valid) {
            int total = chk.total_bytes;
            if (rd_fill(r, total) < 0) return -1;
            if (r->len < total) return 1;
            *data = av_malloc_array(total, 1);
            if (!*data) return -1;
            memcpy(*data, r->buf, total);
            *len = total;
            rd_consume(r, total);
            return 0;
        }
        if (chk.incomplete) {
            int before = r->len;
            int target = chk.total_bytes > r->len ? chk.total_bytes : r->len + 65536;
            if (rd_fill(r, target) < 0) return -1;
            if (r->len == before && r->eof) return 1;
            if (r->eof && chk.total_bytes > 0 && r->len < chk.total_bytes) return 1;
            continue;
        }
        {
            long pos = ff_dpcm_scan_next_valid(r->buf, 0, r->len, r->base_rate,
                                               r->global_fmt, r->is24,
                                               DYN_MAX_INPUT_SAMPLES);
            if (pos > 0) {
                rd_consume(r, (int)pos);
                continue;
            }
            if (r->eof) return 1;
            {
                int before = r->len;
                if (rd_fill(r, r->len + 65536) < 0) return -1;
                if (r->len == before) return 1;
                if (r->len > r->frame_header_size + 1)
                    rd_consume(r, r->len - (r->frame_header_size + 1));
            }
        }
    }
}

static int rd_read_frame(DPCMFileReader *r, const float **out_l,
                         const float **out_r, int *samples)
{
    for (;;) {
        uint8_t *data = NULL;
        int len = 0, ret = rd_next_packet(r, &data, &len);
        if (ret != 0)
            return ret; /* 1 = EOF */
        ret = dpcm_decoder_decode(r->dec, data, len, out_l, out_r, samples);
        free(data);
        if (ret < 0)
            return ret;
        r->produced_samples += *samples;
        if (*samples > 0)
            return 0;
        /* priming/system/invalid frame produced nothing: continue */
    }
}

int dpcm_file_reader_read(DPCMFileReader *r, const float **out_l,
                          const float **out_r, int *samples)
{
    if (r->pend_pos < r->pend_count) {
        *out_l = r->pend_l + r->pend_pos;
        *out_r = r->pend_r + r->pend_pos;
        *samples = r->pend_count - r->pend_pos;
        r->pend_pos = r->pend_count;
        return 0;
    }
    return rd_read_frame(r, out_l, out_r, samples);
}

int dpcm_file_reader_seek(DPCMFileReader *r, int64_t sample_pos, int64_t *overshoot)
{
    uint8_t global_hdr[GLOBAL_HEADER_SIZE_24];
    if (!file_seekable(r->in))
        return -1;
    r->pend_count = 0;
    r->pend_pos = 0;
    if (fseek(r->in, r->audio_start, SEEK_SET) != 0)
        return -1;
    rd_reset_buffer(r, r->audio_start);
    r->produced_samples = 0;
    /* recreate decoder fresh */
    {
        long pos = r->buf_filepos;
        (void)pos;
        /* re-read global header from file start for decoder init */
        if (fseek(r->in, 0, SEEK_SET) != 0)
            return -1;
        if (fread(global_hdr, 1, r->global_header_size, r->in) != (size_t)r->global_header_size)
            return -1;
        if (fseek(r->in, r->audio_start, SEEK_SET) != 0)
            return -1;
        dpcm_decoder_destroy(r->dec);
        {
            DPCMDecConfig cfg = r->dec_cfg;
            if (r->info.has_info && cfg.info_total_output == 0)
                cfg.info_total_output = r->info.info_total_output;
            r->dec = dpcm_decoder_create(&cfg, global_hdr, r->global_header_size);
        }
        if (!r->dec)
            return -1;
    }
    while (r->produced_samples < sample_pos) {
        const float *l, *rr;
        int s = 0, ret = rd_read_frame(r, &l, &rr, &s);
        if (ret != 0)
            return ret == 1 ? 0 : ret;
        if (s > 0 && r->produced_samples >= sample_pos) {
            /* boundary frame (produced_samples already includes it):
               the samples past sample_pos are its tail of length
               produced-sample_pos, starting at frame offset s-tail. */
            int64_t over = r->produced_samples - sample_pos;
            int tail = (int)over;
            if (tail > 0) {
                r->pend_l = av_realloc_array(r->pend_l, tail, sizeof(float));
                r->pend_r = av_realloc_array(r->pend_r, tail, sizeof(float));
                if (!r->pend_l || !r->pend_r)
                    return -1;
                memcpy(r->pend_l, l + (s - tail), tail * sizeof(float));
                memcpy(r->pend_r, rr + (s - tail), tail * sizeof(float));
                r->pend_count = tail;
                r->pend_pos = 0;
            }
            if (overshoot)
                *overshoot = over;
            return 0;
        }
    }
    if (overshoot)
        *overshoot = 0;
    return 0;
}

void dpcm_file_reader_close(DPCMFileReader *r)
{
    if (!r) return;
    if (r->dec)
        dpcm_decoder_destroy(r->dec);
    dpcm_meta_free(&r->metadata);
    free(r->pend_l);
    free(r->pend_r);
    free(r->buf);
    free(r);
}
