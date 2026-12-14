/*
 * Dynamic PCM (.dpcm) format -- META payload codec.
 * Port of DPCMMetadata.encodePayload / decodePayload from
 * javascript/dpcm.js (schema version 1). The payload is a sequence of
 * ID3v2.4-style frames with u16-length-prefixed UTF-8 strings.
 */

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "dpcm.h"
#include "dpcm_meta.h"

/* ---------------- dynamic buffer ---------------- */


/* ---- small string/container helpers (standalone replacements) ---- */

static char *dpcm_strdup(const char *s)
{
    size_t n = strlen(s) + 1;
    char *p = malloc(n);
    if (p) memcpy(p, s, n);
    return p;
}

static char *dpcm_strndup(const char *s, size_t n)
{
    char *p = malloc(n + 1);
    if (!p) return NULL;
    memcpy(p, s, n);
    p[n] = '\0';
    return p;
}

static size_t av_strlcpy(char *dst, const char *src, size_t size)
{
    size_t n = strlen(src);
    if (size) {
        size_t c = n < size - 1 ? n : size - 1;
        memcpy(dst, src, c);
        dst[c] = '\0';
    }
    return n;
}

static size_t av_strlcat(char *dst, const char *src, size_t size)
{
    size_t dlen = strnlen(dst, size);
    size_t n = strlen(src);
    if (dlen < size) {
        size_t c = n < size - dlen - 1 ? n : size - dlen - 1;
        memcpy(dst + dlen, src, c);
        dst[dlen + c] = '\0';
    }
    return dlen + n;
}

void dpcm_meta_init(DPCMMetadata *m)
{
    memset(m, 0, sizeof(*m));
}

void dpcm_meta_set(DPCMMetadata *m, const char *key, const char *value)
{
    int i;
    if (!key) return;
    for (i = 0; i < m->nb_kv; i++) {
        if (!strcmp(m->kv[i].key, key)) {
            free(m->kv[i].value);
            m->kv[i].value = dpcm_strdup(value ? value : "");
            return;
        }
    }
    if (m->nb_kv >= m->cap_kv) {
        int nc = m->cap_kv ? m->cap_kv * 2 : 16;
        DPCMKV *np = av_realloc_array(m->kv, nc, sizeof(DPCMKV));
        if (!np) return;
        m->kv = np;
        m->cap_kv = nc;
    }
    m->kv[m->nb_kv].key = dpcm_strdup(key);
    m->kv[m->nb_kv].value = dpcm_strdup(value ? value : "");
    m->nb_kv++;
}

const char *dpcm_meta_get(const DPCMMetadata *m, const char *key)
{
    int i;
    for (i = 0; i < m->nb_kv; i++)
        if (!strcmp(m->kv[i].key, key))
            return m->kv[i].value;
    return NULL;
}

int dpcm_meta_has(const DPCMMetadata *m, const char *key)
{
    return dpcm_meta_get(m, key) != NULL;
}

void dpcm_meta_add_chapter(DPCMMetadata *m, DPCMChapter *ch)
{
    if (m->nb_chapters >= m->cap_chapters) {
        int nc = m->cap_chapters ? m->cap_chapters * 2 : 8;
        DPCMChapter *np = av_realloc_array(m->chapters, nc, sizeof(DPCMChapter));
        if (!np) return;
        m->chapters = np;
        m->cap_chapters = nc;
    }
    m->chapters[m->nb_chapters++] = *ch;
}

void dpcm_meta_add_pic(DPCMMetadata *m, DPCMPic *pic)
{
    if (m->nb_pics >= m->cap_pics) {
        int nc = m->cap_pics ? m->cap_pics * 2 : 4;
        DPCMPic *np = av_realloc_array(m->pics, nc, sizeof(DPCMPic));
        if (!np) return;
        m->pics = np;
        m->cap_pics = nc;
    }
    m->pics[m->nb_pics++] = *pic;
}

void dpcm_meta_free(DPCMMetadata *m)
{
    int i;
    for (i = 0; i < m->nb_kv; i++) {
        free(m->kv[i].key);
        free(m->kv[i].value);
    }
    free(m->kv);
    for (i = 0; i < m->nb_chapters; i++) {
        free(m->chapters[i].id);
        free(m->chapters[i].title);
        free(m->chapters[i].subtitle);
        free(m->chapters[i].url);
    }
    free(m->chapters);
    for (i = 0; i < m->nb_pics; i++) {
        free(m->pics[i].data);
        free(m->pics[i].desc);
    }
    free(m->pics);
    memset(m, 0, sizeof(*m));
}

typedef struct DynBuf {
    uint8_t *data;
    int len, cap;
} DynBuf;

static int buf_reserve(DynBuf *b, int extra)
{
    if (b->len + extra <= b->cap) return 0;
    {
        int nc = b->cap ? b->cap : 256;
        uint8_t *nd;
        while (nc < b->len + extra) nc *= 2;
        nd = av_realloc_array(b->data, nc, 1);
        if (!nd) return AVERROR(ENOMEM);
        b->data = nd;
        b->cap = nc;
    }
    return 0;
}

static int buf_append(DynBuf *b, const void *p, int n)
{
    int ret = buf_reserve(b, n);
    if (ret < 0) return ret;
    memcpy(b->data + b->len, p, n);
    b->len += n;
    return 0;
}

static int buf_u8(DynBuf *b, uint8_t v) { return buf_append(b, &v, 1); }

static int buf_u16le(DynBuf *b, uint16_t v)
{
    uint8_t t[2] = { v & 0xFF, (v >> 8) & 0xFF };
    return buf_append(b, t, 2);
}

static int buf_u32le(DynBuf *b, uint32_t v)
{
    uint8_t t[4] = { v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >> 24) & 0xFF };
    return buf_append(b, t, 4);
}

static int buf_f32le(DynBuf *b, float f)
{
    uint32_t u;
    memcpy(&u, &f, 4);
    return buf_u32le(b, u);
}

static int buf_u16str(DynBuf *b, const char *s)
{
    int len = s ? (int)strlen(s) : 0;
    int ret = buf_u16le(b, (uint16_t)(len > 65535 ? 65535 : len));
    if (ret < 0) return ret;
    if (len > 65535) len = 65535;
    return buf_append(b, s ? s : "", len);
}

static int buf_tag_frame(DynBuf *b, const char *id4, uint16_t flags,
                         const uint8_t *payload, int payload_len)
{
    int i, ret;
    for (i = 0; i < 4; i++) {
        uint8_t ch = id4 && id4[i] ? (uint8_t)(id4[i] & 0x7F) : 0x58;
        ret = buf_u8(b, ch);
        if (ret < 0) return ret;
    }
    ret = buf_u16le(b, flags);
    if (ret < 0) return ret;
    ret = buf_u32le(b, (uint32_t)payload_len);
    if (ret < 0) return ret;
    return buf_append(b, payload, payload_len);
}

/* ---------------- field tables ---------------- */

typedef struct TextFieldMap {
    const char *dict_key;   /* ffmpeg-style metadata key */
    const char *fourcc;
} TextFieldMap;

/* Muxer emission order mirrors ID3_TEXT_FIELD_TO_FRAME in dpcm.js. */
static const TextFieldMap text_fields[] = {
    { "title",           "TIT2" },
    { "subtitle",        "TIT3" },
    { "grouping",        "TIT1" },
    { "artist",          "TPE1" },
    { "album",           "TALB" },
    { "album_artist",    "TPE2" },
    { "composer",        "TCOM" },
    { "lyricist",        "TEXT" },
    { "conductor",       "TPE3" },
    { "remixer",         "TPE4" },
    { "genre",           "TCON" },
    { "year",            "TDRC" },
    { "date",            "TDRC" },
    { "recording_date",  "TDRC" },
    { "release_date",    "TDRL" },
    { "originalyear",    "TDOR" },
    { "original_date",   "TDOR" },
    { "bpm",             "TBPM" },
    { "initialkey",      "TKEY" },
    { "isrc",            "TSRC" },
    { "copyright",       "TCOP" },
    { "publisher",       "TPUB" },
    { "encodedby",       "TENC" },
    { "encodersettings", "TSSE" },
    { "language",        "TLAN" },
    { "mood",            "TMOO" },
    { "media_type",      "TMED" },
    { "compilation",     "TCMP" },
    { "movement",        "MVNM" },
    { "movement_index",  "MVIN" },
    { "title_sort",      "TSOT" },
    { "artist_sort",     "TSOP" },
    { "album_sort",      "TSOA" },
    { "albumartist_sort","TSO2" },
    { "composer_sort",   "TSOC" },
    { "artist_url",      "WOAR" },
    { "audio_source_url","WOAS" },
    { "publisher_url",   "WPUB" },
    { "copyright_url",   "WCOP" },
    { NULL, NULL },
};



static int is_consumed_key(const char *key)
{
    static const char *const consumed[] = {
        "track", "track_total", "total_tracks", "disc", "disc_total", "total_discs",
        "comment", "lyrics", "synced_lyrics", "url",
        "rating", "play_count", "popm_email",
        "replaygain_track_gain", "replaygain_track_peak",
        "replaygain_album_gain", "replaygain_album_peak",
        "original_year", "initial_key", "key", "label",
        "albumArtist", "originalReleaseDate", "recordingDate",
        "encoder", "encoding_tool", "creation_time",
        "major_brand", "minor_version", "compatible_brands",
        "handler_name", "vendor_id",
        "movement_name", "titlesort", "artistsort", "albumsort",
        "albumartistsort", "composersort", "artisturl", "audiosourceurl",
        "publisherurl", "copyrighturl", "album_artist_sort",
        NULL
    };
    int i;
    for (i = 0; text_fields[i].dict_key; i++)
        if (!strcmp(key, text_fields[i].dict_key)) return 1;
    for (i = 0; consumed[i]; i++)
        if (!strcmp(key, consumed[i])) return 1;
    if (!strncmp(key, "dpcm_", 5)) return 1;
    return 0;
}


const char *dpcm_detect_mime(const uint8_t *d, int len, const char *fallback)
{
    if (len >= 8 && d[0] == 0x89 && d[1] == 0x50 && d[2] == 0x4E && d[3] == 0x47)
        return "image/png";
    if (len >= 3 && d[0] == 0xFF && d[1] == 0xD8 && d[2] == 0xFF)
        return "image/jpeg";
    if (len >= 12 && !memcmp(d, "RIFF", 4) && !memcmp(d + 8, "WEBP", 4))
        return "image/webp";
    if (len >= 6 && !memcmp(d, "GIF87a", 6) || len >= 6 && !memcmp(d, "GIF89a", 6))
        return "image/gif";
    if (len >= 2 && d[0] == 'B' && d[1] == 'M')
        return "image/bmp";
    return fallback;
}

static void format_gain_value(char *out, size_t out_size, double v, int decimals)
{
    char tmp[64];
    snprintf(tmp, sizeof(tmp), "%.*f", decimals, v);
    /* trim trailing zeros and a bare dot (JS Number(x.toFixed(n)) string) */
    {
        size_t l = strlen(tmp);
        while (l > 0 && tmp[l - 1] == '0') tmp[--l] = '\0';
        if (l > 0 && tmp[l - 1] == '.') tmp[--l] = '\0';
        if (!strcmp(tmp, "-0")) strcpy(tmp, "0");
    }
    av_strlcpy(out, tmp, out_size);
}

static int encode_slash_pair(DynBuf *out_value_is_pair, const DPCMMetadata *m,
                             const char *primary_key, const char *primary_alt,
                             const char *total_key, const char *total_alt,
                             char *out_str, size_t out_size)
{
    const char *primary = dpcm_meta_get(m, primary_key);
    const char *total;
    *out_value_is_pair = (DynBuf){0};
    if (!primary && primary_alt) primary = dpcm_meta_get(m, primary_alt);
    if (primary && strchr(primary, '/')) {
        av_strlcpy(out_str, primary, out_size);
        return 1;
    }
    total = dpcm_meta_get(m, total_key);
    if (!total && total_alt) total = dpcm_meta_get(m, total_alt);
    if (!primary && !total) return 0;
    if (total && total[0])
        snprintf(out_str, out_size, "%s/%s", primary ? primary : "1", total);
    else
        av_strlcpy(out_str, primary, out_size);
    return 1;
}

/* Simpler robust SYLT-from-LRC: collect (timeMs,text) pairs first. */
typedef struct SyltLine { uint32_t time_ms; const char *text; int text_len; } SyltLine;

static int buf_sylt_from_lrc(DynBuf *b, const char *lrc)
{
    SyltLine *lines = NULL;
    int nb = 0, cap = 0, ret = 0;
    const char *p = lrc;
    while (*p) {
        const char *line_end = strchr(p, '\n');
        int line_len = line_end ? (int)(line_end - p) : (int)strlen(p);
        const char *q = p;
        const char *text_start = p + line_len;
        int line_start_nb = nb;
        while (q < p + line_len && *q == '[') {
            const char *close = memchr(q, ']', (size_t)(p + line_len - q));
            const char *colon;
            long mm, ss, frac = 0;
            int frac_digits = 0;
            char *endp;
            if (!close) break;
            colon = memchr(q + 1, ':', (size_t)(close - q - 1));
            if (!colon) break;
            mm = strtol(q + 1, &endp, 10);
            if (endp != colon) break;
            ss = strtol(colon + 1, &endp, 10);
            if (endp > close) break;
            if (endp < close && (*endp == '.' || *endp == ',')) {
                const char *fd = endp + 1;
                while (fd < close && isdigit((unsigned char)*fd)) {
                    if (frac_digits < 3) frac = frac * 10 + (*fd - '0');
                    frac_digits++;
                    fd++;
                }
                while (frac_digits < 3) { frac *= 10; frac_digits++; }
            }
            if (nb >= cap) {
                int nc = cap ? cap * 2 : 16;
                SyltLine *nl = av_realloc_array(lines, nc, sizeof(SyltLine));
                if (!nl) { av_freep(&lines); return AVERROR(ENOMEM); }
                lines = nl; cap = nc;
            }
            lines[nb].time_ms = (uint32_t)((mm * 60 + ss) * 1000 + frac);
            lines[nb].text = text_start;
            lines[nb].text_len = 0;
            nb++;
            q = close + 1;
            text_start = q;
        }
        {
            /* all entries collected on this physical line share the
               trailing text after the last timestamp */
            int i;
            for (i = line_start_nb; i < nb; i++) {
                lines[i].text = text_start;
                lines[i].text_len = (int)((p + line_len) - text_start);
            }
        }
        if (!line_end) break;
        p = line_end + 1;
    }
    if (nb == 0) { av_freep(&lines); return 0; }
    ret = buf_append(b, "eng", 3);
    if (ret < 0) goto done;
    ret = buf_u16str(b, "");
    if (ret < 0) goto done;
    ret = buf_u32le(b, (uint32_t)nb);
    if (ret < 0) goto done;
    for (int i = 0; i < nb; i++) {
        char *txt = dpcm_strndup(lines[i].text, lines[i].text_len);
        if (!txt) { ret = AVERROR(ENOMEM); goto done; }
        /* trim trailing CR */
        {
            int tl = (int)strlen(txt);
            while (tl > 0 && (txt[tl - 1] == '\r')) txt[--tl] = '\0';
        }
        ret = buf_u32le(b, lines[i].time_ms);
        if (ret >= 0) ret = buf_u16str(b, txt);
        av_freep(&txt);
        if (ret < 0) goto done;
    }
done:
    av_freep(&lines);
    return ret < 0 ? ret : nb;
}

int dpcm_meta_encode(const DPCMMetadata *m, uint8_t **out, int *out_len)
{
    DynBuf frames = {0};
    uint16_t meta_flags = 0;
    int nb_frames = 0, ret = 0;
    int i;

    *out = NULL;
    *out_len = 0;

    /* 1. text fields */
    for (i = 0; text_fields[i].fourcc; i++) {
        const char *key = text_fields[i].dict_key;
        const char *val = dpcm_meta_get(m, key);
        DynBuf payload = {0};
        if (!strcmp(text_fields[i].fourcc, "TKEY")) {
            val = dpcm_meta_get(m, "initialkey");
            if (!val) val = dpcm_meta_get(m, "initial_key");
            if (!val) val = dpcm_meta_get(m, "key");
        } else if (!strcmp(key, "publisher")) {
            if (!val) val = dpcm_meta_get(m, "label");
        } else if (!strcmp(key, "originalyear")) {
            if (dpcm_meta_has(m, "original_date")) continue;
            if (!val) val = dpcm_meta_get(m, "original_year");
        }
        if (!val || !val[0]) continue;
        if (!strcmp(text_fields[i].fourcc, "TDRC") && dpcm_meta_has(m, "date") && strcmp(key, "date"))
            continue;
        ret = buf_append(&payload, val, (int)strlen(val));
        if (ret >= 0) ret = buf_tag_frame(&frames, text_fields[i].fourcc, 0x0001, payload.data, payload.len);
        av_freep(&payload.data);
        if (ret < 0) goto fail;
        nb_frames++;
    }

    /* 2/3. TRCK / TPOS */
    {
        DynBuf unused = {0};
        char pair[128];
        if (encode_slash_pair(&unused, m, "track", NULL, "track_total", "total_tracks", pair, sizeof(pair))) {
            DynBuf payload = {0};
            ret = buf_append(&payload, pair, (int)strlen(pair));
            if (ret >= 0) ret = buf_tag_frame(&frames, "TRCK", 0x0001, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
        if (encode_slash_pair(&unused, m, "disc", NULL, "disc_total", "total_discs", pair, sizeof(pair))) {
            DynBuf payload = {0};
            ret = buf_append(&payload, pair, (int)strlen(pair));
            if (ret >= 0) ret = buf_tag_frame(&frames, "TPOS", 0x0001, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    /* 4. COMM */
    {
        const char *comment = dpcm_meta_get(m, "comment");
        if (comment) {
            DynBuf payload = {0};
            ret = buf_append(&payload, "eng", 3);
            if (ret >= 0) ret = buf_u16str(&payload, "");
            if (ret >= 0) ret = buf_append(&payload, comment, (int)strlen(comment));
            if (ret >= 0) ret = buf_tag_frame(&frames, "COMM", 0x0001, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    /* 5. USLT */
    {
        const char *lyrics = dpcm_meta_get(m, "lyrics");
        if (lyrics) {
            DynBuf payload = {0};
            ret = buf_append(&payload, "eng", 3);
            if (ret >= 0) ret = buf_u16str(&payload, "");
            if (ret >= 0) ret = buf_append(&payload, lyrics, (int)strlen(lyrics));
            if (ret >= 0) ret = buf_tag_frame(&frames, "USLT", 0x0001, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    /* 6. SYLT */
    {
        const char *lrc = dpcm_meta_get(m, "synced_lyrics");
        if (lrc) {
            DynBuf payload = {0};
            int n = buf_sylt_from_lrc(&payload, lrc);
            if (n < 0) { av_freep(&payload.data); ret = n; goto fail; }
            if (n > 0) {
                meta_flags |= 0x04;
                ret = buf_tag_frame(&frames, "SYLT", 0x0003, payload.data, payload.len);
                av_freep(&payload.data);
                if (ret < 0) goto fail;
                nb_frames++;
            } else {
                av_freep(&payload.data);
            }
        }
    }

    /* 7. TXXX for unknown keys */
    {
        int ki;
        for (ki = 0; ki < m->nb_kv; ki++) { const DPCMKV *e = &m->kv[ki];
            DynBuf payload = {0};
            if (is_consumed_key(e->key)) continue;
            ret = buf_u16str(&payload, e->key);
            if (ret >= 0) ret = buf_append(&payload, e->value, (int)strlen(e->value));
            if (ret >= 0) ret = buf_tag_frame(&frames, "TXXX", 0x0001, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    /* 8. WXXX */
    {
        const char *url = dpcm_meta_get(m, "url");
        if (url) {
            DynBuf payload = {0};
            ret = buf_u16str(&payload, "");
            if (ret >= 0) ret = buf_append(&payload, url, (int)strlen(url));
            if (ret >= 0) ret = buf_tag_frame(&frames, "WXXX", 0x0001, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    /* 9. RVA2 */
    {
        const char *tg = dpcm_meta_get(m, "replaygain_track_gain");
        const char *tp = dpcm_meta_get(m, "replaygain_track_peak");
        const char *ag = dpcm_meta_get(m, "replaygain_album_gain");
        const char *ap = dpcm_meta_get(m, "replaygain_album_peak");
        if (tg || tp || ag || ap) {
            DynBuf payload = {0};
            uint8_t mask = 0;
            float vals[4] = {0, 0, 0, 0};
            if (tg) { mask |= 1; vals[0] = (float)strtod(tg, NULL); }
            if (tp) { mask |= 2; vals[1] = (float)strtod(tp, NULL); }
            if (ag) { mask |= 4; vals[2] = (float)strtod(ag, NULL); }
            if (ap) { mask |= 8; vals[3] = (float)strtod(ap, NULL); }
            ret = buf_u8(&payload, mask);
            for (i = 0; i < 4 && ret >= 0; i++)
                ret = buf_f32le(&payload, vals[i]);
            if (ret >= 0) ret = buf_tag_frame(&frames, "RVA2", 0x0002, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    /* 10. POPM */
    {
        const char *rating_s = dpcm_meta_get(m, "rating");
        if (rating_s) {
            DynBuf payload = {0};
            const char *email = dpcm_meta_get(m, "popm_email");
            const char *pc_s = dpcm_meta_get(m, "play_count");
            double rv = strtod(rating_s, NULL);
            int rating_byte = rv <= 5.0 ? (int)floor(rv * 51.0 + 0.5) : (int)floor(rv + 0.5);
            uint32_t play_count = pc_s ? (uint32_t)strtoll(pc_s, NULL, 10) : 0;
            if (rating_byte < 0) rating_byte = 0;
            if (rating_byte > 255) rating_byte = 255;
            ret = buf_u16str(&payload, email ? email : "user@dpcm");
            if (ret >= 0) ret = buf_u8(&payload, (uint8_t)rating_byte);
            if (ret >= 0) ret = buf_u32le(&payload, play_count);
            if (ret >= 0) ret = buf_tag_frame(&frames, "POPM", 0x0002, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    /* 11. APIC pictures */
    for (i = 0; i < m->nb_pics; i++) {
        const DPCMPic *pic = &m->pics[i];
        DynBuf payload = {0};
        if (pic->size <= 0 || !pic->data) continue;
        ret = buf_u16str(&payload, pic->mime[0] ? pic->mime : "image/jpeg");
        if (ret >= 0) ret = buf_u8(&payload, (uint8_t)pic->type);
        if (ret >= 0) ret = buf_u16str(&payload, pic->desc ? pic->desc : "");
        if (ret >= 0) ret = buf_append(&payload, pic->data, pic->size);
        if (ret >= 0) ret = buf_tag_frame(&frames, "APIC", 0x0002, payload.data, payload.len);
        av_freep(&payload.data);
        if (ret < 0) goto fail;
        meta_flags |= 0x01;
        nb_frames++;
    }

    /* 12. CHAP */
    if (m->nb_chapters > 0) {
        meta_flags |= 0x02;
        for (i = 0; i < m->nb_chapters; i++) {
            const DPCMChapter *ch = &m->chapters[i];
            DynBuf payload = {0};
            char idbuf[32];
            const char *id = ch->id;
            if (!id || !id[0]) {
                snprintf(idbuf, sizeof(idbuf), "chp%d", i + 1);
                id = idbuf;
            }
            ret = buf_u16str(&payload, id);
            if (ret >= 0) ret = buf_u32le(&payload, ch->start_ms);
            if (ret >= 0) ret = buf_u32le(&payload, ch->end_ms);
            if (ret >= 0) ret = buf_u16str(&payload, ch->title ? ch->title : "");
            if (ret >= 0) ret = buf_u16str(&payload, ch->subtitle ? ch->subtitle : "");
            if (ret >= 0) ret = buf_u16str(&payload, ch->url ? ch->url : "");
            if (ret >= 0) ret = buf_tag_frame(&frames, "CHAP", 0x0003, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    /* 13. PRIV from hex dict keys */
    {
        int ki;
        for (ki = 0; ki < m->nb_kv; ki++) { const DPCMKV *e = &m->kv[ki];
            DynBuf payload = {0};
            const char *owner;
            size_t hexlen, blen, j;
            uint8_t *bin;
            if (strncmp(e->key, "dpcm_priv_", 10)) continue;
            owner = e->key + 10;
            hexlen = strlen(e->value);
            blen = hexlen / 2;
            bin = av_mallocz(blen ? blen : 1);
            if (!bin) { ret = AVERROR(ENOMEM); goto fail; }
            for (j = 0; j < blen; j++) {
                unsigned int v;
                if (sscanf(e->value + j * 2, "%2x", &v) != 1) v = 0;
                bin[j] = (uint8_t)v;
            }
            ret = buf_u16str(&payload, owner);
            if (ret >= 0) ret = buf_append(&payload, bin, (int)blen);
            av_freep(&bin);
            if (ret >= 0) ret = buf_tag_frame(&frames, "PRIV", 0x0002, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    /* 14. raw frames */
    {
        int ki;
        for (ki = 0; ki < m->nb_kv; ki++) { const DPCMKV *e = &m->kv[ki];
            DynBuf payload = {0};
            char id[5];
            if (strncmp(e->key, "dpcm_raw_", 9)) continue;
            if (strlen(e->key) != 13) continue;
            memcpy(id, e->key + 9, 4);
            id[4] = '\0';
            ret = buf_append(&payload, e->value, (int)strlen(e->value));
            if (ret >= 0) ret = buf_tag_frame(&frames, id, 0x0001, payload.data, payload.len);
            av_freep(&payload.data);
            if (ret < 0) goto fail;
            nb_frames++;
        }
    }

    if (nb_frames == 0) {
        av_freep(&frames.data);
        return 0;
    }

    {
        DynBuf out_b = {0};
        uint32_t crc = ff_dpcm_crc32(frames.data, 0, (size_t)frames.len);
        ret = buf_append(&out_b, "META", 4);
        if (ret >= 0) ret = buf_u16le(&out_b, META_SCHEMA_VERSION);
        if (ret >= 0) ret = buf_u16le(&out_b, meta_flags);
        if (ret >= 0) ret = buf_u32le(&out_b, (uint32_t)nb_frames);
        if (ret >= 0) ret = buf_u32le(&out_b, crc);
        if (ret >= 0) ret = buf_append(&out_b, frames.data, frames.len);
        av_freep(&frames.data);
        if (ret < 0) { goto fail; }
        *out = out_b.data;
        *out_len = out_b.len;
        return 0;
    }

fail:
    av_freep(&frames.data);
    return ret < 0 ? ret : AVERROR(ENOMEM);
}

/* ---------------- parsing ---------------- */

static uint16_t rd16le(const uint8_t *p) { return p[0] | (p[1] << 8); }
static uint32_t rd32le(const uint8_t *p)
{
    return p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static char *read_u16str(const uint8_t *data, int len, int offset, int *next)
{
    uint16_t slen;
    int end;
    char *s;
    if (offset + 2 > len) {
        *next = len;
        return dpcm_strdup("");
    }
    slen = rd16le(data + offset);
    end = offset + 2 + slen;
    if (end > len) end = len;
    s = dpcm_strndup((const char *)data + offset + 2, end - (offset + 2));
    *next = end;
    return s;
}

static char *bytes_to_str(const uint8_t *data, int len)
{
    return dpcm_strndup((const char *)data, len);
}



static int valid_utf8_text(const uint8_t *p, int len)
{
    int i = 0;
    while (i < len) {
        uint8_t c = p[i];
        if (c == 0) return 0;
        if (c < 0x80) {
            if (c < 0x20 && c != '\n' && c != '\t' && c != '\r') return 0;
            i++;
        } else if ((c & 0xE0) == 0xC0) {
            if (i + 1 >= len || (p[i + 1] & 0xC0) != 0x80) return 0;
            i += 2;
        } else if ((c & 0xF0) == 0xE0) {
            if (i + 2 >= len || (p[i + 1] & 0xC0) != 0x80 || (p[i + 2] & 0xC0) != 0x80) return 0;
            i += 3;
        } else if ((c & 0xF8) == 0xF0) {
            if (i + 3 >= len || (p[i + 1] & 0xC0) != 0x80 || (p[i + 2] & 0xC0) != 0x80 ||
                (p[i + 3] & 0xC0) != 0x80) return 0;
            i += 4;
        } else {
            return 0;
        }
    }
    return 1;
}

static const char *fourcc_to_key(const char *id4)
{
    int i;
    for (i = 0; text_fields[i].fourcc; i++) {
        if (!strcmp(text_fields[i].fourcc, id4)) {
            /* TDRC maps to "date" in JS field-> dict here */
            if (!strcmp(id4, "TDRC")) return "date";
            if (!strcmp(id4, "TDOR")) return "originalyear";
            if (!strcmp(id4, "TDRL")) return "release_date";
            return text_fields[i].dict_key;
        }
    }
    return NULL;
}

int dpcm_meta_parse(const uint8_t *payload, int len, DPCMMetadata *m)
{
    uint32_t declared, expected_crc, actual_crc;
    int ptr = 16, parsed = 0;
    DPCMChapter *chapters = NULL;
    DPCMPic *pics = NULL;
    int nb_ch = 0, nb_pic = 0, cap_ch = 0, cap_pic = 0;
    char *sylt_text = NULL;
    size_t sylt_len = 0, sylt_cap = 0;

    if (len < 16) return AVERROR_INVALIDDATA;
    if (memcmp(payload, "META", 4)) return AVERROR_INVALIDDATA;
    declared = rd32le(payload + 8);
    expected_crc = rd32le(payload + 12);
    actual_crc = ff_dpcm_crc32(payload, 16, (size_t)len);
    (void)actual_crc; (void)expected_crc; /* JS continues regardless */

    while (ptr + 10 <= len && (uint32_t)parsed < declared) {
        char id[5];
        uint16_t flags;
        uint32_t flen;
        int data_start, data_end;
        const char *key;
        memcpy(id, payload + ptr, 4);
        id[4] = '\0';
        flags = rd16le(payload + ptr + 4);
        flen = rd32le(payload + ptr + 6);
        data_start = ptr + 10;
        data_end = data_start + (int)flen;
        if (data_end > len) break;

        key = fourcc_to_key(id);
        if (key) {
            char *val = bytes_to_str(payload + data_start, (int)flen);
            dpcm_meta_set(m, key, val); free(val);
            if (!strcmp(id, "TDRC") && flen >= 4) {
                char *y = dpcm_strndup((const char *)payload + data_start, 4);
                dpcm_meta_set(m, "year", y); free(y);
            }
        } else if (!strcmp(id, "TRCK")) {
            char *v = bytes_to_str(payload + data_start, (int)flen);
            dpcm_meta_set(m, "track", v); free(v);
        } else if (!strcmp(id, "TPOS")) {
            char *v = bytes_to_str(payload + data_start, (int)flen);
            dpcm_meta_set(m, "disc", v); free(v);
        } else if (!strcmp(id, "COMM") && flen >= 5) {
            int next;
            char *desc = read_u16str(payload, data_end, data_start + 3, &next);
            char *text = bytes_to_str(payload + next, data_end - next);
            av_freep(&desc);
            if (!dpcm_meta_get(m, "comment"))
                dpcm_meta_set(m, "comment", text);
            av_freep(&text);
        } else if (!strcmp(id, "USLT") && flen >= 5) {
            int next;
            char *desc = read_u16str(payload, data_end, data_start + 3, &next);
            char *text = bytes_to_str(payload + next, data_end - next);
            av_freep(&desc);
            if (!dpcm_meta_get(m, "lyrics"))
                dpcm_meta_set(m, "lyrics", text);
            av_freep(&text);
        } else if (!strcmp(id, "SYLT") && flen >= 9) {
            int next;
            char *desc = read_u16str(payload, data_end, data_start + 3, &next);
            av_freep(&desc);
            if (next + 4 <= data_end) {
                uint32_t count = rd32le(payload + next);
                int cur = next + 4;
                uint32_t li;
                av_freep(&sylt_text);
                sylt_text = NULL; sylt_len = sylt_cap = 0;
                for (li = 0; li < count && cur + 6 <= data_end; li++) {
                    uint32_t tms = rd32le(payload + cur);
                    int n2;
                    char *line = read_u16str(payload, data_end, cur + 4, &n2);
                    char tmp[64];
                    int need;
                    snprintf(tmp, sizeof(tmp), "[%02u:%02u.%03u]",
                             tms / 60000u, (tms / 1000u) % 60u, tms % 1000u);
                    need = (int)strlen(tmp) + (int)strlen(line) + 2;
                    if (sylt_len + need + 1 > sylt_cap) {
                        size_t nc = sylt_cap ? sylt_cap * 2 : 256;
                        char *nt;
                        while (nc < sylt_len + need + 1) nc *= 2;
                        nt = av_realloc_array(sylt_text, nc, 1);
                        if (!nt) { av_freep(&line); break; }
                        sylt_text = nt; sylt_cap = nc;
                        if (sylt_len == 0) sylt_text[0] = '\0';
                    }
                    sylt_len += (size_t)av_strlcat(sylt_text + sylt_len, tmp, sylt_cap - sylt_len);
                    sylt_len += (size_t)av_strlcat(sylt_text + sylt_len, line, sylt_cap - sylt_len);
                    sylt_len += (size_t)av_strlcat(sylt_text + sylt_len, "\n", sylt_cap - sylt_len);
                    av_freep(&line);
                    cur = n2;
                }
            }
        } else if (!strcmp(id, "TXXX") && flen >= 2) {
            int next;
            char *desc = read_u16str(payload, data_end, data_start, &next);
            char *val = bytes_to_str(payload + next, data_end - next);
            if (desc[0])
                dpcm_meta_set(m, desc, val);
            av_freep(&val);
            av_freep(&desc);
        } else if (!strcmp(id, "WXXX") && flen >= 2) {
            int next;
            char *desc = read_u16str(payload, data_end, data_start, &next);
            char *val = bytes_to_str(payload + next, data_end - next);
            dpcm_meta_set(m, desc[0] ? desc : "url", val); free(val);
            av_freep(&desc);
        } else if (!strcmp(id, "RVA2") && flen >= 17) {
            uint8_t mask = payload[data_start];
            struct { uint8_t bit; const char *key; int dec; } fields[4] = {
                { 1, "replaygain_track_gain", 4 },
                { 2, "replaygain_track_peak", 6 },
                { 4, "replaygain_album_gain", 4 },
                { 8, "replaygain_album_peak", 6 },
            };
            int fi;
            for (fi = 0; fi < 4; fi++) {
                if (mask & fields[fi].bit) {
                    uint32_t u = rd32le(payload + data_start + 1 + fi * 4);
                    float fv;
                    char buf[64];
                    memcpy(&fv, &u, 4);
                    format_gain_value(buf, sizeof(buf),
                                      (double)(float)(fv), fields[fi].dec);
                    dpcm_meta_set(m, fields[fi].key, buf);
                }
            }
        } else if (!strcmp(id, "POPM") && flen >= 7) {
            int next;
            char *email = read_u16str(payload, data_end, data_start, &next);
            if (next + 5 <= data_end) {
                char buf[32];
                snprintf(buf, sizeof(buf), "%u", payload[next]);
                dpcm_meta_set(m, "rating", buf);
                snprintf(buf, sizeof(buf), "%u", rd32le(payload + next + 1));
                dpcm_meta_set(m, "play_count", buf);
                if (strcmp(email, "user@dpcm"))
                    dpcm_meta_set(m, "popm_email", email);
            }
            av_freep(&email);
        } else if (!strcmp(id, "APIC") && flen >= 5) {
            int next, next2;
            char *mime = read_u16str(payload, data_end, data_start, &next);
            if (next + 3 <= data_end) {
                int ptype = payload[next];
                char *desc = read_u16str(payload, data_end, next + 1, &next2);
                if (nb_pic >= cap_pic) {
                    int nc = cap_pic ? cap_pic * 2 : 4;
                    DPCMPic *np = av_realloc_array(pics, nc, sizeof(DPCMPic));
                    if (!np) { av_freep(&mime); av_freep(&desc); break; }
                    pics = np; cap_pic = nc;
                }
                memset(&pics[nb_pic], 0, sizeof(DPCMPic));
                pics[nb_pic].size = data_end - next2;
                pics[nb_pic].data = av_mallocz(pics[nb_pic].size ? pics[nb_pic].size : 1);
                if (pics[nb_pic].data)
                    memcpy(pics[nb_pic].data, payload + next2, pics[nb_pic].size);
                av_strlcpy(pics[nb_pic].mime, mime, sizeof(pics[nb_pic].mime));
                pics[nb_pic].type = ptype;
                pics[nb_pic].desc = desc;
                nb_pic++;
            } else {
                av_freep(&mime);
            }
        } else if (!strcmp(id, "CHAP") && flen >= 16) {
            int next, n2, n3, n4, n5;
            char *cid = read_u16str(payload, data_end, data_start, &next);
            if (next + 8 <= data_end) {
                DPCMChapter *ch;
                if (nb_ch >= cap_ch) {
                    int nc = cap_ch ? cap_ch * 2 : 8;
                    DPCMChapter *np = av_realloc_array(chapters, nc, sizeof(DPCMChapter));
                    if (!np) { av_freep(&cid); break; }
                    chapters = np; cap_ch = nc;
                }
                ch = &chapters[nb_ch];
                memset(ch, 0, sizeof(*ch));
                ch->id = cid;
                ch->start_ms = rd32le(payload + next);
                ch->end_ms = rd32le(payload + next + 4);
                ch->title = read_u16str(payload, data_end, next + 8, &n2);
                ch->subtitle = read_u16str(payload, data_end, n2, &n3);
                ch->url = read_u16str(payload, data_end, n3, &n4);
                (void)n5;
                nb_ch++;
            } else {
                av_freep(&cid);
            }
        } else if (!strcmp(id, "PRIV") && flen >= 2) {
            int next;
            char *owner = read_u16str(payload, data_end, data_start, &next);
            char keybuf[160];
            DynBuf hex = {0};
            int j;
            for (j = next; j < data_end; j++) {
                char tmp[4];
                snprintf(tmp, sizeof(tmp), "%02x", payload[j]);
                buf_append(&hex, tmp, 2);
            }
            snprintf(keybuf, sizeof(keybuf), "dpcm_priv_%s", owner);
            buf_append(&hex, "", 1);
            dpcm_meta_set(m, keybuf, hex.data ? (char *)hex.data : "");
            av_freep(&owner);
        } else if (valid_utf8_text(payload + data_start, (int)flen)) {
            char keybuf[32];
            char *v = bytes_to_str(payload + data_start, (int)flen);
            snprintf(keybuf, sizeof(keybuf), "dpcm_raw_%s", id);
            dpcm_meta_set(m, keybuf, v);
        }
        (void)flags;
        ptr = data_end;
        parsed++;
    }

    if (sylt_text) {
        /* trim trailing newline for dict value cleanliness */
        size_t l = strlen(sylt_text);
        if (l && sylt_text[l - 1] == '\n') sylt_text[l - 1] = '\0';
        dpcm_meta_set(m, "synced_lyrics", sylt_text); free(sylt_text); sylt_text = NULL;
    }

    /* transfer collected chapters/pics into m */
    { int i; for (i = 0; i < nb_pic; i++)
        dpcm_meta_add_pic(m, &pics[i]);
    free(pics);
    for (i = 0; i < nb_ch; i++)
        dpcm_meta_add_chapter(m, &chapters[i]);
    free(chapters);
    }
    return 0;
}
