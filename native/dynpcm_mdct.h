/*
 * Pure MDCT engine + range coder used by the Dynamic PCM codec.
 * Declarations shared between dynpcmenc.c / dynpcmdec.c and dynpcm_mdct.c.
 */

#ifndef DPCM_MDCT_H
#define DPCM_MDCT_H

#include <stdint.h>

/* MDCT block types */
enum {
    MDCT_BLOCK_LONG = 0,
    MDCT_BLOCK_START,
    MDCT_BLOCK_SHORT,
    MDCT_BLOCK_STOP,
};

#define DPCM_SFB_COUNT 22

/* ---------------- range coder ---------------- */

typedef struct DPCMRangeCoder {
    int alphabet_size;
    uint16_t freq0[256], bit0[257];
    uint16_t freq1[256], bit1[257];
    uint16_t *freq, *bit;
    int total_freq0, total_freq1;
    int total_freq;
    int active_ctx;

    uint32_t low, range, code;
    int decode_ptr;
} DPCMRangeCoder;

void ff_dpcm_rc_init(DPCMRangeCoder *rc);
void ff_dpcm_rc_begin_encode(DPCMRangeCoder *rc, int alphabet_size);
int  ff_dpcm_rc_encode_symbol(DPCMRangeCoder *rc, int sym, uint8_t *dst, int ptr);
int  ff_dpcm_rc_encode_bit(DPCMRangeCoder *rc, int bit_val, uint8_t *dst, int ptr);
int  ff_dpcm_rc_encode_raw(DPCMRangeCoder *rc, uint32_t val, int bit_count, uint8_t *dst, int ptr);
int  ff_dpcm_rc_finish_encode(DPCMRangeCoder *rc, uint8_t *dst, int ptr);
void ff_dpcm_rc_begin_decode(DPCMRangeCoder *rc, int alphabet_size,
                             const uint8_t *src, int ptr, int end_ptr);
int  ff_dpcm_rc_decode_symbol(DPCMRangeCoder *rc, const uint8_t *src, int end_ptr);
int  ff_dpcm_rc_decode_bit(DPCMRangeCoder *rc, const uint8_t *src, int end_ptr);
uint32_t ff_dpcm_rc_decode_raw(DPCMRangeCoder *rc, int bit_count, const uint8_t *src, int end_ptr);
void ff_dpcm_rc_set_context(DPCMRangeCoder *rc, int ctx_id);

/* ---------------- FastDCT4 ---------------- */

typedef struct DPCMFMDCT {
    int N, half_n;
    float *pre_cos, *pre_sin, *post_cos, *post_sin;
    float *fft_cos, *fft_neg_sin;
    uint16_t *bit_rev;
    float *re, *im;
    /* (standalone port: scalar FFT only) */
} DPCMFMDCT;

/* returns 0 on success, <0 on error */
int  ff_dpcm_dct4_init(DPCMFMDCT *d, int N);
void ff_dpcm_dct4_free(DPCMFMDCT *d);
void ff_dpcm_dct4_transform(DPCMFMDCT *d, const float *input, float *output);

/* ---------------- PureMDCTCore ---------------- */

typedef struct DPCMMdctCore {
    int N, short_n;
    DPCMFMDCT dct_long, dct_short;

    float *win_long, *win_start, *win_stop, *win_short;
    float *win_buf, *dct_in, *dct_out;
    float *short_win_buf, *short_dct_in, *short_dct_out;

    uint16_t sfb_start[DPCM_SFB_COUNT], sfb_end[DPCM_SFB_COUNT];
    float sfb_weight[DPCM_SFB_COUNT], sfb_inv_weight[DPCM_SFB_COUNT];
    float sfb_log_energy[DPCM_SFB_COUNT];
    float sfb_band_rms[DPCM_SFB_COUNT];
    uint8_t sfb_band_has_signal[DPCM_SFB_COUNT];
    float sfb_zero_ratio[DPCM_SFB_COUNT];

    float is_pan_table[16];

    float *pow43_normal, *pow43_transient, *pow43_hifi, *pow43_noise;

    int last_psycho_rate;
    float *bin_ath_power;                    /* [N], may contain +Inf */
    float sfb_bark[DPCM_SFB_COUNT];
    float psycho_spread[DPCM_SFB_COUNT * DPCM_SFB_COUNT];
    float sfb_band_energy[DPCM_SFB_COUNT];
    float sfb_masker_power[DPCM_SFB_COUNT];
    float sfb_mask_threshold[DPCM_SFB_COUNT];
} DPCMMdctCore;

typedef struct DPCMMdctExtInfo {
    int has_ext_meta;
    float tonality;
    int hf_restore_mode;
    int stereo_width_boost;
    int post_de_ring;
} DPCMMdctExtInfo;

int  ff_dpcm_mdct_core_init(DPCMMdctCore *c, int N);
void ff_dpcm_mdct_core_free(DPCMMdctCore *c);

int ff_dpcm_mdct_rate_cutoff(const DPCMMdctCore *c, int sample_rate,
                             double max_bitrate_kbps, int num_channels);
int ff_dpcm_mdct_detect_transient(const DPCMMdctCore *c, const float *frame2n);
float ff_dpcm_mdct_tonality(const DPCMMdctCore *c, const float *coeffs, int active_bins);
void ff_dpcm_mdct_forward(DPCMMdctCore *c, const float *frame2n, int block_type, float *out);
void ff_dpcm_mdct_inverse(DPCMMdctCore *c, const float *in, int block_type, float *out2n);

void ff_dpcm_mdct_update_psycho(DPCMMdctCore *c, int sample_rate);
int ff_dpcm_mdct_apply_masking(DPCMMdctCore *c, float *coeffs, int active_bins,
                               int sample_rate, double bits_per_bin,
                               int is_transient, float *temporal_mask /*[22]*/,
                               int unlimited);
int ff_dpcm_mdct_apply_intensity_stereo(DPCMMdctCore *c, float *coeffs_m, float *coeffs_s,
                                        int active_bins, double bits_per_bin,
                                        int is_transient, uint8_t *out_pan /*[22]*/);
void ff_dpcm_mdct_despeckle(const DPCMMdctCore *c, int16_t *quant, int active_bins,
                            double bits_per_bin, float tonality, int block_type,
                            const int16_t *prev_quant);
void ff_dpcm_mdct_quantize(const DPCMMdctCore *c, const float *coeffs, int global_gain,
                           const uint8_t *sfb, int16_t *out_quant, int is_transient,
                           double bits_per_bin, int is_noisy, const int16_t *prev_quant);
void ff_dpcm_mdct_dequantize(const DPCMMdctCore *c, const int16_t *quant, int global_gain,
                             const uint8_t *sfb, float *out_coeffs, int noise_level,
                             uint32_t noise_seed, int weight_mode, int block_type,
                             int suppress_musical_noise, const DPCMMdctExtInfo *ext,
                             int max_fill_band_override, float *prev_band_rms);

int ff_dpcm_mdct_encode_block(const DPCMMdctCore *c, uint8_t *dst, int payload_ptr,
                              const int16_t *quant_l, const int16_t *quant_r,
                              int gain_l, int gain_r, const uint8_t *sfb_l,
                              const uint8_t *sfb_r, int active_bins, int block_type,
                              int channel_mode, DPCMRangeCoder *rc, int noise_level,
                              int weight_mode, int allow_long_zero_run, int is_start_band);

typedef struct DPCMMdctBlockInfo {
    int block_type, gain_l, gain_r, has_dynamic_sfb;
    int noise_level, weight_mode, is_start_band;
} DPCMMdctBlockInfo;

DPCMMdctBlockInfo ff_dpcm_mdct_decode_block(const DPCMMdctCore *c, const uint8_t *src,
                                            int payload_ptr, int end_ptr,
                                            int16_t *out_quant_l, int16_t *out_quant_r,
                                            uint8_t *out_sfb_l, uint8_t *out_sfb_r,
                                            int channel_mode, DPCMRangeCoder *rc,
                                            int allow_long_zero_run,
                                            uint8_t *out_is_pan /*or NULL*/);

/* global quantization tables (Float64 in JS) */
extern double ff_dpcm_sf_scale[16];
extern double ff_dpcm_inv_sf_scale[16];
extern double ff_dpcm_gain_step[256];
extern double ff_dpcm_inv_gain_step[256];

#endif /* DPCM_MDCT_H */
