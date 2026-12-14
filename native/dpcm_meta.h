/*
 * Dynamic PCM (.dpcm) META payload codec -- standalone native version.
 * Port of DPCMMetadata from javascript/dpcm.js (schema version 1).
 */
#ifndef DPCM_META_H
#define DPCM_META_H

#include "dpcm.h"

typedef struct DPCMKV {
    char *key;
    char *value;
} DPCMKV;

typedef struct DPCMChapter {
    char *id;
    char *title;
    char *subtitle;
    char *url;
    uint32_t start_ms;
    uint32_t end_ms;
} DPCMChapter;

typedef struct DPCMPic {
    uint8_t *data;
    int size;
    char mime[64];
    int type;
    char *desc;
} DPCMPic;

typedef struct DPCMMetadata {
    DPCMKV *kv;
    int nb_kv, cap_kv;
    DPCMChapter *chapters;
    int nb_chapters, cap_chapters;
    DPCMPic *pics;
    int nb_pics, cap_pics;
} DPCMMetadata;

void dpcm_meta_init(DPCMMetadata *m);
void dpcm_meta_free(DPCMMetadata *m);
void dpcm_meta_set(DPCMMetadata *m, const char *key, const char *value);
const char *dpcm_meta_get(const DPCMMetadata *m, const char *key);
int dpcm_meta_has(const DPCMMetadata *m, const char *key);
void dpcm_meta_add_chapter(DPCMMetadata *m, DPCMChapter *ch);
void dpcm_meta_add_pic(DPCMMetadata *m, DPCMPic *pic);

/* Encode META payload (malloc'd *out) or NULL/0 when empty. */
int dpcm_meta_encode(const DPCMMetadata *m, uint8_t **out, int *out_len);
/* Parse META payload into m (must be initialized; appends/merges). */
int dpcm_meta_parse(const uint8_t *payload, int len, DPCMMetadata *m);

const char *dpcm_detect_mime(const uint8_t *data, int len, const char *fallback);

#endif /* DPCM_META_H */
