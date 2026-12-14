/*
 * Dynamic PCM (.dpcm) decoder -- standalone native API.
 * Byte-compatible with javascript/dpcm.js DPCMDecoder (scalar path).
 */
#ifndef DPCM_DEC_H
#define DPCM_DEC_H

#include "dpcm.h"

typedef struct DPCMDecoder DPCMDecoder;

typedef struct DPCMDecConfig {
    int suppress_noise;            /* default 1 */
    uint32_t info_total_output;    /* from INFO frame; 0 = unknown/no trim */
} DPCMDecConfig;

void dpcm_dec_config_defaults(DPCMDecConfig *cfg);

/* global_header: the 12/13-byte .dpcm global header (may be NULL for
   defaults: int16, 48000 Hz — packets will still be validated). */
DPCMDecoder *dpcm_decoder_create(const DPCMDecConfig *cfg,
                                 const uint8_t *global_header, int header_len);
void dpcm_decoder_destroy(DPCMDecoder *dec);
void dpcm_decoder_reset(DPCMDecoder *dec);

/* Decode one frame packet. On return the outL/outR pointers (via the
   out parameters) reference internal buffers holding *samples stereo
   float samples (valid until the next call). Returns 0 on success
   (samples may be 0 for priming/system/invalid frames), <0 on
   allocation failure. */
int dpcm_decoder_decode(DPCMDecoder *dec, const uint8_t *frame, int len,
                        const float **out_l, const float **out_r, int *samples);

int dpcm_decoder_base_rate(const DPCMDecoder *dec);
int dpcm_decoder_is24(const DPCMDecoder *dec);
int dpcm_decoder_frame_header_size(const DPCMDecoder *dec);
int dpcm_decoder_global_format_id(const DPCMDecoder *dec);

#endif /* DPCM_DEC_H */
