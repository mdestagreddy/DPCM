/*
 * Dynamic PCM (.dpcm) encoder -- standalone native API.
 * Byte-compatible with javascript/dpcm.js DPCMEncoder.
 */
#ifndef DPCM_ENC_H
#define DPCM_ENC_H

#include "dpcm.h"

typedef struct DPCMEncoder DPCMEncoder;

typedef struct DPCMOutFrame {
    uint8_t *data;
    int len;
    int64_t pts;     /* cumulative core samples (base-rate domain) */
    int64_t duration; /* core samples in this frame */
} DPCMOutFrame;

typedef struct DPCMEncConfig {
    int sample_rate;               /* required, e.g. 48000 */
    int channels;                  /* 1 or 2 */
    const char *sample_format;     /* NULL/"int16" = default */
    double max_bitrate_kbps;       /* 0 = unlimited */
    int frame_mode_fixed;          /* frameMode: 0 auto, 1 fixed */
    int fixed_frame_size;          /* default 1024 */
    int min_frame_size;            /* default 256 */
    int max_frame_size;            /* default 2048 */
    int overlap_samples;           /* default 64 */
    int enable_crc16;              /* default 1 */
    int min_sample_rate;           /* default 1000 */
    double nyquist_headroom;       /* default 2.22 */
    double stereo_threshold;       /* default 0.015 */
    int release_time_ms;           /* default 65 */
    int stereo_mode;               /* 0 auto, 1 joint, 2 lr */
    int psychoacoustic;            /* default 1 */
    int intensity_stereo;          /* default 1 */
    int allow_format_switch;       /* default 0 */
    int bit_reservoir;             /* default 1 */
    int mdct_block_size;           /* 0 = auto */
    int min_bit_depth;             /* 0 = default */
    int max_bit_depth;             /* 0 = default */
    int allow_float32;             /* default 1 */
    const char *encoder_tag;       /* NULL = "DPCM v1.1" (same as FFmpeg port) */
} DPCMEncConfig;

void dpcm_enc_config_defaults(DPCMEncConfig *cfg);

DPCMEncoder *dpcm_encoder_create(const DPCMEncConfig *cfg);
void dpcm_encoder_destroy(DPCMEncoder *enc);

/* Feed interleaved-planar float samples (l/r arrays of n samples each;
   r may be NULL for mono). Produced frames are returned in a malloc'd
   array (free with dpcm_frames_free). */
int dpcm_encoder_write(DPCMEncoder *enc, const float *l, const float *r, int n,
                       DPCMOutFrame **out, int *out_count);
int dpcm_encoder_finish(DPCMEncoder *enc, DPCMOutFrame **out, int *out_count);
void dpcm_frames_free(DPCMOutFrame *frames, int count);

/* Geometry for the container writer. */
int dpcm_encoder_global_header_size(const DPCMEncoder *enc);
int dpcm_encoder_frame_header_size(const DPCMEncoder *enc);
int dpcm_encoder_info_payload_size(const DPCMEncoder *enc);
int dpcm_encoder_base_rate(const DPCMEncoder *enc);
int dpcm_encoder_is24(const DPCMEncoder *enc);
uint8_t dpcm_encoder_header_byte5(const DPCMEncoder *enc);
const char *dpcm_encoder_tag(const DPCMEncoder *enc);
/* INFO flags byte without the hasMetadata bit (file layer ORs 0x40). */
uint8_t dpcm_encoder_info_flags(const DPCMEncoder *enc);

#endif /* DPCM_ENC_H */
