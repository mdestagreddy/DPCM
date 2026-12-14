/*
 * Dynamic PCM (.dpcm) container file writer/reader -- standalone native.
 * Layout (byte-compatible with javascript/dpcm.js batch encoder):
 *   global header | INFO frame | META frame (optional) | audio frames
 */
#ifndef DPCM_FILE_H
#define DPCM_FILE_H

#include <stdio.h>

#include "dpcm.h"
#include "dpcm_dec.h"
#include "dpcm_enc.h"
#include "dpcm_meta.h"

typedef struct DPCMFileWriter DPCMFileWriter;

/* The encoder is borrowed (not owned). Metadata is borrowed (may be NULL).
   For non-seekable output (pipe) a LIVE_STREAM header is written and no
   INFO frame is emitted. */
DPCMFileWriter *dpcm_file_writer_create(FILE *out, DPCMEncoder *enc,
                                        const DPCMMetadata *meta);
int dpcm_file_writer_write(DPCMFileWriter *w, const DPCMOutFrame *frames, int count);
int dpcm_file_writer_finish(DPCMFileWriter *w);
void dpcm_file_writer_free(DPCMFileWriter *w);

typedef struct DPCMFileReader DPCMFileReader;

typedef struct DPCMFileInfo {
    int base_rate;
    int is24;
    int frame_header_size;
    int global_format_id;
    int has_info;
    uint32_t info_audio_frames;
    uint32_t info_total_output;
    char encoder_tag[15];
    const DPCMMetadata *metadata;
} DPCMFileInfo;

/* Reads the global header and leading INFO/META frames and creates the
   internal decoder. dec_cfg may be NULL for defaults. */
DPCMFileReader *dpcm_file_reader_open(FILE *in, const DPCMDecConfig *dec_cfg);
const DPCMFileInfo *dpcm_file_reader_info(const DPCMFileReader *r);
/* Next decoded frame: returns 1 at EOF, 0 on success (samples may be >0),
   <0 on error. Internal buffers valid until next call. */
int dpcm_file_reader_read(DPCMFileReader *r, const float **out_l,
                          const float **out_r, int *samples);
/* Discard-decode until sample_pos output samples have been produced.
   *overshoot (may be NULL) receives how many samples past sample_pos
   were produced (frame-granular overshoot to skip by the caller). */
int dpcm_file_reader_seek(DPCMFileReader *r, int64_t sample_pos, int64_t *overshoot);
void dpcm_file_reader_close(DPCMFileReader *r);

#endif /* DPCM_FILE_H */
