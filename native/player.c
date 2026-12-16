/*
 * Dynamic PCM (.dpcm) audio player -- standalone native.
 *
 * Architecture: the main thread decodes the file (DPCMFileReader) into a
 * float ring buffer; a platform audio consumer drains it:
 *   Windows : WinMM waveOut writer thread (16-bit PCM)
 *   Linux   : ALSA writer thread (libasound loaded via dlopen, no
 *             build-time dependency beyond libdl)
 *   macOS   : CoreAudio HAL output unit render callback (float32)
 * Playback volume (linear gain, 0..unlimited) and varispeed playback
 * rate (>0, no ceiling) are applied in the ring consumer path: decoded
 * source samples are linearly interpolated at the requested rate and
 * scaled by the gain before conversion to the device format.
 * Controls (when stdin is a terminal, handled by a keyboard thread):
 *   Space/K/P pause, q/Esc quit, [ ] or , . playback rate,
 *   Up/Down or +/- volume, Left/Right seek -/+10s, PgUp/PgDn -/+60s,
 *   M mute, 0 volume=1, R rate=1, L loop toggle, H/? help.
 */

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef _WIN32
#include <conio.h>
#include <windows.h>
#ifndef WINMM_DEFINED
#include <mmsystem.h>
#endif
#elif defined(__APPLE__)
#include <AudioUnit/AudioUnit.h>
#include <CoreAudio/CoreAudioTypes.h>
#elif defined(__linux__)
#include <dlfcn.h>
#endif

#if defined(__linux__) || defined(__APPLE__)
#include <fcntl.h>
#include <termios.h>
#include <unistd.h>
#endif

/* ---- minimal thread abstraction (C11 <threads.h> is not available
   on MinGW; pthread covers MinGW/POSIX/macOS/Android, Win32 API MSVC) ---- */
#if defined(_MSC_VER)
typedef struct MyThread { HANDLE h; } MyThread;
typedef CRITICAL_SECTION MyMutex;
typedef CONDITION_VARIABLE MyCond;
static int my_thr_create(MyThread *t, int (*fn)(void *), void *arg)
{
    t->h = CreateThread(NULL, 0, (LPTHREAD_START_ROUTINE)fn, arg, 0, NULL);
    return t->h ? 0 : -1;
}
static int my_thr_join(MyThread *t)
{
    DWORD rc = 0;
    WaitForSingleObject(t->h, INFINITE);
    GetExitCodeThread(t->h, &rc);
    CloseHandle(t->h);
    return (int)rc;
}
static void my_mtx_init(MyMutex *m) { InitializeCriticalSection(m); }
static void my_mtx_destroy(MyMutex *m) { DeleteCriticalSection(m); }
static void my_mtx_lock(MyMutex *m) { EnterCriticalSection(m); }
static void my_mtx_unlock(MyMutex *m) { LeaveCriticalSection(m); }
static void my_cnd_init(MyCond *c) { InitializeConditionVariable(c); }
static void my_cnd_destroy(MyCond *c) { (void)c; }
static void my_cnd_wait(MyCond *c, MyMutex *m) { SleepConditionVariableCS(c, m, INFINITE); }
static void my_cnd_wait_ms(MyCond *c, MyMutex *m, int ms) { SleepConditionVariableCS(c, m, (DWORD)ms); }
static void my_cnd_signal(MyCond *c) { WakeConditionVariable(c); }
static void my_cnd_broadcast(MyCond *c) { WakeAllConditionVariable(c); }
#else
#include <pthread.h>
typedef struct MyThread {
    pthread_t th;
    int (*fn)(void *);
    void *arg;
    int result;
} MyThread;
typedef pthread_mutex_t MyMutex;
typedef pthread_cond_t MyCond;
static void *my_thr_proc(void *p)
{
    MyThread *t = (MyThread *)p;
    t->result = t->fn(t->arg);
    return NULL;
}
static int my_thr_create(MyThread *t, int (*fn)(void *), void *arg)
{
    t->fn = fn;
    t->arg = arg;
    t->result = 0;
    return pthread_create(&t->th, NULL, my_thr_proc, t) == 0 ? 0 : -1;
}
static int my_thr_join(MyThread *t)
{
    pthread_join(t->th, NULL);
    return t->result;
}
static void my_mtx_init(MyMutex *m) { pthread_mutex_init(m, NULL); }
static void my_mtx_destroy(MyMutex *m) { pthread_mutex_destroy(m); }
static void my_mtx_lock(MyMutex *m) { pthread_mutex_lock(m); }
static void my_mtx_unlock(MyMutex *m) { pthread_mutex_unlock(m); }
static void my_cnd_init(MyCond *c) { pthread_cond_init(c, NULL); }
static void my_cnd_destroy(MyCond *c) { pthread_cond_destroy(c); }
static void my_cnd_wait(MyCond *c, MyMutex *m) { pthread_cond_wait(c, m); }
static void my_cnd_wait_ms(MyCond *c, MyMutex *m, int ms)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_sec += ms / 1000;
    ts.tv_nsec += (long)(ms % 1000) * 1000000L;
    if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }
    pthread_cond_timedwait(c, m, &ts);
}
static void my_cnd_signal(MyCond *c) { pthread_cond_signal(c); }
static void my_cnd_broadcast(MyCond *c) { pthread_cond_broadcast(c); }
#endif

#include "dpcm.h"
#include "dpcm_file.h"
#include "player.h"

#define RING_FRAMES (1 << 18)
#define CHUNK_FRAMES 4096

typedef struct Ring {
    float *buf; /* interleaved stereo */
    int cap;    /* in frames */
    int head, tail, count;
    int eof;
    int stop;
    /* Absolute source-sample indices for the consumer cursor. The slot
       for index i is (i - play_origin_abs) & (cap-1). Samples stay
       fetchable behind the head until overwritten by newer pushes, so a
       negative playback rate can read backwards within that window. */
    int64_t play_origin_abs; /* index whose slot is 0 (set by flush) */
    int64_t play_head_abs;   /* index of the head (oldest unconsumed) */
    int64_t play_write_abs;  /* index of the next pushed sample */
    double play_pos_abs;     /* fractional position of next output */
    MyMutex mtx;
    MyCond not_empty;
    MyCond not_full;
} Ring;

static volatile double g_volume = 1.0;
static volatile double g_playback_rate = 1.0;
static volatile int g_paused = 0;
static volatile int g_quit = 0;
static volatile int g_loop_enabled = 0;
static volatile int g_keys_active = 0;
static volatile int g_kb_stop = 0;
static volatile long g_seek_pending_sec = 0; /* keyboard thread -> decode loop */
static double g_saved_volume = 1.0;          /* mute restore (keyboard thread only) */

/* Linear gain with no ceiling: any finite value >= 0 (0 = mute). NaN is
   ignored (unity), +Inf becomes a huge finite gain. */
static double sanitize_volume(double v)
{
    if (isnan(v)) return 1.0;
    if (v < 0) return 0.0;
    if (!isfinite(v)) return 1e9;
    return v;
}

/* Signed varispeed factor (negative = reverse playback) with float
   values clamped to [-16, 16] to bound resampling work per output
   frame. Rate 0 is invalid and falls back to 1. */
static double sanitize_rate(double v)
{
    if (isnan(v) || v == 0.0) return 1.0;
    if (v > 16.0) return 16.0;
    if (v < -16.0) return -16.0;
    return v;
}

static float gain_apply(float sample, double gain)
{
    double v = (double)sample * gain;
    if (isfinite(v)) return (float)v;
    if (sample == 0.0f || gain == 0.0) return 0.0f;
    return sample > 0.0f ? 1e30f : -1e30f;
}

static int ring_init(Ring *r)
{
    r->buf = malloc((size_t)RING_FRAMES * 2 * sizeof(float));
    if (!r->buf) return -1;
    r->cap = RING_FRAMES;
    r->head = r->tail = r->count = 0;
    r->eof = 0;
    r->stop = 0;
    r->play_origin_abs = 0;
    r->play_head_abs = 0;
    r->play_write_abs = 0;
    r->play_pos_abs = 0.0;
    my_mtx_init(&r->mtx);
    my_cnd_init(&r->not_empty);
    my_cnd_init(&r->not_full);
    return 0;
}

static void ring_free(Ring *r)
{
    free(r->buf);
    my_mtx_destroy(&r->mtx);
    my_cnd_destroy(&r->not_empty);
    my_cnd_destroy(&r->not_full);
}

/* Push n frames (planar l/r). Returns 0 ok, 1 if stopped/quit, 2 if a
   seek was requested mid-push (caller discards the rest of the chunk;
   the seek handler flushes whatever was already pushed). Waits with a
   timeout so keyboard quit/seek stay responsive even when the ring is
   full (e.g. paused). */
static int ring_push(Ring *r, const float *l, const float *rr, int n)
{
    int done = 0;
    my_mtx_lock(&r->mtx);
    while (done < n && !r->stop && !g_quit && g_seek_pending_sec == 0) {
        int avail = r->cap - r->count;
        int space_tail = r->cap - r->tail;
        int chunk = n - done;
        if (chunk > avail) chunk = avail;
        if (chunk > space_tail) chunk = space_tail;
        if (chunk <= 0) {
            my_cnd_wait_ms(&r->not_full, &r->mtx, 50);
            continue;
        }
        for (int i = 0; i < chunk; i++) {
            int idx = (r->tail + i) & (r->cap - 1);
            r->buf[idx * 2] = l[done + i];
            r->buf[idx * 2 + 1] = rr[done + i];
        }
        r->tail = (r->tail + chunk) & (r->cap - 1);
        r->count += chunk;
        r->play_write_abs += chunk;
        done += chunk;
        my_cnd_signal(&r->not_empty);
    }
    my_mtx_unlock(&r->mtx);
    if (r->stop || g_quit) return 1;
    return done < n ? 2 : 0;
}

/* Drop all buffered samples and reset the playback position (seek). */
static void ring_flush(Ring *r, int64_t abs_pos)
{
    my_mtx_lock(&r->mtx);
    r->head = r->tail = r->count = 0;
    r->eof = 0;
    r->play_origin_abs = abs_pos;
    r->play_head_abs = abs_pos;
    r->play_write_abs = abs_pos;
    r->play_pos_abs = (double)abs_pos;
    my_cnd_broadcast(&r->not_empty);
    my_cnd_broadcast(&r->not_full);
    my_mtx_unlock(&r->mtx);
}

static void ring_set_eof(Ring *r)
{
    my_mtx_lock(&r->mtx);
    r->eof = 1;
    my_cnd_broadcast(&r->not_empty);
    my_mtx_unlock(&r->mtx);
}

/* Pop up to n output frames, applying signed varispeed (linear
   interpolation between source samples; negative rates play backwards
   within the retained ring window) and linear gain (0..unlimited) in
   the consumer path. The fractional absolute source position persists
   in the ring across calls. Blocks until data/EOF/stop/quit (or, when
   reversed past the retained window, briefly throttles and returns
   what it has). Returns frames produced. */
/* Fetch source sample at absolute index `abs` (any retained window:
   unconsumed samples ahead of the head and consumed samples behind it,
   until the producer overwrites their slots). Returns 1 if available. */
static int ring_fetch(Ring *r, int64_t abs, float *l, float *rr)
{
    int64_t oldest = r->play_write_abs - r->cap;
    int slot;
    if (abs < r->play_origin_abs || abs >= r->play_write_abs) return 0;
    if (abs < oldest) return 0;
    slot = (int)((abs - r->play_origin_abs) & (int64_t)(r->cap - 1));
    *l = r->buf[slot * 2];
    *rr = r->buf[slot * 2 + 1];
    return 1;
}

static int ring_pop_playback(Ring *r, float *dst, int n, double rate, double volume)
{
    int got = 0;
    rate = sanitize_rate(rate);
    volume = sanitize_volume(volume);
    if (n <= 0) return 0;
    my_mtx_lock(&r->mtx);
    while (got < n) {
        if (r->stop || g_quit) break;
        if (rate > 0 && r->play_pos_abs < 0) r->play_pos_abs = 0.0;
        /* Forward consumption: drop whole samples the cursor passed. */
        if (rate > 0) {
            int64_t passed = (int64_t)floor(r->play_pos_abs) - r->play_head_abs;
            if (passed > 0 && r->count > 0) {
                int drop = passed < r->count ? (int)passed : r->count;
                r->head = (r->head + drop) & (r->cap - 1);
                r->play_head_abs += drop;
                r->count -= drop;
                my_cnd_signal(&r->not_full);
            }
        }
        {
            int64_t idx = (int64_t)floor(r->play_pos_abs);
            float l0, r0, l1, r1;
            double frac = r->play_pos_abs - (double)idx;
            if (!ring_fetch(r, idx, &l0, &r0)) {
                if (r->eof || r->stop || g_quit) break;
                if (rate < 0 && r->play_pos_abs < (double)r->play_write_abs &&
                    idx < r->play_write_abs - r->cap) {
                    /* Reversed past the retained window: stay silent
                       (throttled) until the rate turns positive again. */
                    my_cnd_wait_ms(&r->not_empty, &r->mtx, 50);
                    break;
                }
                if (rate < 0 && idx < r->play_origin_abs) {
                    my_cnd_wait_ms(&r->not_empty, &r->mtx, 50);
                    break;
                }
                my_cnd_wait(&r->not_empty, &r->mtx);
                continue;
            }
            if (!ring_fetch(r, idx + 1, &l1, &r1)) { l1 = l0; r1 = r0; }
            {
                double il = (double)l0 + ((double)l1 - (double)l0) * frac;
                double ir = (double)r0 + ((double)r1 - (double)r0) * frac;
                dst[got * 2] = gain_apply((float)il, volume);
                dst[got * 2 + 1] = gain_apply((float)ir, volume);
            }
            got++;
            r->play_pos_abs += rate;
            if (rate < 0 && r->play_pos_abs < 0) {
                /* At stream start: park below zero (silent from here
                   until a positive rate resets the cursor to 0). */
                r->play_pos_abs = -1.0;
                break;
            }
        }
    }
    my_mtx_unlock(&r->mtx);
    return got;
}

#if defined(__APPLE__)
static int ring_count(Ring *r)
{
    int c;
    my_mtx_lock(&r->mtx);
    c = r->count;
    my_mtx_unlock(&r->mtx);
    return c;
}
#endif

static void ring_stop(Ring *r)
{
    my_mtx_lock(&r->mtx);
    r->stop = 1;
    my_cnd_broadcast(&r->not_empty);
    my_cnd_broadcast(&r->not_full);
    my_mtx_unlock(&r->mtx);
}

static void sleep_ms(int ms)
{
#if defined(_WIN32)
    Sleep((DWORD)ms);
#else
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
#endif
}

static int16_t float_to_s16(float v)
{
    /* Clamp before rounding: the post-gain value may exceed [-1, 1] by
       any amount (unlimited volume), and lroundf would overflow. */
    long s;
    if (isnan(v)) return 0;
    if (v > 1.0f) return 32767;
    if (v < -1.0f) return -32768;
    s = lroundf(v * 32767.0f);
    if (s > 32767) s = 32767;
    if (s < -32768) s = -32768;
    return (int16_t)s;
}

/* ---------------- keyboard ---------------- */
/* Special (non-ASCII) keys are returned as codes >= 1000. */
enum {
    KEY_UP = 1000, KEY_DOWN, KEY_LEFT, KEY_RIGHT, KEY_PGUP, KEY_PGDN
};

static int is_player_key(int c)
{
    return c == ' ' || c == 'k' || c == 'K' || c == 'p' || c == 'P' ||
           c == 'q' || c == 'Q' || c == 27 || c == '+' || c == '=' ||
           c == '-' || c == '_' || c == '[' || c == ']' || c == ',' ||
           c == '.' || c == 'm' || c == 'M' || c == 'l' || c == 'L' ||
           c == 'r' || c == 'R' || c == '0' || c == 'h' || c == 'H' ||
           c == '?';
}

#if defined(_WIN32)
static void keys_init(void) { g_keys_active = 1; }
static void keys_restore(void) {}
static int keys_poll(void)
{
    int k = 0;
    while (_kbhit()) {
        int c = _getch();
        if (c == 0 || c == 224) { /* extended key prefix */
            int c2 = _getch();
            switch (c2) {
            case 72: k = KEY_UP; break;
            case 80: k = KEY_DOWN; break;
            case 75: k = KEY_LEFT; break;
            case 77: k = KEY_RIGHT; break;
            case 73: k = KEY_PGUP; break;
            case 81: k = KEY_PGDN; break;
            default: break;
            }
        } else if (is_player_key(c)) {
            k = c;
        }
    }
    return k;
}
#elif defined(__linux__) || defined(__APPLE__)
static struct termios saved_termios;
static int termios_active = 0;
static void keys_init(void)
{
    if (!isatty(STDIN_FILENO)) return;
    if (tcgetattr(STDIN_FILENO, &saved_termios) != 0) return;
    {
        struct termios raw = saved_termios;
        raw.c_lflag &= ~(ICANON | ECHO);
        raw.c_cc[VMIN] = 0;
        raw.c_cc[VTIME] = 0;
        if (tcsetattr(STDIN_FILENO, TCSANOW, &raw) == 0) {
            int flags = fcntl(STDIN_FILENO, F_GETFL, 0);
            if (flags >= 0)
                fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);
            termios_active = 1;
            g_keys_active = 1;
        }
    }
}
static void keys_restore(void)
{
    if (termios_active) {
        tcsetattr(STDIN_FILENO, TCSANOW, &saved_termios);
        termios_active = 0;
    }
}
static int keys_read_byte(void)
{
    unsigned char c;
    return read(STDIN_FILENO, &c, 1) == 1 ? (int)c : -1;
}
/* Escape-sequence bytes arrive together, but retry briefly so a split
   sequence is not mistaken for a lone Esc (quit). */
static int keys_read_byte_retry(void)
{
    int c;
    int tries = 5;
    while (tries-- > 0) {
        c = keys_read_byte();
        if (c >= 0) return c;
        sleep_ms(1);
    }
    return -1;
}
static int keys_poll(void)
{
    int k = 0;
    int c;
    if (!termios_active) return 0;
    while ((c = keys_read_byte()) >= 0) {
        if (c == 27) {
            int c2 = keys_read_byte_retry();
            if (c2 < 0) { k = 27; break; } /* lone Esc */
            if (c2 == '[' || c2 == 'O') {
                int c3 = keys_read_byte_retry();
                switch (c3) {
                case 'A': k = KEY_UP; break;
                case 'B': k = KEY_DOWN; break;
                case 'C': k = KEY_RIGHT; break;
                case 'D': k = KEY_LEFT; break;
                case '5':
                    if (keys_read_byte_retry() == '~') k = KEY_PGUP;
                    break;
                case '6':
                    if (keys_read_byte_retry() == '~') k = KEY_PGDN;
                    break;
                default: break;
                }
            }
            /* other escape sequences are ignored */
        } else if (is_player_key(c)) {
            k = c;
        }
    }
    return k;
}
#else
static void keys_init(void) {}
static void keys_restore(void) {}
static int keys_poll(void) { return 0; }
#endif

static void print_status(void)
{
    fprintf(stderr, "\r[%s] vol=%.2f rate=%+.2fx loop=%s          ",
            g_paused ? "paused" : "playing", (double)g_volume,
            (double)g_playback_rate, g_loop_enabled ? "on" : "off");
    fflush(stderr);
}

static void print_help(void)
{
    fprintf(stderr,
        "\nControls:\n"
        "  Space/K/P      pause/resume\n"
        "  Q / Esc        quit\n"
        "  Up/Down, +/-   volume -/+0.10 (0..unlimited, no ceiling)\n"
        "  Right/Left     seek +10s / -10s\n"
        "  PgDn/PgUp      seek +60s / -60s\n"
        "  ] / .          playback rate up   (x1.25 magnitude, signed -16..16)\n"
        "  [ / ,          playback rate down (x1.25 magnitude, signed -16..16)\n"
        "  R              playback rate = 1\n"
        "  0              volume = 1\n"
        "  M              mute toggle\n"
        "  L              loop toggle\n"
        "  H / ?          this help\n");
}

/* Signed-rate keyboard step: scale the magnitude by 1.25, preserving the
   sign; crossing zero (rate 0 is invalid) snaps to -/+0.25. */
static double rate_step(double rate, int up)
{
    double r = rate;
    if (up) {
        if (r < 0) { r *= 0.8; if (r > -0.1) r = 0.25; }
        else r *= 1.25;
    } else {
        if (r > 0) { r *= 0.8; if (r < 0.1) r = -0.25; }
        else r *= 1.25;
    }
    return sanitize_rate(r);
}

/* Runs on the keyboard thread (when stdin is a terminal) so shortcuts
   stay responsive even when the decode loop is blocked on a full ring
   or the consumers are paused. Only touches the volatile globals;
   seek requests are picked up by the decode loop. */
static void handle_key(int k)
{
    if (!k) return;
    switch (k) {
    case ' ': case 'k': case 'K': case 'p': case 'P':
        g_paused = !g_paused;
        print_status();
        break;
    case 'q': case 'Q': case 27:
        g_quit = 1;
        break;
    case '+': case '=': case KEY_UP:
        g_volume = sanitize_volume((double)g_volume + 0.1);
        print_status();
        break;
    case '-': case '_': case KEY_DOWN:
        g_volume = sanitize_volume((double)g_volume - 0.1);
        print_status();
        break;
    case ']': case '.':
        g_playback_rate = rate_step((double)g_playback_rate, 1);
        print_status();
        break;
    case '[': case ',':
        g_playback_rate = rate_step((double)g_playback_rate, 0);
        print_status();
        break;
    case 'r': case 'R':
        g_playback_rate = 1.0;
        print_status();
        break;
    case '0':
        g_volume = 1.0;
        print_status();
        break;
    case 'm': case 'M':
        if (g_volume > 0) {
            g_saved_volume = (double)g_volume;
            g_volume = 0.0;
        } else {
            g_volume = sanitize_volume(g_saved_volume > 0 ? g_saved_volume : 1.0);
        }
        print_status();
        break;
    case 'l': case 'L':
        g_loop_enabled = !g_loop_enabled;
        print_status();
        break;
    case KEY_LEFT:
        g_seek_pending_sec -= 10;
        print_status();
        break;
    case KEY_RIGHT:
        g_seek_pending_sec += 10;
        print_status();
        break;
    case KEY_PGUP:
        g_seek_pending_sec -= 60;
        print_status();
        break;
    case KEY_PGDN:
        g_seek_pending_sec += 60;
        print_status();
        break;
    case 'h': case 'H': case '?':
        print_help();
        print_status();
        break;
    default:
        break;
    }
}

static int keyboard_thread(void *arg)
{
    (void)arg;
    while (!g_kb_stop && !g_quit) {
        handle_key(keys_poll());
        if (g_kb_stop || g_quit) break;
        sleep_ms(30);
    }
    return 0;
}

/* ---------------- platform consumers ---------------- */

typedef struct PlayerCtx {
    Ring *ring;
    int sample_rate;
    int error;
} PlayerCtx;

#if defined(_WIN32)
/* ---- WinMM ---- */
#define WINMM_BUFFERS 8
typedef struct WinMMCtx {
    PlayerCtx base;
    HWAVEOUT hwo;
    HANDLE done_event;
    WAVEHDR hdrs[WINMM_BUFFERS];
    int16_t *bufs[WINMM_BUFFERS];
    int busy[WINMM_BUFFERS];
    int next_buf;
    int64_t total_written;
} WinMMCtx;

static int winmm_consumer(void *arg)
{
    WinMMCtx *c = (WinMMCtx *)arg;
    WAVEFORMATEX wfx;
    MMRESULT mr;
    float *chunk = malloc(CHUNK_FRAMES * 2 * sizeof(float));
    if (!chunk) { c->base.error = 1; return 1; }
    memset(&wfx, 0, sizeof(wfx));
    wfx.wFormatTag = WAVE_FORMAT_PCM;
    wfx.nChannels = 2;
    wfx.nSamplesPerSec = (DWORD)c->base.sample_rate;
    wfx.wBitsPerSample = 16;
    wfx.nBlockAlign = 4;
    wfx.nAvgBytesPerSec = (DWORD)c->base.sample_rate * 4;
    c->done_event = CreateEvent(NULL, TRUE, FALSE, NULL);
    mr = waveOutOpen(&c->hwo, WAVE_MAPPER, &wfx, (DWORD_PTR)c->done_event, 0,
                     CALLBACK_EVENT);
    if (mr != MMSYSERR_NOERROR) {
        fprintf(stderr, "waveOutOpen failed (code %u)\n", (unsigned)mr);
        c->base.error = 1;
        ring_stop(c->base.ring);
        free(chunk);
        return 1;
    }
    for (int i = 0; i < WINMM_BUFFERS; i++) {
        c->bufs[i] = malloc(CHUNK_FRAMES * 2 * sizeof(int16_t));
        memset(&c->hdrs[i], 0, sizeof(WAVEHDR));
        c->hdrs[i].lpData = (LPSTR)c->bufs[i];
        c->hdrs[i].dwBufferLength = CHUNK_FRAMES * 2 * sizeof(int16_t);
        waveOutPrepareHeader(c->hwo, &c->hdrs[i], sizeof(WAVEHDR));
    }
    for (;;) {
        if (c->base.ring->stop || g_quit) break;
        if (g_paused) { sleep_ms(20); continue; }
        if (c->busy[c->next_buf]) {
            /* wait for some buffer to finish, then release finished ones */
            DWORD w = WaitForSingleObject(c->done_event, 100);
            if (w == WAIT_OBJECT_0) {
                ResetEvent(c->done_event);
                for (int i = 0; i < WINMM_BUFFERS; i++) {
                    if (c->busy[i] && (c->hdrs[i].dwFlags & WHDR_DONE)) {
                        c->busy[i] = 0;
                        c->hdrs[i].dwFlags &= ~WHDR_DONE;
                    }
                }
            }
            continue;
        }
        int got = ring_pop_playback(c->base.ring, chunk, CHUNK_FRAMES,
                                    (double)g_playback_rate, (double)g_volume);
        if (got <= 0) {
            if (c->base.ring->stop || g_quit) break;
            /* EOF: wait for remaining buffers to finish */
            if (c->base.ring->eof) {
                MMTIME mt;
                mt.wType = TIME_BYTES;
                for (;;) {
                    if (c->base.ring->stop || g_quit) break;
                    if (g_paused) { sleep_ms(10); continue; }
                    if (waveOutGetPosition(c->hwo, &mt, sizeof(mt)) != MMSYSERR_NOERROR)
                        break;
                    if ((int64_t)mt.u.cb >= c->total_written)
                        break;
                    sleep_ms(10);
                }
                break;
            }
            continue;
        }
        {
            int16_t *dst = c->bufs[c->next_buf];
            for (int i = 0; i < got * 2; i++)
                dst[i] = float_to_s16(chunk[i]);
            if (got < CHUNK_FRAMES) {
                for (int i = got * 2; i < CHUNK_FRAMES * 2; i++)
                    dst[i] = 0;
            }
            c->hdrs[c->next_buf].dwBufferLength = CHUNK_FRAMES * 2 * sizeof(int16_t);
            mr = waveOutWrite(c->hwo, &c->hdrs[c->next_buf], sizeof(WAVEHDR));
            if (mr != MMSYSERR_NOERROR) {
                fprintf(stderr, "waveOutWrite failed (code %u)\n", (unsigned)mr);
                c->base.error = 1;
                ring_stop(c->base.ring);
                break;
            }
            c->busy[c->next_buf] = 1;
            c->total_written += (int64_t)CHUNK_FRAMES * 2 * sizeof(int16_t);
            c->next_buf = (c->next_buf + 1) % WINMM_BUFFERS;
        }
    }
    waveOutReset(c->hwo);
    for (int i = 0; i < WINMM_BUFFERS; i++) {
        waveOutUnprepareHeader(c->hwo, &c->hdrs[i], sizeof(WAVEHDR));
        free(c->bufs[i]);
    }
    waveOutClose(c->hwo);
    CloseHandle(c->done_event);
    free(chunk);
    return 0;
}
#elif defined(__linux__)
/* ---- ALSA via dlopen ---- */
typedef void *snd_pcm_t;
typedef int (*fn_open)(snd_pcm_t **, const char *, int, int);
typedef int (*fn_close)(snd_pcm_t *);
typedef int (*fn_set_params)(snd_pcm_t *, unsigned int, unsigned int,
                             unsigned int, unsigned int, int, int);
typedef long (*fn_writei)(snd_pcm_t *, const void *, unsigned long);
typedef int (*fn_drain)(snd_pcm_t *);
typedef int (*fn_recover)(snd_pcm_t *, int, int);

typedef struct AlsaCtx {
    PlayerCtx base;
    void *lib;
    fn_open p_open;
    fn_close p_close;
    fn_set_params p_set_params;
    fn_writei p_writei;
    fn_drain p_drain;
    fn_recover p_recover;
} AlsaCtx;

#define ALSA_PCM_STREAM_PLAYBACK 0
#define ALSA_SND_PCM_FORMAT_S16_LE 2
#define ALSA_SND_PCM_ACCESS_RW_INTERLEAVED 3

static int alsa_consumer(void *arg)
{
    AlsaCtx *c = (AlsaCtx *)arg;
    snd_pcm_t *pcm = NULL;
    float *chunk = malloc(CHUNK_FRAMES * 2 * sizeof(float));
    int16_t *sbuf = malloc(CHUNK_FRAMES * 2 * sizeof(int16_t));
    if (!chunk || !sbuf) { c->base.error = 1; ring_stop(c->base.ring); return 1; }
    if (c->p_open(&pcm, "default", ALSA_PCM_STREAM_PLAYBACK, 0) < 0) {
        fprintf(stderr, "snd_pcm_open failed\n");
        c->base.error = 1;
        ring_stop(c->base.ring);
        return 1;
    }
    if (c->p_set_params(pcm, ALSA_SND_PCM_FORMAT_S16_LE,
                        ALSA_SND_PCM_ACCESS_RW_INTERLEAVED, 2,
                        (unsigned int)c->base.sample_rate, 1, 0) < 0) {
        fprintf(stderr, "snd_pcm_set_params failed\n");
        c->base.error = 1;
        ring_stop(c->base.ring);
        c->p_close(pcm);
        return 1;
    }
    for (;;) {
        if (c->base.ring->stop || g_quit) break;
        if (g_paused) { sleep_ms(20); continue; }
        int got = ring_pop_playback(c->base.ring, chunk, CHUNK_FRAMES,
                                    (double)g_playback_rate, (double)g_volume);
        if (got <= 0) {
            if (c->base.ring->stop || g_quit) break;
            if (c->base.ring->eof) break;
            sleep_ms(10); /* e.g. reversed past the retained window */
            continue;
        }
        {
            long written = 0;
            for (int i = 0; i < got * 2; i++)
                sbuf[i] = float_to_s16(chunk[i]);
            while (written < got) {
                long w = (long)c->p_writei(pcm, sbuf + written * 2,
                                           (unsigned long)(got - written));
                if (w < 0) {
                    if (c->p_recover && c->p_recover(pcm, (int)w, 0) < 0) {
                        fprintf(stderr, "snd_pcm_writei failed (%ld)\n", w);
                        c->base.error = 1;
                        ring_stop(c->base.ring);
                        written = got;
                        break;
                    }
                    continue;
                }
                written += w;
            }
        }
    }
    if (c->p_drain)
        c->p_drain(pcm);
    c->p_close(pcm);
    free(chunk);
    free(sbuf);
    return c->base.error ? 1 : 0;
}
#endif /* platform consumers */

#if defined(__APPLE__)
/* ---- CoreAudio render callback ---- */
typedef struct MacCtx {
    PlayerCtx base;
    Ring *ring;
} MacCtx;

static OSStatus mac_render(void *refCon, AudioUnitRenderActionFlags *flags,
                           const AudioTimeStamp *ts, UInt32 bus,
                           UInt32 frames, AudioBufferList *ioData)
{
    MacCtx *c = (MacCtx *)refCon;
    float *dst = (float *)ioData->mBuffers[0].mData;
    UInt32 done = 0;
    (void)flags; (void)ts; (void)bus;
    if (g_paused) {
        memset(dst, 0, (size_t)frames * 2 * sizeof(float));
        return noErr;
    }
    {
        float *tmp = malloc((size_t)frames * 2 * sizeof(float));
        int got;
        if (!tmp) {
            memset(dst, 0, (size_t)frames * 2 * sizeof(float));
            return noErr;
        }
        got = ring_pop_playback(c->ring, tmp, (int)frames,
                                (double)g_playback_rate, (double)g_volume);
        if (got > 0) {
            memcpy(dst, tmp, (size_t)got * 2 * sizeof(float));
            done = (UInt32)got;
        }
        free(tmp);
    }
    if (done < frames)
        memset(dst + done * 2, 0, (size_t)(frames - done) * 2 * sizeof(float));
    return noErr;
}
#endif

/* ---------------- main player ---------------- */

int dpcm_player_play_file(FILE *in, const DPCMPlayOptions *opts)
{
    DPCMDecConfig dec_cfg;
    DPCMFileReader *r = NULL;
    Ring ring;
    PlayerCtx pctx;
    MyThread consumer_thr;
    MyThread kb_thr;
    int kb_started = 0;
    int64_t decoded_pos = 0;
    int consumer_started = 0;
    int result = -1;
    int use_consumer_thread = 1;
    int ring_ready = 0;
#if defined(_WIN32)
    WinMMCtx wctx;
#elif defined(__linux__)
    AlsaCtx actx;
    void *alsa_lib = NULL;
#elif defined(__APPLE__)
    MacCtx mctx;
    AudioUnit au = NULL;
    use_consumer_thread = 0;
#else
    (void)opts;
    fprintf(stderr, "playback is not supported on this platform\n");
    return -1;
#endif

    memset(&pctx, 0, sizeof(pctx));
    memset(&ring, 0, sizeof(ring));
    /* volume: >= 0 explicit (0 = mute), < 0 means default 1.0 */
    g_volume = sanitize_volume(opts && opts->volume >= 0 ? (double)opts->volume : 1.0);
    g_playback_rate = sanitize_rate(opts ? opts->playback_rate : 1.0);
    g_loop_enabled = opts ? opts->loop : 0;
    g_saved_volume = g_volume > 0 ? (double)g_volume : 1.0;
    g_seek_pending_sec = 0;
    g_kb_stop = 0;
    g_keys_active = 0;
    g_paused = 0;
    g_quit = 0;

    dec_cfg.suppress_noise = opts ? opts->suppress_noise : 1;
    dec_cfg.info_total_output = 0;
    r = dpcm_file_reader_open(in, &dec_cfg);
    if (!r) {
        fprintf(stderr, "cannot open .dpcm stream\n");
        return -1;
    }
    {
        int64_t start_pos = 0;
        if (opts && (opts->start_sample > 0 || opts->start_seconds > 0)) {
            int64_t target = opts->start_seconds > 0
                             ? (int64_t)(opts->start_seconds *
                                         dpcm_file_reader_info(r)->base_rate + 0.5)
                             : opts->start_sample;
            if (dpcm_file_reader_seek(r, target, NULL) < 0) {
                fprintf(stderr, "seek failed (input not seekable?)\n");
                goto done;
            }
            start_pos = target;
        }
        if (ring_init(&ring) < 0) {
            fprintf(stderr, "out of memory\n");
            goto done;
        }
        ring_ready = 1;
        if (start_pos > 0)
            ring_flush(&ring, start_pos);
        decoded_pos = start_pos;
    }
    pctx.ring = &ring;
    pctx.sample_rate = dpcm_file_reader_info(r)->base_rate;
    pctx.error = 0;

#if defined(_WIN32)
    memset(&wctx, 0, sizeof(wctx));
    wctx.base = pctx;
    if (my_thr_create(&consumer_thr, winmm_consumer, &wctx) == 0)
        consumer_started = 1;
#elif defined(__linux__)
    memset(&actx, 0, sizeof(actx));
    actx.base = pctx;
    alsa_lib = dlopen("libasound.so.2", RTLD_NOW);
    if (!alsa_lib)
        alsa_lib = dlopen("libasound.so", RTLD_NOW);
    if (!alsa_lib) {
        fprintf(stderr, "libasound not found (install libasound2 at runtime)\n");
        goto done;
    }
    actx.lib = alsa_lib;
    actx.p_open = (fn_open)dlsym(alsa_lib, "snd_pcm_open");
    actx.p_close = (fn_close)dlsym(alsa_lib, "snd_pcm_close");
    actx.p_set_params = (fn_set_params)dlsym(alsa_lib, "snd_pcm_set_params");
    actx.p_writei = (fn_writei)dlsym(alsa_lib, "snd_pcm_writei");
    actx.p_drain = (fn_drain)dlsym(alsa_lib, "snd_pcm_drain");
    actx.p_recover = (fn_recover)dlsym(alsa_lib, "snd_pcm_recover");
    if (!actx.p_open || !actx.p_close || !actx.p_set_params || !actx.p_writei) {
        fprintf(stderr, "ALSA symbols missing in libasound\n");
        goto done;
    }
    if (my_thr_create(&consumer_thr, alsa_consumer, &actx) == 0)
        consumer_started = 1;
#elif defined(__APPLE__)
    memset(&mctx, 0, sizeof(mctx));
    mctx.base = pctx;
    mctx.ring = &ring;
    {
        AudioComponentDescription desc;
        AudioComponent comp;
        AudioStreamBasicDescription asbd;
        AURenderCallbackStruct cb;
        OSStatus st;
        desc.componentType = kAudioUnitType_Output;
        desc.componentSubType = kAudioUnitSubType_HALOutput;
        desc.componentManufacturer = kAudioUnitManufacturer_Apple;
        desc.componentFlags = 0;
        desc.componentFlagsMask = 0;
        comp = AudioComponentFindNext(NULL, &desc);
        if (!comp) {
            fprintf(stderr, "CoreAudio HAL output not found\n");
            goto done;
        }
        st = AudioComponentInstanceNew(comp, &au);
        if (st != noErr) {
            fprintf(stderr, "AudioComponentInstanceNew failed (%d)\n", (int)st);
            goto done;
        }
        memset(&asbd, 0, sizeof(asbd));
        asbd.mSampleRate = (Float64)pctx.sample_rate;
        asbd.mFormatID = kAudioFormatLinearPCM;
        asbd.mFormatFlags = kAudioFormatFlagIsFloat |
                            kAudioFormatFlagIsPacked |
                            kAudioFormatFlagsNativeEndian;
        asbd.mBytesPerPacket = 8;
        asbd.mFramesPerPacket = 1;
        asbd.mBytesPerFrame = 8;
        asbd.mChannelsPerFrame = 2;
        asbd.mBitsPerChannel = 32;
        st = AudioUnitSetProperty(au, kAudioUnitProperty_StreamFormat,
                                  kAudioUnitScope_Input, 0, &asbd, sizeof(asbd));
        if (st != noErr) {
            fprintf(stderr, "AudioUnitSetProperty failed (%d)\n", (int)st);
            goto done;
        }
        cb.inputProc = mac_render;
        cb.inputProcRefCon = &mctx;
        st = AudioUnitSetProperty(au, kAudioUnitProperty_SetRenderCallback,
                                  kAudioUnitScope_Input, 0, &cb, sizeof(cb));
        if (st != noErr) {
            fprintf(stderr, "AudioUnitSetProperty(callback) failed (%d)\n", (int)st);
            goto done;
        }
        st = AudioUnitInitialize(au);
        if (st != noErr) {
            fprintf(stderr, "AudioUnitInitialize failed (%d)\n", (int)st);
            goto done;
        }
        st = AudioUnitStart(au);
        if (st != noErr) {
            fprintf(stderr, "AudioUnitStart failed (%d)\n", (int)st);
            goto done;
        }
        consumer_started = 1;
    }
#endif
    if (use_consumer_thread && !consumer_started) {
        fprintf(stderr, "failed to start audio thread\n");
        goto done;
    }

    keys_init();
    if (g_keys_active && my_thr_create(&kb_thr, keyboard_thread, NULL) == 0)
        kb_started = 1;
    if (g_keys_active) {
        print_help();
        print_status();
    }
    result = 0;
    for (;;) {
        const float *l, *rr;
        int samples = 0;
        int rc;
        if (g_quit) {
            result = 1;
            break;
        }
        if (g_seek_pending_sec != 0) {
            long delta_sec = g_seek_pending_sec;
            int64_t target;
            const DPCMFileInfo *finfo = dpcm_file_reader_info(r);
            g_seek_pending_sec = 0;
            target = decoded_pos + (int64_t)delta_sec * finfo->base_rate;
            if (target < 0) target = 0;
            if (finfo->has_info && target > (int64_t)finfo->info_total_output)
                target = finfo->info_total_output;
            ring_flush(&ring, target);
            if (dpcm_file_reader_seek(r, target, NULL) < 0) {
                fprintf(stderr, "\nseek failed (input not seekable?)\n");
                result = -1;
                break;
            }
            decoded_pos = target;
            if (g_keys_active) print_status();
        }
        rc = dpcm_file_reader_read(r, &l, &rr, &samples);
        if (rc == 1) {
            if (g_loop_enabled) {
                if (dpcm_file_reader_seek(r, 0, NULL) < 0) {
                    fprintf(stderr, "loop seek failed (input not seekable?)\n");
                    result = -1;
                    break;
                }
                decoded_pos = 0;
                continue;
            }
            break; /* EOF */
        }
        if (rc < 0) {
            result = -1;
            break;
        }
        if (samples > 0) {
            int prc = ring_push(&ring, l, rr, samples);
            if (prc == 2) continue; /* seek requested: discard the rest */
            if (prc != 0) {
                result = g_quit ? 1 : -1;
                break;
            }
            decoded_pos += samples;
        }
    }
    ring_set_eof(&ring);

#if defined(__APPLE__)
    if (au) {
        /* wait for the ring to drain, then stop the unit */
        while (ring_count(&ring) > 0 && !g_quit)
            sleep_ms(20);
        AudioUnitStop(au);
        AudioUnitUninitialize(au);
        AudioComponentInstanceDispose(au);
    }
#else
    if (consumer_started) {
        int cres = my_thr_join(&consumer_thr);
        (void)cres;
#if defined(_WIN32)
        if (wctx.base.error) result = -1;
#else
        if (actx.base.error) result = -1;
#endif
    }
#endif
    /* Stop the keyboard thread only after the consumer has finished.
       Decode EOF arrives up to a ring-capacity of audio before the
       consumer drains, so joining the kb thread at decode EOF would
       kill keyboard control for the whole buffered tail — and if the
       consumer happened to be paused at that moment, the join above
       would block forever with no way to resume (silent hang). */
    if (kb_started) {
        g_kb_stop = 1;
        my_thr_join(&kb_thr);
        kb_started = 0;
    }
    keys_restore();
    if (g_quit && result == 0)
        result = 1;
done:
#if defined(__linux__)
    if (alsa_lib) dlclose(alsa_lib);
#endif
    if (ring_ready)
        ring_free(&ring);
    if (r) dpcm_file_reader_close(r);
    return result;
}
