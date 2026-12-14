/*
 * Dynamic PCM (.dpcm) decoder -- standalone native version.
 * Byte-compatible with javascript/dpcm.js DPCMDecoder (scalar path).
 * Adapted from the FFmpeg libavcodec port (dynpcmdec.c).
 */

#include <math.h>
#include <string.h>

#include "dpcm.h"
#include "dpcm_dec.h"

#define FFMIN(a, b) ((a) > (b) ? (b) : (a))
#define FFMAX(a, b) ((a) < (b) ? (b) : (a))

#define DYN_MAX_INPUT_SAMPLES 16640
#define DYN_MAX_OVERLAP 4096

struct DPCMDecoder {
    int suppress_noise;

    /* global header info (from extradata) */
    int header_parsed;
    int is24;
    int frame_header_size;
    int info_payload_size;
    int rate_bytes;
    int global_format_id;
    int base_rate;
    uint32_t total_frames;
    int is_live;
    uint32_t info_total_output;
    int64_t produced_total;

    /* scratch (frameIn intentionally never cleared after first use,
       mirroring the persistent JS arena) */
    float *frame_in_l, *frame_in_r;
    float *dec_out_l, *dec_out_r;
    int dec_out_cap;
    float *out_l, *out_r;
    int out_cap;
    float *prev_tail_l, *prev_tail_r;
    float *pcm_bridge_tail_l, *pcm_bridge_tail_r;
    float *fade_in_lut, *fade_out_lut;
    int fade_len_cached;

    float hist_l[8], hist_r[8];
    float mdct_last_out_l[8], mdct_last_out_r[8];
    int has_mdct_last_out;

    double noise_env_l, noise_env_r;

    int has_prev_tail;
    int prev_overlap_len;
    int prev_active_rate;
    int prev_format_id;
    int pcm_bridge_tail_len;

    /* MDCT state */
    int mdct_block_size;
    DPCMMdctCore *mdct_core;
    float *mdct_time2n_l, *mdct_time2n_r;
    float *mdct_coeffs_l, *mdct_coeffs_r;
    int16_t *mdct_quant_l, *mdct_quant_r;
    uint8_t mdct_sfb_l[22], mdct_sfb_r[22];
    uint8_t mdct_is_pan[22], mdct_prev_is_pan[22];
    int mdct_had_prev_is;
    float mdct_prev_band_rms_l[22], mdct_prev_band_rms_r[22];
    int mdct_last_sample_rate;
    float mdct_delay_l[8], mdct_delay_r[8];
    int mdct_delay_count;
    int has_mdct_hist;
    double mdct_exact_out_cursor;
    uint32_t mdct_noise_counter;
    DPCMRangeCoder *mdct_range_coder;

    long recovered_frames;
    long skipped_bytes;
};

static int ensure_pair_cap(float **l, float **r, int *cap, int needed)
{
    if (needed <= *cap) return 0;
    {
        int nc = *cap ? *cap : 1024;
        float *nl, *nr;
        while (nc < needed) nc *= 2;
        nl = av_realloc_array(*l, nc, sizeof(float));
        if (!nl) return AVERROR(ENOMEM);
        nr = av_realloc_array(*r, nc, sizeof(float));
        if (!nr) { *l = nl; *cap = nc; return AVERROR(ENOMEM); }
        memset(nl + *cap, 0, (nc - *cap) * sizeof(float));
        memset(nr + *cap, 0, (nc - *cap) * sizeof(float));
        *l = nl; *r = nr; *cap = nc;
    }
    return 0;
}

static void dec_init_mdct_state(DPCMDecoder *s, int block_size)
{
    int i;
    if (s->mdct_core) {
        ff_dpcm_mdct_core_free(s->mdct_core);
        av_freep(&s->mdct_core);
    }
    av_freep(&s->mdct_time2n_l); av_freep(&s->mdct_time2n_r);
    av_freep(&s->mdct_coeffs_l); av_freep(&s->mdct_coeffs_r);

    s->mdct_block_size = block_size;
    s->mdct_core = av_mallocz(sizeof(DPCMMdctCore));
    if (!s->mdct_core || ff_dpcm_mdct_core_init(s->mdct_core, block_size) < 0) {
        /* allocation failure is surfaced at first use via NULL checks */
        if (s->mdct_core && s->mdct_core->N == 0) { /* keep */ }
    }
    s->mdct_time2n_l = ff_dpcm_mallocz_array(2 * block_size, sizeof(float));
    s->mdct_time2n_r = ff_dpcm_mallocz_array(2 * block_size, sizeof(float));
    s->mdct_coeffs_l = ff_dpcm_mallocz_array(block_size, sizeof(float));
    s->mdct_coeffs_r = ff_dpcm_mallocz_array(block_size, sizeof(float));

    memset(s->prev_tail_l, 0, DYN_MAX_OVERLAP * sizeof(float));
    memset(s->prev_tail_r, 0, DYN_MAX_OVERLAP * sizeof(float));

    for (i = 0; i < 22; i++) s->mdct_prev_is_pan[i] = 7;
    s->mdct_had_prev_is = 0;
    memset(s->mdct_prev_band_rms_l, 0, sizeof(s->mdct_prev_band_rms_l));
    memset(s->mdct_prev_band_rms_r, 0, sizeof(s->mdct_prev_band_rms_r));
    s->mdct_last_sample_rate = -1;
    memset(s->mdct_delay_l, 0, sizeof(s->mdct_delay_l));
    memset(s->mdct_delay_r, 0, sizeof(s->mdct_delay_r));
    s->mdct_delay_count = 0;
    s->has_prev_tail = 0;
    s->prev_overlap_len = 0;
    s->has_mdct_hist = 0;
    s->mdct_exact_out_cursor = 0.0;
    s->mdct_noise_counter = 0;
}

static void dec_ensure_raised_cosine(DPCMDecoder *s, int len)
{
    if (len <= 0 || s->fade_len_cached == len) return;
    s->fade_len_cached = len;
    {
        double inv_len = M_PI / len;
        for (int i = 0; i < len; i++) {
            double w_in = 0.5 * (1.0 - cos(inv_len * (i + 0.5)));
            s->fade_in_lut[i] = (float)w_in;
            s->fade_out_lut[i] = (float)(1.0 - w_in);
        }
    }
}

static void dec_apply_low_bit_noise_suppression(DPCMDecoder *s, float *dst_l,
                                                float *dst_r, int start, int count,
                                                int sample_rate, int format_id)
{
    double floor_thresh = format_id == FORMAT_UINT8 ? 0.014
                          : format_id == FORMAT_ADPCM3 ? 0.012 : 0.0045;
    double inv_thresh = 1.0 / floor_thresh;
    int rate = sample_rate > 0 ? sample_rate : 48000;
    double attack_alpha = 1.0 - exp(-1.0 / (0.001 * rate));
    double release_alpha = 1.0 - exp(-1.0 / (0.030 * rate));
    double env_l = s->noise_env_l, env_r = s->noise_env_r;

    if (count <= 0) return;
    for (int i = 0; i < count; i++) {
        int idx = start + i;
        double sl = dst_l[idx], sr = dst_r[idx];
        double abs_l = sl < 0 ? -sl : sl;
        double abs_r = sr < 0 ? -sr : sr;
        env_l += (abs_l > env_l ? attack_alpha : release_alpha) * (abs_l - env_l);
        env_r += (abs_r > env_r ? attack_alpha : release_alpha) * (abs_r - env_r);
        if (env_l < floor_thresh) {
            double rl = env_l * inv_thresh;
            dst_l[idx] = (float)(sl * (0.15 + 0.85 * rl * rl));
        }
        if (env_r < floor_thresh) {
            double rr = env_r * inv_thresh;
            dst_r[idx] = (float)(sr * (0.15 + 0.85 * rr * rr));
        }
    }
    s->noise_env_l = env_l;
    s->noise_env_r = env_r;
}

static int dec_reconstruct_mdct_block(DPCMDecoder *s, const int16_t *quant_l,
                                      const int16_t *quant_r, int gain_l, int gain_r,
                                      int block_type, int channel_mode,
                                      float *out_l, float *out_r, int out_offset,
                                      int noise_level, uint32_t noise_seed,
                                      int weight_mode, const DPCMMdctExtInfo *ext,
                                      int is_start_band)
{
    const int N = s->mdct_block_size;
    DPCMMdctCore *core = s->mdct_core;
    const int is_stereo = channel_mode != CH_MONO;
    const int is_joint_ms = channel_mode == CH_JOINT_MS;
    const int has_is = is_joint_ms && is_start_band < 22;
    const int suppress_musical = s->suppress_noise &&
                                 (noise_level > 0 || weight_mode == 0 || (ext && ext->has_ext_meta));

    ff_dpcm_mdct_dequantize(core, quant_l, gain_l, s->mdct_sfb_l, s->mdct_coeffs_l,
                            noise_level, noise_seed, weight_mode, block_type,
                            suppress_musical, ext, 21, s->mdct_prev_band_rms_l);
    ff_dpcm_mdct_inverse(core, s->mdct_coeffs_l, block_type, s->mdct_time2n_l);

    if (is_stereo) {
        int side_max_fill = has_is ? (is_start_band - 1) : 21;
        ff_dpcm_mdct_dequantize(core, quant_r, gain_r, s->mdct_sfb_r, s->mdct_coeffs_r,
                                noise_level, noise_seed + 0x9E3779B9u, weight_mode,
                                block_type, suppress_musical, ext, side_max_fill,
                                s->mdct_prev_band_rms_r);
        if (is_joint_ms && ext && ext->stereo_width_boost) {
            int start_bin = N >> 3;
            int end_bin = has_is ? core->sfb_start[is_start_band] : N;
            for (int k = start_bin; k < end_bin; k++)
                s->mdct_coeffs_r[k] = (float)(s->mdct_coeffs_r[k] * 1.14);
        }
        if (has_is) {
            int can_smooth = s->mdct_had_prev_is && block_type != MDCT_BLOCK_SHORT &&
                             block_type != MDCT_BLOCK_START;
            for (int b = is_start_band; b < 22; b++) {
                int start = core->sfb_start[b], end = core->sfb_end[b];
                int cur_code = s->mdct_is_pan[b] & 0x0F;
                int prev_code = s->mdct_prev_is_pan[b] & 0x0F;
                double q_alpha = can_smooth
                    ? (0.68 * (double)core->is_pan_table[cur_code] +
                       0.32 * (double)core->is_pan_table[prev_code])
                    : (double)core->is_pan_table[cur_code];
                for (int k = start; k < end; k++)
                    s->mdct_coeffs_r[k] = (float)(q_alpha * (double)s->mdct_coeffs_l[k]);
            }
            memcpy(s->mdct_prev_is_pan, s->mdct_is_pan, 22);
            s->mdct_had_prev_is = 1;
        } else {
            s->mdct_had_prev_is = 0;
        }
        ff_dpcm_mdct_inverse(core, s->mdct_coeffs_r, block_type, s->mdct_time2n_r);
    } else {
        s->mdct_had_prev_is = 0;
    }

    {
        float *time_l = s->mdct_time2n_l, *time_r = s->mdct_time2n_r;
        float *tail_l = s->prev_tail_l, *tail_r = s->prev_tail_r;

        if (!s->has_prev_tail) {
            if (!is_stereo) {
                memcpy(tail_l, time_l + N, N * sizeof(float));
                memcpy(tail_r, tail_l, N * sizeof(float));
            } else if (is_joint_ms) {
                for (int i = 0; i < N; i++) {
                    double m = time_l[N + i], ss = time_r[N + i];
                    tail_l[i] = (float)(m + ss);
                    tail_r[i] = (float)(m - ss);
                }
            } else {
                memcpy(tail_l, time_l + N, N * sizeof(float));
                memcpy(tail_r, time_r + N, N * sizeof(float));
            }
            s->has_prev_tail = 1;
            s->prev_overlap_len = N;
            return 0;
        }

        if (!is_stereo) {
            for (int i = 0; i < N; i++) {
                double cur = time_l[i];
                out_l[out_offset + i] = (float)((double)tail_l[i] + cur);
                out_r[out_offset + i] = (float)((double)tail_r[i] + cur);
                tail_l[i] = time_l[N + i];
                tail_r[i] = time_l[N + i];
            }
        } else if (is_joint_ms) {
            for (int i = 0; i < N; i++) {
                double cur_m = time_l[i], cur_s = time_r[i];
                double next_m = time_l[N + i], next_s = time_r[N + i];
                out_l[out_offset + i] = (float)((double)tail_l[i] + (cur_m + cur_s));
                out_r[out_offset + i] = (float)((double)tail_r[i] + (cur_m - cur_s));
                tail_l[i] = (float)(next_m + next_s);
                tail_r[i] = (float)(next_m - next_s);
            }
        } else {
            for (int i = 0; i < N; i++) {
                out_l[out_offset + i] = (float)((double)tail_l[i] + time_l[i]);
                out_r[out_offset + i] = (float)((double)tail_r[i] + time_r[i]);
                tail_l[i] = time_l[N + i];
                tail_r[i] = time_r[N + i];
            }
        }
    }
    return N;
}

/* Decode one packet; writes produced samples into s->out_l/out_r. 0 if none. */
static int dec_decode_packet(DPCMDecoder *s, const uint8_t *data, int size)
{
    DPCMFrameCheck chk;
    int active_rate, channel_mode, format_id;
    double bps;
    uint32_t in_count;
    int missing, overlap;
    const float *sinc_table = ff_dpcm_sinc_table();
    const int base_rate = s->base_rate;
    const int fallback = s->global_format_id;

    ff_dpcm_validate_frame(data, size, 0, base_rate, fallback, s->is24,
                           DYN_MAX_INPUT_SAMPLES, &chk);
    if (!chk.valid) {
        s->has_prev_tail = 0;
        s->prev_overlap_len = 0;
        s->pcm_bridge_tail_len = 0;
        s->recovered_frames++;
        return 0;
    }
    if (chk.is_system) return 0;

    active_rate = (int)chk.active_rate;
    channel_mode = chk.channel_mode;
    format_id = chk.format_id;
    bps = chk.bytes_per_sample;
    in_count = chk.sample_count;
    missing = chk.missing_samples;
    overlap = chk.overlap_samples;

    {
        const int was_mdct = s->prev_format_id == FORMAT_MDCT;
        const int now_mdct = format_id == FORMAT_MDCT;
        if (!was_mdct && now_mdct) {
            s->pcm_bridge_tail_len = (s->has_prev_tail && s->prev_overlap_len > 0)
                                     ? s->prev_overlap_len : 0;
            if (s->pcm_bridge_tail_len > 0) {
                memcpy(s->pcm_bridge_tail_l, s->prev_tail_l,
                       s->pcm_bridge_tail_len * sizeof(float));
                memcpy(s->pcm_bridge_tail_r, s->prev_tail_r,
                       s->pcm_bridge_tail_len * sizeof(float));
            }
            s->has_prev_tail = 0;
            s->prev_overlap_len = 0;
            s->mdct_delay_count = 0;
            s->has_mdct_hist = 0;
            s->mdct_exact_out_cursor = 0.0;
        } else if (was_mdct && !now_mdct) {
            s->has_prev_tail = s->has_mdct_last_out;
            s->prev_overlap_len = 0;
            s->mdct_delay_count = 0;
            if (s->has_mdct_last_out) {
                memcpy(s->hist_l, s->mdct_last_out_l, sizeof(s->hist_l));
                memcpy(s->hist_r, s->mdct_last_out_r, sizeof(s->hist_r));
            }
        }
    }

    if (format_id == FORMAT_MDCT) {
        int payload_ptr = s->frame_header_size;
        int produced;
        int ext_byte = overlap;
        int has_ext = ext_byte != 0;
        int allow_long = (ext_byte & 0x20) != 0;
        DPCMMdctExtInfo ext_info;
        DPCMMdctBlockInfo blk;
        uint32_t noise_seed;
        int is_native;
        int N;

        if (s->mdct_last_sample_rate != -1 && s->mdct_last_sample_rate != active_rate) {
            memset(s->prev_tail_l, 0, DYN_MAX_OVERLAP * sizeof(float));
            memset(s->prev_tail_r, 0, DYN_MAX_OVERLAP * sizeof(float));
            s->has_prev_tail = 0;
            s->prev_overlap_len = 0;
            s->mdct_delay_count = 0;
            s->has_mdct_hist = 0;
            memset(s->mdct_prev_band_rms_l, 0, sizeof(s->mdct_prev_band_rms_l));
            memset(s->mdct_prev_band_rms_r, 0, sizeof(s->mdct_prev_band_rms_r));
            s->mdct_had_prev_is = 0;
        }
        s->mdct_last_sample_rate = active_rate;

        N = (int)in_count;
        if (!s->mdct_core || s->mdct_core->N != N)
            dec_init_mdct_state(s, N);
        if (!s->mdct_quant_l) {
            s->mdct_quant_l = ff_dpcm_mallocz_array(4096, sizeof(int16_t));
            s->mdct_quant_r = ff_dpcm_mallocz_array(4096, sizeof(int16_t));
            s->mdct_range_coder = av_mallocz(sizeof(DPCMRangeCoder));
            ff_dpcm_rc_init(s->mdct_range_coder);
        }

        memset(&ext_info, 0, sizeof(ext_info));
        if (has_ext) {
            ext_info.has_ext_meta = 1;
            ext_info.tonality = (float)((ext_byte & 0x07) / 7.0);
            ext_info.hf_restore_mode = (ext_byte >> 3) & 0x03;
            ext_info.stereo_width_boost = (ext_byte & 0x40) != 0;
            ext_info.post_de_ring = (ext_byte & 0x80) != 0;
        }

        blk = ff_dpcm_mdct_decode_block(s->mdct_core, data, payload_ptr,
                                        payload_ptr + missing,
                                        s->mdct_quant_l, s->mdct_quant_r,
                                        s->mdct_sfb_l, s->mdct_sfb_r,
                                        channel_mode, s->mdct_range_coder,
                                        allow_long, s->mdct_is_pan);
        s->mdct_noise_counter = (s->mdct_noise_counter + 1) & 0xFFFFFFFFu;
        noise_seed = (uint32_t)(s->mdct_noise_counter * 2654435761u);
        is_native = active_rate == base_rate;

        if (is_native) {
            if (ensure_pair_cap(&s->out_l, &s->out_r, &s->out_cap, N) < 0)
                return 0;
            produced = dec_reconstruct_mdct_block(
                s, s->mdct_quant_l, s->mdct_quant_r, blk.gain_l, blk.gain_r,
                blk.block_type, channel_mode, s->out_l, s->out_r, 0,
                blk.noise_level, noise_seed, blk.weight_mode,
                has_ext ? &ext_info : NULL, blk.is_start_band);
            if (produced > 0) {
                s->mdct_exact_out_cursor += produced;
                /* bridge + record tail */
                if (s->pcm_bridge_tail_len > 0) {
                    int cf_len = s->pcm_bridge_tail_len < produced ? s->pcm_bridge_tail_len : produced;
                    dec_ensure_raised_cosine(s, cf_len);
                    for (int n = 0; n < cf_len; n++) {
                        s->out_l[n] = (float)((double)s->pcm_bridge_tail_l[n] * s->fade_out_lut[n] +
                                              (double)s->out_l[n] * s->fade_in_lut[n]);
                        s->out_r[n] = (float)((double)s->pcm_bridge_tail_r[n] * s->fade_out_lut[n] +
                                              (double)s->out_r[n] * s->fade_in_lut[n]);
                    }
                    s->pcm_bridge_tail_len = 0;
                }
                if (produced >= 8) {
                    memcpy(s->mdct_last_out_l, s->out_l + produced - 8, 8 * sizeof(float));
                    memcpy(s->mdct_last_out_r, s->out_r + produced - 8, 8 * sizeof(float));
                } else {
                    int keep = 8 - produced;
                    memmove(s->mdct_last_out_l, s->mdct_last_out_l + produced, keep * sizeof(float));
                    memmove(s->mdct_last_out_r, s->mdct_last_out_r + produced, keep * sizeof(float));
                    memcpy(s->mdct_last_out_l + keep, s->out_l, produced * sizeof(float));
                    memcpy(s->mdct_last_out_r + keep, s->out_r, produced * sizeof(float));
                }
                s->has_mdct_last_out = 1;
            }
            s->prev_format_id = format_id;
            return produced;
        }

        /* non-native MDCT: reconstruct then sinc-upsample to base rate */
        if (ensure_pair_cap(&s->dec_out_l, &s->dec_out_r, &s->dec_out_cap, N) < 0)
            return 0;
        produced = dec_reconstruct_mdct_block(
            s, s->mdct_quant_l, s->mdct_quant_r, blk.gain_l, blk.gain_r,
            blk.block_type, channel_mode, s->dec_out_l, s->dec_out_r, 0,
            blk.noise_level, noise_seed, blk.weight_mode,
            has_ext ? &ext_info : NULL, blk.is_start_band);
        if (produced <= 0) {
            s->prev_format_id = format_id;
            return 0;
        }
        {
            float *raw_l = s->dec_out_l, *raw_r = s->dec_out_r;
            float *fin_l = s->frame_in_l, *fin_r = s->frame_in_r;
            int n_mdct = produced;
            int valid_count;
            double prev_exact, next_exact, phase_offset, exact_step, max_src_pos;
            int start_out, end_out, upsampled;

            if (!s->has_mdct_hist) {
                valid_count = n_mdct - 8;
                for (int i = 0; i < n_mdct; i++) {
                    fin_l[8 + i] = raw_l[i];
                    fin_r[8 + i] = raw_r[i];
                }
                {
                    float first_l = fin_l[8], first_r = fin_r[8];
                    int last_raw = 7 + n_mdct;
                    for (int g = 1; g <= 8; g++) {
                        int mir = last_raw < 8 + g ? last_raw : 8 + g;
                        fin_l[8 - g] = (float)(2.0 * first_l - fin_l[mir]);
                        fin_r[8 - g] = (float)(2.0 * first_r - fin_r[mir]);
                    }
                }
                s->has_mdct_hist = 1;
            } else {
                valid_count = n_mdct;
                for (int g = 0; g < 8; g++) {
                    fin_l[g] = s->hist_l[g];
                    fin_r[g] = s->hist_r[g];
                    fin_l[8 + g] = s->mdct_delay_l[g];
                    fin_r[8 + g] = s->mdct_delay_r[g];
                }
                for (int i = 0; i < n_mdct; i++) {
                    fin_l[16 + i] = raw_l[i];
                    fin_r[16 + i] = raw_r[i];
                }
            }

            if (n_mdct >= 16) {
                for (int g = 0; g < 8; g++) {
                    s->hist_l[g] = raw_l[n_mdct - 16 + g];
                    s->hist_r[g] = raw_r[n_mdct - 16 + g];
                    s->mdct_delay_l[g] = raw_l[n_mdct - 8 + g];
                    s->mdct_delay_r[g] = raw_r[n_mdct - 8 + g];
                }
                s->mdct_delay_count = 8;
            }

            if (valid_count <= 0) {
                s->prev_format_id = format_id;
                return 0;
            }

            prev_exact = s->mdct_exact_out_cursor;
            next_exact = prev_exact + ((double)valid_count * base_rate) / active_rate;
            start_out = (int)ff_dpcm_js_round(prev_exact);
            end_out = (int)ff_dpcm_js_round(next_exact);
            upsampled = end_out - start_out;
            if (upsampled < 1) upsampled = 1;
            s->mdct_exact_out_cursor = next_exact;

            if (ensure_pair_cap(&s->out_l, &s->out_r, &s->out_cap, upsampled) < 0)
                return 0;
            phase_offset = start_out - prev_exact;
            exact_step = (double)active_rate / base_rate;
            max_src_pos = valid_count + 7.49999;

            for (int n = 0; n < upsampled; n++) {
                double raw_pos = (n + 0.5 + phase_offset) * exact_step - 0.5;
                double src_pos = raw_pos < -1.0 ? -1.0 : raw_pos > max_src_pos ? max_src_pos : raw_pos;
                int i0 = (int)floor(src_pos);
                double mu = src_pos - i0;
                int phase_idx = ((int)(mu * 1024.0)) & 1023;
                int t_off = phase_idx << 4;
                int base = i0 + 1;
                double sl = 0.0, sr = 0.0;
                for (int k = 0; k < 16; k++) {
                    sl += (double)fin_l[base + k] * sinc_table[t_off + k];
                    sr += (double)fin_r[base + k] * sinc_table[t_off + k];
                }
                /* JS sums pairwise left-to-right; same order here (k ascending). */
                s->out_l[n] = isfinite(sl) ? (float)sl : 0.0f;
                s->out_r[n] = isfinite(sr) ? (float)sr : 0.0f;
            }
            /* bridge + record */
            if (s->pcm_bridge_tail_len > 0) {
                int cf_len = s->pcm_bridge_tail_len < upsampled ? s->pcm_bridge_tail_len : upsampled;
                dec_ensure_raised_cosine(s, cf_len);
                for (int n = 0; n < cf_len; n++) {
                    s->out_l[n] = (float)((double)s->pcm_bridge_tail_l[n] * s->fade_out_lut[n] +
                                          (double)s->out_l[n] * s->fade_in_lut[n]);
                    s->out_r[n] = (float)((double)s->pcm_bridge_tail_r[n] * s->fade_out_lut[n] +
                                          (double)s->out_r[n] * s->fade_in_lut[n]);
                }
                s->pcm_bridge_tail_len = 0;
            }
            if (upsampled >= 8) {
                memcpy(s->mdct_last_out_l, s->out_l + upsampled - 8, 8 * sizeof(float));
                memcpy(s->mdct_last_out_r, s->out_r + upsampled - 8, 8 * sizeof(float));
            } else {
                int keep = 8 - upsampled;
                memmove(s->mdct_last_out_l, s->mdct_last_out_l + upsampled, keep * sizeof(float));
                memmove(s->mdct_last_out_r, s->mdct_last_out_r + upsampled, keep * sizeof(float));
                memcpy(s->mdct_last_out_l + keep, s->out_l, upsampled * sizeof(float));
                memcpy(s->mdct_last_out_r + keep, s->out_r, upsampled * sizeof(float));
            }
            s->has_mdct_last_out = 1;
            s->prev_format_id = format_id;
            return upsampled;
        }
    }

    /* PCM / ADPCM path */
    {
        int payload_ptr = s->frame_header_size;
        float *fin_l = s->frame_in_l, *fin_r = s->frame_in_r;
        const int is_joint_ms = channel_mode == CH_JOINT_MS;
        int is_native, base_decoded, full_len, net_out;
        int last_idx, cut_pos;
        float *dout_l, *dout_r;

        if (format_id == FORMAT_ADPCM4 || format_id == FORMAT_ADPCM3) {
            ff_dpcm_decode_adpcm_block(data, payload_ptr, fin_l, fin_r,
                                       (int)in_count, channel_mode,
                                       format_id == FORMAT_ADPCM3);
        } else if (format_id == FORMAT_INT16) {
            if (channel_mode == CH_MONO) {
                for (uint32_t i = 0; i < in_count; i++) {
                    float v = (int16_t)(data[payload_ptr] | (data[payload_ptr + 1] << 8)) * (1.0f / 32768.0f);
                    payload_ptr += 2;
                    fin_l[i + 8] = v;
                    fin_r[i + 8] = v;
                }
            } else if (is_joint_ms) {
                for (uint32_t i = 0; i < in_count; i++) {
                    float mid = (int16_t)(data[payload_ptr] | (data[payload_ptr + 1] << 8)) * (1.0f / 32768.0f);
                    float side = (int16_t)(data[payload_ptr + 2] | (data[payload_ptr + 3] << 8)) * (1.0f / 32768.0f);
                    payload_ptr += 4;
                    fin_l[i + 8] = mid + side;
                    fin_r[i + 8] = mid - side;
                }
            } else {
                for (uint32_t i = 0; i < in_count; i++) {
                    fin_l[i + 8] = (int16_t)(data[payload_ptr] | (data[payload_ptr + 1] << 8)) * (1.0f / 32768.0f);
                    fin_r[i + 8] = (int16_t)(data[payload_ptr + 2] | (data[payload_ptr + 3] << 8)) * (1.0f / 32768.0f);
                    payload_ptr += 4;
                }
            }
        } else if (format_id == FORMAT_FLOAT32) {
            if (channel_mode == CH_MONO) {
                for (uint32_t i = 0; i < in_count; i++) {
                    float v = ff_dpcm_read_sample(data + payload_ptr, FORMAT_FLOAT32);
                    payload_ptr += 4;
                    fin_l[i + 8] = v;
                    fin_r[i + 8] = v;
                }
            } else if (is_joint_ms) {
                for (uint32_t i = 0; i < in_count; i++) {
                    double mid = ff_dpcm_read_sample(data + payload_ptr, FORMAT_FLOAT32);
                    double side = ff_dpcm_read_sample(data + payload_ptr + 4, FORMAT_FLOAT32);
                    payload_ptr += 8;
                    fin_l[i + 8] = (float)((double)mid + side);
                    fin_r[i + 8] = (float)((double)mid - side);
                }
            } else {
                for (uint32_t i = 0; i < in_count; i++) {
                    fin_l[i + 8] = ff_dpcm_read_sample(data + payload_ptr, FORMAT_FLOAT32);
                    fin_r[i + 8] = ff_dpcm_read_sample(data + payload_ptr + 4, FORMAT_FLOAT32);
                    payload_ptr += 8;
                }
            }
        } else {
            int step = (int)bps;
            if (channel_mode == CH_MONO) {
                for (uint32_t i = 0; i < in_count; i++) {
                    float v = ff_dpcm_read_sample(data + payload_ptr, format_id);
                    payload_ptr += step;
                    fin_l[i + 8] = v;
                    fin_r[i + 8] = v;
                }
            } else if (is_joint_ms) {
                for (uint32_t i = 0; i < in_count; i++) {
                    double mid = ff_dpcm_read_sample(data + payload_ptr, format_id);
                    double side = ff_dpcm_read_sample(data + payload_ptr + step, format_id);
                    payload_ptr += step * 2;
                    fin_l[i + 8] = (float)((double)mid + side);
                    fin_r[i + 8] = (float)((double)mid - side);
                }
            } else {
                for (uint32_t i = 0; i < in_count; i++) {
                    fin_l[i + 8] = ff_dpcm_read_sample(data + payload_ptr, format_id);
                    fin_r[i + 8] = ff_dpcm_read_sample(data + payload_ptr + step, format_id);
                    payload_ptr += step * 2;
                }
            }
        }

        s->has_mdct_hist = 0;
        s->mdct_delay_count = 0;
        s->mdct_exact_out_cursor = 0.0;

        is_native = active_rate == base_rate;
        {
            double step_ratio = (double)active_rate / base_rate;
            base_decoded = is_native ? (int)in_count
                                     : (int)ff_dpcm_js_round((double)in_count / step_ratio);
            if (base_decoded < 1) base_decoded = 1;
        }
        full_len = base_decoded + missing;
        if (full_len < 1) full_len = 1;
        net_out = full_len - overlap;
        if (net_out < 1) net_out = 1;

        if (ensure_pair_cap(&s->dec_out_l, &s->dec_out_r, &s->dec_out_cap, full_len) < 0)
            return 0;
        dout_l = s->dec_out_l;
        dout_r = s->dec_out_r;

        last_idx = (int)in_count + 7;
        if (s->has_prev_tail) {
            memcpy(fin_l, s->hist_l, 8 * sizeof(float));
            memcpy(fin_r, s->hist_r, 8 * sizeof(float));
        } else {
            float first_l = fin_l[8], first_r = fin_r[8];
            for (int g = 1; g <= 8; g++) {
                int mir = last_idx < 8 + g ? last_idx : 8 + g;
                fin_l[8 - g] = (float)((double)first_l + 0.5 * ((double)first_l - fin_l[mir]));
                fin_r[8 - g] = (float)((double)first_r + 0.5 * ((double)first_r - fin_r[mir]));
            }
        }
        {
            float last_l = fin_l[last_idx], last_r = fin_r[last_idx];
            for (int g = 1; g <= 8; g++) {
                int mir = last_idx - g > 8 ? last_idx - g : 8;
                fin_l[last_idx + g] = (float)((double)last_l + 0.5 * ((double)last_l - fin_l[mir]));
                fin_r[last_idx + g] = (float)((double)last_r + 0.5 * ((double)last_r - fin_r[mir]));
            }
        }

        cut_pos = overlap > 0
                  ? (int)ff_dpcm_js_round(((double)net_out * in_count) / full_len)
                  : (int)in_count;
        if (cut_pos < 1) cut_pos = 1;
        if (cut_pos > (int)in_count) cut_pos = (int)in_count;
        for (int g = 0; g < 8; g++) {
            int hist_idx = 8 + cut_pos - 8 + g;
            if (hist_idx < 8) hist_idx = 8;
            if (hist_idx > last_idx) hist_idx = last_idx;
            s->hist_l[g] = fin_l[hist_idx];
            s->hist_r[g] = fin_r[hist_idx];
        }

        if (is_native && full_len == (int)in_count) {
            memcpy(dout_l, fin_l + 8, full_len * sizeof(float));
            memcpy(dout_r, fin_r + 8, full_len * sizeof(float));
        } else {
            double max_src_pos = (double)in_count - 0.50001;
            double sample_scale = (double)in_count / full_len;
            for (int n = 0; n < full_len; n++) {
                double raw_pos = (n + 0.5) * sample_scale - 0.5;
                double src_pos = raw_pos < -0.5 ? -0.5 : raw_pos > max_src_pos ? max_src_pos : raw_pos;
                int i0 = (int)floor(src_pos);
                double mu = src_pos - i0;
                int phase_idx = ((int)(mu * 1024.0)) & 1023;
                int t_off = phase_idx << 4;
                int base = i0 + 1;
                double sl = 0.0, sr = 0.0;
                for (int k = 0; k < 16; k++) {
                    sl += (double)fin_l[base + k] * sinc_table[t_off + k];
                    sr += (double)fin_r[base + k] * sinc_table[t_off + k];
                }
                dout_l[n] = isfinite(sl) ? (float)sl : 0.0f;
                dout_r[n] = isfinite(sr) ? (float)sr : 0.0f;
            }
        }

        if (s->has_prev_tail && s->prev_overlap_len > 0) {
            int cf_len = s->prev_overlap_len < full_len ? s->prev_overlap_len : full_len;
            dec_ensure_raised_cosine(s, cf_len);
            for (int n = 0; n < cf_len; n++) {
                dout_l[n] = (float)((double)s->prev_tail_l[n] * s->fade_out_lut[n] +
                                    (double)dout_l[n] * s->fade_in_lut[n]);
                dout_r[n] = (float)((double)s->prev_tail_r[n] * s->fade_out_lut[n] +
                                    (double)dout_r[n] * s->fade_in_lut[n]);
            }
        }

        if (ensure_pair_cap(&s->out_l, &s->out_r, &s->out_cap, net_out) < 0)
            return 0;
        memcpy(s->out_l, dout_l, net_out * sizeof(float));
        memcpy(s->out_r, dout_r, net_out * sizeof(float));

        if (s->suppress_noise &&
            (format_id == FORMAT_ADPCM3 || format_id == FORMAT_ADPCM4 ||
             format_id == FORMAT_UINT8)) {
            dec_apply_low_bit_noise_suppression(s, s->out_l, s->out_r, 0, net_out,
                                                base_rate, format_id);
        }

        {
            int saved_tail = full_len - net_out;
            if (saved_tail > 0) {
                int copy_tail = saved_tail < DYN_MAX_OVERLAP ? saved_tail : DYN_MAX_OVERLAP;
                memcpy(s->prev_tail_l, dout_l + net_out, copy_tail * sizeof(float));
                memcpy(s->prev_tail_r, dout_r + net_out, copy_tail * sizeof(float));
                s->prev_overlap_len = copy_tail;
                s->has_prev_tail = 1;
            } else {
                s->prev_overlap_len = 0;
                s->has_prev_tail = 1;
            }
        }

        s->prev_active_rate = active_rate;
        s->prev_format_id = format_id;
        return net_out;
    }
}

static int dec_parse_global_header(DPCMDecoder *s, const uint8_t *data, int size)
{
    DPCMByte5Info fmt;
    if (size < GLOBAL_HEADER_SIZE_16) return AVERROR_INVALIDDATA;
    if ((uint32_t)(data[0] << 24 | data[1] << 16 | data[2] << 8 | data[3]) != DPCM_MAGIC)
        return AVERROR_INVALIDDATA;
    if (data[4] != DPCM_VERSION) return AVERROR_INVALIDDATA;
    ff_dpcm_decode_byte5(data[5], &fmt);
    s->is24 = fmt.is24;
    s->frame_header_size = s->is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    s->info_payload_size = s->is24 ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;
    s->rate_bytes = s->is24 ? 3 : 2;
    s->global_format_id = fmt.format_id;
    s->base_rate = (int)ff_dpcm_read_rate(data + 6, s->is24);
    {
        const uint8_t *p = data + 6 + s->rate_bytes;
        s->total_frames = (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
                          ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
    }
    s->is_live = s->total_frames == LIVE_STREAM_FRAME_COUNT;
    s->header_parsed = 1;
    {
        int ghdr = s->is24 ? GLOBAL_HEADER_SIZE_24 : GLOBAL_HEADER_SIZE_16;
        if (size >= ghdr + 19) {
            const uint8_t *p = data + ghdr + 15;
        s->info_total_output = (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
                               ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
        }
    }
    return 0;
}

void dpcm_decoder_reset(DPCMDecoder *s)
{
    s->has_prev_tail = 0;
    s->noise_env_l = 0.0;
    s->noise_env_r = 0.0;
    s->prev_overlap_len = 0;
    s->prev_active_rate = 0;
    s->prev_format_id = FORMAT_AUTO;
    s->pcm_bridge_tail_len = 0;
    memset(s->hist_l, 0, sizeof(s->hist_l));
    memset(s->hist_r, 0, sizeof(s->hist_r));
    memset(s->mdct_last_out_l, 0, sizeof(s->mdct_last_out_l));
    memset(s->mdct_last_out_r, 0, sizeof(s->mdct_last_out_r));
    s->has_mdct_last_out = 0;
    s->mdct_last_sample_rate = -1;
    s->has_mdct_hist = 0;
    s->mdct_exact_out_cursor = 0.0;
    s->mdct_delay_count = 0;
    s->mdct_noise_counter = 0;
    s->mdct_had_prev_is = 0;
    for (int i = 0; i < 22; i++) s->mdct_prev_is_pan[i] = 7;
    memset(s->mdct_prev_band_rms_l, 0, sizeof(s->mdct_prev_band_rms_l));
    memset(s->mdct_prev_band_rms_r, 0, sizeof(s->mdct_prev_band_rms_r));
    s->recovered_frames = 0;
    s->skipped_bytes = 0;
    s->produced_total = 0;
}

/* ---- public API ---- */

void dpcm_dec_config_defaults(DPCMDecConfig *cfg)
{
    memset(cfg, 0, sizeof(*cfg));
    cfg->suppress_noise = 1;
    cfg->info_total_output = 0;
}

DPCMDecoder *dpcm_decoder_create(const DPCMDecConfig *cfg,
                                 const uint8_t *global_header, int header_len)
{
    DPCMDecoder *s = calloc(1, sizeof(DPCMDecoder));
    int ret;
    if (!s)
        return NULL;
    s->suppress_noise = cfg ? cfg->suppress_noise : 1;
    s->frame_header_size = FRAME_HEADER_SIZE_16;
    s->info_payload_size = INFO_PAYLOAD_SIZE_16;
    s->rate_bytes = 2;
    s->global_format_id = FORMAT_INT16;
    s->prev_format_id = FORMAT_AUTO;
    s->mdct_last_sample_rate = -1;
    s->fade_len_cached = -1;

    if (!ff_dpcm_sinc_table()) {
        dpcm_decoder_destroy(s);
        return NULL;
    }

    s->frame_in_l = ff_dpcm_mallocz_array(DYN_MAX_INPUT_SAMPLES + 64, sizeof(float));
    s->frame_in_r = ff_dpcm_mallocz_array(DYN_MAX_INPUT_SAMPLES + 64, sizeof(float));
    s->prev_tail_l = ff_dpcm_mallocz_array(DYN_MAX_OVERLAP, sizeof(float));
    s->prev_tail_r = ff_dpcm_mallocz_array(DYN_MAX_OVERLAP, sizeof(float));
    s->pcm_bridge_tail_l = ff_dpcm_mallocz_array(DYN_MAX_OVERLAP, sizeof(float));
    s->pcm_bridge_tail_r = ff_dpcm_mallocz_array(DYN_MAX_OVERLAP, sizeof(float));
    s->fade_in_lut = ff_dpcm_mallocz_array(DYN_MAX_OVERLAP, sizeof(float));
    s->fade_out_lut = ff_dpcm_mallocz_array(DYN_MAX_OVERLAP, sizeof(float));
    if (!s->frame_in_l || !s->frame_in_r || !s->prev_tail_l || !s->prev_tail_r ||
        !s->pcm_bridge_tail_l || !s->pcm_bridge_tail_r || !s->fade_in_lut || !s->fade_out_lut) {
        dpcm_decoder_destroy(s);
        return NULL;
    }

    for (int i = 0; i < 22; i++) s->mdct_prev_is_pan[i] = 7;

    if (global_header && header_len >= GLOBAL_HEADER_SIZE_16) {
        ret = dec_parse_global_header(s, global_header, header_len);
        if (ret < 0) {
            dpcm_decoder_destroy(s);
            return NULL;
        }
    }
    if (cfg && cfg->info_total_output > 0)
        s->info_total_output = cfg->info_total_output;
    if (s->base_rate <= 0)
        s->base_rate = 48000;

    dec_init_mdct_state(s, 512);
    if (!s->mdct_core) {
        dpcm_decoder_destroy(s);
        return NULL;
    }
    return s;
}

void dpcm_decoder_destroy(DPCMDecoder *s)
{
    if (!s) return;
    if (s->mdct_core) {
        ff_dpcm_mdct_core_free(s->mdct_core);
        free(s->mdct_core);
    }
    free(s->mdct_time2n_l); free(s->mdct_time2n_r);
    free(s->mdct_coeffs_l); free(s->mdct_coeffs_r);
    free(s->mdct_quant_l); free(s->mdct_quant_r);
    free(s->mdct_range_coder);
    free(s->frame_in_l); free(s->frame_in_r);
    free(s->dec_out_l); free(s->dec_out_r);
    free(s->out_l); free(s->out_r);
    free(s->prev_tail_l); free(s->prev_tail_r);
    free(s->pcm_bridge_tail_l); free(s->pcm_bridge_tail_r);
    free(s->fade_in_lut); free(s->fade_out_lut);
    free(s);
}

int dpcm_decoder_decode(DPCMDecoder *s, const uint8_t *frame, int len,
                        const float **out_l, const float **out_r, int *samples)
{
    int produced = dec_decode_packet(s, frame, len);
    *out_l = s->out_l;
    *out_r = s->out_r;
    *samples = 0;
    if (produced <= 0)
        return 0;
    if (s->info_total_output > 0) {
        int64_t remaining = (int64_t)s->info_total_output - s->produced_total;
        if (remaining <= 0)
            return 0;
        if (produced > remaining)
            produced = (int)remaining;
    }
    s->produced_total += produced;
    *samples = produced;
    return 0;
}

int dpcm_decoder_base_rate(const DPCMDecoder *dec) { return dec->base_rate; }
int dpcm_decoder_is24(const DPCMDecoder *dec) { return dec->is24; }
int dpcm_decoder_frame_header_size(const DPCMDecoder *dec) { return dec->frame_header_size; }
int dpcm_decoder_global_format_id(const DPCMDecoder *dec) { return dec->global_format_id; }
