/*
 * Dynamic PCM (.dpcm) audio player -- standalone native.
 * Platform audio backends: WinMM (Windows), ALSA via dlopen (Linux),
 * CoreAudio (macOS). Decoding is always done with the scalar bit-exact
 * decoder path (dpcm_dec).
 */
#ifndef DPCM_PLAYER_H
#define DPCM_PLAYER_H

#include <stdio.h>

#include "dpcm.h"

typedef struct DPCMPlayOptions {
    int suppress_noise;   /* decoder option */
    int64_t start_sample; /* 0 = from the beginning */
    double start_seconds; /* if > 0, overrides start_sample */
    int loop;             /* restart at EOF (needs a seekable input) */
    float volume;         /* linear gain, 0..unlimited; <0 means 1.0,
                             0 is an explicit mute */
    double playback_rate; /* varispeed factor, >0 with no ceiling
                             (<=0 means 1.0) */
} DPCMPlayOptions;

/* Play a .dpcm stream from `in` until EOF (or quit).
   Returns 0 on natural EOF, 1 if the user quit, <0 on error. */
int dpcm_player_play_file(FILE *in, const DPCMPlayOptions *opts);

#endif /* DPCM_PLAYER_H */
