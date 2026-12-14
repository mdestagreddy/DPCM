/*
 * Dynamic PCM (.dpcm) codec -- shared definitions.
 *
 * Port of javascript/dpcm.js (DPCMEncoder / DPCMDecoder / PureMDCTCore /
 * DPCMRangeCoder) to libavcodec. Byte-compatible with the JS implementation:
 * all Float32Array buffers of the original are float here, while scalar
 * arithmetic is performed in double (JS numbers), mirroring the original
 * rounding at every store.
 */

#ifndef DPCM_H
#define DPCM_H

#include <errno.h>
#include <math.h>
#include <stddef.h>
#include <stdint.h>

#include <stdlib.h>
#include <string.h>

/* Minimal allocator shims replacing libavutil/mem.h */
#ifndef av_always_inline
#if defined(__GNUC__) || defined(__clang__)
#define av_always_inline inline __attribute__((always_inline))
#else
#define av_always_inline inline
#endif
#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif
#endif
#define AVERROR(e) (-(e))
#define AVERROR_INVALIDDATA (-(EINVAL))
static av_always_inline void *ff_dpcm_mallocz_array(size_t n, size_t sz)
{
    return calloc(n ? n : 1, sz ? sz : 1);
}
#define av_malloc_array(n, sz) malloc((size_t)(n) * (size_t)(sz))
#define av_realloc_array(p, n, sz) realloc((p), (size_t)(n) * (size_t)(sz))
#define av_mallocz(n) calloc(1, (n) ? (n) : 1)
#define av_freep(p) do { free(*(p)); *(p) = NULL; } while (0)
#ifndef FFMIN
#define FFMIN(a, b) ((a) > (b) ? (b) : (a))
#endif
#ifndef FFMAX
#define FFMAX(a, b) ((a) < (b) ? (b) : (a))
#endif



#define DPCM_MAGIC      0x4450434DU
#define INFO_MAGIC      0x494E464FU
#define META_MAGIC      0x4D455441U
#define DPCM_VERSION    1
#define META_SCHEMA_VERSION 1
#define FRAME_SYNC      0xAA55U
#define LIVE_STREAM_FRAME_COUNT 0xFFFFFFFFU

#define GLOBAL_HEADER_SIZE_16 12
#define GLOBAL_HEADER_SIZE_24 13
#define FRAME_HEADER_SIZE_16  14
#define FRAME_HEADER_SIZE_24  15
#define INFO_PAYLOAD_SIZE_16  64
#define INFO_PAYLOAD_SIZE_24  67

#define RATE_24BIT_MASK 0xC0

enum {
    FORMAT_AUTO = 0,
    FORMAT_UINT8,
    FORMAT_INT16,
    FORMAT_INT24,
    FORMAT_INT32,
    FORMAT_FLOAT32,
    FORMAT_ADPCM4,
    FORMAT_ADPCM3,
    FORMAT_MDCT,
};

enum {
    CH_INFO = 0,
    CH_MONO,
    CH_STEREO_LR,
    CH_JOINT_MS,
    CH_META,
};

typedef struct DPCMFormatMeta {
    int          format_id;
    const char  *sample_format;
    int          bit_depth;
    double       bytes_per_sample;
    int          is_float;
    int          is_adpcm;
    int          is_mdct;
    uint8_t      header_byte5;
} DPCMFormatMeta;

extern const DPCMFormatMeta ff_dpcm_format_meta[9];

uint32_t ff_dpcm_crc32(const uint8_t *bytes, size_t start, size_t end);
/* Unfinalized CRC32 running state (start with 0xFFFFFFFF, XOR at the end). */
uint32_t ff_dpcm_crc32_update(uint32_t crc, const uint8_t *bytes, size_t len);
uint16_t ff_dpcm_frame_crc16(const uint8_t *frame, size_t total_len, int is24);

/* JS Math.round(): floor(x + 0.5) (rounds half towards +infinity). */
static av_always_inline int64_t ff_dpcm_js_round(double x)
{
    double y = x + 0.5;
    int64_t i = (int64_t)y; /* truncates towards zero */
    if ((double)i > y)
        i--;
    return i;
}

static av_always_inline float ff_dpcm_sanitize(float v)
{
    return isfinite(v) ? v : 0.0f;
}

/* Little-endian sample-rate fields (2 or 3 bytes). */
static av_always_inline uint32_t ff_dpcm_read_rate(const uint8_t *p, int is24)
{
    if (is24)
        return p[0] | (p[1] << 8) | (p[2] << 16);
    return p[0] | (p[1] << 8);
}

static av_always_inline void ff_dpcm_write_rate(uint8_t *p, uint32_t val, int is24)
{
    if (is24) {
        p[0] = val & 0xFF;
        p[1] = (val >> 8) & 0xFF;
        p[2] = (val >> 16) & 0xFF;
    } else {
        p[0] = val & 0xFF;
        p[1] = (val >> 8) & 0xFF;
    }
}

static av_always_inline int ff_dpcm_is24_byte5(uint8_t raw)
{
    return (raw & RATE_24BIT_MASK) == RATE_24BIT_MASK;
}

int ff_dpcm_calc_frame_payload_bytes(int sample_count, int phys_ch, int format_id);
int ff_dpcm_get_mdct_bits(int sub_fmt_id);

/* Resolve a sample_format string (JS resolveSampleFormat, string form). */
int ff_dpcm_resolve_format_str(const char *raw_fmt, int bit_depth_opt,
                               int adpcm_opt, int mdct_opt, int auto_opt,
                               int float_opt);

/* Global-header byte-5 decode (JS _decodeFormatByte). */
typedef struct DPCMByte5Info {
    int format_id;
    int bit_depth;
    double bytes_per_sample;
    int is_float;
    int is_adpcm;
    int is_mdct;
    int auto_bit_depth;
    int is24;
} DPCMByte5Info;

void ff_dpcm_decode_byte5(uint8_t raw, DPCMByte5Info *out);
/* Frame byte-4 resolve (JS _resolveFrameFormat): returns format id. */
int ff_dpcm_resolve_frame_format(uint8_t raw_byte4, int fallback_fmt_id,
                                 double *bytes_per_sample_out);

/* Sample read/write, bit-exact with JS _readSample/_writeSample. */
double ff_dpcm_read_sample(const uint8_t *src, int format_id);
int   ff_dpcm_write_sample(uint8_t *dst, double sample, int format_id);

/* IMA ADPCM blocks (JS _encodeAdpcmBlock / _decodeAdpcmBlock). */
int ff_dpcm_encode_adpcm_block(uint8_t *dst, int byte_offset,
                               const float *samples_l, const float *samples_r,
                               int count, int is_stereo, int is3bit);
void ff_dpcm_decode_adpcm_block(const uint8_t *src, int payload_offset,
                                float *dst_l, float *dst_r, int count,
                                int channel_mode, int is3bit);

/* 16-tap Kaiser sinc polyphase table (1024 phases x 16 taps), built once. */
const float *ff_dpcm_sinc_table(void);

/* ---------------- frame header ---------------- */

typedef struct DPCMFrameHeader {
    uint16_t sync;
    uint32_t active_rate;
    uint8_t  raw_byte4;      /* (explicit fmt << 4) | channel mode */
    int      upper_fmt;
    int      channel_mode;
    uint32_t sample_count;   /* inSampleCount (samples, or payload for sys) */
    int16_t  missing_samples;
    uint16_t missing_u16;    /* same field read unsigned (MDCT payload len) */
    uint8_t  overlap;        /* overlap samples, or MDCT ext byte */
    uint16_t crc16;
} DPCMFrameHeader;

void ff_dpcm_parse_frame_header(const uint8_t *p, int is24, DPCMFrameHeader *h);

typedef struct DPCMFrameCheck {
    int valid;
    int incomplete;
    int is_system;
    int is_info;
    int is_meta;
    int header_size;
    int total_bytes;
    uint32_t active_rate;
    int channel_mode;
    int format_id;
    double bytes_per_sample;
    uint32_t sample_count;
    int missing_samples;
    int overlap_samples;
} DPCMFrameCheck;

/* JS _validateFrameHeader on buf[0..avail) at offset. */
void ff_dpcm_validate_frame(const uint8_t *buf, int avail, int offset,
                            int base_rate, int fallback_fmt, int is24,
                            int max_input_samples, DPCMFrameCheck *res);

/* Scan buf[avail) from start+1 for the next valid frame (JS resync). */
long ff_dpcm_scan_next_valid(const uint8_t *buf, int start, int avail,
                             int base_rate, int fallback_fmt, int is24,
                             int max_input_samples);

/* PureMDCTCore + range coder live in dynpcm_mdct.h */
#include "dynpcm_mdct.h"

#endif /* DPCM_H */
