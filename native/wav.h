/*
 * Minimal WAV (RIFF) reader/writer for the standalone dpcm tool.
 * Reader: PCM 8/16/24/32-bit and IEEE float32 (incl. WAVE_FORMAT_EXTENSIBLE).
 * Writer: PCM16 or float32.
 */
#ifndef DPCM_WAV_H
#define DPCM_WAV_H

#include <stdio.h>

typedef struct WAVReader WAVReader;
typedef struct WAVWriter WAVWriter;

WAVReader *wav_reader_open(FILE *in);
int wav_reader_channels(const WAVReader *r);
int wav_reader_sample_rate(const WAVReader *r);
/* Fill planar float buffers with up to max_frames frames (r duplicated
   for mono). Returns frames read (0 = EOF), <0 on error. */
int wav_reader_read(WAVReader *r, float *l, float *rr, int max_frames);
void wav_reader_close(WAVReader *r); /* does not fclose */

WAVWriter *wav_writer_create(FILE *out, int sample_rate, int channels, int use_float);
int wav_writer_write(WAVWriter *w, const float *l, const float *r, int n);
int wav_writer_finish(WAVWriter *w);
void wav_writer_free(WAVWriter *w); /* does not fclose */

#endif /* DPCM_WAV_H */
