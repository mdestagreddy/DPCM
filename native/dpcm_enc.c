/*
 * Dynamic PCM (.dpcm) encoder -- standalone native version.
 * Byte-compatible with javascript/dpcm.js DPCMEncoder (scalar path).
 * Adapted from the FFmpeg libavcodec port (dynpcmenc.c).
 */

#include <math.h>
#include <string.h>

#include "dpcm.h"
#include "dpcm_enc.h"

#define BUTTERWORTH6_Q1 0.5176380902050415
#define BUTTERWORTH6_Q2 0.7071067811865476
#define BUTTERWORTH6_Q3 1.9318516525781366

#ifndef FFMIN
#define FFMIN(a, b) ((a) > (b) ? (b) : (a))
#endif
#ifndef FFMAX
#define FFMAX(a, b) ((a) < (b) ? (b) : (a))
#endif

struct DPCMEncoder {

    /* options */
    int opt_sample_format;
    int opt_frame_mode;
    int opt_fixed_frame_size;
    int opt_min_frame_size;
    int opt_max_frame_size;
    int opt_overlap_samples;
    int opt_enable_crc16;
    int opt_min_sample_rate;
    double opt_nyquist_headroom;
    char *opt_encoder_tag;
    double opt_max_bitrate_kbps;
    int opt_stereo_mode;
    double opt_stereo_threshold;
    int opt_release_time_ms;
    int opt_psychoacoustic;
    int opt_intensity_stereo;
    int opt_allow_format_switch;
    int opt_bit_reservoir;
    int opt_mdct_block_size;
    int opt_min_bit_depth;
    int opt_max_bit_depth;
    int opt_allow_float32;

    /* resolved config */
    int base_sample_rate;
    int is24;
    int global_header_size, frame_header_size, info_payload_size;
    int min_sample_rate;
    int frame_mode_fixed;
    int fixed_frame_size, min_frame_size, max_frame_size;
    int overlap_samples;
    int enable_crc16;
    double stereo_threshold;
    double release_time_ms;
    double nyquist_headroom;
    char encoder_tag[15];
    double max_bitrate;
    int stereo_mode; /* 0 auto, 1 joint, 2 lr */
    int format_id, auto_bit_depth, is_adpcm, is_mdct;
    int bit_depth, min_bit_depth, max_bit_depth, allow_float32;
    double bytes_per_sample;
    uint8_t header_byte5;
    int allow_format_switch;
    int bit_reservoir;
    int psychoacoustic, intensity_stereo;

    /* scratch planes */
    float *in_l, *in_r, *filt_l, *filt_r;
    int plane_cap;

    /* FFT analysis arena (2048) */
    float *fft_real, *fft_imag, *fft_cos, *fft_sin, *fft_bin_power;
    uint16_t *fft_bit_rev;

    /* butterworth filter */
    double b0_1, b1_1, b2_1, a1_1, a2_1;
    double b0_2, b1_2, b2_2, a1_2, a2_2;
    double b0_3, b1_3, b2_3, a1_3, a2_3;
    double active_cutoff_hz, last_computed_cutoff_hz;
    int was_filtered;
    double z1_l1, z2_l1, z1_l2, z2_l2, z1_l3, z2_l3;
    double z1_r1, z2_r1, z1_r2, z2_r2, z1_r3, z2_r3;

    /* adaptive state */
    int is_first_frame;
    double current_sample_rate;
    double running_frame_energy;
    int active_channel_mode;
    int stereo_hold_frames;
    int active_frame_format_id;
    int bit_depth_hold_frames;
    float enc_hist_l[8], enc_hist_r[8];
    int has_enc_hist;
    int capped_rate, capped_channel_mode, capped_format_id;
    int last_active_sample_rate, last_channel_mode, last_frame_format_id;
    int last_out_sample_count;

    /* MDCT encoder state */
    int has_explicit_mdct_block_size;
    int default_mdct_block_size;
    int mdct_block_size;
    DPCMMdctCore *mdct_core_default, *mdct_core512, *mdct_core;
    DPCMRangeCoder mdct_range_coder;
    float *mdct_history_l, *mdct_history_r;
    float *mdct_lookahead_l, *mdct_lookahead_r;
    float *mdct_resampled_l, *mdct_resampled_r;
    float *mdct_coeffs_l, *mdct_coeffs_r;
    int16_t *mdct_quant_l, *mdct_quant_r;
    int16_t *mdct_prev_quant_l, *mdct_prev_quant_r;
    float *mdct_temporal_l, *mdct_temporal_r;
    int has_mdct_prev_quant;
    int mdct_prev_gain;
    int last_mdct_gain;
    uint8_t mdct_sfb_l[22], mdct_sfb_r[22], mdct_is_pan[22];
    int mdct_prev_block_type;
    double mdct_bit_reservoir;
    double mdct_exact_base_cursor;
    double last_applied_max_bitrate;
    int has_last_applied_max_bitrate;
    int last_mdct_active_rate;
    int has_last_mdct_active_rate;

    /* streaming queue */
    float *q_l, *q_r;
    int q_cap;
    int64_t q_buf_start_abs; /* absolute sample index of q_l[0] */
    int q_len;               /* samples in buffer */
    int64_t cursor_abs;
    int64_t total_input_samples;
    int stream_is_stereo;
    int64_t next_pkt_pts;

    /* generated packet FIFO */
    DPCMOutFrame *pkt_queue;
    int pkt_q_head, pkt_q_count, pkt_q_cap;
    int flushed_final;
    int mdct_frames_emitted;

    uint8_t *out_buf;
    int out_cap;
};

static int enc_ensure_plane(DPCMEncoder *s, int plane_len)
{
    float *nl, *nr, *nfl, *nfr;
    if (plane_len <= s->plane_cap) return 0;
    nl  = ff_dpcm_mallocz_array(plane_len, sizeof(float));
    nr  = ff_dpcm_mallocz_array(plane_len, sizeof(float));
    nfl = ff_dpcm_mallocz_array(plane_len, sizeof(float));
    nfr = ff_dpcm_mallocz_array(plane_len, sizeof(float));
    if (!nl || !nr || !nfl || !nfr) {
        av_freep(&nl); av_freep(&nr); av_freep(&nfl); av_freep(&nfr);
        return AVERROR(ENOMEM);
    }
    av_freep(&s->in_l); av_freep(&s->in_r);
    av_freep(&s->filt_l); av_freep(&s->filt_r);
    s->in_l = nl; s->in_r = nr; s->filt_l = nfl; s->filt_r = nfr;
    s->plane_cap = plane_len;
    return 0;
}

static void enc_update_filter_coeffs(DPCMEncoder *s, double cutoff_hz)
{
    double clamped = cutoff_hz;
    double omega, sin_w, cos_w, b1, b0, alpha, inv;
    if (clamped < 100.0) clamped = 100.0;
    if (clamped > s->base_sample_rate * 0.488) clamped = s->base_sample_rate * 0.488;
    if (fabs(clamped - s->last_computed_cutoff_hz) < 0.25) return;
    s->last_computed_cutoff_hz = clamped;

    omega = (2.0 * M_PI * clamped) / s->base_sample_rate;
    sin_w = sin(omega);
    cos_w = cos(omega);
    b1 = 1.0 - cos_w;
    b0 = 0.5 * b1;

    alpha = sin_w / (2.0 * BUTTERWORTH6_Q1);
    inv = 1.0 / (1.0 + alpha);
    s->b0_1 = b0 * inv; s->b1_1 = b1 * inv; s->b2_1 = b0 * inv;
    s->a1_1 = (-2.0 * cos_w) * inv; s->a2_1 = (1.0 - alpha) * inv;

    alpha = sin_w / (2.0 * BUTTERWORTH6_Q2);
    inv = 1.0 / (1.0 + alpha);
    s->b0_2 = b0 * inv; s->b1_2 = b1 * inv; s->b2_2 = b0 * inv;
    s->a1_2 = (-2.0 * cos_w) * inv; s->a2_2 = (1.0 - alpha) * inv;

    alpha = sin_w / (2.0 * BUTTERWORTH6_Q3);
    inv = 1.0 / (1.0 + alpha);
    s->b0_3 = b0 * inv; s->b1_3 = b1 * inv; s->b2_3 = b0 * inv;
    s->a1_3 = (-2.0 * cos_w) * inv; s->a2_3 = (1.0 - alpha) * inv;
}

static void enc_reset_mdct_transition(DPCMEncoder *s, int reset_history)
{
    int max_n = s->mdct_history_l ? (s->mdct_block_size > 512 ? s->mdct_block_size : 512) : 0;
    (void)max_n;
    s->has_mdct_prev_quant = 0;
    s->last_mdct_gain = -1;
    s->mdct_prev_gain = -1;
    if (s->mdct_temporal_l) {
        memset(s->mdct_temporal_l, 0, 22 * sizeof(float));
        memset(s->mdct_temporal_r, 0, 22 * sizeof(float));
    }
    if (s->mdct_prev_quant_l) {
        int cap = s->default_mdct_block_size > 512 ? s->default_mdct_block_size : 512;
        if (cap < 512) cap = 512;
        memset(s->mdct_prev_quant_l, 0, cap * sizeof(int16_t));
        memset(s->mdct_prev_quant_r, 0, cap * sizeof(int16_t));
    }
    if (reset_history && s->mdct_history_l) {
        int cap2 = 2 * (s->default_mdct_block_size > 512 ? s->default_mdct_block_size : 512);
        memset(s->mdct_history_l, 0, cap2 * sizeof(float));
        memset(s->mdct_history_r, 0, cap2 * sizeof(float));
    }
}

static void enc_sync_mdct_bitrate_config(DPCMEncoder *s)
{
    int prev_n, is_ultra_low, target_n;
    if ((!s->is_mdct && !s->allow_format_switch) || !s->mdct_core_default) return;
    prev_n = s->mdct_block_size;
    is_ultra_low = s->max_bitrate > 0 && s->max_bitrate < 56;
    target_n = s->has_explicit_mdct_block_size ? s->default_mdct_block_size
                                               : (is_ultra_low ? 512 : s->default_mdct_block_size);
    s->mdct_block_size = target_n;
    s->mdct_core = target_n == 512 ? s->mdct_core512 : s->mdct_core_default;

    if (prev_n && prev_n != target_n && s->mdct_history_l && s->mdct_history_r) {
        if (prev_n == 512 && target_n == 1024) {
            memmove(s->mdct_history_l + 1024, s->mdct_history_l, 1024 * sizeof(float));
            memmove(s->mdct_history_r + 1024, s->mdct_history_r, 1024 * sizeof(float));
        } else if (prev_n == 1024 && target_n == 512) {
            memmove(s->mdct_history_l + 512, s->mdct_history_l + 1536, 512 * sizeof(float));
            memmove(s->mdct_history_r + 512, s->mdct_history_r + 1536, 512 * sizeof(float));
        } else {
            int cap2 = 2 * (s->default_mdct_block_size > 512 ? s->default_mdct_block_size : 512);
            memset(s->mdct_history_l, 0, cap2 * sizeof(float));
            memset(s->mdct_history_r, 0, cap2 * sizeof(float));
        }
        s->mdct_prev_block_type = MDCT_BLOCK_LONG;
        enc_reset_mdct_transition(s, 0);
    }
}

static int enc_get_mdct_target_rate(DPCMEncoder *s, int is_stereo)
{
    int desired_rate, clamped;
    if (s->max_bitrate <= 0 || s->base_sample_rate <= 8000)
        return s->base_sample_rate;
    if (is_stereo) {
        if (s->max_bitrate >= 88) return s->base_sample_rate;
        desired_rate = s->max_bitrate >= 56 ? 32000 : (s->max_bitrate >= 36 ? 24000 : 16000);
    } else {
        if (s->max_bitrate >= 52) return s->base_sample_rate;
        desired_rate = s->max_bitrate >= 32 ? 32000 : 24000;
    }
    clamped = desired_rate;
    if (clamped < s->min_sample_rate) clamped = s->min_sample_rate;
    if (clamped > s->base_sample_rate) clamped = s->base_sample_rate;
    return clamped >= s->base_sample_rate * 0.96 ? s->base_sample_rate : clamped;
}

/* ---- _filterAndDownsampleMdctBlock ---- */
static int enc_filter_and_downsample_mdct(DPCMEncoder *s, const float *src_l,
                                          const float *src_r, int src_offset,
                                          int available_base_len, int base_frame_len,
                                          int src_stereo, int target_rate, int target_len)
{
    const float *sinc_table = ff_dpcm_sinc_table();
    double target_cutoff, glide_delta, start_cutoff;
    int glide_len;
    double z1_l1, z2_l1, z1_l2, z2_l2, z1_l3, z2_l3;
    double z1_r1, z2_r1, z1_r2, z2_r2, z1_r3, z2_r3;
    int last_idx;
    double sample_scale;

    if (enc_ensure_plane(s, base_frame_len + 16 + 8) < 0) return AVERROR(ENOMEM);

    for (int i = 0; i < base_frame_len; i++) {
        float raw_l = i < available_base_len ? src_l[src_offset + i] : 0.0f;
        float raw_r = i < available_base_len ? (src_stereo ? src_r[src_offset + i] : raw_l) : 0.0f;
        s->in_l[i + 8] = isfinite(raw_l) ? raw_l : 0.0f;
        s->in_r[i + 8] = isfinite(raw_r) ? raw_r : 0.0f;
    }

    target_cutoff = 0.47 * target_rate;
    if (!s->was_filtered) {
        int mirror_span = (32 < base_frame_len ? 32 : base_frame_len) - 1;
        s->active_cutoff_hz = target_cutoff;
        enc_update_filter_coeffs(s, s->active_cutoff_hz);
        s->z1_l1 = s->z2_l1 = s->z1_l2 = s->z2_l2 = s->z1_l3 = s->z2_l3 = 0.0;
        s->z1_r1 = s->z2_r1 = s->z1_r2 = s->z2_r2 = s->z1_r3 = s->z2_r3 = 0.0;
        for (int w = mirror_span; w >= 0; w--) {
            double xl = s->in_l[w + 8], xr = s->in_r[w + 8];
            double y1l = s->b0_1 * xl + s->z1_l1;
            s->z1_l1 = s->b1_1 * xl - s->a1_1 * y1l + s->z2_l1;
            s->z2_l1 = s->b2_1 * xl - s->a2_1 * y1l;
            double y2l = s->b0_2 * y1l + s->z1_l2;
            s->z1_l2 = s->b1_2 * y1l - s->a1_2 * y2l + s->z2_l2;
            s->z2_l2 = s->b2_2 * y1l - s->a2_2 * y2l;
            double y3l = s->b0_3 * y2l + s->z1_l3;
            s->z1_l3 = s->b1_3 * y2l - s->a1_3 * y3l + s->z2_l3;
            s->z2_l3 = s->b2_3 * y2l - s->a2_3 * y3l;

            double y1r = s->b0_1 * xr + s->z1_r1;
            s->z1_r1 = s->b1_1 * xr - s->a1_1 * y1r + s->z2_r1;
            s->z2_r1 = s->b2_1 * xr - s->a2_1 * y1r;
            double y2r = s->b0_2 * y1r + s->z1_r2;
            s->z1_r2 = s->b1_2 * y1r - s->a1_2 * y2r + s->z2_r2;
            s->z2_r2 = s->b2_2 * y1r - s->a2_2 * y2r;
            double y3r = s->b0_3 * y2r + s->z1_r3;
            s->z1_r3 = s->b1_3 * y2r - s->a1_3 * y3r + s->z2_r3;
            s->z2_r3 = s->b2_3 * y2r - s->a2_3 * y3r;
        }
    }

    glide_len = base_frame_len < 64 ? base_frame_len : 64;
    start_cutoff = s->active_cutoff_hz;
    glide_delta = target_cutoff - start_cutoff;

    z1_l1 = s->z1_l1; z2_l1 = s->z2_l1; z1_l2 = s->z1_l2; z2_l2 = s->z2_l2;
    z1_l3 = s->z1_l3; z2_l3 = s->z2_l3;
    z1_r1 = s->z1_r1; z2_r1 = s->z2_r1; z1_r2 = s->z1_r2; z2_r2 = s->z2_r2;
    z1_r3 = s->z1_r3; z2_r3 = s->z2_r3;

    for (int i = 0; i < base_frame_len; i++) {
        double raw_l, raw_r, y1l, y2l, y3l, y1r, y2r, y3r;
        if ((i & 7) == 0) {
            if (i < glide_len && fabs(glide_delta) > 0.5) {
                double t = (double)i / glide_len;
                double smooth_t = 0.5 * (1.0 - cos(M_PI * t));
                enc_update_filter_coeffs(s, start_cutoff + glide_delta * smooth_t);
            } else {
                enc_update_filter_coeffs(s, target_cutoff);
            }
        }
        raw_l = s->in_l[i + 8];
        raw_r = s->in_r[i + 8];
        y1l = s->b0_1 * raw_l + z1_l1;
        z1_l1 = s->b1_1 * raw_l - s->a1_1 * y1l + z2_l1;
        z2_l1 = s->b2_1 * raw_l - s->a2_1 * y1l;
        y2l = s->b0_2 * y1l + z1_l2;
        z1_l2 = s->b1_2 * y1l - s->a1_2 * y2l + z2_l2;
        z2_l2 = s->b2_2 * y1l - s->a2_2 * y2l;
        y3l = s->b0_3 * y2l + z1_l3;
        z1_l3 = s->b1_3 * y2l - s->a1_3 * y3l + z2_l3;
        z2_l3 = s->b2_3 * y2l - s->a2_3 * y3l;

        y1r = s->b0_1 * raw_r + z1_r1;
        z1_r1 = s->b1_1 * raw_r - s->a1_1 * y1r + z2_r1;
        z2_r1 = s->b2_1 * raw_r - s->a2_1 * y1r;
        y2r = s->b0_2 * y1r + z1_r2;
        z1_r2 = s->b1_2 * y1r - s->a1_2 * y2r + z2_r2;
        z2_r2 = s->b2_2 * y1r - s->a2_2 * y2r;
        y3r = s->b0_3 * y2r + z1_r3;
        z1_r3 = s->b1_3 * y2r - s->a1_3 * y3r + z2_r3;
        z2_r3 = s->b2_3 * y2r - s->a2_3 * y3r;

        s->filt_l[i + 8] = (float)y3l;
        s->filt_r[i + 8] = (float)y3r;
    }

    s->z1_l1 = z1_l1; s->z2_l1 = z2_l1; s->z1_l2 = z1_l2; s->z2_l2 = z2_l2;
    s->z1_l3 = z1_l3; s->z2_l3 = z2_l3;
    s->z1_r1 = z1_r1; s->z2_r1 = z2_r1; s->z1_r2 = z1_r2; s->z2_r2 = z2_r2;
    s->z1_r3 = z1_r3; s->z2_r3 = z2_r3;
    s->active_cutoff_hz = target_cutoff;
    s->was_filtered = 1;

    last_idx = base_frame_len + 7;
    if (s->has_enc_hist && base_frame_len >= 8) {
        for (int g = 0; g < 8; g++) {
            s->filt_l[g] = s->enc_hist_l[g];
            s->filt_r[g] = s->enc_hist_r[g];
        }
    } else {
        float first_l = s->filt_l[8], first_r = s->filt_r[8];
        for (int g = 1; g <= 8; g++) {
            int mir = last_idx < 8 + g ? last_idx : 8 + g;
            s->filt_l[8 - g] = (float)(2.0 * first_l - s->filt_l[mir]);
            s->filt_r[8 - g] = (float)(2.0 * first_r - s->filt_r[mir]);
        }
    }

    if (base_frame_len >= 8) {
        for (int g = 0; g < 8; g++) {
            s->enc_hist_l[g] = s->filt_l[base_frame_len + g];
            s->enc_hist_r[g] = s->filt_r[base_frame_len + g];
        }
        s->has_enc_hist = 1;
    }

    {
        float last_l = s->filt_l[last_idx], last_r = s->filt_r[last_idx];
        for (int g = 1; g <= 8; g++) {
            int mir = last_idx - g > 8 ? last_idx - g : 8;
            s->filt_l[last_idx + g] = (float)(2.0 * last_l - s->filt_l[mir]);
            s->filt_r[last_idx + g] = (float)(2.0 * last_r - s->filt_r[mir]);
        }
    }

    sample_scale = (double)base_frame_len / target_len;
    {
        float *dst_l = s->mdct_resampled_l, *dst_r = s->mdct_resampled_r;
        const float *filt_l = s->filt_l, *filt_r = s->filt_r;
        double max_pos = base_frame_len - 0.50001;
        for (int n = 0; n < target_len; n++) {
            double raw_pos = (n + 0.5) * sample_scale - 0.5;
            double src_pos = raw_pos < -0.5 ? -0.5 : raw_pos > max_pos ? max_pos : raw_pos;
            int i0 = (int)floor(src_pos);
            double mu = src_pos - i0;
            int phase_idx = ((int)(mu * 1024.0)) & 1023;
            int t_off = phase_idx << 4;
            int base = i0 + 1;
            double vl = 0.0, vr = 0.0;
            for (int k = 0; k < 16; k++) {
                vl += (double)filt_l[base + k] * sinc_table[t_off + k];
                vr += (double)filt_r[base + k] * sinc_table[t_off + k];
            }
            dst_l[n] = (float)vl;
            dst_r[n] = (float)vr;
        }
    }
    return 0;
}

static int enc_detect_upcoming_transient(DPCMEncoder *s, const float *src_l,
                                         const float *src_r, int next_offset,
                                         int available_next_len, int next_base_len,
                                         int src_stereo)
{
    const int N = s->mdct_block_size;
    float *la_l = s->mdct_lookahead_l, *la_r = s->mdct_lookahead_r;
    double step;
    if (available_next_len <= 0) return 0;
    memcpy(la_l, s->mdct_history_l + N, N * sizeof(float));
    if (src_stereo)
        memcpy(la_r, s->mdct_history_r + N, N * sizeof(float));
    step = (double)(next_base_len > 0 ? next_base_len : N) / N;
    for (int i = 0; i < N; i++) {
        int src_idx = (int)(i * step);
        float raw_l, raw_r;
        if (src_idx > available_next_len - 1) src_idx = available_next_len - 1;
        raw_l = src_idx >= 0 ? src_l[next_offset + src_idx] : 0.0f;
        la_l[N + i] = isfinite(raw_l) ? raw_l : 0.0f;
        if (src_stereo) {
            raw_r = src_idx >= 0 ? src_r[next_offset + src_idx] : raw_l;
            la_r[N + i] = isfinite(raw_r) ? raw_r : 0.0f;
        }
    }
    return ff_dpcm_mdct_detect_transient(s->mdct_core, la_l) ||
           (src_stereo && ff_dpcm_mdct_detect_transient(s->mdct_core, la_r));
}

static int enc_next_mdct_block_type(DPCMEncoder *s, int current_transient,
                                    int upcoming_transient)
{
    int prev = s->mdct_prev_block_type;
    int need_short_soon = current_transient || upcoming_transient;
    int next_type = MDCT_BLOCK_LONG;
    if (prev == MDCT_BLOCK_LONG) {
        next_type = need_short_soon ? MDCT_BLOCK_START : MDCT_BLOCK_LONG;
    } else if (prev == MDCT_BLOCK_START) {
        next_type = MDCT_BLOCK_SHORT;
    } else if (prev == MDCT_BLOCK_SHORT) {
        next_type = need_short_soon ? MDCT_BLOCK_SHORT : MDCT_BLOCK_STOP;
    } else if (prev == MDCT_BLOCK_STOP) {
        next_type = need_short_soon ? MDCT_BLOCK_START : MDCT_BLOCK_LONG;
    }
    s->mdct_prev_block_type = next_type;
    return next_type;
}

static void enc_compute_dynamic_sfb(DPCMEncoder *s, const float *coeffs,
                                    int active_bins, double bits_per_bin,
                                    uint8_t *out_sfb, int use_psycho)
{
    DPCMMdctCore *core = s->mdct_core;
    float *sfb_log_e = core->sfb_log_energy;
    float *sfb_mask_thresh = core->sfb_mask_threshold;
    int active_bands = 0;
    double max_band_energy = 1e-12;
    double active_log_floor, sum_active = 0.0, avg_log_energy;
    int ref_start_band, valid_count = 0;
    double tilt, air_boost_max;

    for (int b = 0; b < 22; b++) {
        int start = core->sfb_start[b];
        int end;
        double band_energy = 1e-12, count, mean_e;
        if (start >= active_bins) {
            out_sfb[b] = 0;
            sfb_log_e[b] = -999.0f;
            continue;
        }
        end = core->sfb_end[b] < active_bins ? core->sfb_end[b] : active_bins;
        for (int k = start; k < end; k++) {
            double v = coeffs[k];
            band_energy += v * v;
        }
        count = end - start;
        mean_e = band_energy / (count > 1 ? count : 1);
        if (mean_e > max_band_energy) max_band_energy = mean_e;
        sfb_log_e[b] = (float)log2(mean_e);
        active_bands++;
    }

    active_log_floor = log2(fmax(1e-12, max_band_energy * 1e-6));
    ref_start_band = active_bands > 4 ? 2 : 0;
    for (int b = ref_start_band; b < active_bands; b++) {
        if ((double)sfb_log_e[b] >= active_log_floor) {
            sum_active += sfb_log_e[b];
            valid_count++;
        }
    }
    avg_log_energy = valid_count > 0 ? sum_active / valid_count : -36.0;
    tilt = bits_per_bin < 1.3 ? 0.16 : (bits_per_bin < 2.2 ? 0.13 : 0.10);
    air_boost_max = bits_per_bin >= 2.0 ? 2.8 : (bits_per_bin >= 1.25 ? 2.0 : 1.1);

    for (int b = 0; b < active_bands; b++) {
        if ((double)sfb_log_e[b] < active_log_floor) {
            out_sfb[b] = 0;
        } else {
            double band_bias = b <= 2 ? -1.2 : (b >= 7 && b <= 15 ? 1.8 : 0.5);
            double high_prog = b > 11 ? ((b - 11) / 10.0) : 0.0;
            double air_comp = high_prog * air_boost_max;
            double smr_adjust = 0.0;
            int64_t sf;
            if (use_psycho) {
                int band_width = core->sfb_end[b] - core->sfb_start[b];
                if (band_width < 1) band_width = 1;
                {
                    double mask_log_e = log2(fmax(1e-18, (double)sfb_mask_thresh[b] / band_width));
                    double smr_log2 = (double)sfb_log_e[b] - mask_log_e;
                    smr_adjust = (smr_log2 - 3.0) * 0.35;
                    if (smr_adjust < -1.8) smr_adjust = -1.8;
                    if (smr_adjust > 2.4) smr_adjust = 2.4;
                }
            }
            sf = ff_dpcm_js_round(2.0 + ((double)sfb_log_e[b] - avg_log_energy) * tilt +
                                  band_bias + air_comp + smr_adjust);
            out_sfb[b] = (uint8_t)(sf < 0 ? 0 : (sf > 15 ? 15 : sf));
        }
    }
}

static int enc_compute_min_safe_gain(DPCMEncoder *s, const float *coeffs,
                                     const uint8_t *sfb_factors, int active_bins)
{
    DPCMMdctCore *core = s->mdct_core;
    double max_ratio = 0.0, min_step, raw_min_gain_d;
    int64_t raw_min_gain;
    for (int b = 0; b < 22; b++) {
        int start = core->sfb_start[b];
        int end;
        double inv_band_scale;
        if (start >= active_bins) break;
        end = core->sfb_end[b] < active_bins ? core->sfb_end[b] : active_bins;
        inv_band_scale = (double)core->sfb_inv_weight[b] *
                         ff_dpcm_inv_sf_scale[sfb_factors[b] & 15];
        for (int k = start; k < end; k++) {
            double a = coeffs[k] < 0 ? -(double)coeffs[k] : (double)coeffs[k];
            double r = a * inv_band_scale;
            if (r > max_ratio) max_ratio = r;
        }
    }
    min_step = max_ratio > 0 ? max_ratio / 163815.0 : 1e-9;
    raw_min_gain_d = ceil(210.0 + 4.0 * log2(min_step));
    raw_min_gain = (int64_t)raw_min_gain_d;
    return raw_min_gain < 96 ? 96 : (raw_min_gain > 255 ? 255 : (int)raw_min_gain);
}

/* ---- encodeMdctFrame ---- */

typedef struct EncTryGainParams {
    DPCMEncoder *s;
    uint8_t *dst;
    int payload_start;
    int active_bins, block_type, channel_mode, phys_ch;
    int is_transient_block;
    double bits_per_bin;
    int is_noisy;
    float tonality_l, tonality_r;
    const int16_t *prev_quant_l, *prev_quant_r;
    const uint8_t *sfb_l, *sfb_r;
    int noise_level, weight_mode, is_start_band, side_max_bin;
    int min_safe_gain_l, min_safe_gain_r, side_gain_offset;
    int final_used_gain;
} EncTryGainParams;

static int enc_try_encode_gain(EncTryGainParams *p, int base_gain)
{
    DPCMEncoder *s = p->s;
    DPCMMdctCore *core = s->mdct_core;
    int g_l = base_gain < p->min_safe_gain_l ? p->min_safe_gain_l : base_gain;
    int g_r = p->phys_ch == 2
              ? FFMIN(255, FFMAX(p->min_safe_gain_r, base_gain + p->side_gain_offset))
              : g_l;
    p->final_used_gain = base_gain;

    ff_dpcm_mdct_quantize(core, s->mdct_coeffs_l, g_l, s->mdct_sfb_l, s->mdct_quant_l,
                          p->is_transient_block, p->bits_per_bin, p->is_noisy, p->prev_quant_l);
    ff_dpcm_mdct_despeckle(core, s->mdct_quant_l, p->active_bins, p->bits_per_bin,
                           p->tonality_l, p->block_type, p->prev_quant_l);
    if (p->phys_ch == 2) {
        if (p->side_max_bin > 0) {
            ff_dpcm_mdct_quantize(core, s->mdct_coeffs_r, g_r, s->mdct_sfb_r, s->mdct_quant_r,
                                  p->is_transient_block, p->bits_per_bin, p->is_noisy, p->prev_quant_r);
            if (p->side_max_bin < core->N) {
                for (int k = p->side_max_bin; k < core->N; k++) s->mdct_quant_r[k] = 0;
            }
            ff_dpcm_mdct_despeckle(core, s->mdct_quant_r, p->side_max_bin, p->bits_per_bin,
                                   p->tonality_r, p->block_type, p->prev_quant_r);
        } else {
            memset(s->mdct_quant_r, 0, core->N * sizeof(int16_t));
        }
    }
    return ff_dpcm_mdct_encode_block(core, p->dst, p->payload_start,
                                     s->mdct_quant_l, s->mdct_quant_r, g_l, g_r,
                                     p->sfb_l, p->sfb_r, p->active_bins, p->block_type,
                                     p->channel_mode, &s->mdct_range_coder,
                                     p->noise_level, p->weight_mode, 1, p->is_start_band);
}

static int enc_encode_mdct_frame(DPCMEncoder *s, const float *src_l, const float *src_r,
                                 int src_offset, int available_base_len, int base_frame_len,
                                 int target_rate_in, int src_stereo, uint8_t *dst,
                                 int dst_offset, int next_available_base_len,
                                 int next_base_frame_len)
{
    int N, active_rate, payload_start, channel_mode, phys_ch;
    float *hist_l, *hist_r;
    double mid_energy = 1e-12, side_energy = 0.0;
    int is_transient, upcoming_transient, block_type;
    int is_transient_block, active_bins = 0;
    double bits_per_bin = 8.0;
    int strict_max_frame_bytes = 65535, target_frame_bytes = 65535;
    int use_dynamic_sfb;
    double side_ratio;
    int min_safe_gain_l, min_safe_gain_r, side_max_bin;
    double frame_rms;
    int is_wide_stereo, side_gain_offset, weight_mode;
    const int16_t *prev_quant_l, *prev_quant_r;
    const uint8_t *sfb_l = NULL, *sfb_r = NULL;
    float tonality_l, tonality_r, min_tonality;
    int is_noisy_content, noise_level = 0, is_start_band = 22;
    EncTryGainParams tp;
    int payload_end;
    int rate_bytes, payload_byte_len, total_frame_bytes;
    double avg_tonality, bw_ratio;
    int tonality_code, hf_restore_mode, stereo_width_boost, post_de_ring, ext_byte;
    int packed_byte4;

    if (s->is_mdct || s->allow_format_switch)
        enc_ensure_plane(s, FFMAX(2 * s->mdct_block_size, base_frame_len + 24));

    if (!s->has_last_applied_max_bitrate || s->last_applied_max_bitrate != s->max_bitrate) {
        s->has_last_applied_max_bitrate = 1;
        s->last_applied_max_bitrate = s->max_bitrate;
        enc_sync_mdct_bitrate_config(s);
        enc_reset_mdct_transition(s, 0);
    }

    N = s->mdct_block_size;
    hist_l = s->mdct_history_l;
    hist_r = s->mdct_history_r;
    active_rate = target_rate_in > 0 ? target_rate_in : s->base_sample_rate;

    if (s->has_last_mdct_active_rate && s->last_mdct_active_rate != active_rate)
        enc_reset_mdct_transition(s, 1);
    s->has_last_mdct_active_rate = 1;
    s->last_mdct_active_rate = active_rate;

    memmove(hist_l, hist_l + N, N * sizeof(float));
    memmove(hist_r, hist_r + N, N * sizeof(float));

    if (active_rate < s->base_sample_rate) {
        int ret = enc_filter_and_downsample_mdct(s, src_l, src_r, src_offset,
                                                 available_base_len, base_frame_len,
                                                 src_stereo, active_rate, N);
        if (ret < 0) return ret;
        for (int i = 0; i < N; i++) {
            double l = s->mdct_resampled_l[i], r = s->mdct_resampled_r[i];
            double mid, side;
            hist_l[N + i] = (float)l;
            hist_r[N + i] = (float)r;
            mid = 0.5 * (l + r);
            side = 0.5 * (l - r);
            mid_energy += mid * mid;
            side_energy += side * side;
        }
    } else {
        s->was_filtered = 0;
        for (int i = 0; i < N; i++) {
            float raw_l = i < available_base_len ? src_l[src_offset + i] : 0.0f;
            float raw_r = i < available_base_len ? (src_stereo ? src_r[src_offset + i] : raw_l) : 0.0f;
            double l = isfinite(raw_l) ? raw_l : 0.0;
            double r = isfinite(raw_r) ? raw_r : 0.0;
            double mid, side;
            hist_l[N + i] = (float)l;
            hist_r[N + i] = (float)r;
            mid = 0.5 * (l + r);
            side = 0.5 * (l - r);
            mid_energy += mid * mid;
            side_energy += side * side;
        }
    }

    channel_mode = src_stereo ? (s->stereo_mode == 2 ? CH_STEREO_LR : CH_JOINT_MS) : CH_MONO;
    s->active_channel_mode = channel_mode;
    s->stereo_hold_frames = 0;

    is_transient = ff_dpcm_mdct_detect_transient(s->mdct_core, hist_l) ||
                   (src_stereo && ff_dpcm_mdct_detect_transient(s->mdct_core, hist_r));
    upcoming_transient = enc_detect_upcoming_transient(s, src_l, src_r,
                                                       src_offset + base_frame_len,
                                                       next_available_base_len,
                                                       next_base_frame_len, src_stereo);
    block_type = enc_next_mdct_block_type(s, is_transient, upcoming_transient);

    if (channel_mode == CH_JOINT_MS) {
        for (int i = 0; i < 2 * N; i++) {
            double l = hist_l[i], r = hist_r[i];
            s->in_l[i] = (float)(0.5 * (l + r));
            s->in_r[i] = (float)(0.5 * (l - r));
        }
        ff_dpcm_mdct_forward(s->mdct_core, s->in_l, block_type, s->mdct_coeffs_l);
        ff_dpcm_mdct_forward(s->mdct_core, s->in_r, block_type, s->mdct_coeffs_r);
    } else if (channel_mode == CH_MONO) {
        for (int i = 0; i < 2 * N; i++)
            s->in_l[i] = (float)(0.5 * ((double)hist_l[i] + hist_r[i]));
        ff_dpcm_mdct_forward(s->mdct_core, s->in_l, block_type, s->mdct_coeffs_l);
    } else {
        ff_dpcm_mdct_forward(s->mdct_core, hist_l, block_type, s->mdct_coeffs_l);
        ff_dpcm_mdct_forward(s->mdct_core, hist_r, block_type, s->mdct_coeffs_r);
    }

    phys_ch = channel_mode == CH_MONO ? 1 : 2;
    payload_start = dst_offset + s->frame_header_size;
    use_dynamic_sfb = s->max_bitrate > 0;
    is_transient_block = block_type == MDCT_BLOCK_SHORT || block_type == MDCT_BLOCK_START;
    active_bins = N;
    bits_per_bin = 8.0;
    side_ratio = side_energy / (mid_energy + side_energy);

    if (s->max_bitrate > 0) {
        int base_budget_bytes = (int)floor((s->max_bitrate * N * 125.0) / active_rate);
        int needs_attack = is_transient_block || is_transient;
        int reservoir_bonus = (s->bit_reservoir && needs_attack)
                              ? (int)FFMIN(s->mdct_bit_reservoir, (double)((base_budget_bytes * 3) >> 2))
                              : 0;
        int sfb_overhead, overhead_bytes, max_filter_bins, max_bins;
        strict_max_frame_bytes = FFMAX(s->frame_header_size + 18, base_budget_bytes + reservoir_bonus);
        target_frame_bytes = FFMAX(s->frame_header_size + 18, base_budget_bytes);
        sfb_overhead = use_dynamic_sfb ? (11 * phys_ch) : 0;
        overhead_bytes = s->frame_header_size + (phys_ch == 2 ? 7 : 4) + sfb_overhead + 4;
        bits_per_bin = 8.0; /* set below */
        {
            int avail_payload_bits = FFMAX(64, (target_frame_bytes - overhead_bytes) * 8);
            max_filter_bins = active_rate < s->base_sample_rate
                              ? FFMAX(64, (((int)ff_dpcm_js_round(N * 0.92)) + 7) & ~7)
                              : N;
            /* JS: Math.round(N*0.92) */
            active_bins = max_filter_bins;
            bits_per_bin = (double)avail_payload_bits / ((double)active_bins * phys_ch);
            if (bits_per_bin < 2.05) {
                double bw_ratio2 = FFMIN(1.0, FFMAX(0.52, 0.34 + bits_per_bin * 0.34));
                int target_bins = FFMAX(64, (((int)ff_dpcm_js_round(N * bw_ratio2)) + 7) & ~7);
                if (target_bins < active_bins) {
                    active_bins = target_bins;
                    bits_per_bin = (double)avail_payload_bits / ((double)active_bins * phys_ch);
                }
            }
            if (active_bins < N) {
                for (int k = active_bins; k < N; k++) s->mdct_coeffs_l[k] = 0.0f;
                if (phys_ch == 2)
                    for (int k = active_bins; k < N; k++) s->mdct_coeffs_r[k] = 0.0f;
            }
            if (channel_mode == CH_JOINT_MS && bits_per_bin < 2.0 && side_ratio < 0.25) {
                int taper_start = FFMAX(32, (int)floor(active_bins * (0.68 + bits_per_bin * 0.14)));
                if (taper_start < active_bins) {
                    int span = active_bins - taper_start;
                    for (int k = taper_start; k < active_bins; k++) {
                        double fade = 1.0 - 0.75 * ((double)(k - taper_start) / span);
                        s->mdct_coeffs_r[k] = (float)(s->mdct_coeffs_r[k] * fade);
                    }
                }
            }
            max_bins = ff_dpcm_mdct_rate_cutoff(s->mdct_core, active_rate, s->max_bitrate, phys_ch);
            if (active_bins > max_bins) active_bins = max_bins;
        }
    }

    if (s->psychoacoustic) {
        int unlimited = s->max_bitrate <= 0;
        int audible_l = ff_dpcm_mdct_apply_masking(s->mdct_core, s->mdct_coeffs_l, active_bins,
                                                   active_rate, bits_per_bin, is_transient_block,
                                                   s->mdct_temporal_l, unlimited);
        if (phys_ch == 2) {
            int audible_r = ff_dpcm_mdct_apply_masking(s->mdct_core, s->mdct_coeffs_r, active_bins,
                                                       active_rate, bits_per_bin, is_transient_block,
                                                       s->mdct_temporal_r, unlimited);
            active_bins = audible_l > audible_r ? audible_l : audible_r;
            if (channel_mode == CH_JOINT_MS) {
                int mask_start = FFMAX(16, (int)floor((3500.0 * 2.0 * N) / active_rate));
                for (int k = mask_start; k < active_bins; k++) {
                    double m = s->mdct_coeffs_l[k], ss = s->mdct_coeffs_r[k];
                    if (ss * ss < m * m * 0.004) s->mdct_coeffs_r[k] = 0.0f;
                }
            }
        } else {
            active_bins = audible_l;
        }
        if (s->max_bitrate > 0 && active_bins > 0) {
            int sfb_overhead = use_dynamic_sfb ? (11 * phys_ch) : 0;
            int overhead_bytes = s->frame_header_size + (phys_ch == 2 ? 7 : 4) + sfb_overhead + 4;
            int avail_payload_bits = FFMAX(64, (target_frame_bytes - overhead_bytes) * 8);
            bits_per_bin = (double)avail_payload_bits / ((double)active_bins * phys_ch);
        }
    }

    if (s->intensity_stereo && channel_mode == CH_JOINT_MS && use_dynamic_sfb &&
        s->max_bitrate > 0 && bits_per_bin < 1.95) {
        is_start_band = ff_dpcm_mdct_apply_intensity_stereo(s->mdct_core, s->mdct_coeffs_l,
                                                           s->mdct_coeffs_r, active_bins,
                                                           bits_per_bin, is_transient_block,
                                                           s->mdct_is_pan);
        if (is_start_band < 22) {
            int side_coded = FFMIN(active_bins, s->mdct_core->sfb_start[is_start_band]);
            int effective = FFMAX(1, active_bins + side_coded);
            int sfb_overhead = (11 * phys_ch) + 1;
            int overhead_bytes = s->frame_header_size + 7 + sfb_overhead + 4;
            int avail_payload_bits = FFMAX(64, (target_frame_bytes - overhead_bytes) * 8);
            bits_per_bin = (double)avail_payload_bits / effective;
        }
    }

    tonality_l = ff_dpcm_mdct_tonality(s->mdct_core, s->mdct_coeffs_l, active_bins);
    tonality_r = (phys_ch == 2 && is_start_band >= 22)
                 ? ff_dpcm_mdct_tonality(s->mdct_core, s->mdct_coeffs_r, active_bins)
                 : tonality_l;
    min_tonality = tonality_l < tonality_r ? tonality_l : tonality_r;
    is_noisy_content = min_tonality < 0.56;

    if (s->max_bitrate > 0 && bits_per_bin < 2.55) {
        if (min_tonality < 0.52) noise_level = bits_per_bin < 1.45 ? 6 : 4;
        else if (min_tonality < 0.74) noise_level = bits_per_bin < 1.35 ? 4 : 2;
        else noise_level = bits_per_bin < 1.30 ? 4 : 2;
        if (is_transient_block) noise_level = FFMAX(0, noise_level - 2);
    }

    sfb_l = use_dynamic_sfb ? s->mdct_sfb_l : NULL;
    sfb_r = (use_dynamic_sfb && phys_ch == 2) ? s->mdct_sfb_r : NULL;

    if (use_dynamic_sfb) {
        enc_compute_dynamic_sfb(s, s->mdct_coeffs_l, active_bins, bits_per_bin,
                                s->mdct_sfb_l, s->psychoacoustic);
        if (phys_ch == 2) {
            int side_limit = is_start_band < 22
                             ? FFMIN(active_bins, s->mdct_core->sfb_start[is_start_band])
                             : active_bins;
            double side_bits = (channel_mode == CH_JOINT_MS && side_ratio < 0.25)
                               ? bits_per_bin * 0.92 : bits_per_bin;
            enc_compute_dynamic_sfb(s, s->mdct_coeffs_r, side_limit, side_bits,
                                    s->mdct_sfb_r, s->psychoacoustic);
            if (is_start_band < 22) {
                for (int b = is_start_band; b < 22; b++)
                    s->mdct_sfb_r[b] = s->mdct_is_pan[b] & 0x0F;
            }
        }
    } else {
        memset(s->mdct_sfb_l, 0, 22);
        memset(s->mdct_sfb_r, 0, 22);
    }

    side_max_bin = (phys_ch == 2 && is_start_band < 22)
                   ? FFMIN(active_bins, s->mdct_core->sfb_start[is_start_band])
                   : active_bins;
    min_safe_gain_l = enc_compute_min_safe_gain(s, s->mdct_coeffs_l, s->mdct_sfb_l, active_bins);
    min_safe_gain_r = (phys_ch == 2 && side_max_bin > 0)
                      ? enc_compute_min_safe_gain(s, s->mdct_coeffs_r, s->mdct_sfb_r, side_max_bin)
                      : min_safe_gain_l;

    frame_rms = sqrt((mid_energy + side_energy) / N);
    is_wide_stereo = side_ratio >= 0.20;
    side_gain_offset = (channel_mode == CH_JOINT_MS && s->max_bitrate > 0)
                       ? (is_wide_stereo || frame_rms < 0.035 || bits_per_bin >= 1.85
                          ? 0 : (bits_per_bin < 1.15 ? 2 : 1))
                       : 0;
    weight_mode = bits_per_bin >= 2.5 ? 2 : (bits_per_bin >= 1.55 ? 1 : 0);
    prev_quant_l = (s->has_mdct_prev_quant && !is_transient_block) ? s->mdct_prev_quant_l : NULL;
    prev_quant_r = (s->has_mdct_prev_quant && !is_transient_block) ? s->mdct_prev_quant_r : NULL;

    memset(&tp, 0, sizeof(tp));
    tp.s = s; tp.dst = dst; tp.payload_start = payload_start;
    tp.active_bins = active_bins; tp.block_type = block_type; tp.channel_mode = channel_mode;
    tp.phys_ch = phys_ch; tp.is_transient_block = is_transient_block;
    tp.bits_per_bin = bits_per_bin; tp.is_noisy = is_noisy_content;
    tp.tonality_l = tonality_l; tp.tonality_r = tonality_r;
    tp.prev_quant_l = prev_quant_l; tp.prev_quant_r = prev_quant_r;
    tp.sfb_l = sfb_l; tp.sfb_r = sfb_r;
    tp.noise_level = noise_level; tp.weight_mode = weight_mode;
    tp.is_start_band = is_start_band; tp.side_max_bin = side_max_bin;
    tp.min_safe_gain_l = min_safe_gain_l; tp.min_safe_gain_r = min_safe_gain_r;
    tp.side_gain_offset = side_gain_offset;

    payload_end = payload_start;
    if (s->max_bitrate <= 0) {
        int gain = min_safe_gain_l > min_safe_gain_r ? min_safe_gain_l : min_safe_gain_r;
        payload_end = enc_try_encode_gain(&tp, gain);
        while ((payload_end - payload_start) > 65535 && gain < 255) {
            gain = FFMIN(255, gain + 6);
            payload_end = enc_try_encode_gain(&tp, gain);
        }
    } else {
        int lo = min_safe_gain_l < min_safe_gain_r ? min_safe_gain_l : min_safe_gain_r;
        int hi = 255;
        double energy_bias = frame_rms < 0.04 ? 14.0 : (frame_rms < 0.12 ? 6.0 : 0.0);
        int cold_est = (int)ff_dpcm_js_round(204.0 - bits_per_bin * 12.0 - energy_bias);
        int est_gain, last_encoded_gain, total_bytes;
        if (lo > hi) lo = hi;
        cold_est = FFMAX(lo, FFMIN(220, cold_est));
        est_gain = (s->mdct_prev_gain >= 0 && !is_transient_block)
                   ? FFMAX(lo, FFMIN(hi, (int)ff_dpcm_js_round(0.75 * s->mdct_prev_gain + 0.25 * cold_est)))
                   : cold_est;
        last_encoded_gain = est_gain;
        payload_end = enc_try_encode_gain(&tp, est_gain);
        total_bytes = payload_end - dst_offset;

        if (total_bytes > strict_max_frame_bytes) {
            int best_gain = 255, best_end = -1;
            int step_guess = est_gain + FFMAX(1, (int)ceil((double)(total_bytes - strict_max_frame_bytes) / 14.0));
            if (step_guess > hi) step_guess = hi;
            lo = FFMIN(255, est_gain + 1);
            while (lo <= hi) {
                int mid = (step_guess >= lo && step_guess <= hi) ? step_guess : ((lo + hi) >> 1);
                int test_end, test_bytes;
                step_guess = -1;
                last_encoded_gain = mid;
                test_end = enc_try_encode_gain(&tp, mid);
                test_bytes = test_end - dst_offset;
                if (test_bytes <= strict_max_frame_bytes) {
                    best_gain = mid; best_end = test_end; hi = mid - 1;
                } else {
                    lo = mid + 1;
                }
            }
            if (last_encoded_gain != best_gain || best_end < 0)
                best_end = enc_try_encode_gain(&tp, best_gain);
            payload_end = best_end;
        } else if (total_bytes < target_frame_bytes * 0.78 && est_gain > lo) {
            int best_gain = est_gain, best_end = payload_end;
            int step_guess = est_gain - FFMAX(1, (int)floor(((double)target_frame_bytes * 0.88 - total_bytes) / 14.0));
            if (step_guess < lo) step_guess = lo;
            hi = est_gain - 1;
            while (lo <= hi) {
                int mid = (step_guess >= lo && step_guess <= hi) ? step_guess : ((lo + hi) >> 1);
                int test_end, test_bytes;
                step_guess = -1;
                last_encoded_gain = mid;
                test_end = enc_try_encode_gain(&tp, mid);
                test_bytes = test_end - dst_offset;
                if (test_bytes <= strict_max_frame_bytes) {
                    best_gain = mid; best_end = test_end; hi = mid - 1;
                } else {
                    lo = mid + 1;
                }
            }
            if (last_encoded_gain != best_gain)
                best_end = enc_try_encode_gain(&tp, best_gain);
            payload_end = best_end;
        }

        s->mdct_prev_gain = tp.final_used_gain;

        if (s->bit_reservoir) {
            int final_bytes = payload_end - dst_offset;
            int base_budget_bytes = (int)floor((s->max_bitrate * N * 125.0) / active_rate);
            int max_reservoir = FFMAX(64, base_budget_bytes);
            double v = s->mdct_bit_reservoir + (base_budget_bytes - final_bytes);
            if (v < 0) v = 0;
            if (v > max_reservoir) v = max_reservoir;
            s->mdct_bit_reservoir = v;
        } else {
            s->mdct_bit_reservoir = 0;
        }
    }

    if (block_type == MDCT_BLOCK_LONG || block_type == MDCT_BLOCK_STOP) {
        memcpy(s->mdct_prev_quant_l, s->mdct_quant_l, N * sizeof(int16_t));
        if (phys_ch == 2)
            memcpy(s->mdct_prev_quant_r, s->mdct_quant_r, N * sizeof(int16_t));
        s->has_mdct_prev_quant = 1;
    } else {
        s->has_mdct_prev_quant = 0;
    }

    payload_byte_len = payload_end - payload_start;
    rate_bytes = s->is24 ? 3 : 2;
    packed_byte4 = ((FORMAT_MDCT & 0x0F) << 4) | (channel_mode & 0x0F);
    avg_tonality = phys_ch == 2 ? 0.5 * ((double)tonality_l + tonality_r) : (double)tonality_l;
    tonality_code = (int)ff_dpcm_js_round(avg_tonality * 7.0);
    if (tonality_code < 0) tonality_code = 0;
    if (tonality_code > 7) tonality_code = 7;
    bw_ratio = (double)active_bins / N;
    hf_restore_mode = s->max_bitrate <= 0 || bw_ratio >= 0.90 ? 0
                      : (bw_ratio >= 0.76 ? 1 : (bw_ratio >= 0.62 ? 2 : 3));
    stereo_width_boost = (channel_mode == CH_JOINT_MS && s->max_bitrate > 0 &&
                          bits_per_bin < 2.1 && side_ratio >= 0.08) ? 1 : 0;
    post_de_ring = (s->max_bitrate > 0 && (bits_per_bin < 2.2 || is_transient_block)) ? 1 : 0;
    ext_byte = (tonality_code & 0x07) | ((hf_restore_mode & 0x03) << 3) | 0x20 |
               (stereo_width_boost ? 0x40 : 0) | (post_de_ring ? 0x80 : 0);

    dst[dst_offset] = (uint8_t)(FRAME_SYNC & 0xFF);
    dst[dst_offset + 1] = (uint8_t)(FRAME_SYNC >> 8);
    ff_dpcm_write_rate(dst + dst_offset + 2, (uint32_t)active_rate, s->is24);
    dst[dst_offset + 2 + rate_bytes] = (uint8_t)packed_byte4;
    dst[dst_offset + 3 + rate_bytes] = (uint8_t)(N & 0xFF);
    dst[dst_offset + 4 + rate_bytes] = (uint8_t)((N >> 8) & 0xFF);
    dst[dst_offset + 5 + rate_bytes] = (uint8_t)((N >> 16) & 0xFF);
    dst[dst_offset + 6 + rate_bytes] = (uint8_t)((N >> 24) & 0xFF);
    dst[dst_offset + 7 + rate_bytes] = (uint8_t)(payload_byte_len & 0xFF);
    dst[dst_offset + 8 + rate_bytes] = (uint8_t)((payload_byte_len >> 8) & 0xFF);
    dst[dst_offset + 9 + rate_bytes] = (uint8_t)ext_byte;
    dst[dst_offset + 10 + rate_bytes] = 0;
    dst[dst_offset + 11 + rate_bytes] = 0;

    total_frame_bytes = payload_end - dst_offset;
    if (s->enable_crc16) {
        uint16_t crc = ff_dpcm_frame_crc16(dst + dst_offset, (size_t)total_frame_bytes, s->is24);
        dst[dst_offset + 10 + rate_bytes] = (uint8_t)(crc & 0xFF);
        dst[dst_offset + 11 + rate_bytes] = (uint8_t)(crc >> 8);
    }

    s->is_first_frame = 0;
    s->last_active_sample_rate = active_rate;
    s->last_channel_mode = channel_mode;
    s->last_frame_format_id = FORMAT_MDCT;
    s->last_out_sample_count = N;
    s->mdct_frames_emitted++;
    return total_frame_bytes;
}

/* ---- PCM-path helpers ---- */

static int enc_calc_encoded_bytes(DPCMEncoder *s, int encode_len, int rate,
                                  int channel_mode, int frame_format_id)
{
    int phys_ch = channel_mode == CH_MONO ? 1 : 2;
    int out_samples = rate == s->base_sample_rate
                      ? encode_len
                      : FFMAX(1, (int)ff_dpcm_js_round(encode_len / ((double)s->base_sample_rate / rate)));
    return s->frame_header_size +
           ff_dpcm_calc_frame_payload_bytes(out_samples, phys_ch, frame_format_id);
}

static void enc_enforce_max_bitrate(DPCMEncoder *s, int encode_len, int frame_len,
                                    int initial_rate, int initial_channel_mode,
                                    int initial_format_id)
{
    int rate = initial_rate, ch_mode = initial_channel_mode, fmt_id = initial_format_id;
    int actual_frame_len = frame_len > 0 ? frame_len : s->min_frame_size;
    int min_header_floor = s->frame_header_size + 16;
    int max_allowed = (int)floor((s->max_bitrate * actual_frame_len * 125.0) / s->base_sample_rate);
    if (max_allowed < min_header_floor) max_allowed = min_header_floor;

    if (enc_calc_encoded_bytes(s, encode_len, rate, ch_mode, fmt_id) <= max_allowed) {
        s->capped_rate = rate; s->capped_channel_mode = ch_mode; s->capped_format_id = fmt_id;
        return;
    }

    if (s->auto_bit_depth) {
        if (s->is_adpcm) {
            if (fmt_id == FORMAT_ADPCM4 && s->min_bit_depth <= 3 &&
                enc_calc_encoded_bytes(s, encode_len, rate, ch_mode, fmt_id) > max_allowed)
                fmt_id = FORMAT_ADPCM3;
        } else {
            const DPCMFormatMeta *meta;
            int min_fmt = s->min_bit_depth >= 32 ? (s->allow_float32 ? FORMAT_FLOAT32 : FORMAT_INT32)
                          : s->min_bit_depth >= 24 ? FORMAT_INT24
                          : s->min_bit_depth >= 16 ? FORMAT_INT16 : FORMAT_UINT8;
            (void)meta;
            while (fmt_id > min_fmt &&
                   enc_calc_encoded_bytes(s, encode_len, rate, ch_mode, fmt_id) > max_allowed)
                fmt_id--;
        }
    }

    if (enc_calc_encoded_bytes(s, encode_len, rate, ch_mode, fmt_id) > max_allowed) {
        int phys_ch = ch_mode == CH_MONO ? 1 : 2;
        int overhead = s->frame_header_size +
                       (fmt_id == FORMAT_ADPCM4 || fmt_id == FORMAT_ADPCM3 ? phys_ch * 4 : 0);
        int avail_payload = FFMAX(1, max_allowed - overhead);
        int max_out_samples;
        int target_rate;
        if (fmt_id == FORMAT_ADPCM4) max_out_samples = FFMAX(1, (avail_payload * 2) / phys_ch);
        else if (fmt_id == FORMAT_ADPCM3) max_out_samples = FFMAX(1, (avail_payload * 8) / (3 * phys_ch));
        else max_out_samples = FFMAX(1, (int)floor(avail_payload / (phys_ch * ff_dpcm_format_meta[fmt_id].bytes_per_sample)));
        target_rate = (int)floor(((double)max_out_samples * s->base_sample_rate) / encode_len);
        if (target_rate < s->min_sample_rate) target_rate = s->min_sample_rate;
        if (target_rate > rate) target_rate = rate;
        while (target_rate > s->min_sample_rate &&
               enc_calc_encoded_bytes(s, encode_len, target_rate, ch_mode, fmt_id) > max_allowed)
            target_rate--;
        rate = target_rate;
    }

    if (ch_mode != CH_MONO && s->stereo_mode == 0 &&
        enc_calc_encoded_bytes(s, encode_len, rate, ch_mode, fmt_id) > max_allowed) {
        int overhead, avail_payload, max_out_samples, target_rate;
        ch_mode = CH_MONO;
        overhead = s->frame_header_size +
                   (fmt_id == FORMAT_ADPCM4 || fmt_id == FORMAT_ADPCM3 ? 4 : 0);
        avail_payload = FFMAX(1, max_allowed - overhead);
        if (fmt_id == FORMAT_ADPCM4) max_out_samples = FFMAX(1, avail_payload * 2);
        else if (fmt_id == FORMAT_ADPCM3) max_out_samples = FFMAX(1, (avail_payload * 8) / 3);
        else max_out_samples = FFMAX(1, (int)floor(avail_payload / ff_dpcm_format_meta[fmt_id].bytes_per_sample));
        target_rate = (int)floor(((double)max_out_samples * s->base_sample_rate) / encode_len);
        if (target_rate < s->min_sample_rate) target_rate = s->min_sample_rate;
        if (target_rate > initial_rate) target_rate = initial_rate;
        while (target_rate > s->min_sample_rate &&
               enc_calc_encoded_bytes(s, encode_len, target_rate, ch_mode, fmt_id) > max_allowed)
            target_rate--;
        rate = target_rate;
    }

    s->capped_rate = rate; s->capped_channel_mode = ch_mode; s->capped_format_id = fmt_id;
}

static int enc_select_auto_format(DPCMEncoder *s, double peak_abs, double rms_level,
                                  double min_delta_abs)
{
    if (!s->auto_bit_depth) return s->format_id;

    if (s->is_adpcm) {
        double crest = peak_abs / (rms_level + 1e-12);
        double peak_db = 20.0 * log10(peak_abs + 1e-12);
        int target = (peak_abs > 1e-5 && (peak_db > -18.0 || peak_db < -48.0)) || crest > 2.5
                     ? FORMAT_ADPCM4 : FORMAT_ADPCM3;
        if (s->min_bit_depth >= 4) target = FORMAT_ADPCM4;
        if (s->max_bit_depth <= 3) target = FORMAT_ADPCM3;
        if (s->is_first_frame) {
            s->active_frame_format_id = target;
            s->bit_depth_hold_frames = target == FORMAT_ADPCM4 ? 2 : 0;
        } else if (target == FORMAT_ADPCM4) {
            s->active_frame_format_id = FORMAT_ADPCM4;
            s->bit_depth_hold_frames = 2;
        } else if (s->bit_depth_hold_frames > 0) {
            s->bit_depth_hold_frames--;
        } else {
            s->active_frame_format_id = FORMAT_ADPCM3;
        }
        return s->active_frame_format_id;
    }

    {
        int target_fmt = FORMAT_INT16;
        int min_fmt, max_fmt;
        if (peak_abs > 1.0001 && s->max_bit_depth >= 32 && s->allow_float32) {
            target_fmt = FORMAT_FLOAT32;
        } else if (peak_abs < 1e-5) {
            target_fmt = s->min_bit_depth <= 8 ? FORMAT_UINT8 : FORMAT_INT16;
        } else {
            double crest = peak_abs / (rms_level + 1e-12);
            double peak_db = 20.0 * log10(peak_abs + 1e-12);
            if (peak_db < -42.0 || crest > 14.0 ||
                (min_delta_abs > 0 && min_delta_abs < 3.5e-5 && peak_db < -18.0)) {
                if (s->max_bit_depth >= 32 && (peak_db < -66.0 || crest > 24.0))
                    target_fmt = s->allow_float32 ? FORMAT_FLOAT32 : FORMAT_INT32;
                else if (s->max_bit_depth >= 24)
                    target_fmt = FORMAT_INT24;
                else
                    target_fmt = FORMAT_INT16;
            } else if (peak_db < -24.0 || crest > 7.5) {
                target_fmt = s->max_bit_depth >= 24 ? FORMAT_INT24 : FORMAT_INT16;
            } else if (peak_db > -8.0 && crest < 2.6 && s->min_bit_depth <= 8) {
                target_fmt = FORMAT_UINT8;
            } else {
                target_fmt = FORMAT_INT16;
            }
        }

        min_fmt = s->min_bit_depth >= 32 ? (s->allow_float32 ? FORMAT_FLOAT32 : FORMAT_INT32)
                : s->min_bit_depth >= 24 ? FORMAT_INT24
                : s->min_bit_depth >= 16 ? FORMAT_INT16 : FORMAT_UINT8;
        max_fmt = s->max_bit_depth <= 8 ? FORMAT_UINT8
                : s->max_bit_depth <= 16 ? FORMAT_INT16
                : s->max_bit_depth <= 24 ? FORMAT_INT24
                : (s->allow_float32 ? FORMAT_FLOAT32 : FORMAT_INT32);
        if (target_fmt < min_fmt) target_fmt = min_fmt;
        if (target_fmt > max_fmt) target_fmt = max_fmt;

        if (s->is_first_frame) {
            s->active_frame_format_id = target_fmt;
            s->bit_depth_hold_frames = target_fmt > min_fmt ? 3 : 0;
        } else if (target_fmt >= s->active_frame_format_id) {
            s->active_frame_format_id = target_fmt;
            s->bit_depth_hold_frames = 3;
        } else if (s->bit_depth_hold_frames > 0) {
            s->bit_depth_hold_frames--;
        } else {
            s->active_frame_format_id = target_fmt;
        }
        return s->active_frame_format_id;
    }
}

static double enc_analyze_target_rate(DPCMEncoder *s, int analyze_source_len)
{
    const int max_fft = 2048, max_bits = 11;
    int analyze_len = analyze_source_len < max_fft ? analyze_source_len : max_fft;
    int fft_size = 256, fft_bits = 8;
    float *real = s->fft_real, *imag = s->fft_imag;
    float *bin_power = s->fft_bin_power;
    const float *in_l = s->in_l, *in_r = s->in_r;
    int denom, shift, half_n;
    double w_step, norm_factor, total_energy = 1e-15, peak_power = 1e-15;
    double peak_mask, energy_mask, threshold, max_freq_hz, required;
    int highest_bin = 1;

    while (fft_size < analyze_len && fft_size < max_fft) {
        fft_size <<= 1;
        fft_bits++;
    }
    denom = analyze_len > 1 ? analyze_len - 1 : 1;
    w_step = (2.0 * M_PI) / denom;
    for (int i = 0; i < analyze_len; i++) {
        double phase = w_step * i;
        double win = 0.42 - 0.5 * cos(phase) + 0.08 * cos(2.0 * phase);
        real[i] = (float)((double)in_l[i + 8] * win);
        imag[i] = (float)((double)in_r[i + 8] * win);
    }
    for (int i = analyze_len; i < fft_size; i++) {
        real[i] = 0.0f;
        imag[i] = 0.0f;
    }

    shift = max_bits - fft_bits;
    for (int i = 0; i < fft_size; i++) {
        int j = s->fft_bit_rev[i] >> shift;
        if (j > i) {
            float tr = real[i], ti = imag[i];
            real[i] = real[j]; imag[i] = imag[j];
            real[j] = tr; imag[j] = ti;
        }
    }

    for (int len = 2; len <= fft_size; len <<= 1) {
        int half_len = len >> 1;
        int table_step = max_fft / len;
        for (int i = 0; i < fft_size; i += len) {
            int k = 0;
            for (int j = 0; j < half_len; j++) {
                int idx_even = i + j;
                int idx_odd = idx_even + half_len;
                double wr = s->fft_cos[k], wi = s->fft_sin[k];
                double o_r, o_i, tr, ti;
                k += table_step;
                o_r = real[idx_odd];
                o_i = imag[idx_odd];
                tr = wr * o_r - wi * o_i;
                ti = wr * o_i + wi * o_r;
                real[idx_odd] = (float)(real[idx_even] - tr);
                imag[idx_odd] = (float)(imag[idx_even] - ti);
                real[idx_even] = (float)(real[idx_even] + tr);
                imag[idx_even] = (float)(imag[idx_even] + ti);
            }
        }
    }

    half_n = fft_size >> 1;
    norm_factor = 1.0 / ((double)analyze_len * analyze_len * 0.1764);
    for (int k = 1; k < half_n; k++) {
        int nk = fft_size - k;
        double p_pos = (double)real[k] * real[k] + (double)imag[k] * imag[k];
        double p_neg = (double)real[nk] * real[nk] + (double)imag[nk] * imag[nk];
        double p = (p_pos + p_neg) * norm_factor;
        bin_power[k] = (float)p;
        total_energy += p;
        if (p > peak_power) peak_power = p;
    }

    if (peak_power < 1e-9 && total_energy < 1e-8)
        return (double)s->min_sample_rate;

    peak_mask = peak_power * 6.3e-6;
    energy_mask = total_energy * 3.2e-6;
    threshold = peak_mask > energy_mask ? peak_mask : energy_mask;
    if (1e-7 > threshold) threshold = 1e-7;

    for (int k = half_n - 1; k >= 2; k--) {
        double pair_mean = 0.5 * ((double)bin_power[k] + bin_power[k - 1]);
        if (pair_mean > threshold || (double)bin_power[k] > threshold * 2.5) {
            highest_bin = k;
            break;
        }
    }
    max_freq_hz = ((highest_bin + 0.5) * s->base_sample_rate) / fft_size;
    required = max_freq_hz * s->nyquist_headroom;
    if (required >= s->base_sample_rate * 0.96)
        return (double)s->base_sample_rate;
    if (required < s->min_sample_rate) required = s->min_sample_rate;
    if (required > s->base_sample_rate) required = s->base_sample_rate;
    return required;
}

static int enc_detect_dynamic_frame_size(DPCMEncoder *s, const float *src_l,
                                         const float *src_r, int start_offset,
                                         int total_samples, int is_stereo)
{
    int remaining = total_samples - start_offset;
    int max_scan, cut_index;
    const int block_step = 64;

    if (remaining <= s->min_frame_size) return remaining;
    max_scan = remaining < s->max_frame_size ? remaining : s->max_frame_size;
    if (s->frame_mode_fixed)
        return remaining < s->fixed_frame_size ? remaining : s->fixed_frame_size;

    cut_index = max_scan;
    if (s->is_first_frame) {
        double init_energy = 0.0;
        for (int i = 0; i < block_step; i++) {
            int idx = start_offset + i;
            double v = is_stereo ? 0.5 * ((double)src_l[idx] + src_r[idx]) : (double)src_l[idx];
            init_energy += v * v;
        }
        s->running_frame_energy = init_energy / block_step > 1e-8 ? init_energy / block_step : 1e-8;
    }

    for (int offset = s->min_frame_size; offset + block_step <= max_scan; offset += block_step) {
        double block_energy = 0.0, mean_energy;
        for (int i = 0; i < block_step; i++) {
            int idx = start_offset + offset + i;
            double v = is_stereo ? 0.5 * ((double)src_l[idx] + src_r[idx]) : (double)src_l[idx];
            block_energy += v * v;
        }
        mean_energy = block_energy / block_step;
        if (mean_energy > s->running_frame_energy * 3.2 && mean_energy > 0.0005) {
            int search_end = max_scan - 1 < offset + 64 ? max_scan - 1 : offset + 64;
            double prev = is_stereo
                          ? 0.5 * ((double)src_l[start_offset + offset] + src_r[start_offset + offset])
                          : (double)src_l[start_offset + offset];
            for (int z = offset + 1; z <= search_end; z++) {
                double curr = is_stereo
                              ? 0.5 * ((double)src_l[start_offset + z] + src_r[start_offset + z])
                              : (double)src_l[start_offset + z];
                if ((prev <= 0.0 && curr > 0.0) || (prev >= 0.0 && curr < 0.0)) {
                    cut_index = z;
                    break;
                }
                prev = curr;
            }
            if (cut_index == max_scan) cut_index = offset;
            break;
        }
        s->running_frame_energy = 0.85 * s->running_frame_energy + 0.15 * mean_energy;
    }
    return cut_index;
}

/* ---- encodeFrame (PCM/ADPCM path) ---- */
static int enc_encode_frame(DPCMEncoder *s, const float *src_l, const float *src_r,
                            int src_offset, int src_len, int frame_len, int src_stereo,
                            uint8_t *dst, int dst_offset, int max_available_overlap)
{
    const float *sinc_table = ff_dpcm_sinc_table();
    int max_avail = max_available_overlap < 0 ? 0
                    : max_available_overlap > 255 ? 255 : max_available_overlap;
    int initial_overlap = FFMIN(s->overlap_samples, max_avail);
    int initial_len = frame_len + initial_overlap;
    double mid_energy = 1e-12, side_energy = 0.0, peak_abs = 0.0, sum_sq = 0.0;
    double min_delta = INFINITY, prev_mid = 0.0, rms_level;
    int frame_format_id;
    double raw_target_rate;
    int active_sample_rate, channel_mode, actual_overlap, encode_len;
    double normalized_side_ratio;
    int is_stereo_out, needs_filtering;
    double target_cutoff;
    double end_z1_l1 = 0, end_z2_l1 = 0, end_z1_l2 = 0, end_z2_l2 = 0, end_z1_l3 = 0, end_z2_l3 = 0;
    double end_z1_r1 = 0, end_z2_r1 = 0, end_z1_r2 = 0, end_z2_r2 = 0, end_z1_r3 = 0, end_z2_r3 = 0;
    float next_hist_l[8], next_hist_r[8];
    int last_idx, is_native, out_sample_count, missing_samples, base_decoded;
    int emit_explicit, packed_byte4, rate_bytes, ptr;
    const float *filt_l, *filt_r;

    (void)src_len;
    if (enc_ensure_plane(s, FFMAX(s->max_frame_size, frame_len) + 255 + 40) < 0)
        return AVERROR(ENOMEM);

    for (int i = 0; i < initial_len; i++) {
        float raw_l = src_l[src_offset + i];
        float raw_r = src_stereo ? src_r[src_offset + i] : raw_l;
        double l = isfinite(raw_l) ? raw_l : 0.0;
        double r = isfinite(raw_r) ? raw_r : 0.0;
        double mid = 0.5 * (l + r), side = 0.5 * (l - r);
        double abs_l, abs_r;
        s->in_l[i + 8] = (float)l;
        s->in_r[i + 8] = (float)r;
        abs_l = l < 0 ? -l : l;
        abs_r = r < 0 ? -r : r;
        if (abs_l > peak_abs) peak_abs = abs_l;
        if (abs_r > peak_abs) peak_abs = abs_r;
        if (i > 0) {
            double d = mid > prev_mid ? mid - prev_mid : prev_mid - mid;
            if (d > 1e-9 && d < min_delta) min_delta = d;
        }
        prev_mid = mid;
        mid_energy += mid * mid;
        side_energy += side * side;
        sum_sq += 0.5 * (l * l + r * r);
    }
    rms_level = sqrt(sum_sq / FFMAX(1, initial_len));
    frame_format_id = enc_select_auto_format(s, peak_abs, rms_level,
                                             isinf(min_delta) ? 0 : min_delta);

    raw_target_rate = enc_analyze_target_rate(s, initial_len);
    if (s->is_first_frame || raw_target_rate >= s->current_sample_rate) {
        s->current_sample_rate = raw_target_rate;
    } else {
        double frame_dur_ms = ((double)frame_len / s->base_sample_rate) * 1000.0;
        double release_alpha = exp(-frame_dur_ms / s->release_time_ms);
        s->current_sample_rate = raw_target_rate + release_alpha * (s->current_sample_rate - raw_target_rate);
    }
    active_sample_rate = (int)ff_dpcm_js_round(FFMIN(s->base_sample_rate,
                                 FFMAX(s->min_sample_rate, s->current_sample_rate)));
    if (active_sample_rate >= s->base_sample_rate * 0.975)
        active_sample_rate = s->base_sample_rate;

    normalized_side_ratio = side_energy / (mid_energy + side_energy);
    {
        /* decideStereoVariant lambda */
        int joint_or_lr;
        double ms_asym = fabs(mid_energy - side_energy) / (mid_energy + side_energy);
        if (s->stereo_mode == 1) joint_or_lr = CH_JOINT_MS;
        else if (s->stereo_mode == 2) joint_or_lr = CH_STEREO_LR;
        else joint_or_lr = ms_asym >= 0.15 ? CH_JOINT_MS : CH_STEREO_LR;

        if (!src_stereo) {
            s->active_channel_mode = CH_MONO;
            s->stereo_hold_frames = 0;
        } else if (s->is_first_frame) {
            if (normalized_side_ratio >= s->stereo_threshold) {
                s->active_channel_mode = joint_or_lr;
                s->stereo_hold_frames = 3;
            } else {
                s->active_channel_mode = CH_MONO;
                s->stereo_hold_frames = 0;
            }
        } else if (normalized_side_ratio >= s->stereo_threshold) {
            s->active_channel_mode = joint_or_lr;
            s->stereo_hold_frames = 3;
        } else if (s->active_channel_mode != CH_MONO) {
            if (s->stereo_hold_frames > 0) {
                s->stereo_hold_frames--;
                s->active_channel_mode = joint_or_lr;
            } else if (normalized_side_ratio < s->stereo_threshold * 0.65) {
                s->active_channel_mode = CH_MONO;
            } else {
                s->active_channel_mode = joint_or_lr;
            }
        }
    }
    channel_mode = s->active_channel_mode;

    /* calcOverlapForRate + fillPendingInput */
    actual_overlap = 0;
    {
        int min_base = (int)ceil(8.0 * ((double)s->base_sample_rate / active_sample_rate));
        int desired = s->overlap_samples > min_base ? s->overlap_samples : min_base;
        if (desired > 255) desired = 255;
        actual_overlap = FFMIN(max_avail, desired);
        if (s->overlap_samples <= 0) actual_overlap = 0;
    }
    encode_len = frame_len + actual_overlap;
    for (int i = initial_len; i < encode_len; i++) {
        float raw_l = src_l[src_offset + i];
        float raw_r = src_stereo ? src_r[src_offset + i] : raw_l;
        s->in_l[i + 8] = isfinite(raw_l) ? raw_l : 0.0f;
        s->in_r[i + 8] = isfinite(raw_r) ? raw_r : 0.0f;
    }

    if (s->max_bitrate > 0) {
        enc_enforce_max_bitrate(s, encode_len, frame_len, active_sample_rate,
                                channel_mode, frame_format_id);
        active_sample_rate = s->capped_rate;
        channel_mode = s->capped_channel_mode;
        frame_format_id = s->capped_format_id;
        {
            int min_base = (int)ceil(8.0 * ((double)s->base_sample_rate / active_sample_rate));
            int desired = s->overlap_samples > min_base ? s->overlap_samples : min_base;
            int updated_overlap;
            if (desired > 255) desired = 255;
            updated_overlap = FFMIN(max_avail, desired);
            if (s->overlap_samples <= 0) updated_overlap = 0;
            if (updated_overlap > actual_overlap) {
                for (int i = encode_len; i < frame_len + updated_overlap; i++) {
                    float raw_l = src_l[src_offset + i];
                    float raw_r = src_stereo ? src_r[src_offset + i] : raw_l;
                    s->in_l[i + 8] = isfinite(raw_l) ? raw_l : 0.0f;
                    s->in_r[i + 8] = isfinite(raw_r) ? raw_r : 0.0f;
                }
                actual_overlap = updated_overlap;
                encode_len = frame_len + actual_overlap;
                enc_enforce_max_bitrate(s, encode_len, frame_len, active_sample_rate,
                                        channel_mode, frame_format_id);
                active_sample_rate = s->capped_rate;
                channel_mode = s->capped_channel_mode;
                frame_format_id = s->capped_format_id;
            }
        }
        if (active_sample_rate < s->current_sample_rate)
            s->current_sample_rate = active_sample_rate;
        if (s->auto_bit_depth && frame_format_id < s->active_frame_format_id) {
            s->active_frame_format_id = frame_format_id;
            s->bit_depth_hold_frames = 0;
        }
    }

    is_stereo_out = channel_mode != CH_MONO;
    needs_filtering = active_sample_rate < s->base_sample_rate;
    target_cutoff = needs_filtering ? 0.47 * active_sample_rate : 0.488 * s->base_sample_rate;

    if (needs_filtering || s->was_filtered) {
        double glide_delta, start_cutoff;
        int glide_len;
        double z1_l1, z2_l1, z1_l2, z2_l2, z1_l3, z2_l3;
        double z1_r1, z2_r1, z1_r2, z2_r2, z1_r3, z2_r3;

        if (!s->was_filtered) {
            int pre_start;
            s->active_cutoff_hz = target_cutoff;
            enc_update_filter_coeffs(s, s->active_cutoff_hz);
            s->z1_l1 = s->z2_l1 = s->z1_l2 = s->z2_l2 = s->z1_l3 = s->z2_l3 = 0.0;
            s->z1_r1 = s->z2_r1 = s->z1_r2 = s->z2_r2 = s->z1_r3 = s->z2_r3 = 0.0;
            pre_start = src_offset - 48 > 0 ? src_offset - 48 : 0;
            if (pre_start < src_offset) {
                for (int p = pre_start; p < src_offset; p++) {
                    double pl = src_l[p];
                    double pr = src_stereo ? src_r[p] : pl;
                    double y1l = s->b0_1 * pl + s->z1_l1;
                    s->z1_l1 = s->b1_1 * pl - s->a1_1 * y1l + s->z2_l1;
                    s->z2_l1 = s->b2_1 * pl - s->a2_1 * y1l;
                    double y2l = s->b0_2 * y1l + s->z1_l2;
                    s->z1_l2 = s->b1_2 * y1l - s->a1_2 * y2l + s->z2_l2;
                    s->z2_l2 = s->b2_2 * y1l - s->a2_2 * y2l;
                    double y3l = s->b0_3 * y2l + s->z1_l3;
                    s->z1_l3 = s->b1_3 * y2l - s->a1_3 * y3l + s->z2_l3;
                    s->z2_l3 = s->b2_3 * y2l - s->a2_3 * y3l;

                    double y1r = s->b0_1 * pr + s->z1_r1;
                    s->z1_r1 = s->b1_1 * pr - s->a1_1 * y1r + s->z2_r1;
                    s->z2_r1 = s->b2_1 * pr - s->a2_1 * y1r;
                    double y2r = s->b0_2 * y1r + s->z1_r2;
                    s->z1_r2 = s->b1_2 * y1r - s->a1_2 * y2r + s->z2_r2;
                    s->z2_r2 = s->b2_2 * y1r - s->a2_2 * y2r;
                    double y3r = s->b0_3 * y2r + s->z1_r3;
                    s->z1_r3 = s->b1_3 * y2r - s->a1_3 * y3r + s->z2_r3;
                    s->z2_r3 = s->b2_3 * y2r - s->a2_3 * y3r;
                }
            } else {
                int mirror_span = (32 < encode_len ? 32 : encode_len) - 1;
                for (int w = mirror_span; w >= 0; w--) {
                    double xl = s->in_l[w + 8], xr = s->in_r[w + 8];
                    double y1l = s->b0_1 * xl + s->z1_l1;
                    s->z1_l1 = s->b1_1 * xl - s->a1_1 * y1l + s->z2_l1;
                    s->z2_l1 = s->b2_1 * xl - s->a2_1 * y1l;
                    double y2l = s->b0_2 * y1l + s->z1_l2;
                    s->z1_l2 = s->b1_2 * y1l - s->a1_2 * y2l + s->z2_l2;
                    s->z2_l2 = s->b2_2 * y1l - s->a2_2 * y2l;
                    double y3l = s->b0_3 * y2l + s->z1_l3;
                    s->z1_l3 = s->b1_3 * y2l - s->a1_3 * y3l + s->z2_l3;
                    s->z2_l3 = s->b2_3 * y2l - s->a2_3 * y3l;

                    double y1r = s->b0_1 * xr + s->z1_r1;
                    s->z1_r1 = s->b1_1 * xr - s->a1_1 * y1r + s->z2_r1;
                    s->z2_r1 = s->b2_1 * xr - s->a2_1 * y1r;
                    double y2r = s->b0_2 * y1r + s->z1_r2;
                    s->z1_r2 = s->b1_2 * y1r - s->a1_2 * y2r + s->z2_r2;
                    s->z2_r2 = s->b2_2 * y1r - s->a2_2 * y2r;
                    double y3r = s->b0_3 * y2r + s->z1_r3;
                    s->z1_r3 = s->b1_3 * y2r - s->a1_3 * y3r + s->z2_r3;
                    s->z2_r3 = s->b2_3 * y2r - s->a2_3 * y3r;
                }
            }
        }

        glide_len = (actual_overlap > 0 ? actual_overlap : 64) < encode_len
                    ? (actual_overlap > 0 ? actual_overlap : 64) : encode_len;
        start_cutoff = s->active_cutoff_hz;
        glide_delta = target_cutoff - start_cutoff;

        z1_l1 = s->z1_l1; z2_l1 = s->z2_l1; z1_l2 = s->z1_l2; z2_l2 = s->z2_l2;
        z1_l3 = s->z1_l3; z2_l3 = s->z2_l3;
        z1_r1 = s->z1_r1; z2_r1 = s->z2_r1; z1_r2 = s->z1_r2; z2_r2 = s->z2_r2;
        z1_r3 = s->z1_r3; z2_r3 = s->z2_r3;

        for (int i = 0; i < encode_len; i++) {
            double raw_l, raw_r, y1l, y2l, y3l, y1r, y2r, y3r;
            if ((i & 7) == 0) {
                if (i < glide_len && fabs(glide_delta) > 0.5) {
                    double t = (double)i / glide_len;
                    double smooth_t = 0.5 * (1.0 - cos(M_PI * t));
                    enc_update_filter_coeffs(s, start_cutoff + glide_delta * smooth_t);
                } else {
                    enc_update_filter_coeffs(s, target_cutoff);
                }
            }
            raw_l = s->in_l[i + 8];
            raw_r = s->in_r[i + 8];
            y1l = s->b0_1 * raw_l + z1_l1;
            z1_l1 = s->b1_1 * raw_l - s->a1_1 * y1l + z2_l1;
            z2_l1 = s->b2_1 * raw_l - s->a2_1 * y1l;
            y2l = s->b0_2 * y1l + z1_l2;
            z1_l2 = s->b1_2 * y1l - s->a1_2 * y2l + z2_l2;
            z2_l2 = s->b2_2 * y1l - s->a2_2 * y2l;
            y3l = s->b0_3 * y2l + z1_l3;
            z1_l3 = s->b1_3 * y2l - s->a1_3 * y3l + z2_l3;
            z2_l3 = s->b2_3 * y2l - s->a2_3 * y3l;

            y1r = s->b0_1 * raw_r + z1_r1;
            z1_r1 = s->b1_1 * raw_r - s->a1_1 * y1r + z2_r1;
            z2_r1 = s->b2_1 * raw_r - s->a2_1 * y1r;
            y2r = s->b0_2 * y1r + z1_r2;
            z1_r2 = s->b1_2 * y1r - s->a1_2 * y2r + z2_r2;
            z2_r2 = s->b2_2 * y1r - s->a2_2 * y2r;
            y3r = s->b0_3 * y2r + z1_r3;
            z1_r3 = s->b1_3 * y2r - s->a1_3 * y3r + z2_r3;
            z2_r3 = s->b2_3 * y2r - s->a2_3 * y3r;

            if (!is_stereo_out) {
                double m = 0.5 * (y3l + y3r);
                s->filt_l[i + 8] = (float)m;
                s->filt_r[i + 8] = (float)m;
            } else {
                s->filt_l[i + 8] = (float)y3l;
                s->filt_r[i + 8] = (float)y3r;
            }

            if (i == frame_len - 1) {
                s->z1_l1 = z1_l1; s->z2_l1 = z2_l1;
                s->z1_l2 = z1_l2; s->z2_l2 = z2_l2;
                s->z1_l3 = z1_l3; s->z2_l3 = z2_l3;
                s->z1_r1 = z1_r1; s->z2_r1 = z2_r1;
                s->z1_r2 = z1_r2; s->z2_r2 = z2_r2;
                s->z1_r3 = z1_r3; s->z2_r3 = z2_r3;
            }
        }

        end_z1_l1 = z1_l1; end_z2_l1 = z2_l1;
        end_z1_l2 = z1_l2; end_z2_l2 = z2_l2;
        end_z1_l3 = z1_l3; end_z2_l3 = z2_l3;
        end_z1_r1 = z1_r1; end_z2_r1 = z2_r1;
        end_z1_r2 = z1_r2; end_z2_r2 = z2_r2;
        end_z1_r3 = z1_r3; end_z2_r3 = z2_r3;

        s->active_cutoff_hz = target_cutoff;
        s->was_filtered = needs_filtering;
        if (!needs_filtering) {
            s->z1_l1 = s->z2_l1 = s->z1_l2 = s->z2_l2 = s->z1_l3 = s->z2_l3 = 0.0;
            s->z1_r1 = s->z2_r1 = s->z1_r2 = s->z2_r2 = s->z1_r3 = s->z2_r3 = 0.0;
        }
    } else {
        for (int i = 0; i < encode_len; i++) {
            int idx = i + 8;
            if (!is_stereo_out) {
                float m = (float)(0.5 * ((double)s->in_l[idx] + s->in_r[idx]));
                s->filt_l[idx] = m;
                s->filt_r[idx] = m;
            } else {
                s->filt_l[idx] = s->in_l[idx];
                s->filt_r[idx] = s->in_r[idx];
            }
        }
    }

    for (int g = 0; g < 8; g++) {
        next_hist_l[g] = s->filt_l[frame_len + g];
        next_hist_r[g] = s->filt_r[frame_len + g];
    }

    last_idx = encode_len + 7;
    if (s->has_enc_hist && frame_len >= 8) {
        for (int g = 0; g < 8; g++) {
            double hl = s->enc_hist_l[g], hr = s->enc_hist_r[g];
            if (!is_stereo_out) {
                float m = (float)(0.5 * (hl + hr));
                s->filt_l[g] = m;
                s->filt_r[g] = m;
            } else {
                s->filt_l[g] = (float)hl;
                s->filt_r[g] = (float)hr;
            }
        }
    } else {
        float first_l = s->filt_l[8], first_r = s->filt_r[8];
        for (int g = 1; g <= 8; g++) {
            int mir = last_idx < 8 + g ? last_idx : 8 + g;
            s->filt_l[8 - g] = (float)(2.0 * first_l - s->filt_l[mir]);
            s->filt_r[8 - g] = (float)(2.0 * first_r - s->filt_r[mir]);
        }
    }

    {
        float last_l = s->filt_l[last_idx], last_r = s->filt_r[last_idx];
        for (int g = 1; g <= 8; g++) {
            int look_idx = src_offset + encode_len - 1 + g;
            if (look_idx < src_len) {
                double l = src_l[look_idx];
                double r = src_stereo ? src_r[look_idx] : l;
                if (needs_filtering) {
                    double y1l = s->b0_1 * l + end_z1_l1;
                    end_z1_l1 = s->b1_1 * l - s->a1_1 * y1l + end_z2_l1;
                    end_z2_l1 = s->b2_1 * l - s->a2_1 * y1l;
                    double y2l = s->b0_2 * y1l + end_z1_l2;
                    end_z1_l2 = s->b1_2 * y1l - s->a1_2 * y2l + end_z2_l2;
                    end_z2_l2 = s->b2_2 * y1l - s->a2_2 * y2l;
                    l = s->b0_3 * y2l + end_z1_l3;
                    end_z1_l3 = s->b1_3 * y2l - s->a1_3 * l + end_z2_l3;
                    end_z2_l3 = s->b2_3 * y2l - s->a2_3 * l;

                    double y1r = s->b0_1 * r + end_z1_r1;
                    end_z1_r1 = s->b1_1 * r - s->a1_1 * y1r + end_z2_r1;
                    end_z2_r1 = s->b2_1 * r - s->a2_1 * y1r;
                    double y2r = s->b0_2 * y1r + end_z1_r2;
                    end_z1_r2 = s->b1_2 * y1r - s->a1_2 * y2r + end_z2_r2;
                    end_z2_r2 = s->b2_2 * y1r - s->a2_2 * y2r;
                    r = s->b0_3 * y2r + end_z1_r3;
                    end_z1_r3 = s->b1_3 * y2r - s->a1_3 * r + end_z2_r3;
                    end_z2_r3 = s->b2_3 * y2r - s->a2_3 * r;
                }
                {
                    double l0 = l, r0 = r;
                    (void)l0; (void)r0;
                }
                if (!is_stereo_out) {
                    float m = (float)(0.5 * (l + r));
                    s->filt_l[last_idx + g] = m;
                    s->filt_r[last_idx + g] = m;
                } else {
                    s->filt_l[last_idx + g] = (float)l;
                    s->filt_r[last_idx + g] = (float)r;
                }
            } else {
                int mir = last_idx - g > 8 ? last_idx - g : 8;
                s->filt_l[last_idx + g] = (float)(2.0 * last_l - s->filt_l[mir]);
                s->filt_r[last_idx + g] = (float)(2.0 * last_r - s->filt_r[mir]);
            }
        }
    }

    if (channel_mode == CH_JOINT_MS) {
        int total_span = encode_len + 16;
        for (int i = 0; i < total_span; i++) {
            double l = s->filt_l[i], r = s->filt_r[i];
            s->filt_l[i] = (float)(0.5 * (l + r));
            s->filt_r[i] = (float)(0.5 * (l - r));
        }
    }

    if (frame_len >= 8) {
        memcpy(s->enc_hist_l, next_hist_l, sizeof(s->enc_hist_l));
        memcpy(s->enc_hist_r, next_hist_r, sizeof(s->enc_hist_r));
        s->has_enc_hist = 1;
    }

    if (s->allow_format_switch && s->mdct_history_l) {
        const int N = s->mdct_block_size;
        int avail = frame_len < N ? frame_len : N;
        int start_copy = frame_len - avail;
        memmove(s->mdct_history_l, s->mdct_history_l + avail, (2 * N - avail) * sizeof(float));
        memmove(s->mdct_history_r, s->mdct_history_r + avail, (2 * N - avail) * sizeof(float));
        for (int i = 0; i < avail; i++) {
            float raw_l = src_l[src_offset + start_copy + i];
            float raw_r = src_stereo ? src_r[src_offset + start_copy + i] : raw_l;
            s->mdct_history_l[2 * N - avail + i] = isfinite(raw_l) ? raw_l : 0.0f;
            s->mdct_history_r[2 * N - avail + i] = isfinite(raw_r) ? raw_r : 0.0f;
        }
    }

    filt_l = s->filt_l;
    filt_r = s->filt_r;
    is_native = active_sample_rate == s->base_sample_rate;
    {
        double step_ratio = (double)s->base_sample_rate / active_sample_rate;
        out_sample_count = is_native ? encode_len
                                     : FFMAX(1, (int)ff_dpcm_js_round(encode_len / step_ratio));
    }
    {
        double dec_step_ratio = (double)active_sample_rate / s->base_sample_rate;
        base_decoded = is_native ? out_sample_count
                                 : FFMAX(1, (int)ff_dpcm_js_round(out_sample_count / dec_step_ratio));
    }
    missing_samples = encode_len - base_decoded;

    emit_explicit = s->auto_bit_depth || s->allow_format_switch;
    packed_byte4 = (((emit_explicit ? frame_format_id : 0) & 0x0F) << 4) | (channel_mode & 0x0F);
    rate_bytes = s->is24 ? 3 : 2;

    ptr = dst_offset;
    dst[ptr] = (uint8_t)(FRAME_SYNC & 0xFF);
    dst[ptr + 1] = (uint8_t)(FRAME_SYNC >> 8);
    ff_dpcm_write_rate(dst + ptr + 2, (uint32_t)active_sample_rate, s->is24);
    dst[ptr + 2 + rate_bytes] = (uint8_t)packed_byte4;
    dst[ptr + 3 + rate_bytes] = (uint8_t)(out_sample_count & 0xFF);
    dst[ptr + 4 + rate_bytes] = (uint8_t)((out_sample_count >> 8) & 0xFF);
    dst[ptr + 5 + rate_bytes] = (uint8_t)((out_sample_count >> 16) & 0xFF);
    dst[ptr + 6 + rate_bytes] = (uint8_t)((out_sample_count >> 24) & 0xFF);
    dst[ptr + 7 + rate_bytes] = (uint8_t)(missing_samples & 0xFF);
    dst[ptr + 8 + rate_bytes] = (uint8_t)((missing_samples >> 8) & 0xFF);
    dst[ptr + 9 + rate_bytes] = (uint8_t)actual_overlap;
    dst[ptr + 10 + rate_bytes] = 0;
    dst[ptr + 11 + rate_bytes] = 0;
    ptr += s->frame_header_size;

    if (frame_format_id == FORMAT_ADPCM4 || frame_format_id == FORMAT_ADPCM3) {
        if (is_native) {
            for (int n = 0; n < out_sample_count; n++) {
                s->in_l[n] = filt_l[n + 8];
                if (is_stereo_out) s->in_r[n] = filt_r[n + 8];
            }
        } else {
            double max_pos = encode_len - 0.50001;
            double sample_scale = (double)encode_len / out_sample_count;
            for (int n = 0; n < out_sample_count; n++) {
                double raw_pos = (n + 0.5) * sample_scale - 0.5;
                double src_pos = raw_pos < -0.5 ? -0.5 : raw_pos > max_pos ? max_pos : raw_pos;
                int i0 = (int)floor(src_pos);
                double mu = src_pos - i0;
                int phase_idx = ((int)(mu * 1024.0)) & 1023;
                int t_off = phase_idx << 4;
                int base = i0 + 1;
                double vl = 0.0, vr = 0.0;
                for (int k = 0; k < 16; k++) {
                    vl += (double)filt_l[base + k] * sinc_table[t_off + k];
                    vr += (double)filt_r[base + k] * sinc_table[t_off + k];
                }
                s->in_l[n] = (float)vl;
                if (is_stereo_out) s->in_r[n] = (float)vr;
            }
        }
        ptr = ff_dpcm_encode_adpcm_block(dst, ptr, s->in_l, s->in_r, out_sample_count,
                                         is_stereo_out, frame_format_id == FORMAT_ADPCM3);
    } else if (is_native) {
        for (int n = 0; n < out_sample_count; n++) {
            int idx = n + 8;
            ptr += ff_dpcm_write_sample(dst + ptr, filt_l[idx], frame_format_id);
            if (is_stereo_out)
                ptr += ff_dpcm_write_sample(dst + ptr, filt_r[idx], frame_format_id);
        }
    } else {
        double max_pos = encode_len - 0.50001;
        double sample_scale = (double)encode_len / out_sample_count;
        for (int n = 0; n < out_sample_count; n++) {
            double raw_pos = (n + 0.5) * sample_scale - 0.5;
            double src_pos = raw_pos < -0.5 ? -0.5 : raw_pos > max_pos ? max_pos : raw_pos;
            int i0 = (int)floor(src_pos);
            double mu = src_pos - i0;
            int phase_idx = ((int)(mu * 1024.0)) & 1023;
            int t_off = phase_idx << 4;
            int base = i0 + 1;
            double vl = 0.0, vr = 0.0;
            for (int k = 0; k < 16; k++) {
                vl += (double)filt_l[base + k] * sinc_table[t_off + k];
                vr += (double)filt_r[base + k] * sinc_table[t_off + k];
            }
            ptr += ff_dpcm_write_sample(dst + ptr, vl, frame_format_id);
            if (is_stereo_out)
                ptr += ff_dpcm_write_sample(dst + ptr, vr, frame_format_id);
        }
    }

    if (s->enable_crc16) {
        uint16_t crc = ff_dpcm_frame_crc16(dst + dst_offset, (size_t)(ptr - dst_offset), s->is24);
        dst[dst_offset + 10 + rate_bytes] = (uint8_t)(crc & 0xFF);
        dst[dst_offset + 11 + rate_bytes] = (uint8_t)(crc >> 8);
    }

    s->is_first_frame = 0;
    s->last_active_sample_rate = active_sample_rate;
    s->last_channel_mode = channel_mode;
    s->last_frame_format_id = frame_format_id;
    s->last_out_sample_count = out_sample_count;
    return ptr - dst_offset;
}

/* ---- streaming queue + packet FIFO ---- */

static int enc_ensure_out_buf(DPCMEncoder *s, int needed)
{
    uint8_t *nb;
    if (needed <= s->out_cap) return 0;
    nb = av_realloc_array(s->out_buf, needed, 1);
    if (!nb) return AVERROR(ENOMEM);
    s->out_buf = nb;
    s->out_cap = needed;
    return 0;
}

static int enc_push_packet(DPCMEncoder *s, const uint8_t *buf, int len,
                           int64_t pts, int64_t duration)
{
    DPCMOutFrame pkt;
    if (s->pkt_q_head + s->pkt_q_count >= s->pkt_q_cap) {
        int ncap = s->pkt_q_cap ? s->pkt_q_cap * 2 : 16;
        DPCMOutFrame *np = av_realloc_array(s->pkt_queue, ncap, sizeof(DPCMOutFrame));
        if (!np) return AVERROR(ENOMEM);
        s->pkt_queue = np;
        s->pkt_q_cap = ncap;
    }
    pkt.data = malloc(len ? len : 1);
    if (!pkt.data) return AVERROR(ENOMEM);
    memcpy(pkt.data, buf, len);
    pkt.len = len;
    pkt.pts = pts;
    pkt.duration = duration;
    s->pkt_queue[s->pkt_q_head + s->pkt_q_count++] = pkt;
    return 0;
}


static int enc_queue_append(DPCMEncoder *s, const float *l, const float *r, int n)
{
    if (s->q_len + n > s->q_cap) {
        int ncap = s->q_cap ? s->q_cap : 65536;
        float *nl, *nr;
        while (ncap < s->q_len + n) ncap *= 2;
        nl = av_realloc_array(s->q_l, ncap, sizeof(float));
        if (!nl) return AVERROR(ENOMEM);
        nr = av_realloc_array(s->q_r, ncap, sizeof(float));
        if (!nr) { s->q_l = nl; s->q_cap = ncap; return AVERROR(ENOMEM); }
        s->q_l = nl; s->q_r = nr; s->q_cap = ncap;
    }
    memcpy(s->q_l + s->q_len, l, n * sizeof(float));
    memcpy(s->q_r + s->q_len, r, n * sizeof(float));
    s->q_len += n;
    s->total_input_samples += n;
    return 0;
}

static void enc_compact_queue(DPCMEncoder *s)
{
    int64_t cursor_idx = s->cursor_abs - s->q_buf_start_abs;
    if (cursor_idx > 65536) {
        int drop = (int)(cursor_idx - 64);
        memmove(s->q_l, s->q_l + drop, (s->q_len - drop) * sizeof(float));
        memmove(s->q_r, s->q_r + drop, (s->q_len - drop) * sizeof(float));
        s->q_len -= drop;
        s->q_buf_start_abs += drop;
    }
}

static int enc_gen_pcm_packets(DPCMEncoder *s, int flushing)
{
    const int effective_max = s->frame_mode_fixed ? s->fixed_frame_size : s->max_frame_size;
    for (;;) {
        int64_t q_end = s->q_buf_start_abs + s->q_len;
        int64_t remaining = q_end - s->cursor_abs;
        int cursor_idx, frame_len, rem_after, max_avail, written, need;
        if (remaining < 1) break;
        if (!flushing && remaining < effective_max + s->overlap_samples + 8) break;
        cursor_idx = (int)(s->cursor_abs - s->q_buf_start_abs);
        frame_len = enc_detect_dynamic_frame_size(s, s->q_l, s->q_r, cursor_idx,
                                                  s->q_len, s->stream_is_stereo);
        if (frame_len < 1) break;
        rem_after = (int)(remaining - frame_len);
        max_avail = FFMIN(s->overlap_samples, rem_after);
        if (!flushing && s->overlap_samples > 0 && rem_after < s->overlap_samples) break;
        need = s->frame_header_size + (frame_len + 255) * 2 * 4 + 4096;
        if (enc_ensure_out_buf(s, need) < 0) return AVERROR(ENOMEM);
        written = enc_encode_frame(s, s->q_l, s->q_r, cursor_idx, s->q_len, frame_len,
                                   s->stream_is_stereo, s->out_buf, 0, max_avail);
        if (written < 0) return written;
        if (enc_push_packet(s, s->out_buf, written, s->next_pkt_pts, frame_len) < 0)
            return AVERROR(ENOMEM);
        s->next_pkt_pts += frame_len;
        s->cursor_abs += frame_len;
        enc_compact_queue(s);
    }
    return 0;
}

static int enc_mdct_needed(DPCMEncoder *s, int target_rate, double *next_exact_out)
{
    int N = s->mdct_block_size;
    double step_ratio = (double)s->base_sample_rate / target_rate;
    double next_exact = s->mdct_exact_base_cursor + N * step_ratio;
    int needed;
    *next_exact_out = next_exact;
    if (target_rate == s->base_sample_rate)
        needed = N;
    else
        needed = FFMAX(1, (int)(ff_dpcm_js_round(next_exact) - ff_dpcm_js_round(s->mdct_exact_base_cursor)));
    return needed;
}

static int enc_gen_mdct_packets(DPCMEncoder *s, int flushing)
{
    int target_rate = enc_get_mdct_target_rate(s, s->stream_is_stereo);
    if (flushing && s->flushed_final) return 0;
    for (;;) {
        double next_exact, next_exact2;
        int needed, needed_next, cursor_idx;
        int64_t q_end = s->q_buf_start_abs + s->q_len;
        int64_t remaining = q_end - s->cursor_abs;
        int available, rem_after_cur, next_avail, written, need;

        if (remaining < 1) break;
        needed = enc_mdct_needed(s, target_rate, &next_exact);
        if (!flushing) {
            /* wait until current and next block are fully queued */
            double saved = s->mdct_exact_base_cursor;
            s->mdct_exact_base_cursor = next_exact;
            needed_next = enc_mdct_needed(s, target_rate, &next_exact2);
            s->mdct_exact_base_cursor = saved;
            if (remaining < needed + needed_next) break;
            available = needed;
        } else {
            available = FFMIN(needed, (int)remaining);
        }
        rem_after_cur = (int)FFMAX(0, remaining - needed);
        next_avail = rem_after_cur > needed ? needed : rem_after_cur;
        cursor_idx = (int)(s->cursor_abs - s->q_buf_start_abs);
        s->mdct_exact_base_cursor = next_exact;
        need = s->frame_header_size + 65535 + 4096;
        if (enc_ensure_out_buf(s, need) < 0) return AVERROR(ENOMEM);
        written = enc_encode_mdct_frame(s, s->q_l, s->q_r, cursor_idx, available, needed,
                                        target_rate, s->stream_is_stereo, s->out_buf, 0,
                                        next_avail, needed);
        if (written < 0) return written;
        if (enc_push_packet(s, s->out_buf, written, s->next_pkt_pts, available) < 0)
            return AVERROR(ENOMEM);
        s->next_pkt_pts += available;
        s->cursor_abs += needed;
        enc_compact_queue(s);
        if (flushing && s->cursor_abs >= s->q_buf_start_abs + s->q_len) break;
    }

    if (flushing) {
        if (s->total_input_samples > 0 || s->mdct_frames_emitted > 0) {
            double next_exact;
            int needed, cursor_idx, written, need;
            needed = enc_mdct_needed(s, target_rate, &next_exact);
            s->mdct_exact_base_cursor = next_exact;
            cursor_idx = (int)(s->cursor_abs - s->q_buf_start_abs);
            need = s->frame_header_size + 65535 + 4096;
            if (enc_ensure_out_buf(s, need) < 0) return AVERROR(ENOMEM);
            written = enc_encode_mdct_frame(s, s->q_l, s->q_r, cursor_idx, 0, needed,
                                            target_rate, s->stream_is_stereo, s->out_buf, 0,
                                            0, needed);
            if (written < 0) return written;
            if (enc_push_packet(s, s->out_buf, written, s->next_pkt_pts, 0) < 0)
                return AVERROR(ENOMEM);
        }
        s->flushed_final = 1;
    }
    return 0;
}

/* ---- AVCodec ---- */


static void enc_reset_state(DPCMEncoder *s)
{
    s->is_first_frame = 1;
    s->current_sample_rate = s->base_sample_rate;
    s->running_frame_energy = 1e-8;
    s->active_channel_mode = CH_STEREO_LR;
    s->stereo_hold_frames = 0;
    s->active_frame_format_id = s->format_id;
    s->bit_depth_hold_frames = 0;
    memset(s->enc_hist_l, 0, sizeof(s->enc_hist_l));
    memset(s->enc_hist_r, 0, sizeof(s->enc_hist_r));
    s->has_enc_hist = 0;
    s->capped_rate = s->base_sample_rate;
    s->capped_channel_mode = CH_STEREO_LR;
    s->capped_format_id = FORMAT_INT16;
    s->last_active_sample_rate = 0;
    s->last_channel_mode = CH_STEREO_LR;
    s->last_frame_format_id = FORMAT_INT16;
    s->last_out_sample_count = 0;
    s->was_filtered = 0;
    s->active_cutoff_hz = 0.488 * s->base_sample_rate;
    s->last_computed_cutoff_hz = -1.0;
    s->z1_l1 = s->z1_l2 = s->z1_l3 = s->z2_l1 = s->z2_l2 = s->z2_l3 = 0.0;
    s->z1_r1 = s->z1_r2 = s->z1_r3 = s->z2_r1 = s->z2_r2 = s->z2_r3 = 0.0;
    s->mdct_bit_reservoir = 0.0;
    s->mdct_exact_base_cursor = 0.0;
    s->mdct_prev_block_type = MDCT_BLOCK_LONG;
    s->mdct_prev_gain = -1;
    s->last_mdct_gain = -1;
    s->has_mdct_prev_quant = 0;
    enc_reset_mdct_transition(s, 1);
}

/* ---- public API ---- */

void dpcm_enc_config_defaults(DPCMEncConfig *cfg)
{
    memset(cfg, 0, sizeof(*cfg));
    cfg->sample_format = "int16";
    cfg->frame_mode_fixed = 0;
    cfg->fixed_frame_size = 1024;
    cfg->min_frame_size = 256;
    cfg->max_frame_size = 2048;
    cfg->overlap_samples = 64;
    cfg->enable_crc16 = 1;
    cfg->min_sample_rate = 1000;
    cfg->nyquist_headroom = 2.22;
    cfg->stereo_threshold = 0.015;
    cfg->release_time_ms = 65;
    cfg->stereo_mode = 0;
    cfg->psychoacoustic = 1;
    cfg->intensity_stereo = 1;
    cfg->allow_format_switch = 0;
    cfg->bit_reservoir = 1;
    cfg->mdct_block_size = 0;
    cfg->min_bit_depth = 0;
    cfg->max_bit_depth = 0;
    cfg->allow_float32 = 1;
    cfg->encoder_tag = NULL;
}

static int enc_drain(DPCMEncoder *s, DPCMOutFrame **out, int *count)
{
    *out = NULL;
    *count = 0;
    if (s->pkt_q_count <= 0)
        return 0;
    *out = av_malloc_array(s->pkt_q_count, sizeof(DPCMOutFrame));
    if (!*out)
        return AVERROR(ENOMEM);
    memcpy(*out, &s->pkt_queue[s->pkt_q_head],
           s->pkt_q_count * sizeof(DPCMOutFrame));
    *count = s->pkt_q_count;
    s->pkt_q_head = 0;
    s->pkt_q_count = 0;
    return 0;
}

DPCMEncoder *dpcm_encoder_create(const DPCMEncConfig *cfg)
{
    DPCMEncoder *s;
    const char *fmt_str;
    int fmt_id, raw_block, block_n, max_n, bits, err;
    const DPCMFormatMeta *meta;

    if (!cfg || cfg->sample_rate < 256 || cfg->sample_rate > 0xFFFFFF)
        return NULL;
    if (cfg->channels < 1 || cfg->channels > 2)
        return NULL;

    s = calloc(1, sizeof(DPCMEncoder));
    if (!s)
        return NULL;

    s->base_sample_rate = cfg->sample_rate;
    fmt_str = cfg->sample_format ? cfg->sample_format : "int16";
    fmt_id = ff_dpcm_resolve_format_str(fmt_str, 0, 0, 0, 0, 0);
    meta = &ff_dpcm_format_meta[fmt_id];
    s->format_id = fmt_id;
    s->bit_depth = meta->bit_depth;
    s->bytes_per_sample = meta->bytes_per_sample;
    s->header_byte5 = meta->header_byte5;
    s->is_adpcm = meta->is_adpcm || !strncmp(fmt_str, "adpcm", 5) ||
                  !strcmp(fmt_str, "3a") || !strcmp(fmt_str, "4a");
    s->auto_bit_depth = fmt_id == FORMAT_AUTO;
    s->is_mdct = fmt_id == FORMAT_MDCT;
    s->allow_float32 = cfg->allow_float32;
    s->is24 = s->base_sample_rate > 65535;
    s->global_header_size = s->is24 ? GLOBAL_HEADER_SIZE_24 : GLOBAL_HEADER_SIZE_16;
    s->frame_header_size = s->is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    s->info_payload_size = s->is24 ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;

    s->frame_mode_fixed = cfg->frame_mode_fixed;
    s->fixed_frame_size = cfg->fixed_frame_size ? cfg->fixed_frame_size : 1024;
    s->min_frame_size = cfg->min_frame_size ? cfg->min_frame_size : 256;
    s->max_frame_size = cfg->max_frame_size ? cfg->max_frame_size : 2048;
    s->overlap_samples = cfg->overlap_samples < 0 ? 64
                       : cfg->overlap_samples > 255 ? 255 : cfg->overlap_samples;
    s->enable_crc16 = cfg->enable_crc16;
    s->min_sample_rate = cfg->min_sample_rate > 0 ? cfg->min_sample_rate : 1000;
    if (s->min_sample_rate < 256) s->min_sample_rate = 256;
    s->nyquist_headroom = cfg->nyquist_headroom > 0 ? cfg->nyquist_headroom : 2.22;
    s->stereo_threshold = cfg->stereo_threshold > 0 ? cfg->stereo_threshold : 0.015;
    s->release_time_ms = cfg->release_time_ms > 0 ? cfg->release_time_ms : 65;
    s->psychoacoustic = cfg->psychoacoustic;
    s->intensity_stereo = cfg->intensity_stereo;
    s->allow_format_switch = cfg->allow_format_switch;
    s->bit_reservoir = cfg->bit_reservoir;
    s->stereo_mode = cfg->stereo_mode;
    s->max_bitrate = cfg->max_bitrate_kbps > 0 ? cfg->max_bitrate_kbps : 0.0;

    if (cfg->encoder_tag) {
        size_t tl = strlen(cfg->encoder_tag);
        if (tl > 14) tl = 14;
        memcpy(s->encoder_tag, cfg->encoder_tag, tl);
        s->encoder_tag[tl] = '\0';
    } else {
        memcpy(s->encoder_tag, "DPCM v1.1", 10);
    }

    if (s->is_adpcm) {
        s->min_bit_depth = cfg->min_bit_depth > 0 ? cfg->min_bit_depth : 3;
        s->max_bit_depth = cfg->max_bit_depth > 0 ? cfg->max_bit_depth : 4;
    } else {
        s->min_bit_depth = cfg->min_bit_depth > 0 ? cfg->min_bit_depth : 8;
        s->max_bit_depth = cfg->max_bit_depth > 0 ? cfg->max_bit_depth : 32;
    }
    if (s->is_mdct) {
        s->auto_bit_depth = 0;
        s->min_bit_depth = 16;
        s->max_bit_depth = 16;
        if (s->min_sample_rate < 8000) s->min_sample_rate = 8000;
    }

    if (!ff_dpcm_sinc_table()) {
        dpcm_encoder_destroy(s);
        return NULL;
    }

    s->fft_real = ff_dpcm_mallocz_array(2048, sizeof(float));
    s->fft_imag = ff_dpcm_mallocz_array(2048, sizeof(float));
    s->fft_cos = ff_dpcm_mallocz_array(1024, sizeof(float));
    s->fft_sin = ff_dpcm_mallocz_array(1024, sizeof(float));
    s->fft_bin_power = ff_dpcm_mallocz_array(2048, sizeof(float));
    s->fft_bit_rev = ff_dpcm_mallocz_array(2048, sizeof(uint16_t));
    if (!s->fft_real || !s->fft_imag || !s->fft_cos || !s->fft_sin ||
        !s->fft_bin_power || !s->fft_bit_rev) {
        dpcm_encoder_destroy(s);
        return NULL;
    }
    for (int i = 0; i < 1024; i++) {
        double angle = (-2.0 * M_PI * i) / 2048.0;
        s->fft_cos[i] = (float)cos(angle);
        s->fft_sin[i] = (float)sin(angle);
    }
    bits = 11;
    for (int i = 0; i < 2048; i++) {
        int rev = 0, val = i;
        for (int b = 0; b < bits; b++) {
            rev = (rev << 1) | (val & 1);
            val >>= 1;
        }
        s->fft_bit_rev[i] = (uint16_t)rev;
    }

    if (s->is_mdct || s->allow_format_switch) {
        s->has_explicit_mdct_block_size = cfg->mdct_block_size != 0;
        raw_block = cfg->mdct_block_size ? cfg->mdct_block_size
                    : (s->fixed_frame_size ? s->fixed_frame_size : 1024);
        block_n = 128;
        while (block_n < raw_block && block_n < 4096) block_n <<= 1;
        s->default_mdct_block_size = block_n;
        s->mdct_block_size = block_n;
        max_n = block_n > 512 ? block_n : 512;

        s->mdct_core_default = calloc(1, sizeof(DPCMMdctCore));
        if (!s->mdct_core_default) { dpcm_encoder_destroy(s); return NULL; }
        err = ff_dpcm_mdct_core_init(s->mdct_core_default, block_n);
        if (err < 0) { dpcm_encoder_destroy(s); return NULL; }
        if (block_n == 512) {
            s->mdct_core512 = s->mdct_core_default;
        } else {
            s->mdct_core512 = calloc(1, sizeof(DPCMMdctCore));
            if (!s->mdct_core512) { dpcm_encoder_destroy(s); return NULL; }
            err = ff_dpcm_mdct_core_init(s->mdct_core512, 512);
            if (err < 0) { dpcm_encoder_destroy(s); return NULL; }
        }
        s->mdct_core = s->mdct_core_default;

        s->mdct_history_l = ff_dpcm_mallocz_array(2 * max_n, sizeof(float));
        s->mdct_history_r = ff_dpcm_mallocz_array(2 * max_n, sizeof(float));
        s->mdct_lookahead_l = ff_dpcm_mallocz_array(2 * max_n, sizeof(float));
        s->mdct_lookahead_r = ff_dpcm_mallocz_array(2 * max_n, sizeof(float));
        s->mdct_resampled_l = ff_dpcm_mallocz_array(max_n, sizeof(float));
        s->mdct_resampled_r = ff_dpcm_mallocz_array(max_n, sizeof(float));
        s->mdct_coeffs_l = ff_dpcm_mallocz_array(max_n, sizeof(float));
        s->mdct_coeffs_r = ff_dpcm_mallocz_array(max_n, sizeof(float));
        s->mdct_quant_l = ff_dpcm_mallocz_array(max_n, sizeof(int16_t));
        s->mdct_quant_r = ff_dpcm_mallocz_array(max_n, sizeof(int16_t));
        s->mdct_prev_quant_l = ff_dpcm_mallocz_array(max_n, sizeof(int16_t));
        s->mdct_prev_quant_r = ff_dpcm_mallocz_array(max_n, sizeof(int16_t));
        s->mdct_temporal_l = ff_dpcm_mallocz_array(22, sizeof(float));
        s->mdct_temporal_r = ff_dpcm_mallocz_array(22, sizeof(float));
        if (!s->mdct_history_l || !s->mdct_history_r || !s->mdct_lookahead_l ||
            !s->mdct_lookahead_r || !s->mdct_resampled_l || !s->mdct_resampled_r ||
            !s->mdct_coeffs_l || !s->mdct_coeffs_r || !s->mdct_quant_l ||
            !s->mdct_quant_r || !s->mdct_prev_quant_l || !s->mdct_prev_quant_r ||
            !s->mdct_temporal_l || !s->mdct_temporal_r) {
            dpcm_encoder_destroy(s);
            return NULL;
        }
        ff_dpcm_rc_init(&s->mdct_range_coder);
        s->mdct_prev_block_type = MDCT_BLOCK_LONG;
        enc_sync_mdct_bitrate_config(s);
    }

    if (enc_ensure_plane(s, (s->max_frame_size > s->fixed_frame_size ? s->max_frame_size : s->fixed_frame_size) + s->overlap_samples + 300) < 0) {
        dpcm_encoder_destroy(s);
        return NULL;
    }

    s->stream_is_stereo = cfg->channels == 2;
    enc_reset_state(s);
    return s;
}

void dpcm_encoder_destroy(DPCMEncoder *s)
{
    int i;
    if (!s) return;
    if (s->mdct_core_default && s->mdct_core_default != s->mdct_core512)
        ff_dpcm_mdct_core_free(s->mdct_core_default);
    if (s->mdct_core512)
        ff_dpcm_mdct_core_free(s->mdct_core512);
    free(s->mdct_core_default);
    free(s->mdct_core512);
    free(s->mdct_history_l); free(s->mdct_history_r);
    free(s->mdct_lookahead_l); free(s->mdct_lookahead_r);
    free(s->mdct_resampled_l); free(s->mdct_resampled_r);
    free(s->mdct_coeffs_l); free(s->mdct_coeffs_r);
    free(s->mdct_quant_l); free(s->mdct_quant_r);
    free(s->mdct_prev_quant_l); free(s->mdct_prev_quant_r);
    free(s->mdct_temporal_l); free(s->mdct_temporal_r);
    free(s->in_l); free(s->in_r);
    free(s->filt_l); free(s->filt_r);
    free(s->fft_real); free(s->fft_imag);
    free(s->fft_cos); free(s->fft_sin);
    free(s->fft_bin_power); free(s->fft_bit_rev);
    free(s->q_l); free(s->q_r);
    free(s->out_buf);
    for (i = 0; i < s->pkt_q_count; i++)
        free(s->pkt_queue[s->pkt_q_head + i].data);
    free(s->pkt_queue);
    free(s);
}

int dpcm_encoder_write(DPCMEncoder *s, const float *l, const float *r, int n,
                       DPCMOutFrame **out, int *out_count)
{
    int ret;
    *out = NULL;
    *out_count = 0;
    if (n > 0) {
        ret = enc_queue_append(s, l, r ? r : l, n);
        if (ret < 0) return ret;
        ret = s->is_mdct ? enc_gen_mdct_packets(s, 0) : enc_gen_pcm_packets(s, 0);
        if (ret < 0) return ret;
    }
    return enc_drain(s, out, out_count);
}

int dpcm_encoder_finish(DPCMEncoder *s, DPCMOutFrame **out, int *out_count)
{
    int ret = s->is_mdct ? enc_gen_mdct_packets(s, 1) : enc_gen_pcm_packets(s, 1);
    if (ret < 0) return ret;
    return enc_drain(s, out, out_count);
}

void dpcm_frames_free(DPCMOutFrame *frames, int count)
{
    int i;
    if (!frames) return;
    for (i = 0; i < count; i++)
        free(frames[i].data);
    free(frames);
}

int dpcm_encoder_global_header_size(const DPCMEncoder *enc) { return enc->global_header_size; }
int dpcm_encoder_frame_header_size(const DPCMEncoder *enc) { return enc->frame_header_size; }
int dpcm_encoder_info_payload_size(const DPCMEncoder *enc) { return enc->info_payload_size; }
int dpcm_encoder_base_rate(const DPCMEncoder *enc) { return enc->base_sample_rate; }
int dpcm_encoder_is24(const DPCMEncoder *enc) { return enc->is24; }
uint8_t dpcm_encoder_header_byte5(const DPCMEncoder *enc)
{
    int eff_fmt = enc->allow_format_switch ? FORMAT_AUTO : enc->format_id;
    if (enc->is24)
        return (uint8_t)(0xC0 | (eff_fmt & 0x0F));
    return enc->allow_format_switch ? 0 : enc->header_byte5;
}
const char *dpcm_encoder_tag(const DPCMEncoder *enc) { return enc->encoder_tag; }
uint8_t dpcm_encoder_info_flags(const DPCMEncoder *enc)
{
    uint8_t f = 0x02;
    if (!enc->frame_mode_fixed) f |= 0x01;
    if (ff_dpcm_format_meta[enc->format_id].is_float) f |= 0x04;
    if (enc->auto_bit_depth) f |= 0x08;
    if (enc->stereo_mode != 2) f |= 0x10;
    if (enc->enable_crc16) f |= 0x20;
    if (enc->psychoacoustic && enc->is_mdct) f |= 0x80;
    return f;
}
