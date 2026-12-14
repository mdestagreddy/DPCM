/*
 * Dynamic PCM (.dpcm) -- Pure MDCT core, FastDCT-IV and range coder.
 * Direct port of the corresponding classes in javascript/dpcm.js.
 * Buffers are float (matching JS Float32Array storage); scalar math is
 * done in double (matching JS numbers), with rounding on every store.
 */

#include <math.h>
#include <string.h>

#include "dpcm.h"

/* ------------------------------------------------------------------ */
/* Range coder                                                         */
/* ------------------------------------------------------------------ */

static int rc_init_table(uint16_t *freq, uint16_t *bit, int alphabet_size, int is_high_band)
{
    int sum = 0;
    memset(bit, 0, 257 * sizeof(uint16_t));
    for (int i = 0; i < alphabet_size; i++) {
        int w;
        if (is_high_band)
            w = i < 16 ? (48u >> (i >> 2)) : (i < 24 ? 6 : 1);
        else
            w = i < 4 ? (32 >> i) : (i < 16 ? 4 : (i < 32 ? 12 : (i < 80 ? 3 : 1)));
        if (w < 1) w = 1;
        freq[i] = w;
        bit[i + 1] = w;
        sum += w;
    }
    for (int i = 1; i <= 256; i++) {
        int parent = i + (i & -i);
        if (parent <= 256) bit[parent] += bit[i];
    }
    return sum;
}

static void rc_reset_model(DPCMRangeCoder *rc, int alphabet_size)
{
    rc->alphabet_size = alphabet_size;
    rc->total_freq0 = rc_init_table(rc->freq0, rc->bit0, alphabet_size, 0);
    rc->total_freq1 = rc_init_table(rc->freq1, rc->bit1, alphabet_size, 1);
    rc->active_ctx = 0;
    rc->freq = rc->freq0;
    rc->bit = rc->bit0;
    rc->total_freq = rc->total_freq0;
}

void ff_dpcm_rc_init(DPCMRangeCoder *rc)
{
    memset(rc, 0, sizeof(*rc));
    rc_reset_model(rc, 256);
    rc->low = 0;
    rc->range = 0xFFFFFFFFu;
    rc->code = 0;
    rc->decode_ptr = 0;
}

void ff_dpcm_rc_set_context(DPCMRangeCoder *rc, int ctx_id)
{
    if (ctx_id == rc->active_ctx) return;
    if (rc->active_ctx == 0) rc->total_freq0 = rc->total_freq;
    else                     rc->total_freq1 = rc->total_freq;
    rc->active_ctx = ctx_id;
    if (ctx_id == 0) {
        rc->freq = rc->freq0; rc->bit = rc->bit0; rc->total_freq = rc->total_freq0;
    } else {
        rc->freq = rc->freq1; rc->bit = rc->bit1; rc->total_freq = rc->total_freq1;
    }
}

static void rc_update_model(DPCMRangeCoder *rc, int sym)
{
    uint16_t *freq = rc->freq, *bit = rc->bit;
    freq[sym] += 4;
    rc->total_freq += 4;
    for (int i = sym + 1; i <= 256; i += i & -i)
        bit[i] += 4;
    if (rc->total_freq >= 16384) {
        const int n = rc->alphabet_size;
        int sum = 0;
        memset(bit, 0, 257 * sizeof(uint16_t));
        for (int i = 0; i < n; i++) {
            uint16_t f = (freq[i] + 1) >> 1;
            freq[i] = f;
            bit[i + 1] = f;
            sum += f;
        }
        for (int i = 1; i <= 256; i++) {
            int parent = i + (i & -i);
            if (parent <= 256) bit[parent] += bit[i];
        }
        rc->total_freq = sum;
    }
}

void ff_dpcm_rc_begin_encode(DPCMRangeCoder *rc, int alphabet_size)
{
    rc_reset_model(rc, alphabet_size);
    rc->low = 0;
    rc->range = 0xFFFFFFFFu;
}

int ff_dpcm_rc_encode_symbol(DPCMRangeCoder *rc, int sym, uint8_t *dst, int ptr)
{
    uint16_t *bit = rc->bit;
    uint32_t cum_low = 0;
    uint32_t low, range;
    int total;

    if (sym < 0 || sym >= rc->alphabet_size) sym = 0;

    for (int i = sym; i > 0; i &= i - 1) cum_low += bit[i];
    total = rc->total_freq;
    low = rc->low;
    range = (uint32_t)((double)rc->range / (double)total);
    if (!range) range = 1;
    low = low + cum_low * range;
    range = (uint32_t)rc->freq[sym] * range;
    if (!range) range = 1;

    for (;;) {
        if ((low ^ (low + range)) >= 0x01000000u) {
            if (range >= 0x00010000u) break;
            range = (-low) & 0x0000FFFFu;
            if (!range) range = 1;
        }
        dst[ptr++] = (uint8_t)(low >> 24);
        range <<= 8;
        low <<= 8;
    }
    rc->low = low;
    rc->range = range;
    rc_update_model(rc, sym);
    return ptr;
}

int ff_dpcm_rc_encode_bit(DPCMRangeCoder *rc, int bit_val, uint8_t *dst, int ptr)
{
    uint32_t low = rc->low;
    uint32_t range = (rc->range >> 1) | 0u;
    if (!range) range = 1;
    if (bit_val) low = low + range;
    for (;;) {
        if ((low ^ (low + range)) >= 0x01000000u) {
            if (range >= 0x00010000u) break;
            range = (-low) & 0x0000FFFFu;
            if (!range) range = 1;
        }
        dst[ptr++] = (uint8_t)(low >> 24);
        range <<= 8;
        low <<= 8;
    }
    rc->low = low;
    rc->range = range;
    return ptr;
}

int ff_dpcm_rc_encode_raw(DPCMRangeCoder *rc, uint32_t val, int bit_count, uint8_t *dst, int ptr)
{
    uint32_t low = rc->low, range = rc->range;
    for (int b = bit_count - 1; b >= 0; b--) {
        range >>= 1;
        if (!range) range = 1;
        if ((val >> b) & 1) low = low + range;
        for (;;) {
            if ((low ^ (low + range)) >= 0x01000000u) {
                if (range >= 0x00010000u) break;
                range = (-low) & 0x0000FFFFu;
                if (!range) range = 1;
            }
            dst[ptr++] = (uint8_t)(low >> 24);
            range <<= 8;
            low <<= 8;
        }
    }
    rc->low = low;
    rc->range = range;
    return ptr;
}

int ff_dpcm_rc_finish_encode(DPCMRangeCoder *rc, uint8_t *dst, int ptr)
{
    uint32_t low = rc->low;
    for (int i = 0; i < 4; i++) {
        dst[ptr++] = (uint8_t)(low >> 24);
        low <<= 8;
    }
    return ptr;
}

void ff_dpcm_rc_begin_decode(DPCMRangeCoder *rc, int alphabet_size,
                             const uint8_t *src, int ptr, int end_ptr)
{
    uint32_t code = 0;
    rc_reset_model(rc, alphabet_size);
    rc->low = 0;
    rc->range = 0xFFFFFFFFu;
    for (int i = 0; i < 4; i++) {
        uint32_t byte_val = ptr < end_ptr ? src[ptr++] : 0;
        code = (code << 8) | byte_val;
    }
    rc->code = code;
    rc->decode_ptr = ptr;
}

int ff_dpcm_rc_decode_symbol(DPCMRangeCoder *rc, const uint8_t *src, int end_ptr)
{
    const int total = rc->total_freq;
    uint32_t low = rc->low;
    uint32_t range = (uint32_t)((double)rc->range / (double)total);
    uint32_t code, ptr, raw_target, target;
    uint16_t *bit;
    int sym = 0;
    uint32_t cum_low = 0;

    if (!range) range = 1;
    code = rc->code;
    ptr = (uint32_t)rc->decode_ptr;
    raw_target = (uint32_t)(((code - low)) / (double)range);
    target = raw_target >= (uint32_t)total ? (uint32_t)(total - 1) : raw_target;

    bit = rc->bit;
    for (int step = 128; step > 0; step >>= 1) {
        int next_idx = sym + step;
        uint32_t next_cum = cum_low + bit[next_idx];
        if (next_cum <= target) {
            sym = next_idx;
            cum_low = next_cum;
        }
    }

    low = low + cum_low * range;
    range = (uint32_t)rc->freq[sym] * range;
    if (!range) range = 1;

    for (;;) {
        if ((low ^ (low + range)) >= 0x01000000u) {
            if (range >= 0x00010000u) break;
            range = (-low) & 0x0000FFFFu;
            if (!range) range = 1;
        }
        {
            int p = (int)ptr;
            uint32_t byte_val = p < end_ptr ? src[p++] : 0;
            ptr = (uint32_t)p;
            code = (code << 8) | byte_val;
        }
        range <<= 8;
        low <<= 8;
    }

    rc->low = low;
    rc->range = range;
    rc->code = code;
    rc->decode_ptr = (int)ptr;
    rc_update_model(rc, sym);
    return sym;
}

int ff_dpcm_rc_decode_bit(DPCMRangeCoder *rc, const uint8_t *src, int end_ptr)
{
    uint32_t low = rc->low;
    uint32_t range = (rc->range >> 1) | 0u;
    uint32_t code = rc->code;
    int ptr = rc->decode_ptr;
    int bit_val;

    if (!range) range = 1;
    bit_val = ((code - low) >= range) ? 1 : 0;
    if (bit_val) low = low + range;
    for (;;) {
        if ((low ^ (low + range)) >= 0x01000000u) {
            if (range >= 0x00010000u) break;
            range = (-low) & 0x0000FFFFu;
            if (!range) range = 1;
        }
        {
            uint32_t byte_val = ptr < end_ptr ? src[ptr++] : 0;
            code = (code << 8) | byte_val;
        }
        range <<= 8;
        low <<= 8;
    }
    rc->low = low;
    rc->range = range;
    rc->code = code;
    rc->decode_ptr = ptr;
    return bit_val;
}

uint32_t ff_dpcm_rc_decode_raw(DPCMRangeCoder *rc, int bit_count, const uint8_t *src, int end_ptr)
{
    uint32_t low = rc->low, range = rc->range;
    uint32_t code = rc->code;
    int ptr = rc->decode_ptr;
    uint32_t val = 0;

    for (int b = bit_count - 1; b >= 0; b--) {
        range >>= 1;
        if (!range) range = 1;
        if ((code - low) >= range) {
            val |= (1u << b);
            low = low + range;
        }
        for (;;) {
            if ((low ^ (low + range)) >= 0x01000000u) {
                if (range >= 0x00010000u) break;
                range = (-low) & 0x0000FFFFu;
                if (!range) range = 1;
            }
            {
                uint32_t byte_val = ptr < end_ptr ? src[ptr++] : 0;
                code = (code << 8) | byte_val;
            }
            range <<= 8;
            low <<= 8;
        }
    }
    rc->low = low;
    rc->range = range;
    rc->code = code;
    rc->decode_ptr = ptr;
    return val;
}

/* ------------------------------------------------------------------ */
/* FastDCT4                                                            */
/* ------------------------------------------------------------------ */

int ff_dpcm_dct4_init(DPCMFMDCT *d, int N)
{
    int M, bits;
    const double ortho_scale = sqrt(2.0 / (double)N);
    memset(d, 0, sizeof(*d));
    if (N < 8 || (N & (N - 1)) != 0) return AVERROR(EINVAL);
    d->N = N;
    d->half_n = N >> 1;
    M = d->half_n;

    d->pre_cos     = av_malloc_array(M, sizeof(float));
    d->pre_sin     = av_malloc_array(M, sizeof(float));
    d->post_cos    = av_malloc_array(M, sizeof(float));
    d->post_sin    = av_malloc_array(M, sizeof(float));
    d->fft_cos     = av_malloc_array(M >> 1, sizeof(float));
    d->fft_neg_sin = av_malloc_array(M >> 1, sizeof(float));
    d->bit_rev     = av_malloc_array(M, sizeof(uint16_t));
    d->re          = av_malloc_array(M, sizeof(float));
    d->im          = av_malloc_array(M, sizeof(float));
    if (!d->pre_cos || !d->pre_sin || !d->post_cos || !d->post_sin ||
        !d->fft_cos || !d->fft_neg_sin || !d->bit_rev || !d->re || !d->im) {
        ff_dpcm_dct4_free(d);
        return AVERROR(ENOMEM);
    }

    for (int k = 0; k < M; k++) {
        double pre_angle = (M_PI * (2.0 * k + 0.5)) / (2.0 * N);
        double post_angle = (M_PI * k) / N;
        d->pre_cos[k]  = (float)cos(pre_angle);
        d->pre_sin[k]  = (float)sin(pre_angle);
        d->post_cos[k] = (float)(cos(post_angle) * ortho_scale);
        d->post_sin[k] = (float)(sin(post_angle) * ortho_scale);
    }
    for (int i = 0; i < (M >> 1); i++) {
        double angle = (2.0 * M_PI * i) / M;
        d->fft_cos[i]     = (float)cos(angle);
        d->fft_neg_sin[i] = (float)(-sin(angle));
    }
    bits = 0;
    for (int v = M; v > 1; v >>= 1) bits++;
    for (int i = 0; i < M; i++) {
        int rev = 0, val = i;
        for (int b = 0; b < bits; b++) {
            rev = (rev << 1) | (val & 1);
            val >>= 1;
        }
        d->bit_rev[i] = (uint16_t)rev;
    }
    return 0;
}

void ff_dpcm_dct4_free(DPCMFMDCT *d)
{
    av_freep(&d->pre_cos); av_freep(&d->pre_sin);
    av_freep(&d->post_cos); av_freep(&d->post_sin);
    av_freep(&d->fft_cos); av_freep(&d->fft_neg_sin);
    av_freep(&d->bit_rev); av_freep(&d->re); av_freep(&d->im);
}


void ff_dpcm_dct4_transform(DPCMFMDCT *d, const float *input, float *output)
{
    const int N = d->N, M = d->half_n;
    float *re = d->re, *im = d->im;
    const float *pre_cos = d->pre_cos, *pre_sin = d->pre_sin;
    const uint16_t *bit_rev = d->bit_rev;


    for (int k = 0; k < M; k++) {
        int k2 = k << 1;
        double a = input[k2];
        double b = input[N - 1 - k2];
        double c = pre_cos[k], s = pre_sin[k];
        int dst = bit_rev[k];
        re[dst] = (float)(a * c + b * s);
        im[dst] = (float)(b * c - a * s);
    }

    for (int i = 0; i < M; i += 4) {
        double r0 = re[i],     i0 = im[i];
        double r1 = re[i + 1], i1 = im[i + 1];
        double r2 = re[i + 2], i2 = im[i + 2];
        double r3 = re[i + 3], i3 = im[i + 3];
        double a0r = r0 + r1, a0i = i0 + i1;
        double a1r = r0 - r1, a1i = i0 - i1;
        double a2r = r2 + r3, a2i = i2 + i3;
        double a3r = r2 - r3, a3i = i2 - i3;

        re[i]     = (float)(a0r + a2r);
        im[i]     = (float)(a0i + a2i);
        re[i + 2] = (float)(a0r - a2r);
        im[i + 2] = (float)(a0i - a2i);

        re[i + 1] = (float)(a1r + a3i);
        im[i + 1] = (float)(a1i - a3r);
        re[i + 3] = (float)(a1r - a3i);
        im[i + 3] = (float)(a1i + a3r);
    }

    {
        const float *fft_cos = d->fft_cos, *fft_neg_sin = d->fft_neg_sin;
        for (int size = 8; size <= M; size <<= 1) {
            int half = size >> 1;
            int step = M / size;
            for (int i = 0; i < M; i += size) {
                int tw_idx = 0;
                for (int j = 0; j < half; j++) {
                    double wr = fft_cos[tw_idx], wi = fft_neg_sin[tw_idx];
                    int even_, odd;
                    double oR, oI, tr, ti;
                    tw_idx += step;
                    even_ = i + j;
                    odd = even_ + half;
                    oR = re[odd];
                    oI = im[odd];
                    tr = wr * oR - wi * oI;
                    ti = wr * oI + wi * oR;
                    re[odd]  = (float)(re[even_] - tr);
                    im[odd]  = (float)(im[even_] - ti);
                    re[even_] = (float)(re[even_] + tr);
                    im[even_] = (float)(im[even_] + ti);
                }
            }
        }
    }

    {
        const float *post_cos = d->post_cos, *post_sin = d->post_sin;
        for (int k = 0; k < M; k++) {
            int k2 = k << 1;
            double r = re[k], ii = im[k];
            double c = post_cos[k], s = post_sin[k];
            output[k2]         = (float)(r * c + ii * s);
            output[N - 1 - k2] = (float)(r * s - ii * c);
        }
    }
}

/* ------------------------------------------------------------------ */
/* Global quantization tables                                          */
/* ------------------------------------------------------------------ */

double ff_dpcm_sf_scale[16];
double ff_dpcm_inv_sf_scale[16];
double ff_dpcm_gain_step[256];
double ff_dpcm_inv_gain_step[256];

static int tables_once;

static void init_tables_once(void)
{
    for (int i = 0; i < 16; i++) {
        ff_dpcm_sf_scale[i]     = pow(2.0, -0.5 * i);
        ff_dpcm_inv_sf_scale[i] = pow(2.0, 0.5 * i);
    }
    for (int g = 0; g < 256; g++) {
        double step = pow(2.0, (g - 210) * 0.25);
        ff_dpcm_gain_step[g]     = step;
        ff_dpcm_inv_gain_step[g] = 1.0 / step;
    }
}

static void ensure_tables(void)
{
    if (!tables_once) { tables_once = 1; init_tables_once(); }
}

/* ------------------------------------------------------------------ */
/* PureMDCTCore                                                        */
/* ------------------------------------------------------------------ */

static const float mdct_sfb_ratios[23] = {
    0.0000f, 0.0070f, 0.0140f, 0.0210f, 0.0280f, 0.0350f, 0.0420f, 0.0520f,
    0.0625f, 0.0760f, 0.0920f, 0.1110f, 0.1340f, 0.1610f, 0.1940f, 0.2340f,
    0.2830f, 0.3420f, 0.4150f, 0.5050f, 0.6180f, 0.7650f, 1.0000f
};

static void mdct_build_sfb(DPCMMdctCore *c)
{
    const int N = c->N;
    for (int b = 0; b < DPCM_SFB_COUNT; b++) {
        double w;
        c->sfb_start[b] = (uint16_t)ff_dpcm_js_round((double)mdct_sfb_ratios[b] * N);
        c->sfb_end[b]   = (uint16_t)ff_dpcm_js_round((double)mdct_sfb_ratios[b + 1] * N);
        if (b <= 2)      w = 1.04 - 0.02 * b;
        else if (b <= 6) w = 0.98 - 0.02 * (b - 3);
        else if (b <= 15) w = 0.89 + 0.006 * (b - 7);
        else             w = 0.95 + 0.022 * (b - 16);
        c->sfb_weight[b]     = (float)w;
        c->sfb_inv_weight[b] = (float)(1.0 / w);
    }
}

static void mdct_build_windows(DPCMMdctCore *c)
{
    const int N = c->N, sN = c->short_n;
    const int flat_len = (N - sN) >> 1;

    for (int n = 0; n < 2 * N; n++)
        c->win_long[n] = (float)sin((M_PI / (2.0 * N)) * (n + 0.5));
    for (int n = 0; n < 2 * sN; n++)
        c->win_short[n] = (float)sin((M_PI / (2.0 * sN)) * (n + 0.5));

    for (int n = 0; n < N; n++) c->win_start[n] = c->win_long[n];
    for (int n = 0; n < flat_len; n++) c->win_start[N + n] = 1.0f;
    for (int n = 0; n < sN; n++) c->win_start[N + flat_len + n] = c->win_short[sN + n];
    for (int n = N + flat_len + sN; n < 2 * N; n++) c->win_start[n] = 0.0f;
    for (int n = 0; n < 2 * N; n++) c->win_stop[n] = c->win_start[2 * N - 1 - n];
}

int ff_dpcm_mdct_core_init(DPCMMdctCore *c, int N)
{
    int err;
    ensure_tables();
    memset(c, 0, sizeof(*c));
    c->N = N;
    c->short_n = N >> 2;

    err = ff_dpcm_dct4_init(&c->dct_long, N);
    if (err < 0) return err;
    err = ff_dpcm_dct4_init(&c->dct_short, c->short_n);
    if (err < 0) { ff_dpcm_mdct_core_free(c); return err; }

    c->win_long  = av_malloc_array(2 * N, sizeof(float));
    c->win_start = av_malloc_array(2 * N, sizeof(float));
    c->win_stop  = av_malloc_array(2 * N, sizeof(float));
    c->win_short = av_malloc_array(2 * c->short_n, sizeof(float));
    c->win_buf   = av_malloc_array(2 * N, sizeof(float));
    c->dct_in    = av_malloc_array(N, sizeof(float));
    c->dct_out   = av_malloc_array(N, sizeof(float));
    c->short_win_buf = av_malloc_array(2 * c->short_n, sizeof(float));
    c->short_dct_in  = av_malloc_array(c->short_n, sizeof(float));
    c->short_dct_out = av_malloc_array(c->short_n, sizeof(float));
    c->pow43_normal    = av_malloc_array(8192, sizeof(float));
    c->pow43_transient = av_malloc_array(8192, sizeof(float));
    c->pow43_hifi      = av_malloc_array(8192, sizeof(float));
    c->pow43_noise     = av_malloc_array(8192, sizeof(float));
    c->bin_ath_power   = av_malloc_array(N, sizeof(float));
    if (!c->win_long || !c->win_start || !c->win_stop || !c->win_short ||
        !c->win_buf || !c->dct_in || !c->dct_out || !c->short_win_buf ||
        !c->short_dct_in || !c->short_dct_out || !c->pow43_normal ||
        !c->pow43_transient || !c->pow43_hifi || !c->pow43_noise ||
        !c->bin_ath_power) {
        ff_dpcm_mdct_core_free(c);
        return AVERROR(ENOMEM);
    }
    memset(c->pow43_normal, 0, 8192 * sizeof(float));
    memset(c->pow43_transient, 0, 8192 * sizeof(float));
    memset(c->pow43_hifi, 0, 8192 * sizeof(float));
    memset(c->pow43_noise, 0, 8192 * sizeof(float));

    mdct_build_windows(c);
    mdct_build_sfb(c);

    for (int cc = 0; cc < 15; cc++) {
        double u = (cc - 7) / 7.0;
        double abs_u = u < 0 ? -u : u;
        double curved = 0.65 * abs_u + 0.35 * abs_u * abs_u;
        c->is_pan_table[cc] = (float)(u < 0 ? -curved : curved);
    }
    c->is_pan_table[15] = 1.0f;

    c->last_psycho_rate = -1;
    memset(c->bin_ath_power, 0, N * sizeof(float));

    c->pow43_normal[1]    = (float)pow(1.04, 4.0 / 3.0);
    c->pow43_transient[1] = (float)pow(1.07, 4.0 / 3.0);
    c->pow43_hifi[1]      = (float)pow(1.05, 4.0 / 3.0);
    c->pow43_noise[1]     = (float)pow(1.01, 4.0 / 3.0);
    for (int i = 2; i < 8192; i++) {
        c->pow43_normal[i]    = (float)pow(i + 0.16, 4.0 / 3.0);
        c->pow43_transient[i] = (float)pow(i + 0.11, 4.0 / 3.0);
        c->pow43_hifi[i]      = (float)pow(i + 0.08, 4.0 / 3.0);
        c->pow43_noise[i]     = (float)pow(i + 0.13, 4.0 / 3.0);
    }
    return 0;
}

void ff_dpcm_mdct_core_free(DPCMMdctCore *c)
{
    ff_dpcm_dct4_free(&c->dct_long);
    ff_dpcm_dct4_free(&c->dct_short);
    av_freep(&c->win_long); av_freep(&c->win_start);
    av_freep(&c->win_stop); av_freep(&c->win_short);
    av_freep(&c->win_buf); av_freep(&c->dct_in); av_freep(&c->dct_out);
    av_freep(&c->short_win_buf); av_freep(&c->short_dct_in); av_freep(&c->short_dct_out);
    av_freep(&c->pow43_normal); av_freep(&c->pow43_transient);
    av_freep(&c->pow43_hifi); av_freep(&c->pow43_noise);
    av_freep(&c->bin_ath_power);
}

int ff_dpcm_mdct_rate_cutoff(const DPCMMdctCore *c, int sample_rate,
                             double max_bitrate, int num_channels)
{
    double nyquist = sample_rate * 0.5;
    double max_audio_hz = nyquist * 0.96 < 20000.0 ? nyquist * 0.96 : 20000.0;
    double cutoff_hz;
    int r;

    if (max_bitrate <= 0) {
        int v = (int)floor((max_audio_hz * c->N) / nyquist);
        if (v < 16) v = 16;
        if (v > c->N) v = c->N;
        return v;
    }
    {
        double kbps_per_ch = max_bitrate / (num_channels == 2 ? 1.65 : 1.0);
        if (kbps_per_ch <= 24) cutoff_hz = 9500.0;
        else if (kbps_per_ch <= 32) cutoff_hz = 11200.0;
        else if (kbps_per_ch <= 40) cutoff_hz = 12800.0;
        else if (kbps_per_ch <= 48) cutoff_hz = 14200.0;
        else if (kbps_per_ch <= 58) cutoff_hz = 15600.0;
        else if (kbps_per_ch <= 72) cutoff_hz = 17000.0;
        else if (kbps_per_ch <= 96) cutoff_hz = 18500.0;
        else cutoff_hz = max_audio_hz;
    }
    if (cutoff_hz > max_audio_hz) cutoff_hz = max_audio_hz;
    r = (int)floor((cutoff_hz * c->N) / nyquist);
    if (r < 16) r = 16;
    if (r > c->N) r = c->N;
    return r;
}

void ff_dpcm_mdct_update_psycho(DPCMMdctCore *c, int sample_rate_in)
{
    int rate = sample_rate_in > 0 ? sample_rate_in : 48000;
    const int N = c->N, two_n = 2 * N;
    const double norm_scale = N * 0.25;
    if (c->last_psycho_rate == rate) return;
    c->last_psycho_rate = rate;

    for (int k = 0; k < N; k++) {
        double freq_hz = ((k + 0.5) * rate) / (double)two_n;
        double f, f_khz, ath_db_spl, thresh_dbfs;
        if (freq_hz > 20000.0) {
            c->bin_ath_power[k] = INFINITY;
            continue;
        }
        f = freq_hz < 20.0 ? 20.0 : freq_hz;
        f_khz = f * 0.001;
        ath_db_spl = 3.64 * pow(f_khz, -0.8)
                   - 6.5 * exp(-0.6 * (f_khz - 3.3) * (f_khz - 3.3))
                   + 0.001 * f_khz * f_khz * f_khz * f_khz;
        thresh_dbfs = ath_db_spl - 96.0;
        if (thresh_dbfs < -102.0) thresh_dbfs = -102.0;
        if (thresh_dbfs > -12.0) thresh_dbfs = -12.0;
        c->bin_ath_power[k] = (float)(norm_scale * pow(10.0, thresh_dbfs * 0.1));
    }

    for (int b = 0; b < DPCM_SFB_COUNT; b++) {
        double mid_bin = 0.5 * (c->sfb_start[b] + c->sfb_end[b]);
        double freq_hz = mid_bin * rate / (double)two_n;
        double f_ratio;
        if (freq_hz < 20.0) freq_hz = 20.0;
        f_ratio = freq_hz / 7500.0;
        c->sfb_bark[b] = (float)(13.0 * atan(0.00076 * freq_hz) + 3.5 * atan(f_ratio * f_ratio));
    }

    for (int dst = 0; dst < DPCM_SFB_COUNT; dst++) {
        double z_dst = c->sfb_bark[dst];
        double row_sum = 0.0;
        for (int src = 0; src < DPCM_SFB_COUNT; src++) {
            double dz = z_dst - c->sfb_bark[src];
            double spread_db = dz >= 0.0 ? (-11.5 * dz) : (24.0 * dz);
            double w = spread_db < -60.0 ? 0.0 : pow(10.0, spread_db * 0.1);
            c->psycho_spread[dst * DPCM_SFB_COUNT + src] = (float)w;
            row_sum += w;
        }
        if (row_sum > 1.35) {
            double inv = 1.35 / row_sum;
            for (int src = 0; src < DPCM_SFB_COUNT; src++)
                c->psycho_spread[dst * DPCM_SFB_COUNT + src] = (float)(c->psycho_spread[dst * DPCM_SFB_COUNT + src] * inv);
        }
    }
}

int ff_dpcm_mdct_apply_masking(DPCMMdctCore *c, float *coeffs, int active_bins,
                               int sample_rate, double bits_per_bin,
                               int is_transient, float *temporal_mask, int unlimited)
{
    const int N = c->N;
    float *bin_ath = c->bin_ath_power;
    float *band_energy = c->sfb_band_energy;
    float *masker_power = c->sfb_masker_power;
    float *mask_thresh = c->sfb_mask_threshold;
    int audible_bins = active_bins;
    double ath_scale, temp_decay;

    ff_dpcm_mdct_update_psycho(c, sample_rate);

    while (audible_bins > 1 && isinf(bin_ath[audible_bins - 1])) audible_bins--;
    if (audible_bins < N) {
        for (int k = audible_bins; k < N; k++) coeffs[k] = 0.0f;
    }

    for (int b = 0; b < DPCM_SFB_COUNT; b++) {
        int start = c->sfb_start[b];
        int end = c->sfb_end[b] < audible_bins ? c->sfb_end[b] : audible_bins;
        int count = end - start;
        double sum_p = 0.0, sum_log_p = 0.0, mean_p, sfm, tonality;
        double base_offset_db, rate_bias_db;
        if (count <= 0) {
            band_energy[b] = 0.0f;
            masker_power[b] = 0.0f;
            continue;
        }
        for (int k = start; k < end; k++) {
            double v = coeffs[k];
            double p = v * v;
            sum_p += p;
            sum_log_p += log(p + 1e-18);
        }
        band_energy[b] = (float)sum_p;
        mean_p = sum_p / count;
        if (mean_p <= 1e-15) {
            masker_power[b] = 0.0f;
            continue;
        }
        sfm = exp(sum_log_p / count - log(mean_p));
        tonality = 1.0 - sfm * 1.4;
        if (tonality < 0.0) tonality = 0.0;
        if (tonality > 1.0) tonality = 1.0;
        base_offset_db = -8.5 - 8.0 * tonality;
        rate_bias_db = unlimited ? -5.0 : (bits_per_bin < 1.35 ? 2.0 : (bits_per_bin < 2.2 ? 0.5 : -2.0));
        masker_power[b] = (float)(sum_p * pow(10.0, (base_offset_db + rate_bias_db) * 0.1));
    }

    temp_decay = is_transient ? 0.12 : 0.32;
    for (int b = 0; b < DPCM_SFB_COUNT; b++) {
        double sim_mask = 0.0, temp_mask = 0.0;
        const int row_off = b * DPCM_SFB_COUNT;
        for (int j = 0; j < DPCM_SFB_COUNT; j++)
            sim_mask += (double)masker_power[j] * c->psycho_spread[row_off + j];
        if (temporal_mask) {
            temp_mask = (double)temporal_mask[b] * temp_decay;
            temporal_mask[b] = (float)(temp_mask > sim_mask * 0.45 ? temp_mask : sim_mask * 0.45);
        }
        mask_thresh[b] = (float)(sim_mask > temp_mask ? sim_mask : temp_mask);
    }

    ath_scale = unlimited ? 0.35 : 1.0;
    for (int b = 0; b < DPCM_SFB_COUNT; b++) {
        int start = c->sfb_start[b];
        int end, count;
        double per_bin_mask;
        if (start >= audible_bins) break;
        end = c->sfb_end[b] < audible_bins ? c->sfb_end[b] : audible_bins;
        count = end - start;
        if (count <= 0) continue;
        per_bin_mask = (double)mask_thresh[b] / count;
        for (int k = start; k < end; k++) {
            double v = coeffs[k];
            double p, ath_thresh, thresh, abs_v, prev_abs, next_abs;
            if (v == 0.0) continue;
            p = v * v;
            ath_thresh = (double)bin_ath[k] * ath_scale;
            thresh = per_bin_mask > ath_thresh ? per_bin_mask : ath_thresh;
            abs_v = v < 0 ? -v : v;
            prev_abs = k > start ? fabs((double)coeffs[k - 1]) : 0.0;
            next_abs = k + 1 < end ? fabs((double)coeffs[k + 1]) : 0.0;
            if (abs_v > prev_abs * 1.35 && abs_v > next_abs * 1.35)
                thresh *= 0.35;
            if (p < thresh) coeffs[k] = 0.0f;
        }
    }
    return audible_bins;
}

int ff_dpcm_mdct_apply_intensity_stereo(DPCMMdctCore *c, float *coeffs_m, float *coeffs_s,
                                        int active_bins, double bits_per_bin,
                                        int is_transient, uint8_t *out_pan)
{
    int base_start_band, is_start_band;
    const float *pan_table = c->is_pan_table;

    if (bits_per_bin < 0.72) base_start_band = 9;
    else if (bits_per_bin < 0.95) base_start_band = 10;
    else if (bits_per_bin < 1.20) base_start_band = 12;
    else if (bits_per_bin < 1.50) base_start_band = 14;
    else if (bits_per_bin < 1.80) base_start_band = 16;
    else base_start_band = 18;
    if (is_transient) base_start_band = base_start_band + 2 < 20 ? base_start_band + 2 : 20;

    is_start_band = base_start_band;
    for (int b = base_start_band; b < DPCM_SFB_COUNT; b++) {
        int start = c->sfb_start[b];
        int end;
        double e_m = 0.0, e_s = 0.0;
        if (start >= active_bins) break;
        end = c->sfb_end[b] < active_bins ? c->sfb_end[b] : active_bins;
        for (int k = start; k < end; k++) {
            double m = coeffs_m[k], s = coeffs_s[k];
            e_m += m * m;
            e_s += s * s;
        }
        if (e_s > e_m * 1.25 && e_s > 1e-10)
            is_start_band = b + 1;
    }

    if (is_start_band >= DPCM_SFB_COUNT || c->sfb_start[is_start_band] >= active_bins)
        return DPCM_SFB_COUNT;

    for (int b = 0; b < is_start_band; b++) out_pan[b] = 7;

    for (int b = is_start_band; b < DPCM_SFB_COUNT; b++) {
        int start = c->sfb_start[b];
        int end = c->sfb_end[b] < active_bins ? c->sfb_end[b] : active_bins;
        double e_l = 0.0, e_r = 0.0, e_m = 0.0, e_s = 0.0;
        double rms_l, rms_r, alpha, gain_comp;
        int best_code = 7;
        double best_dist = INFINITY;
        if (start >= end) { out_pan[b] = 7; continue; }
        for (int k = start; k < end; k++) {
            double m = coeffs_m[k], s = coeffs_s[k];
            double l = m + s, r = m - s;
            e_l += l * l; e_r += r * r; e_m += m * m; e_s += s * s;
        }
        if (e_l + e_r <= 1e-18 || e_m <= 1e-18) {
            out_pan[b] = 7;
            for (int k = start; k < end; k++) coeffs_s[k] = 0.0f;
            continue;
        }
        rms_l = sqrt(e_l); rms_r = sqrt(e_r);
        alpha = (rms_l - rms_r) / (rms_l + rms_r);
        if (alpha < -1.0) alpha = -1.0;
        else if (alpha > 1.0) alpha = 1.0;
        for (int cc = 0; cc < 15; cc++) {
            double d = fabs((double)pan_table[cc] - alpha);
            if (d < best_dist) { best_dist = d; best_code = cc; }
        }
        {
            double q_alpha = pan_table[best_code];
            gain_comp = sqrt((e_m + e_s) / ((1.0 + q_alpha * q_alpha) * e_m));
        }
        if (gain_comp < 1.0) gain_comp = 1.0;
        else if (gain_comp > 1.35) gain_comp = 1.35;
        for (int k = start; k < end; k++) {
            coeffs_m[k] = (float)(coeffs_m[k] * gain_comp);
            coeffs_s[k] = 0.0f;
        }
        out_pan[b] = (uint8_t)best_code;
    }

    {
        int clear_start = c->sfb_start[is_start_band];
        if (clear_start < c->N) {
            for (int k = clear_start; k < c->N; k++) coeffs_s[k] = 0.0f;
        }
    }
    return is_start_band;
}

static void mdct_forward_short(DPCMMdctCore *c, const float *frame2n, float *out)
{
    const int N = c->N, sN = c->short_n, half_sn = sN >> 1;
    const int flat_offset = (N - sN) >> 1;
    const float *win = c->win_short;
    float *w_buf = c->short_win_buf, *d_in = c->short_dct_in, *d_out = c->short_dct_out;
    const int two_sn = 2 * sN;

    for (int sb = 0; sb < 4; sb++) {
        int start = flat_offset + sb * sN;
        for (int n = 0; n < two_sn; n++)
            w_buf[n] = (float)(frame2n[start + n] * (double)win[n]);
        for (int n = 0; n < half_sn; n++) {
            d_in[n]           = (float)(-(double)w_buf[sN + half_sn - 1 - n] - w_buf[sN + half_sn + n]);
            d_in[half_sn + n] = (float)((double)w_buf[n] - w_buf[sN - 1 - n]);
        }
        ff_dpcm_dct4_transform(&c->dct_short, d_in, d_out);
        for (int k = 0; k < sN; k++)
            out[(k << 2) + sb] = d_out[k];
    }
}

static void mdct_inverse_short(DPCMMdctCore *c, const float *in, float *out2n)
{
    const int N = c->N, sN = c->short_n, half_sn = sN >> 1;
    const int flat_offset = (N - sN) >> 1;
    const float *win = c->win_short;
    float *d_in = c->short_dct_in, *d_out = c->short_dct_out;

    memset(out2n, 0, 2 * N * sizeof(float));
    for (int sb = 0; sb < 4; sb++) {
        int start;
        for (int k = 0; k < sN; k++) d_in[k] = in[(k << 2) + sb];
        ff_dpcm_dct4_transform(&c->dct_short, d_in, d_out);
        start = flat_offset + sb * sN;
        for (int n = 0; n < half_sn; n++) {
            out2n[start + n]              = (float)(out2n[start + n] + (double)d_out[half_sn + n] * win[n]);
            out2n[start + half_sn + n]    = (float)(out2n[start + half_sn + n] - (double)d_out[sN - 1 - n] * win[half_sn + n]);
            out2n[start + sN + n]         = (float)(out2n[start + sN + n] - (double)d_out[half_sn - 1 - n] * win[sN + n]);
            out2n[start + sN + half_sn + n] = (float)(out2n[start + sN + half_sn + n] - (double)d_out[n] * win[sN + half_sn + n]);
        }
    }
}

void ff_dpcm_mdct_forward(DPCMMdctCore *c, const float *frame2n, int block_type, float *out)
{
    const int N = c->N, half_n = N >> 1, two_n = 2 * N;
    const float *win;
    float *w_buf, *d_in;
    if (block_type == MDCT_BLOCK_SHORT) {
        mdct_forward_short(c, frame2n, out);
        return;
    }
    win = block_type == MDCT_BLOCK_START ? c->win_start
        : block_type == MDCT_BLOCK_STOP  ? c->win_stop : c->win_long;
    w_buf = c->win_buf;
    for (int n = 0; n < two_n; n++)
        w_buf[n] = (float)(frame2n[n] * (double)win[n]);
    d_in = c->dct_in;
    for (int n = 0; n < half_n; n++) {
        d_in[n]           = (float)(-(double)w_buf[N + half_n - 1 - n] - w_buf[N + half_n + n]);
        d_in[half_n + n]  = (float)((double)w_buf[n] - w_buf[N - 1 - n]);
    }
    ff_dpcm_dct4_transform(&c->dct_long, d_in, out);
}

void ff_dpcm_mdct_inverse(DPCMMdctCore *c, const float *in, int block_type, float *out2n)
{
    const int N = c->N, half_n = N >> 1;
    const float *win;
    float *d_out;
    if (block_type == MDCT_BLOCK_SHORT) {
        mdct_inverse_short(c, in, out2n);
        return;
    }
    win = block_type == MDCT_BLOCK_START ? c->win_start
        : block_type == MDCT_BLOCK_STOP  ? c->win_stop : c->win_long;
    d_out = c->dct_out;
    ff_dpcm_dct4_transform(&c->dct_long, in, d_out);
    for (int n = 0; n < half_n; n++) {
        out2n[n]                = (float)((double)d_out[half_n + n] * win[n]);
        out2n[half_n + n]       = (float)(-(double)d_out[N - 1 - n] * win[half_n + n]);
        out2n[N + n]            = (float)(-(double)d_out[half_n - 1 - n] * win[N + n]);
        out2n[N + half_n + n]   = (float)(-(double)d_out[n] * win[N + half_n + n]);
    }
}

int ff_dpcm_mdct_detect_transient(const DPCMMdctCore *c, const float *frame2n)
{
    const int seg_len = c->N >> 2;
    double prev_energy = 1e-8, prev_hp = 1e-8, prev_uhf = 1e-8;
    double base_energy = 1e-8, base_hp = 1e-8, base_uhf = 1e-8;
    double max_jump = 0.0, max_hp_jump = 0.0, max_uhf_jump = 0.0, max_peak_jump = 0.0;
    double prev_uhf_peak = 1e-5;

    for (int s = 0; s < 8; s++) {
        double energy = 1e-8, hp_energy = 1e-8, uhf_energy = 1e-8, uhf_peak = 1e-5;
        int offset = s * seg_len;
        double p1 = offset > 0 ? frame2n[offset - 1] : frame2n[0];
        double p2 = offset > 1 ? frame2n[offset - 2] : p1;
        for (int i = 0; i < seg_len; i++) {
            double v = frame2n[offset + i];
            double hp = v - p1;
            double uhf = v - 2.0 * p1 + p2;
            double abs_uhf;
            p2 = p1; p1 = v;
            abs_uhf = uhf < 0 ? -uhf : uhf;
            if (abs_uhf > uhf_peak) uhf_peak = abs_uhf;
            energy += v * v;
            hp_energy += hp * hp;
            uhf_energy += uhf * uhf;
        }
        if (s == 0) {
            base_energy = energy; base_hp = hp_energy; base_uhf = uhf_energy;
        } else {
            double jump = energy / prev_energy < energy / base_energy ? energy / prev_energy : energy / base_energy;
            double hp_jump = hp_energy / prev_hp < hp_energy / base_hp ? hp_energy / prev_hp : hp_energy / base_hp;
            double uhf_jump = uhf_energy / prev_uhf < uhf_energy / base_uhf ? uhf_energy / prev_uhf : uhf_energy / base_uhf;
            double peak_jump = uhf_peak / prev_uhf_peak;
            if (s >= 2) {
                if (energy > 2e-4 && jump > max_jump) max_jump = jump;
                if (hp_energy > 1.2e-4 && hp_jump > max_hp_jump) max_hp_jump = hp_jump;
                if (uhf_energy > 1e-4 && uhf_jump > max_uhf_jump) max_uhf_jump = uhf_jump;
                if (uhf_energy > 1e-4 && peak_jump > max_peak_jump) max_peak_jump = peak_jump;
            }
            base_energy = 0.72 * base_energy + 0.28 * energy;
            base_hp = 0.72 * base_hp + 0.28 * hp_energy;
            base_uhf = 0.72 * base_uhf + 0.28 * uhf_energy;
        }
        prev_energy = energy; prev_hp = hp_energy; prev_uhf = uhf_energy; prev_uhf_peak = uhf_peak;
    }
    return (max_jump > 5.2 || max_hp_jump > 4.2 || max_uhf_jump > 3.4 ||
            (max_peak_jump > 2.6 && max_uhf_jump > 2.3)) ? 1 : 0;
}

float ff_dpcm_mdct_tonality(const DPCMMdctCore *c, const float *coeffs, int active_bins)
{
    const int start_bin = 2;
    const int end_bin = active_bins > 8 ? active_bins : 8;
    double sum_power = 0.0, sum_log = 0.0;
    int count = 0;
    double mean_power, mean_log, sfm, tonality;
    (void)c;
    for (int k = start_bin; k < end_bin; k++) {
        double cc = coeffs[k];
        double p = cc * cc + 1e-12;
        sum_power += p;
        sum_log += log(p);
        count++;
    }
    if (count == 0 || sum_power <= 1e-9 * count) return 1.0f;
    mean_power = sum_power / count;
    mean_log = sum_log / count;
    sfm = exp(mean_log - log(mean_power));
    tonality = 1.0 - sfm * 1.45;
    if (tonality < 0.0) tonality = 0.0;
    if (tonality > 1.0) tonality = 1.0;
    return (float)tonality;
}

void ff_dpcm_mdct_despeckle(const DPCMMdctCore *c, int16_t *quant, int active_bins,
                            double bits_per_bin, float tonality, int block_type,
                            const int16_t *prev_quant)
{
    const int start_bin = c->N >> 3;
    const int upper_start = c->N >> 2;
    const int limit = active_bins - 1;
    if (bits_per_bin >= 2.2) return;
    if (block_type != MDCT_BLOCK_LONG && block_type != MDCT_BLOCK_STOP) return;
    for (int k = start_bin; k < limit; k++) {
        int16_t q = quant[k];
        if ((q == 1 || q == -1) && quant[k - 1] == 0 && quant[k + 1] == 0) {
            int was_zero_prev = !prev_quant || prev_quant[k] == 0;
            if (k >= upper_start || was_zero_prev || tonality < 0.58)
                quant[k] = 0;
        }
    }
}

static double mdct_weight_blend_mode(int weight_mode)
{
    if (weight_mode == 2) return 0.25;
    if (weight_mode == 1) return 0.60;
    if (weight_mode == 3) return 0.0;
    return 1.0;
}

void ff_dpcm_mdct_quantize(const DPCMMdctCore *c, const float *coeffs, int global_gain,
                           const uint8_t *sfb, int16_t *out_quant, int is_transient,
                           double bits_per_bin, int is_noisy, const int16_t *prev_quant)
{
    int g_idx = global_gain < 0 ? 0 : (global_gain > 255 ? 255 : global_gain);
    double base_step = ff_dpcm_gain_step[g_idx];
    double inv_base_step = 1.0 / base_step;
    double weight_blend = bits_per_bin >= 2.5 ? 0.35 : (bits_per_bin >= 1.55 ? 0.65 : 1.0);
    int is_low_bitrate = bits_per_bin < 1.65;
    double base_round_offset = is_transient ? 0.42
                               : (is_noisy ? 0.43 : (is_low_bitrate ? 0.41 : 0.405));

    for (int b = 0; b < DPCM_SFB_COUNT; b++) {
        int start = c->sfb_start[b], end = c->sfb_end[b];
        int sf = sfb ? (sfb[b] & 15) : 0;
        double eff_weight = 1.0 + ((double)c->sfb_weight[b] - 1.0) * weight_blend;
        double inv_step = inv_base_step / (eff_weight * ff_dpcm_sf_scale[sf]);
        double hf_tighten = (is_low_bitrate && b >= 14) ? 0.04 : 0.0;
        for (int k = start; k < end; k++) {
            double cc = coeffs[k];
            double abs_c, scaled, q_float, round_offset;
            int q;
            if (!isfinite(cc) || cc == 0.0) { out_quant[k] = 0; continue; }
            abs_c = cc < 0 ? -cc : cc;
            scaled = abs_c * inv_step;
            if (scaled <= 0.12) { out_quant[k] = 0; continue; }
            q_float = pow(scaled, 0.75);
            {
                int had_prev = prev_quant && prev_quant[k] != 0;
                round_offset = had_prev
                    ? (base_round_offset - 0.06 > 0.34 ? base_round_offset - 0.06 : 0.34)
                    : (base_round_offset + hf_tighten < 0.48 ? base_round_offset + hf_tighten : 0.48);
            }
            q = (int)(q_float + round_offset);
            if (q > 8191) q = 8191;
            out_quant[k] = (int16_t)(cc < 0 ? -q : q);
        }
    }
}

void ff_dpcm_mdct_dequantize(const DPCMMdctCore *c, const int16_t *quant, int global_gain,
                             const uint8_t *sfb, float *out_coeffs, int noise_level,
                             uint32_t noise_seed, int weight_mode, int block_type,
                             int suppress_musical_noise, const DPCMMdctExtInfo *ext,
                             int max_fill_band_override, float *prev_band_rms)
{
    int g_idx = global_gain < 0 ? 0 : (global_gain > 255 ? 255 : global_gain);
    double base_step = ff_dpcm_gain_step[g_idx];
    int is_transient = block_type == MDCT_BLOCK_SHORT || block_type == MDCT_BLOCK_START;
    int has_ext = ext && ext->has_ext_meta;
    double tonality = (has_ext && ext->tonality >= 0) ? (double)ext->tonality : -1.0;
    int hf_restore_mode = has_ext ? ext->hf_restore_mode : 0;
    int post_de_ring = has_ext && ext->post_de_ring;
    int is_noisy_fill = !is_transient && (noise_level >= 4 || (tonality >= 0 && tonality < 0.45));
    const float *pow43 = is_transient ? c->pow43_transient
                         : (weight_mode >= 2 ? c->pow43_hifi
                         : (is_noisy_fill ? c->pow43_noise : c->pow43_normal));
    double weight_blend = mdct_weight_blend_mode(weight_mode);
    const int N = c->N;
    const int noise_start_bin = N >> 4;
    int suppress_speckles = suppress_musical_noise &&
                            (block_type == MDCT_BLOCK_LONG || block_type == MDCT_BLOCK_STOP);
    const int speckle_start_bin = N >> 3;
    float band_rms[DPCM_SFB_COUNT];
    uint8_t band_has[DPCM_SFB_COUNT];
    float zero_ratio[DPCM_SFB_COUNT];
    int last_active_band = -1;

    for (int b = 0; b < DPCM_SFB_COUNT; b++) {
        int start = c->sfb_start[b], end = c->sfb_end[b];
        int sf = sfb ? (sfb[b] & 15) : 0;
        double eff_weight = 1.0 + ((double)c->sfb_weight[b] - 1.0) * weight_blend;
        double step = base_step * eff_weight * ff_dpcm_sf_scale[sf];
        double band_energy = 0.0;
        int non_zero = 0;
        int band_width = end - start;
        double cur_rms, smoothed;

        for (int k = start; k < end; k++) {
            int16_t q = quant[k];
            if (q == 0) {
                out_coeffs[k] = 0.0f;
            } else if (q == 1 || q == -1) {
                int is_speckle = suppress_speckles && k >= speckle_start_bin &&
                                 k + 1 < N && quant[k - 1] == 0 && quant[k + 1] == 0;
                double damp, mag, val;
                if (is_speckle) {
                    if (tonality >= 0)
                        damp = tonality >= 0.70 ? 0.20 : (tonality >= 0.45 ? 0.32 : 0.62);
                    else
                        damp = is_noisy_fill ? 0.50 : 0.28;
                } else {
                    damp = is_noisy_fill ? 0.85 : 1.0;
                }
                if (post_de_ring && k > (N >> 2) && k + 2 < N &&
                    quant[k + 1] == 0 && quant[k + 2] == 0)
                    damp *= 0.86;
                mag = (double)pow43[1] * step * damp;
                val = q > 0 ? mag : -mag;
                out_coeffs[k] = (float)val;
                band_energy += val * val;
                non_zero++;
            } else {
                int abs_q = q > 0 ? q : -q;
                double val;
                if (abs_q > 8191) abs_q = 8191;
                val = (q > 0 ? (double)pow43[abs_q] : -(double)pow43[abs_q]) * step;
                if (post_de_ring && k > (N >> 2) && k + 2 < N &&
                    quant[k + 1] == 0 && quant[k + 2] == 0)
                    val *= 0.90;
                out_coeffs[k] = (float)val;
                band_energy += val * val;
                non_zero++;
            }
        }

        band_has[b] = non_zero > 0 ? 1 : 0;
        if (non_zero > 0) last_active_band = b;
        cur_rms = band_width > 0 ? sqrt(band_energy / band_width) : 0.0;
        if (prev_band_rms) {
            smoothed = is_transient ? cur_rms : (0.68 * cur_rms + 0.32 * (double)prev_band_rms[b]);
            prev_band_rms[b] = (float)smoothed;
            band_rms[b] = (float)smoothed;
        } else {
            band_rms[b] = (float)cur_rms;
        }
        zero_ratio[b] = (float)(band_width > 0 ? (double)(band_width - non_zero) / band_width : 0.0);
    }

    {
        int eff_noise_level = noise_level > 0 ? noise_level
                              : (hf_restore_mode >= 2 && !is_transient ? 2 : 0);
        if ((eff_noise_level > 0 || hf_restore_mode > 0) &&
            last_active_band >= 0 && max_fill_band_override >= 0) {
            uint32_t rng = (noise_seed | 1u);
            double base_fill_gain = is_transient ? (0.12 + 0.025 * eff_noise_level)
                                                 : (0.26 + 0.06 * eff_noise_level);
            double tonality_scale = tonality >= 0 ? (1.22 - 0.60 * tonality) : 1.0;
            double fill_gain = base_fill_gain * tonality_scale;
            const double inv24 = 1.0 / 16777216.0;
            int hf_limit_bin = N < (int)ff_dpcm_js_round(N * 0.93) ? N : (int)ff_dpcm_js_round(N * 0.93);
            int raw_max_fill = hf_restore_mode > 0 ? 21
                               : (last_active_band + 2 < 21 ? last_active_band + 2 : 21);
            int max_fill_band = raw_max_fill < max_fill_band_override ? raw_max_fill : max_fill_band_override;
            double carry_rms = 0.0;
            int carry_band = -1;

            for (int b = 0; b <= max_fill_band; b++) {
                int start = c->sfb_start[b];
                int end = c->sfb_end[b] < hf_limit_bin ? c->sfb_end[b] : hf_limit_bin;
                int has_cur;
                double local_rms = 0.0, active_gain = fill_gain;
                if (start >= hf_limit_bin) break;
                has_cur = band_has[b];
                if (has_cur) {
                    carry_rms = band_rms[b];
                    carry_band = b;
                }
                if (end <= noise_start_bin) continue;
                if (has_cur) {
                    local_rms = band_rms[b];
                } else if (carry_band >= 0) {
                    int band_dist = b - carry_band;
                    if (hf_restore_mode > 0 && b > last_active_band) {
                        double decay = 0.54 + 0.05 * hf_restore_mode;
                        double hf_boost;
                        local_rms = carry_rms * pow(decay, (double)band_dist);
                        hf_boost = (0.18 + 0.08 * hf_restore_mode) *
                                   (tonality >= 0 ? (1.12 - 0.45 * tonality) : 0.88);
                        active_gain = fill_gain > hf_boost ? fill_gain : hf_boost;
                    } else if (band_dist <= 3) {
                        local_rms = carry_rms * pow(0.55, (double)band_dist);
                    } else {
                        continue;
                    }
                } else {
                    continue;
                }
                if (local_rms <= 1e-9 || !isfinite(local_rms)) continue;
                {
                    double sparsity_scale = 0.35 + 0.65 * (double)zero_ratio[b];
                    double top_roll = b >= 18 ? (1.0 - 0.14 * (b - 17)) : 1.0;
                    double band_tilt = (0.86 + 0.22 * (b / 21.0)) * top_roll;
                    double band_noise_amp = local_rms * active_gain * band_tilt * sparsity_scale;
                    int fill_start = start > noise_start_bin ? start : noise_start_bin;
                    for (int k = fill_start; k < end; k++) {
                        if (quant[k] == 0) {
                            double u1, u2;
                            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5;
                            u1 = (rng >> 8) * inv24;
                            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5;
                            u2 = (rng >> 8) * inv24;
                            out_coeffs[k] = (float)((u1 - u2) * band_noise_amp);
                        }
                    }
                }
            }
        }
    }

    /* Mirror JS: band rms / has-signal / zero-ratio also live on the core. */
    memcpy(((DPCMMdctCore *)c)->sfb_band_rms, band_rms, sizeof(band_rms));
    memcpy(((DPCMMdctCore *)c)->sfb_band_has_signal, band_has, sizeof(band_has));
    memcpy(((DPCMMdctCore *)c)->sfb_zero_ratio, zero_ratio, sizeof(zero_ratio));
}

static int mdct_encode_rle(const DPCMMdctCore *c, const int16_t *quant, int last_nonzero,
                           int split_bin, uint8_t *dst, int ptr, DPCMRangeCoder *rc,
                           int allow_long_zero_run)
{
    const int max_run = allow_long_zero_run ? 272 : 16;
    int i = 0;
    (void)c;
    while (i < last_nonzero) {
        ff_dpcm_rc_set_context(rc, i < split_bin ? 0 : 1);
        {
            int v = quant[i];
            if (v == 0) {
                int run = 1;
                while (i + run < last_nonzero && run < max_run && quant[i + run] == 0)
                    run++;
                if (run <= 16) {
                    ptr = ff_dpcm_rc_encode_symbol(rc, run - 1, dst, ptr);
                } else {
                    ptr = ff_dpcm_rc_encode_symbol(rc, 255, dst, ptr);
                    ptr = ff_dpcm_rc_encode_raw(rc, (uint32_t)(run - 17), 8, dst, ptr);
                }
                i += run;
            } else {
                int mag = v < 0 ? -v : v;
                if (mag <= 238) {
                    ptr = ff_dpcm_rc_encode_symbol(rc, mag + 15, dst, ptr);
                    ptr = ff_dpcm_rc_encode_bit(rc, v < 0 ? 1 : 0, dst, ptr);
                } else {
                    ptr = ff_dpcm_rc_encode_symbol(rc, 254, dst, ptr);
                    ptr = ff_dpcm_rc_encode_raw(rc, (uint32_t)(mag > 8191 ? 8191 : mag), 13, dst, ptr);
                    ptr = ff_dpcm_rc_encode_bit(rc, v < 0 ? 1 : 0, dst, ptr);
                }
                i++;
            }
        }
    }
    return ptr;
}

static void mdct_decode_rle(const DPCMMdctCore *c, int16_t *out_quant, int last_nonzero,
                            int split_bin, const uint8_t *src, int end_ptr,
                            DPCMRangeCoder *rc, int allow_long_zero_run)
{
    const int N = c->N;
    const int limit = last_nonzero < N ? last_nonzero : N;
    int i = 0;
    while (i < limit) {
        int sym;
        ff_dpcm_rc_set_context(rc, i < split_bin ? 0 : 1);
        sym = ff_dpcm_rc_decode_symbol(rc, src, end_ptr);
        if (sym < 16) {
            int run = sym + 1;
            int end_run = i + run < limit ? i + run : limit;
            while (i < end_run) out_quant[i++] = 0;
        } else if (sym == 255 && allow_long_zero_run) {
            int run = 17 + (int)ff_dpcm_rc_decode_raw(rc, 8, src, end_ptr);
            int end_run = i + run < limit ? i + run : limit;
            while (i < end_run) out_quant[i++] = 0;
        } else if (sym < 254) {
            int mag = sym - 15;
            int sign = ff_dpcm_rc_decode_bit(rc, src, end_ptr);
            out_quant[i++] = (int16_t)(sign ? -mag : mag);
        } else {
            int mag = (int)ff_dpcm_rc_decode_raw(rc, 13, src, end_ptr);
            int sign = ff_dpcm_rc_decode_bit(rc, src, end_ptr);
            out_quant[i++] = (int16_t)(sign ? -mag : mag);
        }
    }
    if (limit < N) {
        for (int k = limit; k < N; k++) out_quant[k] = 0;
    }
}

int ff_dpcm_mdct_encode_block(const DPCMMdctCore *c, uint8_t *dst, int payload_ptr,
                              const int16_t *quant_l, const int16_t *quant_r,
                              int gain_l, int gain_r, const uint8_t *sfb_l,
                              const uint8_t *sfb_r, int active_bins, int block_type,
                              int channel_mode, DPCMRangeCoder *rc, int noise_level,
                              int weight_mode, int allow_long_zero_run, int is_start_band)
{
    const int N = c->N;
    const int is_stereo = channel_mode != CH_MONO;
    const int limit_bins = (active_bins > 0 && active_bins < N) ? active_bins : N;
    const int has_dynamic_sfb = sfb_l != NULL;
    const int has_intensity = is_stereo && has_dynamic_sfb && is_start_band < 22;
    const int noise_code = noise_level <= 0 ? 0 : ((noise_level + 1) >> 1 < 3 ? (noise_level + 1) >> 1 : 3);
    const int w_mode = weight_mode & 0x03;
    int last_nz_l = limit_bins, last_nz_r = 0;
    int flags;

    while (last_nz_l > 0 && quant_l[last_nz_l - 1] == 0) last_nz_l--;
    if (is_stereo) {
        int r_limit = has_intensity ? (limit_bins < c->sfb_start[is_start_band] ? limit_bins : c->sfb_start[is_start_band]) : limit_bins;
        last_nz_r = r_limit;
        while (last_nz_r > 0 && quant_r[last_nz_r - 1] == 0) last_nz_r--;
    }

    flags = (block_type & 0x03) | (has_dynamic_sfb ? 0x04 : 0) | 0x08 |
            (noise_code << 4) | (w_mode << 6);
    dst[payload_ptr++] = (uint8_t)flags;
    dst[payload_ptr++] = (uint8_t)gain_l;
    if (is_stereo) dst[payload_ptr++] = (uint8_t)gain_r;
    dst[payload_ptr++] = (uint8_t)(last_nz_l & 0xFF);
    dst[payload_ptr++] = (uint8_t)((last_nz_l >> 8) & 0xFF);
    if (is_stereo) {
        int packed = has_intensity ? ((last_nz_r & 0x1FFF) | 0x8000) : (last_nz_r & 0xFFFF);
        dst[payload_ptr++] = (uint8_t)(packed & 0xFF);
        dst[payload_ptr++] = (uint8_t)((packed >> 8) & 0xFF);
    }

    if (has_dynamic_sfb) {
        for (int b = 0; b < 22; b += 2)
            dst[payload_ptr++] = (uint8_t)((sfb_l[b] & 0x0F) | ((sfb_l[b + 1] & 0x0F) << 4));
        if (is_stereo && sfb_r) {
            for (int b = 0; b < 22; b += 2)
                dst[payload_ptr++] = (uint8_t)((sfb_r[b] & 0x0F) | ((sfb_r[b + 1] & 0x0F) << 4));
        }
        if (has_intensity)
            dst[payload_ptr++] = (uint8_t)(is_start_band & 0x1F);
    }

    {
        const int split_bin = N >> 2;
        ff_dpcm_rc_begin_encode(rc, 256);
        payload_ptr = mdct_encode_rle(c, quant_l, last_nz_l, split_bin, dst, payload_ptr, rc, allow_long_zero_run);
        if (is_stereo)
            payload_ptr = mdct_encode_rle(c, quant_r, last_nz_r, split_bin, dst, payload_ptr, rc, allow_long_zero_run);
    }
    return ff_dpcm_rc_finish_encode(rc, dst, payload_ptr);
}

DPCMMdctBlockInfo ff_dpcm_mdct_decode_block(const DPCMMdctCore *c, const uint8_t *src,
                                            int payload_ptr, int end_ptr,
                                            int16_t *out_quant_l, int16_t *out_quant_r,
                                            uint8_t *out_sfb_l, uint8_t *out_sfb_r,
                                            int channel_mode, DPCMRangeCoder *rc,
                                            int allow_long_zero_run, uint8_t *out_is_pan)
{
    const int N = c->N;
    const int is_stereo = channel_mode != CH_MONO;
    DPCMMdctBlockInfo info;
    int flags = src[payload_ptr++];
    int has_dynamic_sfb = (flags & 0x04) != 0;
    int has_cutoff = (flags & 0x08) != 0;
    int gain_l, gain_r, last_nz_l, raw_last_r = 0, last_nz_r;
    int has_intensity;
    int is_start_band = 22;
    const int split_bin = N >> 2;

    memset(&info, 0, sizeof(info));
    info.block_type = flags & 0x03;
    info.has_dynamic_sfb = has_dynamic_sfb;
    info.noise_level = ((flags >> 4) & 0x03) << 1;
    info.weight_mode = (flags >> 6) & 0x03;

    gain_l = src[payload_ptr++];
    gain_r = is_stereo ? src[payload_ptr++] : gain_l;
    info.gain_l = gain_l;
    info.gain_r = gain_r;

    last_nz_l = has_cutoff ? (src[payload_ptr] | (src[payload_ptr + 1] << 8)) : N;
    if (last_nz_l > N) last_nz_l = N;
    if (has_cutoff) payload_ptr += 2;

    if (is_stereo)
        raw_last_r = has_cutoff ? (src[payload_ptr] | (src[payload_ptr + 1] << 8)) : N;
    if (is_stereo && has_cutoff) payload_ptr += 2;

    has_intensity = is_stereo && has_cutoff && ((raw_last_r & 0x8000) != 0);
    last_nz_r = has_intensity ? (raw_last_r & 0x1FFF)
                              : (raw_last_r < N ? raw_last_r : N);

    if (has_dynamic_sfb) {
        for (int b = 0; b < 22; b += 2) {
            int packed = src[payload_ptr++];
            out_sfb_l[b] = (uint8_t)(packed & 0x0F);
            out_sfb_l[b + 1] = (uint8_t)((packed >> 4) & 0x0F);
        }
        if (is_stereo) {
            for (int b = 0; b < 22; b += 2) {
                int packed = src[payload_ptr++];
                out_sfb_r[b] = (uint8_t)(packed & 0x0F);
                out_sfb_r[b + 1] = (uint8_t)((packed >> 4) & 0x0F);
            }
            if (has_intensity) {
                is_start_band = src[payload_ptr++] & 0x1F;
                if (is_start_band > 22) is_start_band = 22;
                if (out_is_pan) memcpy(out_is_pan, out_sfb_r, 22);
                for (int b = is_start_band; b < 22; b++) out_sfb_r[b] = 0;
            }
        } else {
            memcpy(out_sfb_r, out_sfb_l, 22);
        }
    } else {
        memset(out_sfb_l, 0, 22);
        memset(out_sfb_r, 0, 22);
    }
    info.is_start_band = is_start_band;

    ff_dpcm_rc_begin_decode(rc, 256, src, payload_ptr, end_ptr);
    mdct_decode_rle(c, out_quant_l, last_nz_l, split_bin, src, end_ptr, rc, allow_long_zero_run);
    if (is_stereo) {
        mdct_decode_rle(c, out_quant_r, last_nz_r, split_bin, src, end_ptr, rc, allow_long_zero_run);
    } else {
        memcpy(out_quant_r, out_quant_l, N * sizeof(int16_t));
    }
    return info;
}
