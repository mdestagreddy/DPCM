/*
 * Dynamic PCM (.dpcm) codec -- common helpers shared by encoder, decoder
 * and the .dpcm muxer/demuxer. Port of the top-level helpers of
 * javascript/dpcm.js.
 */

#include <math.h>
#include <string.h>

#include "dpcm.h"

const DPCMFormatMeta ff_dpcm_format_meta[9] = {
    { FORMAT_AUTO,   "auto",    0,  4,     0, 0, 0, 0 },
    { FORMAT_UINT8,  "uint8",   8,  1,     0, 0, 0, 8 },
    { FORMAT_INT16,  "int16",   16, 2,     0, 0, 0, 16 },
    { FORMAT_INT24,  "int24",   24, 3,     0, 0, 0, 24 },
    { FORMAT_INT32,  "int32",   32, 4,     0, 0, 0, 32 },
    { FORMAT_FLOAT32,"float32", 32, 4,     1, 0, 0, 0x80 | 32 },
    { FORMAT_ADPCM4, "adpcm4",  4,  0.5,   0, 1, 0, 0x40 | 4 },
    { FORMAT_ADPCM3, "adpcm3",  3,  0.375, 0, 1, 0, 0x40 | 3 },
    { FORMAT_MDCT,   "mdct",    16, 2,     0, 0, 1, 0x20 | 16 },
};

/* ---------------- CRC tables ---------------- */

static uint32_t crc32_table[256];
static uint16_t crc16_table[256];
static int crc_once;

static void init_crc_tables(void)
{
    for (int i = 0; i < 256; i++) {
        uint32_t c = (uint32_t)i;
        for (int k = 0; k < 8; k++)
            c = (c & 1) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
        crc32_table[i] = c;
    }
    for (int i = 0; i < 256; i++) {
        uint32_t crc = (uint32_t)i << 8;
        for (int k = 0; k < 8; k++)
            crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
        crc16_table[i] = (uint16_t)(crc & 0xFFFF);
    }
}

uint32_t ff_dpcm_crc32_update(uint32_t crc, const uint8_t *bytes, size_t len)
{
    if (!crc_once) { crc_once = 1; init_crc_tables(); }
    for (size_t i = 0; i < len; i++)
        crc = crc32_table[(crc ^ bytes[i]) & 0xFF] ^ (crc >> 8);
    return crc;
}

uint32_t ff_dpcm_crc32(const uint8_t *bytes, size_t start, size_t end)
{
    return ff_dpcm_crc32_update(0xFFFFFFFFu, bytes + start, end - start) ^ 0xFFFFFFFFu;
}

uint16_t ff_dpcm_frame_crc16(const uint8_t *frame, size_t total_len, int is24)
{
    const int frame_hdr_size = is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const int crc_offset = frame_hdr_size - 2;
    uint32_t crc = 0xFFFFu;
    if (!crc_once) { crc_once = 1; init_crc_tables(); }
    for (int b = 0; b < crc_offset; b++)
        crc = ((crc << 8) ^ crc16_table[((crc >> 8) ^ frame[b]) & 0xFF]) & 0xFFFF;
    for (size_t b = (size_t)frame_hdr_size; b < total_len; b++)
        crc = ((crc << 8) ^ crc16_table[((crc >> 8) ^ frame[b]) & 0xFF]) & 0xFFFF;
    return (uint16_t)(crc == 0 ? 0xFFFF : crc);
}

/* ---------------- format helpers ---------------- */

int ff_dpcm_calc_frame_payload_bytes(int sample_count, int phys_ch, int format_id)
{
    if (format_id == FORMAT_ADPCM4) {
        int total = sample_count * phys_ch;
        return phys_ch * 4 + ((total + 1) >> 1);
    }
    if (format_id == FORMAT_ADPCM3) {
        int total = sample_count * phys_ch;
        return phys_ch * 4 + ((total * 3 + 7) >> 3);
    }
    return (int)(sample_count * phys_ch * ff_dpcm_format_meta[format_id].bytes_per_sample);
}

int ff_dpcm_get_mdct_bits(int sub_fmt_id)
{
    switch (sub_fmt_id) {
    case FORMAT_ADPCM3: return 3;
    case FORMAT_ADPCM4: return 4;
    case FORMAT_UINT8:  return 8;
    case FORMAT_INT24:  return 24;
    case FORMAT_INT16:
    default:            return 16;
    }
}

int ff_dpcm_resolve_format_str(const char *raw_fmt_in, int bit_depth_opt,
                               int adpcm_opt, int mdct_opt, int auto_opt,
                               int is_float_opt)
{
    char buf[64];
    const char *raw_fmt = raw_fmt_in ? raw_fmt_in : "";
    int is_adpcm_opt, is_explicit_fixed, is_auto_opt;

    if (strlen(raw_fmt) >= sizeof(buf)) return FORMAT_INT16;
    for (size_t i = 0; raw_fmt[i]; i++) {
        char ch = raw_fmt[i];
        buf[i] = (ch >= 'A' && ch <= 'Z') ? (char)(ch - 'A' + 'a') : ch;
        buf[i + 1] = '\0';
    }

    is_adpcm_opt = adpcm_opt || !strncmp(buf, "adpcm", 5) ||
                   !strcmp(buf, "3a") || !strcmp(buf, "4a");
    is_explicit_fixed = !strcmp(buf, "adpcm3") || !strcmp(buf, "3a") || !strcmp(buf, "3bit") ||
                        !strcmp(buf, "adpcm4") || !strcmp(buf, "4a") || !strcmp(buf, "4bit") ||
                        bit_depth_opt == 3 || bit_depth_opt == 4;
    is_auto_opt = auto_opt || !strcmp(buf, "auto") || !strcmp(buf, "adpcm-auto") ||
                  !strcmp(buf, "auto-adpcm") ||
                  (is_adpcm_opt && !is_explicit_fixed);

    if (mdct_opt || !strcmp(buf, "mdct") || !strncmp(buf, "mdct", 4))
        return FORMAT_MDCT;
    if (is_auto_opt) return FORMAT_AUTO;
    if (is_adpcm_opt) {
        if (!strcmp(buf, "adpcm3") || !strcmp(buf, "3a") || !strcmp(buf, "3bit") || bit_depth_opt == 3)
            return FORMAT_ADPCM3;
        return FORMAT_ADPCM4;
    }
    if (!strcmp(buf, "uint8") || !strcmp(buf, "8u") || !strcmp(buf, "u8") ||
        (!buf[0] && bit_depth_opt == 8))
        return FORMAT_UINT8;
    if (!strcmp(buf, "int24") || !strcmp(buf, "24s") || !strcmp(buf, "s24") ||
        (!buf[0] && bit_depth_opt == 24))
        return FORMAT_INT24;
    if (!strcmp(buf, "float32") || !strcmp(buf, "32f") || !strcmp(buf, "f32") || !strcmp(buf, "float") ||
        (bit_depth_opt == 32 && is_float_opt))
        return FORMAT_FLOAT32;
    if (!strcmp(buf, "int32") || !strcmp(buf, "32s") || !strcmp(buf, "s32") ||
        (!buf[0] && bit_depth_opt == 32))
        return FORMAT_INT32;
    return FORMAT_INT16;
}

void ff_dpcm_decode_byte5(uint8_t raw, DPCMByte5Info *out)
{
    memset(out, 0, sizeof(*out));
    if (ff_dpcm_is24_byte5(raw)) {
        int fmt_id = raw & 0x0F;
        const DPCMFormatMeta *m = (fmt_id >= 0 && fmt_id <= 8 &&
                                   ff_dpcm_format_meta[fmt_id].format_id == fmt_id)
                                  ? &ff_dpcm_format_meta[fmt_id]
                                  : &ff_dpcm_format_meta[FORMAT_INT16];
        out->format_id = m->format_id;
        out->bit_depth = m->bit_depth;
        out->bytes_per_sample = m->bytes_per_sample;
        out->is_float = m->is_float;
        out->is_adpcm = m->is_adpcm;
        out->is_mdct = m->is_mdct;
        out->auto_bit_depth = fmt_id == FORMAT_AUTO;
        out->is24 = 1;
        return;
    }
    if (raw == 0) {
        out->format_id = FORMAT_AUTO;
        out->bit_depth = 0;
        out->bytes_per_sample = 2; /* JS _decodeFormatByte auto case */
        out->auto_bit_depth = 1;
        return;
    }
    if (raw == (0x20 | 16)) {
        out->format_id = FORMAT_MDCT;
        out->bit_depth = 16;
        out->bytes_per_sample = 2;
        out->is_mdct = 1;
        return;
    }
    {
        int is_float = (raw & 0x80) != 0;
        int is_adpcm = (raw & 0x40) != 0;
        int bit_depth = raw & 0x3F;
        out->is_float = is_float;
        if (is_adpcm) {
            out->format_id = bit_depth == 3 ? FORMAT_ADPCM3 : FORMAT_ADPCM4;
        } else if (bit_depth == 8 && !is_float) {
            out->format_id = FORMAT_UINT8;
        } else if (bit_depth == 24 && !is_float) {
            out->format_id = FORMAT_INT24;
        } else if (bit_depth == 32 && is_float) {
            out->format_id = FORMAT_FLOAT32;
        } else if (bit_depth == 32 && !is_float) {
            out->format_id = FORMAT_INT32;
        } else {
            out->format_id = FORMAT_INT16;
        }
        out->bit_depth = ff_dpcm_format_meta[out->format_id].bit_depth;
        out->bytes_per_sample = ff_dpcm_format_meta[out->format_id].bytes_per_sample;
        out->is_adpcm = ff_dpcm_format_meta[out->format_id].is_adpcm;
        out->is_mdct = ff_dpcm_format_meta[out->format_id].is_mdct;
    }
}

int ff_dpcm_resolve_frame_format(uint8_t raw_byte4, int fallback_fmt_id,
                                 double *bytes_per_sample_out)
{
    int upper_fmt = (raw_byte4 >> 4) & 0x0F;
    int fmt_id = upper_fmt != FORMAT_AUTO
                 ? upper_fmt
                 : (fallback_fmt_id != FORMAT_AUTO ? fallback_fmt_id : FORMAT_INT16);
    const DPCMFormatMeta *m = (fmt_id >= 0 && fmt_id <= 8) ? &ff_dpcm_format_meta[fmt_id]
                                                           : &ff_dpcm_format_meta[FORMAT_INT16];
    if (bytes_per_sample_out)
        *bytes_per_sample_out = m->bytes_per_sample;
    return m->format_id;
}

/* ---------------- sample read/write ---------------- */

double ff_dpcm_read_sample(const uint8_t *src, int format_id)
{
    switch (format_id) {
    case FORMAT_UINT8:
        return (src[0] - 128) * (1.0 / 128.0);
    case FORMAT_INT24: {
        uint32_t v = src[0] | (src[1] << 8) | (src[2] << 16);
        int32_t val = (int32_t)(v << 8) >> 8;
        return val * (1.0 / 8388608.0);
    }
    case FORMAT_INT32: {
        int32_t v = (int32_t)(src[0] | (src[1] << 8) | (src[2] << 16) | ((uint32_t)src[3] << 24));
        return v * (1.0 / 2147483648.0);
    }
    case FORMAT_FLOAT32: {
        float f;
        memcpy(&f, src, 4);
        /* data is little-endian on all supported targets after AV() load;
           JS reads via DataView LE -- do an explicit LE decode: */
        {
            uint32_t u = src[0] | (src[1] << 8) | (src[2] << 16) | ((uint32_t)src[3] << 24);
            memcpy(&f, &u, 4);
        }
        return isfinite(f) ? f : 0.0f;
    }
    case FORMAT_INT16:
    default: {
        int16_t v = (int16_t)(src[0] | (src[1] << 8));
        return v * (1.0 / 32768.0);
    }
    }
}

int ff_dpcm_write_sample(uint8_t *dst, double sample, int format_id)
{
    double clean = isfinite(sample) ? (double)sample : 0.0;
    double clamped = clean < -1.0 ? -1.0 : clean > 1.0 ? 1.0 : clean;
    switch (format_id) {
    case FORMAT_UINT8: {
        int64_t u8 = ff_dpcm_js_round(clamped * 127.0 + 128.0);
        if (u8 < 0) u8 = 0; else if (u8 > 255) u8 = 255;
        dst[0] = (uint8_t)u8;
        return 1;
    }
    case FORMAT_INT24: {
        int64_t i24 = ff_dpcm_js_round(clamped * 8388607.0);
        if (i24 < -8388608) i24 = -8388608;
        else if (i24 > 8388607) i24 = 8388607;
        dst[0] = (uint8_t)(i24 & 0xFF);
        dst[1] = (uint8_t)((i24 >> 8) & 0xFF);
        dst[2] = (uint8_t)((i24 >> 16) & 0xFF);
        return 3;
    }
    case FORMAT_INT32: {
        int64_t i32 = ff_dpcm_js_round(clamped * 2147483647.0);
        uint32_t u;
        if (i32 < -2147483648LL) i32 = -2147483648LL;
        else if (i32 > 2147483647LL) i32 = 2147483647LL;
        u = (uint32_t)(int32_t)i32;
        dst[0] = u & 0xFF; dst[1] = (u >> 8) & 0xFF;
        dst[2] = (u >> 16) & 0xFF; dst[3] = (u >> 24) & 0xFF;
        return 4;
    }
    case FORMAT_FLOAT32: {
        float f = (float)clean;
        uint32_t u;
        memcpy(&u, &f, 4);
        dst[0] = u & 0xFF; dst[1] = (u >> 8) & 0xFF;
        dst[2] = (u >> 16) & 0xFF; dst[3] = (u >> 24) & 0xFF;
        return 4;
    }
    case FORMAT_INT16:
    default: {
        int64_t i16 = ff_dpcm_js_round(clamped * 32767.0);
        uint16_t u;
        if (i16 < -32768) i16 = -32768;
        else if (i16 > 32767) i16 = 32767;
        u = (uint16_t)(int16_t)i16;
        dst[0] = u & 0xFF; dst[1] = (u >> 8) & 0xFF;
        return 2;
    }
    }
}

/* ---------------- ADPCM ---------------- */

static const int8_t ima_index_table_4[16] = {
    -1, -1, -1, -1, 2, 4, 6, 8,
    -1, -1, -1, -1, 2, 4, 6, 8
};
static const int8_t ima_index_table_3[8] = {
    -1, -1, 1, 2,
    -1, -1, 1, 2
};
static const int16_t ima_step_table[89] = {
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
    19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
    50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
    130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
    337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
    876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
    2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
    5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
    15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
};

static int adpcm_float_to_int16(float v)
{
    double c = isfinite(v) ? (double)v : 0.0;
    int64_t i;
    if (c < -1.0) c = -1.0;
    else if (c > 1.0) c = 1.0;
    i = ff_dpcm_js_round(c * 32767.0);
    if (i < -32768) i = -32768;
    else if (i > 32767) i = 32767;
    return (int)i;
}

static int adpcm_init_step_idx(const float *samples, int len)
{
    int look = len < 8 ? len : 8;
    int max_diff = 0;
    int prev = adpcm_float_to_int16(samples[0]);
    int idx = 0;
    for (int k = 1; k < look; k++) {
        int cur = adpcm_float_to_int16(samples[k]);
        int d = cur > prev ? cur - prev : prev - cur;
        if (d > max_diff) max_diff = d;
        prev = cur;
    }
    {
        int target_step = max_diff >> 1;
        while (idx < 88 && ima_step_table[idx] < target_step) idx++;
    }
    return idx;
}

int ff_dpcm_encode_adpcm_block(uint8_t *dst, int byte_offset,
                               const float *samples_l, const float *samples_r,
                               int count, int is_stereo, int is3bit)
{
    int pred_l = adpcm_float_to_int16(samples_l[0]);
    int idx_l = adpcm_init_step_idx(samples_l, count);
    int ptr = byte_offset;
    int pred_r = 0, idx_r = 0;

    dst[ptr] = (uint8_t)(pred_l & 0xFF);
    dst[ptr + 1] = (uint8_t)((pred_l >> 8) & 0xFF);
    dst[ptr + 2] = (uint8_t)(idx_l & 0xFF);
    dst[ptr + 3] = 0;
    ptr += 4;

    if (is_stereo) {
        pred_r = adpcm_float_to_int16(samples_r[0]);
        idx_r = adpcm_init_step_idx(samples_r, count);
        dst[ptr] = (uint8_t)(pred_r & 0xFF);
        dst[ptr + 1] = (uint8_t)((pred_r >> 8) & 0xFF);
        dst[ptr + 2] = (uint8_t)(idx_r & 0xFF);
        dst[ptr + 3] = 0;
        ptr += 4;
    }

    if (!is3bit) {
        int pending = -1;
        for (int n = 0; n < count; n++) {
            int target = adpcm_float_to_int16(samples_l[n]);
            int code, step, diff, diffq;
            /* encodeSample4 L */
            step = ima_step_table[idx_l];
            diff = target - pred_l;
            code = 0;
            if (diff < 0) { code = 8; diff = -diff; }
            diffq = step >> 3;
            if (diff >= step) { code |= 4; diff -= step; diffq += step; }
            if (diff >= (step >> 1)) { code |= 2; diff -= (step >> 1); diffq += (step >> 1); }
            if (diff >= (step >> 2)) { code |= 1; diffq += (step >> 2); }
            pred_l += (code & 8) ? -diffq : diffq;
            if (pred_l > 32767) pred_l = 32767;
            else if (pred_l < -32768) pred_l = -32768;
            idx_l += ima_index_table_4[code];
            if (idx_l < 0) idx_l = 0; else if (idx_l > 88) idx_l = 88;
            code &= 0x0F;

            if (pending < 0) {
                pending = code;
            } else {
                dst[ptr++] = (uint8_t)(pending | (code << 4));
                pending = -1;
            }

            if (is_stereo) {
                int target_r = adpcm_float_to_int16(samples_r[n]);
                int code_r, step_r, diff_r, diffq_r;
                step_r = ima_step_table[idx_r];
                diff_r = target_r - pred_r;
                code_r = 0;
                if (diff_r < 0) { code_r = 8; diff_r = -diff_r; }
                diffq_r = step_r >> 3;
                if (diff_r >= step_r) { code_r |= 4; diff_r -= step_r; diffq_r += step_r; }
                if (diff_r >= (step_r >> 1)) { code_r |= 2; diff_r -= (step_r >> 1); diffq_r += (step_r >> 1); }
                if (diff_r >= (step_r >> 2)) { code_r |= 1; diffq_r += (step_r >> 2); }
                pred_r += (code_r & 8) ? -diffq_r : diffq_r;
                if (pred_r > 32767) pred_r = 32767;
                else if (pred_r < -32768) pred_r = -32768;
                idx_r += ima_index_table_4[code_r];
                if (idx_r < 0) idx_r = 0; else if (idx_r > 88) idx_r = 88;
                code_r &= 0x0F;
                if (pending < 0) {
                    pending = code_r;
                } else {
                    dst[ptr++] = (uint8_t)(pending | (code_r << 4));
                    pending = -1;
                }
            }
        }
        if (pending >= 0) dst[ptr++] = (uint8_t)pending;
    } else {
        uint32_t bit_acc = 0;
        int bit_count = 0;
        for (int n = 0; n < count; n++) {
            int code, step, diff, diffq, target;
            /* L */
            target = adpcm_float_to_int16(samples_l[n]);
            step = ima_step_table[idx_l];
            diff = target - pred_l;
            code = 0;
            if (diff < 0) { code = 4; diff = -diff; }
            diffq = step >> 2;
            if (diff >= step) { code |= 2; diff -= step; diffq += step; }
            if (diff >= (step >> 1)) { code |= 1; diffq += (step >> 1); }
            pred_l += (code & 4) ? -diffq : diffq;
            if (pred_l > 32767) pred_l = 32767;
            else if (pred_l < -32768) pred_l = -32768;
            idx_l += ima_index_table_3[code];
            if (idx_l < 0) idx_l = 0; else if (idx_l > 88) idx_l = 88;
            code &= 0x07;
            bit_acc |= (uint32_t)code << bit_count;
            bit_count += 3;
            while (bit_count >= 8) {
                dst[ptr++] = (uint8_t)(bit_acc & 0xFF);
                bit_acc >>= 8;
                bit_count -= 8;
            }
            if (is_stereo) {
                int target_r = adpcm_float_to_int16(samples_r[n]);
                int code_r, step_r, diff_r, diffq_r;
                step_r = ima_step_table[idx_r];
                diff_r = target_r - pred_r;
                code_r = 0;
                if (diff_r < 0) { code_r = 4; diff_r = -diff_r; }
                diffq_r = step_r >> 2;
                if (diff_r >= step_r) { code_r |= 2; diff_r -= step_r; diffq_r += step_r; }
                if (diff_r >= (step_r >> 1)) { code_r |= 1; diffq_r += (step_r >> 1); }
                pred_r += (code_r & 4) ? -diffq_r : diffq_r;
                if (pred_r > 32767) pred_r = 32767;
                else if (pred_r < -32768) pred_r = -32768;
                idx_r += ima_index_table_3[code_r];
                if (idx_r < 0) idx_r = 0; else if (idx_r > 88) idx_r = 88;
                code_r &= 0x07;
                bit_acc |= (uint32_t)code_r << bit_count;
                bit_count += 3;
                while (bit_count >= 8) {
                    dst[ptr++] = (uint8_t)(bit_acc & 0xFF);
                    bit_acc >>= 8;
                    bit_count -= 8;
                }
            }
        }
        if (bit_count > 0) dst[ptr++] = (uint8_t)(bit_acc & 0xFF);
    }
    return ptr;
}

void ff_dpcm_decode_adpcm_block(const uint8_t *src, int payload_offset,
                                float *dst_l, float *dst_r, int count,
                                int channel_mode, int is3bit)
{
    const int is_stereo = channel_mode != CH_MONO;
    const int is_joint_ms = channel_mode == CH_JOINT_MS;
    int pred_l = (int16_t)(src[payload_offset] | (src[payload_offset + 1] << 8));
    int idx_l = src[payload_offset + 2];
    int ptr = payload_offset + 4;
    int pred_r = 0, idx_r = 0;

    if (idx_l > 88) idx_l = 88;
    if (is_stereo) {
        pred_r = (int16_t)(src[ptr] | (src[ptr + 1] << 8));
        idx_r = src[ptr + 2];
        if (idx_r > 88) idx_r = 88;
        ptr += 4;
    }

    if (!is3bit) {
        int cur_byte = 0, has_high = 0;
        for (int i = 0; i < count; i++) {
            float s0, s1 = 0.0f;
            int code;
            /* next nibble L */
            if (!has_high) { cur_byte = src[ptr++]; has_high = 1; code = cur_byte & 0x0F; }
            else { has_high = 0; code = (cur_byte >> 4) & 0x0F; }
            {
                int step = ima_step_table[idx_l];
                int diffq = (step >> 3) + ((code & 4) ? step : 0) +
                            ((code & 2) ? (step >> 1) : 0) + ((code & 1) ? (step >> 2) : 0);
                pred_l += (code & 8) ? -diffq : diffq;
                if (pred_l > 32767) pred_l = 32767;
                else if (pred_l < -32768) pred_l = -32768;
                idx_l += ima_index_table_4[code & 0x0F];
                if (idx_l < 0) idx_l = 0; else if (idx_l > 88) idx_l = 88;
                s0 = (float)(pred_l * (1.0 / 32768.0));
            }
            if (!is_stereo) {
                dst_l[i + 8] = s0;
                dst_r[i + 8] = s0;
                continue;
            }
            if (!has_high) { cur_byte = src[ptr++]; has_high = 1; code = cur_byte & 0x0F; }
            else { has_high = 0; code = (cur_byte >> 4) & 0x0F; }
            {
                int step = ima_step_table[idx_r];
                int diffq = (step >> 3) + ((code & 4) ? step : 0) +
                            ((code & 2) ? (step >> 1) : 0) + ((code & 1) ? (step >> 2) : 0);
                pred_r += (code & 8) ? -diffq : diffq;
                if (pred_r > 32767) pred_r = 32767;
                else if (pred_r < -32768) pred_r = -32768;
                idx_r += ima_index_table_4[code & 0x0F];
                if (idx_r < 0) idx_r = 0; else if (idx_r > 88) idx_r = 88;
                s1 = (float)(pred_r * (1.0 / 32768.0));
            }
            if (is_joint_ms) {
                dst_l[i + 8] = s0 + s1;
                dst_r[i + 8] = s0 - s1;
            } else {
                dst_l[i + 8] = s0;
                dst_r[i + 8] = s1;
            }
        }
    } else {
        uint32_t bit_acc = 0;
        int bit_count = 0;
        for (int i = 0; i < count; i++) {
            float s0, s1 = 0.0f;
            int code;
            while (bit_count < 3) {
                bit_acc |= (uint32_t)src[ptr++] << bit_count;
                bit_count += 8;
            }
            code = (int)(bit_acc & 0x07);
            bit_acc >>= 3;
            bit_count -= 3;
            {
                int step = ima_step_table[idx_l];
                int diffq = (step >> 2) + ((code & 2) ? step : 0) + ((code & 1) ? (step >> 1) : 0);
                pred_l += (code & 4) ? -diffq : diffq;
                if (pred_l > 32767) pred_l = 32767;
                else if (pred_l < -32768) pred_l = -32768;
                idx_l += ima_index_table_3[code & 0x07];
                if (idx_l < 0) idx_l = 0; else if (idx_l > 88) idx_l = 88;
                s0 = (float)(pred_l * (1.0 / 32768.0));
            }
            if (!is_stereo) {
                dst_l[i + 8] = s0;
                dst_r[i + 8] = s0;
                continue;
            }
            while (bit_count < 3) {
                bit_acc |= (uint32_t)src[ptr++] << bit_count;
                bit_count += 8;
            }
            code = (int)(bit_acc & 0x07);
            bit_acc >>= 3;
            bit_count -= 3;
            {
                int step = ima_step_table[idx_r];
                int diffq = (step >> 2) + ((code & 2) ? step : 0) + ((code & 1) ? (step >> 1) : 0);
                pred_r += (code & 4) ? -diffq : diffq;
                if (pred_r > 32767) pred_r = 32767;
                else if (pred_r < -32768) pred_r = -32768;
                idx_r += ima_index_table_3[code & 0x07];
                if (idx_r < 0) idx_r = 0; else if (idx_r > 88) idx_r = 88;
                s1 = (float)(pred_r * (1.0 / 32768.0));
            }
            if (is_joint_ms) {
                dst_l[i + 8] = s0 + s1;
                dst_r[i + 8] = s0 - s1;
            } else {
                dst_l[i + 8] = s0;
                dst_r[i + 8] = s1;
            }
        }
    }
}

/* ---------------- sinc table ---------------- */

static float *sinc_table_global;
static int sinc_once;

static double bessel_i0(double x)
{
    double sum = 1.0, term = 1.0;
    double y = 0.25 * x * x;
    for (int k = 1; k <= 20; k++) {
        term *= y / ((double)k * k);
        sum += term;
        if (term < 1e-12 * sum) break;
    }
    return sum;
}

/* sin() of the sinc-table arguments, evaluated in long double with a
 * three-part Cody-Waite pi/2 reduction. This reproduces the JS
 * (V8 fdlibm) results bit-for-bit after the final Float32 rounding,
 * including the near-zero residues at integer multiples of pi where
 * the platform libm sin() differs by ~1e-4 relative. */
static double dynpcm_sin_pi_arg(double x)
{
    static long double p1, p2, p3;
    static volatile int parts_init = 0;
    long double xd, r, r2;
    long long n;
    int q;
    long double s, c;
    if (!parts_init) {
        /* pi/2 = d0 + d1 + d2 exactly (hex doubles; d1 is fdlibm pio2_lo) */
        union { double d; uint64_t u; } v;
        long double rem, d0, d1, d2;
        v.u = 0x3FF921FB54442D18ULL; d0 = (long double)v.d;
        v.u &= ~(uint64_t)0xFFFFFFFFu;
        p1 = (long double)v.d;
        v.u = 0x3C91A62633145C07ULL; d1 = (long double)v.d;
        v.u = 0xB91F1976B7ED8FBCULL; d2 = (long double)v.d;
        rem = d0 - p1 + d1 + d2;
        v.d = (double)rem;
        v.u &= ~(uint64_t)0xFFFFFFFFu;
        p2 = (long double)v.d;
        p3 = rem - p2;
        parts_init = 1;
    }
    xd = (long double)x;
    n = llrintl(xd / (p1 + p2 + p3));
    r = xd - (long double)n * p1;
    r -= (long double)n * p2;
    r -= (long double)n * p3;
    q = (int)(n & 3);
    if (q < 0) q += 4;
    r2 = r * r;
    /* sin(r), cos(r) Taylor series, |r| <= pi/4 */
    s = r;
    {
        long double term = r;
        int k;
        for (k = 1; k <= 9; k++) {
            term *= -r2 / ((2.0L * k) * (2.0L * k + 1.0L));
            s += term;
        }
    }
    c = 1.0L;
    {
        long double term = 1.0L;
        int k;
        for (k = 1; k <= 9; k++) {
            term *= -r2 / ((2.0L * k - 1.0L) * (2.0L * k));
            c += term;
        }
    }
    switch (q) {
    case 0:  return (double)s;
    case 1:  return (double)c;
    case 2:  return (double)(-s);
    default: return (double)(-c);
    }
}

static void init_sinc_table(void)
{
    const int phases = 1024, taps = 16, half_taps = 8;
    const double beta = 6.5;
    double inv_i0 = 1.0 / bessel_i0(beta);
    sinc_table_global = ff_dpcm_mallocz_array(phases * taps, sizeof(float));
    if (!sinc_table_global) return;
    for (int p = 0; p < phases; p++) {
        double mu = (double)p / phases;
        int row = p * taps;
        double weight_sum = 0.0;
        for (int k = 0; k < taps; k++) {
            double tap_dist = (k - 7) - mu;
            double norm_dist = tap_dist / half_taps;
            double sinc_val, kaiser, w;
            if (norm_dist <= -1.0 || norm_dist >= 1.0) {
                sinc_table_global[row + k] = 0.0f;
                continue;
            }
            sinc_val = fabs(tap_dist) < 1e-9 ? 1.0 : dynpcm_sin_pi_arg(M_PI * tap_dist) / (M_PI * tap_dist);
            kaiser = bessel_i0(beta * sqrt(fmax(0.0, 1.0 - norm_dist * norm_dist))) * inv_i0;
            w = sinc_val * kaiser;
            sinc_table_global[row + k] = (float)w;
            weight_sum += w;
        }
        {
            double inv_sum = weight_sum != 0.0 ? 1.0 / weight_sum : 1.0;
            for (int k = 0; k < taps; k++)
                sinc_table_global[row + k] = (float)(sinc_table_global[row + k] * inv_sum);
        }
    }
}

const float *ff_dpcm_sinc_table(void)
{
    if (!sinc_once) { sinc_once = 1; init_sinc_table(); }
    return sinc_table_global;
}

/* ---------------- frame header ---------------- */

void ff_dpcm_parse_frame_header(const uint8_t *p, int is24, DPCMFrameHeader *h)
{
    const int rate_bytes = is24 ? 3 : 2;
    h->sync = (uint16_t)(p[0] | (p[1] << 8));
    h->active_rate = ff_dpcm_read_rate(p + 2, is24);
    h->raw_byte4 = p[2 + rate_bytes];
    h->upper_fmt = (h->raw_byte4 >> 4) & 0x0F;
    h->channel_mode = h->raw_byte4 & 0x0F;
    h->sample_count = (uint32_t)p[3 + rate_bytes] |
                      ((uint32_t)p[4 + rate_bytes] << 8) |
                      ((uint32_t)p[5 + rate_bytes] << 16) |
                      ((uint32_t)p[6 + rate_bytes] << 24);
    h->missing_u16 = (uint16_t)(p[7 + rate_bytes] | (p[8 + rate_bytes] << 8));
    h->missing_samples = (int16_t)h->missing_u16;
    h->overlap = p[9 + rate_bytes];
    h->crc16 = (uint16_t)(p[10 + rate_bytes] | (p[11 + rate_bytes] << 8));
}

static uint32_t read_be32(const uint8_t *p)
{
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

void ff_dpcm_validate_frame(const uint8_t *buf, int avail, int offset,
                            int base_rate, int fallback_fmt, int is24,
                            int max_input_samples, DPCMFrameCheck *res)
{
    const int frame_hdr_size = is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const int info_payload_size = is24 ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;
    DPCMFrameHeader h;
    int is_mdct_stream, payload_bytes, total_bytes;
    double bps = 0.0;
    int fmt_id;

    memset(res, 0, sizeof(*res));
    res->header_size = frame_hdr_size;

    if (offset + frame_hdr_size > avail) {
        res->incomplete = 1;
        return;
    }
    ff_dpcm_parse_frame_header(buf + offset, is24, &h);
    if (h.sync != FRAME_SYNC) return;

    /* INFO system frame */
    if (h.active_rate == 0 && h.channel_mode == CH_INFO) {
        if ((int)h.sample_count < info_payload_size || h.sample_count > 4096) return;
        if (offset + frame_hdr_size + (int)h.sample_count > avail) {
            res->incomplete = 1;
            return;
        }
        if (read_be32(buf + offset + frame_hdr_size) != INFO_MAGIC) return;
        res->valid = 1;
        res->is_system = 1;
        res->is_info = 1;
        res->total_bytes = frame_hdr_size + (int)h.sample_count;
        res->sample_count = h.sample_count;
        return;
    }

    /* META system frame */
    if (h.active_rate == 0 && h.channel_mode == CH_META) {
        if (h.sample_count < 16 || h.sample_count > 67108864u) return;
        total_bytes = frame_hdr_size + (int)h.sample_count;
        if (offset + total_bytes > avail) {
            res->incomplete = 1;
            res->total_bytes = total_bytes;
            return;
        }
        if (read_be32(buf + offset + frame_hdr_size) != META_MAGIC) return;
        if (h.crc16 != 0 &&
            ff_dpcm_frame_crc16(buf + offset, (size_t)total_bytes, is24) != h.crc16)
            return;
        res->valid = 1;
        res->is_system = 1;
        res->is_meta = 1;
        res->total_bytes = total_bytes;
        res->sample_count = h.sample_count;
        return;
    }

    if ((int)h.active_rate < 256 || (int)h.active_rate > base_rate) return;
    if (h.channel_mode != CH_MONO && h.channel_mode != CH_STEREO_LR &&
        h.channel_mode != CH_JOINT_MS) return;
    if (h.upper_fmt > FORMAT_MDCT) return;
    if (h.sample_count == 0 || (int)h.sample_count > max_input_samples) return;

    is_mdct_stream = h.upper_fmt == FORMAT_MDCT ||
                     (h.upper_fmt == FORMAT_AUTO && fallback_fmt == FORMAT_MDCT);
    if (is_mdct_stream) {
        if (h.sample_count < 128 || h.sample_count > 4096 ||
            (h.sample_count & (h.sample_count - 1)) != 0)
            return;
        if (h.missing_u16 < 6) return;
        payload_bytes = h.missing_u16;
    } else {
        int max_allowed_missing = (int)ceil((double)base_rate / (double)h.active_rate) + 2;
        int phys_ch;
        if (max_allowed_missing < 64) max_allowed_missing = 64;
        if (abs(h.missing_samples) > max_allowed_missing) return;
        fmt_id = ff_dpcm_resolve_frame_format(h.raw_byte4, fallback_fmt, &bps);
        phys_ch = h.channel_mode == CH_MONO ? 1 : 2;
        payload_bytes = ff_dpcm_calc_frame_payload_bytes((int)h.sample_count, phys_ch, fmt_id);
    }

    fmt_id = ff_dpcm_resolve_frame_format(h.raw_byte4, fallback_fmt, &bps);
    if (is_mdct_stream) fmt_id = FORMAT_MDCT;
    total_bytes = frame_hdr_size + payload_bytes;

    if (offset + total_bytes > avail) {
        res->incomplete = 1;
        res->total_bytes = total_bytes;
        return;
    }
    if (h.crc16 != 0 &&
        ff_dpcm_frame_crc16(buf + offset, (size_t)total_bytes, is24) != h.crc16)
        return;

    res->valid = 1;
    res->total_bytes = total_bytes;
    res->active_rate = h.active_rate;
    res->channel_mode = h.channel_mode;
    res->format_id = fmt_id;
    res->bytes_per_sample = bps;
    res->sample_count = h.sample_count;
    res->missing_samples = is_mdct_stream ? (int)h.missing_u16 : (int)h.missing_samples;
    res->overlap_samples = h.overlap;
}

long ff_dpcm_scan_next_valid(const uint8_t *buf, int start, int avail,
                             int base_rate, int fallback_fmt, int is24,
                             int max_input_samples)
{
    const int frame_hdr_size = is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const int max_scan = avail - frame_hdr_size;
    DPCMFrameCheck chk;
    for (int pos = start + 1; pos <= max_scan; pos++) {
        if (buf[pos] == 0x55 && buf[pos + 1] == 0xAA) {
            ff_dpcm_validate_frame(buf, avail, pos, base_rate, fallback_fmt,
                                   is24, max_input_samples, &chk);
            if (chk.valid || chk.incomplete)
                return pos;
        }
    }
    return -1;
}
