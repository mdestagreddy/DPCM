/*
 * Dynamic PCM (.dpcm) audio player -- standalone native.
 *
 * Architecture: the main thread decodes the file (DPCMFileReader) into a
 * float ring buffer; a platform audio consumer drains it:
 *   Windows : WinMM waveOut writer thread (16-bit PCM)
 *   Linux   : ALSA writer thread (libasound loaded via dlopen, no
 *             build-time dependency beyond libdl)
 *   macOS   : CoreAudio HAL output unit render callback (float32)
 * Controls (when stdin is a terminal): space = pause/resume,
 * '+'/'-' = volume, q/Esc = quit.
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
    MyMutex mtx;
    MyCond not_empty;
    MyCond not_full;
} Ring;

static volatile float g_volume = 1.0f;
static volatile int g_paused = 0;
static volatile int g_quit = 0;

static int ring_init(Ring *r)
{
    r->buf = malloc((size_t)RING_FRAMES * 2 * sizeof(float));
    if (!r->buf) return -1;
    r->cap = RING_FRAMES;
    r->head = r->tail = r->count = 0;
    r->eof = 0;
    r->stop = 0;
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

/* Push n frames (planar l/r). Returns 0 ok, 1 if stopped. */
static int ring_push(Ring *r, const float *l, const float *rr, int n)
{
    int done = 0;
    my_mtx_lock(&r->mtx);
    while (done < n && !r->stop) {
        int avail = r->cap - r->count;
        int space_tail = r->cap - r->tail;
        int chunk = n - done;
        if (chunk > avail) chunk = avail;
        if (chunk > space_tail) chunk = space_tail;
        if (chunk <= 0) {
            my_cnd_wait(&r->not_full, &r->mtx);
            continue;
        }
        for (int i = 0; i < chunk; i++) {
            int idx = (r->tail + i) & (r->cap - 1);
            r->buf[idx * 2] = l[done + i];
            r->buf[idx * 2 + 1] = rr[done + i];
        }
        r->tail = (r->tail + chunk) & (r->cap - 1);
        r->count += chunk;
        done += chunk;
        my_cnd_signal(&r->not_empty);
    }
    my_mtx_unlock(&r->mtx);
    return r->stop ? 1 : 0;
}

static void ring_set_eof(Ring *r)
{
    my_mtx_lock(&r->mtx);
    r->eof = 1;
    my_cnd_broadcast(&r->not_empty);
    my_mtx_unlock(&r->mtx);
}

/* Pop up to n frames into interleaved dst. Returns frames popped
   (0 only at EOF/stop), <0 never. Blocks until data/eof/stop. */
static int ring_pop(Ring *r, float *dst, int n)
{
    int got = 0;
    my_mtx_lock(&r->mtx);
    while (r->count == 0 && !r->eof && !r->stop)
        my_cnd_wait(&r->not_empty, &r->mtx);
    if (r->count > 0) {
        int space_head = r->cap - r->head;
        got = n < r->count ? n : r->count;
        if (got > space_head) {
            memcpy(dst, &r->buf[r->head * 2], space_head * 2 * sizeof(float));
            memcpy(dst + space_head * 2, r->buf, (got - space_head) * 2 * sizeof(float));
        } else {
            memcpy(dst, &r->buf[r->head * 2], got * 2 * sizeof(float));
        }
        r->head = (r->head + got) & (r->cap - 1);
        r->count -= got;
        my_cnd_signal(&r->not_full);
    }
    my_mtx_unlock(&r->mtx);
    return got;
}

static int ring_count(Ring *r)
{
    int c;
    my_mtx_lock(&r->mtx);
    c = r->count;
    my_mtx_unlock(&r->mtx);
    return c;
}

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
    long s = lroundf(v * 32767.0f);
    if (s > 32767) s = 32767;
    if (s < -32768) s = -32768;
    return (int16_t)s;
}

/* ---------------- keyboard ---------------- */

#if defined(_WIN32)
static void keys_init(void) {}
static void keys_restore(void) {}
static int keys_poll(void)
{
    int k = 0;
    while (_kbhit()) {
        int c = _getch();
        if (c == ' ' || c == 'q' || c == 'Q' || c == 27 || c == '+' || c == '-')
            k = c;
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
static int keys_poll(void)
{
    char c;
    int k = 0;
    ssize_t n;
    if (!termios_active) return 0;
    while ((n = read(STDIN_FILENO, &c, 1)) > 0) {
        if (c == ' ' || c == 'q' || c == 'Q' || c == 27 || c == '+' || c == '-')
            k = (unsigned char)c;
    }
    return k;
}
#else
static void keys_init(void) {}
static void keys_restore(void) {}
static int keys_poll(void) { return 0; }
#endif

static void handle_key(int k)
{
    if (!k) return;
    if (k == ' ') {
        g_paused = !g_paused;
        fprintf(stderr, "[%s]\r", g_paused ? "paused" : "playing");
    } else if (k == 'q' || k == 'Q' || k == 27) {
        g_quit = 1;
    } else if (k == '+') {
        g_volume += 0.1f;
        if (g_volume > 2.0f) g_volume = 2.0f;
    } else if (k == '-') {
        g_volume -= 0.1f;
        if (g_volume < 0.0f) g_volume = 0.0f;
    }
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
        if (c->base.ring->stop) break;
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
        int got = ring_pop(c->base.ring, chunk, CHUNK_FRAMES);
        if (got <= 0) {
            if (c->base.ring->stop) break;
            /* EOF: wait for remaining buffers to finish */
            if (c->base.ring->eof) {
                MMTIME mt;
                mt.wType = TIME_BYTES;
                for (;;) {
                    if (waveOutGetPosition(c->hwo, &mt, sizeof(mt)) != MMSYSERR_NOERROR)
                        break;
                    if ((int64_t)mt.u.cb >= c->total_written)
                        break;
                    if (c->base.ring->stop) break;
                    sleep_ms(10);
                }
                break;
            }
            continue;
        }
        {
            float vol = g_volume;
            int16_t *dst = c->bufs[c->next_buf];
            for (int i = 0; i < got * 2; i++) {
                float v = chunk[i] * vol;
                if (!isfinite(v)) v = 0.0f;
                dst[i] = float_to_s16(v);
            }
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
        if (c->base.ring->stop) break;
        if (g_paused) { sleep_ms(20); continue; }
        int got = ring_pop(c->base.ring, chunk, CHUNK_FRAMES);
        if (got <= 0) {
            if (c->base.ring->stop) break;
            if (c->base.ring->eof) break;
            continue;
        }
        {
            float vol = g_volume;
            long written = 0;
            for (int i = 0; i < got * 2; i++) {
                float v = chunk[i] * vol;
                if (!isfinite(v)) v = 0.0f;
                sbuf[i] = float_to_s16(v);
            }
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
        got = ring_pop(c->ring, tmp, (int)frames);
        if (got > 0) {
            float vol = g_volume;
            for (int i = 0; i < got * 2; i++)
                dst[i] = tmp[i] * vol;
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
    g_volume = (opts && opts->volume > 0) ? opts->volume : 1.0f;
    g_paused = 0;
    g_quit = 0;

    dec_cfg.suppress_noise = opts ? opts->suppress_noise : 1;
    dec_cfg.info_total_output = 0;
    r = dpcm_file_reader_open(in, &dec_cfg);
    if (!r) {
        fprintf(stderr, "cannot open .dpcm stream\n");
        return -1;
    }
    if (opts && (opts->start_sample > 0 || opts->start_seconds > 0)) {
        int64_t target = opts->start_seconds > 0
                         ? (int64_t)(opts->start_seconds *
                                     dpcm_file_reader_info(r)->base_rate + 0.5)
                         : opts->start_sample;
        if (dpcm_file_reader_seek(r, target, NULL) < 0) {
            fprintf(stderr, "seek failed (input not seekable?)\n");
            goto done;
        }
    }
    if (ring_init(&ring) < 0) {
        fprintf(stderr, "out of memory\n");
        goto done;
    }
    ring_ready = 1;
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
    result = 0;
    for (;;) {
        const float *l, *rr;
        int samples = 0;
        int rc;
        handle_key(keys_poll());
        if (g_quit) {
            result = 1;
            break;
        }
        rc = dpcm_file_reader_read(r, &l, &rr, &samples);
        if (rc == 1) {
            if (opts && opts->loop) {
                if (dpcm_file_reader_seek(r, 0, NULL) < 0) {
                    fprintf(stderr, "loop seek failed (input not seekable?)\n");
                    result = -1;
                    break;
                }
                continue;
            }
            break; /* EOF */
        }
        if (rc < 0) {
            result = -1;
            break;
        }
        if (samples > 0 && ring_push(&ring, l, rr, samples) != 0) {
            result = g_quit ? 1 : -1;
            break;
        }
    }
    keys_restore();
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
        int cres;
        cres = my_thr_join(&consumer_thr);
#if defined(_WIN32)
        if (wctx.base.error) result = -1;
#else
        if (actx.base.error) result = -1;
#endif
    }
#endif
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
