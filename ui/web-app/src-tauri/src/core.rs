//! Codec operations on top of the vendored C core (see `ffi.rs`).
//! Encode/decode use the exact same code paths as `native/main.c`, so output
//! is byte-compatible with both the native tool and `javascript/dpcm.js`.
//! The inspector and the in-place metadata patch mirror the JS
//! `DPCMInspector.inspect()` / `DPCMMetadata.write|update|remove()` logic.

use crate::ffi::*;
use crate::model::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use std::collections::BTreeMap;
use std::ffi::c_char;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub const CANCELLED: &str = "cancelled";
const MAX_INPUT_SAMPLES: i32 = 16640;

/// Serialize core object creation. The vendored core lazily builds its sinc
/// table behind an unsynchronized `sinc_once` flag (`dynpcm_common.c:729`):
/// two threads creating their first encoder/decoder concurrently can read a
/// half-built (or null) table — observed as intermittent
/// "encoder init failed" under parallel tests. Holding this lock across
/// creation calls only (never across encode/decode work) closes the race
/// after warm-up and costs nothing measurably.
static CORE_CREATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

type ProgressFn<'a> = &'a dyn Fn(ProgressEvent);

// ---------------- RAII guards ----------------

pub(crate) struct MetaGuard(DPCMMetadata);
impl Drop for MetaGuard {
    fn drop(&mut self) {
        unsafe { dpcm_meta_free(&mut self.0) }
    }
}
struct EncGuard(*mut DPCMEncoder);
impl Drop for EncGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { dpcm_encoder_destroy(self.0) }
        }
    }
}
struct WriterGuard(*mut DPCMFileWriter);
impl Drop for WriterGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { dpcm_file_writer_free(self.0) }
        }
    }
}
struct ReaderGuard(*mut DPCMFileReader);
impl Drop for ReaderGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { dpcm_file_reader_close(self.0) }
        }
    }
}
struct WavReaderGuard(*mut WAVReader);
impl Drop for WavReaderGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { wav_reader_close(self.0) }
        }
    }
}
struct WavWriterGuard(*mut WAVWriter);
impl Drop for WavWriterGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { wav_writer_free(self.0) }
        }
    }
}
struct CFileGuard(*mut CFile);
impl Drop for CFileGuard {
    fn drop(&mut self) {
        fclose_file(self.0);
    }
}

// ---------------- metadata conversion ----------------

const APIC_LABELS: [&str; 21] = [
    "Other", "32x32 File Icon", "Other File Icon", "Cover (Front)", "Cover (Back)",
    "Leaflet Page", "Media (Label)", "Lead Artist", "Artist / Performer", "Conductor",
    "Band / Orchestra", "Composer", "Lyricist", "Recording Location", "During Recording",
    "During Performance", "Movie / Video Screen Capture", "A Bright Coloured Fish",
    "Illustration", "Band / Artist Logotype", "Publisher / Studio Logotype",
];

fn meta_set(m: *mut DPCMMetadata, key: &str, value: &str) {
    let k = cstring(key);
    let v = cstring(value);
    unsafe { dpcm_meta_set(m, k.as_ptr(), v.as_ptr()) }
}

fn set_if(m: *mut DPCMMetadata, key: &str, value: &Option<String>) {
    if let Some(v) = value {
        if !v.is_empty() {
            meta_set(m, key, v);
        }
    }
}

fn leak_cstring(s: &str) -> *mut c_char {
    // NOTE: must use the C allocator (libc malloc), NOT Rust's CString:
    // ownership transfers to the C core and `dpcm_meta_free` releases these
    // with CRT free(). Rust's Windows allocator uses HeapAlloc, and handing
    // HeapAlloc pointers to CRT free() corrupts the heap (access violation).
    let bytes = s.as_bytes();
    let p = unsafe { libc::malloc(bytes.len() + 1) as *mut c_char };
    if p.is_null() {
        // Practically unreachable; fall back to a leaked empty CRT string.
        return leak_cstring("");
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), p as *mut u8, bytes.len());
        *p.add(bytes.len()) = 0;
    }
    p
}

/// Build a native `DPCMMetadata` from the UI model. Caller must free with
/// `dpcm_meta_free` (MetaGuard). String/pic ownership transfers to the core.
pub(crate) fn native_meta_from_data(data: &MetadataData) -> MetaGuard {
    let mut m = DPCMMetadata {
        kv: std::ptr::null_mut(),
        nb_kv: 0,
        cap_kv: 0,
        chapters: std::ptr::null_mut(),
        nb_chapters: 0,
        cap_chapters: 0,
        pics: std::ptr::null_mut(),
        nb_pics: 0,
        cap_pics: 0,
    };
    unsafe { dpcm_meta_init(&mut m) };
    let mp = &mut m as *mut DPCMMetadata;

    set_if(mp, "title", &data.title);
    set_if(mp, "subtitle", &data.subtitle);
    set_if(mp, "grouping", &data.grouping);
    set_if(mp, "artist", &data.artist);
    set_if(mp, "album", &data.album);
    set_if(mp, "album_artist", &data.album_artist);
    set_if(mp, "composer", &data.composer);
    set_if(mp, "lyricist", &data.lyricist);
    set_if(mp, "conductor", &data.conductor);
    set_if(mp, "remixer", &data.remixer);
    set_if(mp, "genre", &data.genre);
    // TDRC: the core emits `date` and skips `year` when date is present
    // (same dedupe as JS encodePayload).
    set_if(mp, "year", &data.year);
    set_if(mp, "date", &data.date);
    set_if(mp, "release_date", &data.release_date);
    set_if(mp, "originalyear", &data.original_year);
    set_if(mp, "bpm", &data.bpm);
    set_if(mp, "initialkey", &data.initial_key);
    set_if(mp, "isrc", &data.isrc);
    set_if(mp, "copyright", &data.copyright);
    set_if(mp, "publisher", &data.publisher);
    set_if(mp, "encodedby", &data.encoded_by);
    set_if(mp, "encodersettings", &data.encoder_settings);
    set_if(mp, "language", &data.language);
    set_if(mp, "mood", &data.mood);
    set_if(mp, "media_type", &data.media_type);
    set_if(mp, "compilation", &data.compilation);
    set_if(mp, "movement", &data.movement);
    set_if(mp, "movement_index", &data.movement_index);
    set_if(mp, "title_sort", &data.title_sort);
    set_if(mp, "artist_sort", &data.artist_sort);
    set_if(mp, "album_sort", &data.album_sort);
    set_if(mp, "albumartist_sort", &data.album_artist_sort);
    set_if(mp, "composer_sort", &data.composer_sort);
    set_if(mp, "artist_url", &data.artist_url);
    set_if(mp, "audio_source_url", &data.audio_source_url);
    set_if(mp, "publisher_url", &data.publisher_url);
    set_if(mp, "copyright_url", &data.copyright_url);

    // TRCK / TPOS slash pairs: raw string wins when present (core-side rule);
    // otherwise number/total keys are combined by the core.
    match (&data.track, data.track_number, data.track_total) {
        (Some(raw), _, _) if !raw.is_empty() => meta_set(mp, "track", raw),
        (_, Some(n), t) => {
            meta_set(mp, "track", &n.to_string());
            if let Some(tt) = t {
                meta_set(mp, "track_total", &tt.to_string());
            }
        }
        (_, None, Some(tt)) => meta_set(mp, "track_total", &tt.to_string()),
        _ => {}
    }
    match (&data.disc, data.disc_number, data.disc_total) {
        (Some(raw), _, _) if !raw.is_empty() => meta_set(mp, "disc", raw),
        (_, Some(n), t) => {
            meta_set(mp, "disc", &n.to_string());
            if let Some(tt) = t {
                meta_set(mp, "disc_total", &tt.to_string());
            }
        }
        (_, None, Some(tt)) => meta_set(mp, "disc_total", &tt.to_string()),
        _ => {}
    }

    set_if(mp, "comment", &data.comment);
    set_if(mp, "lyrics", &data.unsynced_lyrics);
    set_if(mp, "synced_lyrics", &data.synced_lyrics_lrc);
    set_if(mp, "url", &data.url);

    if let Some(ut) = &data.user_text {
        for (k, v) in ut {
            if !k.is_empty() {
                meta_set(mp, k, v);
            }
        }
    }
    if let Some(rg) = &data.replay_gain {
        let fmt = |v: Option<f64>| v.map(|x| x.to_string());
        set_if(mp, "replaygain_track_gain", &fmt(rg.track_gain));
        set_if(mp, "replaygain_track_peak", &fmt(rg.track_peak));
        set_if(mp, "replaygain_album_gain", &fmt(rg.album_gain));
        set_if(mp, "replaygain_album_peak", &fmt(rg.album_peak));
    }
    if let Some(pop) = &data.popularimeter {
        if let Some(r) = pop.rating {
            // >5 so the core treats it as a raw POPM byte, not stars.
            meta_set(mp, "rating", &r.to_string());
        } else if let Some(s) = pop.stars {
            meta_set(mp, "rating", &s.to_string());
        }
        if let Some(pc) = pop.play_count {
            meta_set(mp, "play_count", &pc.to_string());
        }
        set_if(mp, "popm_email", &pop.email);
    }
    if let Some(privates) = &data.private_frames {
        for pf in privates {
            if !pf.owner.is_empty() {
                meta_set(mp, &format!("dpcm_priv_{}", pf.owner), &pf.data_hex);
            }
        }
    }
    if let Some(raw) = &data.raw_frames {
        for (id, v) in raw {
            if !id.is_empty() {
                meta_set(mp, &format!("dpcm_raw_{}", id), v);
            }
        }
    }

    if let Some(chapters) = &data.chapters {
        for ch in chapters {
            let mut c = DPCMChapter {
                id: leak_cstring(ch.id.as_deref().unwrap_or("")),
                title: leak_cstring(&ch.title),
                subtitle: leak_cstring(ch.subtitle.as_deref().unwrap_or("")),
                url: leak_cstring(ch.url.as_deref().unwrap_or("")),
                start_ms: ch.start_time_ms,
                end_ms: ch.end_time_ms,
            };
            unsafe { dpcm_meta_add_chapter(mp, &mut c) };
        }
    }
    if let Some(pictures) = &data.pictures {
        for pic in pictures {
            let bytes = match B64.decode(pic.data_base64.as_bytes()) {
                Ok(b) => b,
                Err(_) => continue,
            };
            if bytes.is_empty() {
                continue;
            }
            let buf = unsafe {
                let p = libc::malloc(bytes.len()) as *mut u8;
                if !p.is_null() {
                    std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
                }
                p
            };
            if buf.is_null() {
                continue;
            }
            let detected = unsafe {
                let fb = cstring("image/jpeg");
                cstr_to_string(dpcm_detect_mime(
                    bytes.as_ptr(),
                    bytes.len() as i32,
                    fb.as_ptr(),
                ))
            };
            let mime_str = pic
                .mime_type
                .as_ref()
                .filter(|s| !s.is_empty())
                .cloned()
                .unwrap_or(detected);
            let mut mime = [0 as c_char; 64];
            for (i, b) in mime_str.bytes().take(63).enumerate() {
                mime[i] = b as c_char;
            }
            let mut p = DPCMPic {
                data: buf,
                size: bytes.len() as i32,
                mime,
                pic_type: pic.picture_type.unwrap_or(3),
                desc: leak_cstring(pic.description.as_deref().unwrap_or("")),
            };
            unsafe { dpcm_meta_add_pic(mp, &mut p) };
        }
    }

    MetaGuard(m)
}

fn parse_slash_pair(raw: &str) -> (Option<i32>, Option<i32>) {
    let mut it = raw.split('/');
    let n = it.next().and_then(|s| s.trim().parse::<i32>().ok());
    let t = it.next().and_then(|s| s.trim().parse::<i32>().ok());
    (n, t)
}

/// Convert a native metadata struct (borrowed) into the UI model.
/// `payload_info` = (schemaVersion, crcValid) from the META payload header.
pub fn data_from_native(meta: *const DPCMMetadata, payload_info: Option<(u16, bool)>) -> MetadataData {
    let mut out = MetadataData::default();
    if meta.is_null() {
        return out;
    }
    if let Some((schema, crc_ok)) = payload_info {
        out.schema_version = Some(schema);
        out.crc_valid = Some(crc_ok);
    }
    let m = unsafe { &*meta };
    let mut user_text: BTreeMap<String, String> = BTreeMap::new();
    let mut raw_frames: BTreeMap<String, String> = BTreeMap::new();
    let mut comments: Vec<CommentData> = Vec::new();
    let mut lyrics_entries: Vec<CommentData> = Vec::new();
    let mut privates: Vec<PrivateFrameData> = Vec::new();

    for i in 0..m.nb_kv.max(0) as usize {
        let kv = unsafe { &*m.kv.add(i) };
        let key = cstr_to_string(kv.key);
        let val = cstr_to_string(kv.value);
        match key.as_str() {
            "title" => out.title = Some(val),
            "subtitle" => out.subtitle = Some(val),
            "grouping" => out.grouping = Some(val),
            "artist" => out.artist = Some(val),
            "album" => out.album = Some(val),
            "album_artist" => out.album_artist = Some(val),
            "composer" => out.composer = Some(val),
            "lyricist" => out.lyricist = Some(val),
            "conductor" => out.conductor = Some(val),
            "remixer" => out.remixer = Some(val),
            "genre" => out.genre = Some(val),
            "date" => out.date = Some(val),
            "year" => out.year = Some(val),
            "release_date" => out.release_date = Some(val),
            "originalyear" | "original_year" | "original_date" => out.original_year = Some(val),
            "bpm" => out.bpm = Some(val),
            "initialkey" | "initial_key" | "key" => out.initial_key = Some(val),
            "isrc" => out.isrc = Some(val),
            "copyright" => out.copyright = Some(val),
            "publisher" | "label" => out.publisher = Some(val),
            "encodedby" => out.encoded_by = Some(val),
            "encodersettings" => out.encoder_settings = Some(val),
            "language" => out.language = Some(val),
            "mood" => out.mood = Some(val),
            "media_type" => out.media_type = Some(val),
            "compilation" => out.compilation = Some(val),
            "movement" | "movement_name" => out.movement = Some(val),
            "movement_index" => out.movement_index = Some(val),
            "title_sort" | "titlesort" => out.title_sort = Some(val),
            "artist_sort" | "artistsort" => out.artist_sort = Some(val),
            "album_sort" | "albumsort" => out.album_sort = Some(val),
            "albumartist_sort" | "album_artist_sort" | "albumartistsort" => {
                out.album_artist_sort = Some(val)
            }
            "composer_sort" | "composersort" => out.composer_sort = Some(val),
            "artist_url" | "artisturl" => out.artist_url = Some(val),
            "audio_source_url" | "audiosourceurl" => out.audio_source_url = Some(val),
            "publisher_url" | "publisherurl" => out.publisher_url = Some(val),
            "copyright_url" | "copyrighturl" => out.copyright_url = Some(val),
            "track" => {
                let (n, t) = parse_slash_pair(&val);
                out.track_number = n;
                out.track_total = t;
                out.track = Some(val);
            }
            "track_total" | "total_tracks" => {
                out.track_total = val.trim().parse::<i32>().ok();
            }
            "disc" => {
                let (n, t) = parse_slash_pair(&val);
                out.disc_number = n;
                out.disc_total = t;
                out.disc = Some(val);
            }
            "disc_total" | "total_discs" => {
                out.disc_total = val.trim().parse::<i32>().ok();
            }
            "comment" => {
                comments.push(CommentData {
                    language: "eng".into(),
                    description: String::new(),
                    text: val.clone(),
                });
                out.comment = Some(val);
            }
            "lyrics" => {
                lyrics_entries.push(CommentData {
                    language: "eng".into(),
                    description: String::new(),
                    text: val.clone(),
                });
                out.unsynced_lyrics = Some(val);
            }
            "synced_lyrics" => out.synced_lyrics_lrc = Some(val),
            "url" => {
                out.url = Some(val.clone());
                out.urls = Some(vec![UrlData {
                    description: String::new(),
                    url: val,
                }]);
            }
            "replaygain_track_gain" => {
                out.replay_gain.get_or_insert_with(Default::default).track_gain =
                    val.trim().parse::<f64>().ok();
            }
            "replaygain_track_peak" => {
                out.replay_gain.get_or_insert_with(Default::default).track_peak =
                    val.trim().parse::<f64>().ok();
            }
            "replaygain_album_gain" => {
                out.replay_gain.get_or_insert_with(Default::default).album_gain =
                    val.trim().parse::<f64>().ok();
            }
            "replaygain_album_peak" => {
                out.replay_gain.get_or_insert_with(Default::default).album_peak =
                    val.trim().parse::<f64>().ok();
            }
            "rating" => {
                let pop = out.popularimeter.get_or_insert_with(Default::default);
                if let Ok(r) = val.trim().parse::<f64>() {
                    let byte = if r <= 5.0 {
                        (r * 51.0).round() as i32
                    } else {
                        r.round() as i32
                    };
                    pop.rating = Some(byte.clamp(0, 255));
                    pop.stars = Some(((byte as f64 / 51.0) * 100.0).round() / 100.0);
                }
            }
            "play_count" => {
                out.popularimeter.get_or_insert_with(Default::default).play_count =
                    val.trim().parse::<u32>().ok();
            }
            "popm_email" => {
                out.popularimeter.get_or_insert_with(Default::default).email = Some(val);
            }
            _ if key.starts_with("dpcm_priv_") => {
                privates.push(PrivateFrameData {
                    owner: key["dpcm_priv_".len()..].to_string(),
                    data_hex: val.to_lowercase(),
                });
            }
            _ if key.starts_with("dpcm_raw_") => {
                raw_frames.insert(key["dpcm_raw_".len()..].to_string(), val);
            }
            _ => {
                user_text.insert(key, val);
            }
        }
    }
    if !user_text.is_empty() {
        out.user_text = Some(user_text);
    }
    if !raw_frames.is_empty() {
        out.raw_frames = Some(raw_frames);
    }
    if !comments.is_empty() {
        out.comments = Some(comments);
    }
    if !lyrics_entries.is_empty() {
        out.lyrics_entries = Some(lyrics_entries);
    }
    if !privates.is_empty() {
        out.private_frames = Some(privates);
    }

    if m.nb_chapters > 0 {
        let mut chapters = Vec::new();
        for i in 0..m.nb_chapters as usize {
            let ch = unsafe { &*m.chapters.add(i) };
            let id = cstr_to_string(ch.id);
            let sub = cstr_to_string(ch.subtitle);
            let url = cstr_to_string(ch.url);
            chapters.push(ChapterData {
                id: if id.is_empty() { None } else { Some(id) },
                title: cstr_to_string(ch.title),
                subtitle: if sub.is_empty() { None } else { Some(sub) },
                url: if url.is_empty() { None } else { Some(url) },
                start_time_ms: ch.start_ms,
                end_time_ms: ch.end_ms,
            });
        }
        out.has_chapters = Some(true);
        out.chapters = Some(chapters);
    }
    if m.nb_pics > 0 {
        let mut pics = Vec::new();
        for i in 0..m.nb_pics as usize {
            let p = unsafe { &*m.pics.add(i) };
            let mut mime_bytes: Vec<u8> = Vec::new();
            for &c in p.mime.iter() {
                if c == 0 {
                    break;
                }
                mime_bytes.push(c as u8);
            }
            let mime = String::from_utf8_lossy(&mime_bytes).into_owned();
            let data: &[u8] = if p.data.is_null() || p.size <= 0 {
                &[]
            } else {
                unsafe { std::slice::from_raw_parts(p.data, p.size as usize) }
            };
            pics.push(PictureData {
                mime_type: Some(mime.clone()),
                picture_type: Some(p.pic_type),
                picture_type_label: APIC_LABELS
                    .get(p.pic_type as usize)
                    .map(|s| s.to_string()),
                description: Some(cstr_to_string(p.desc)),
                byte_length: Some(data.len()),
                data_base64: B64.encode(data),
            });
        }
        out.has_cover_art = Some(true);
        out.pictures = Some(pics);
    }
    if out.synced_lyrics_lrc.is_some() {
        out.has_synced_lyrics = Some(true);
    }
    out
}

/// Merge a patch into existing metadata (JS `DPCMMetadata.update` semantics:
/// present fields overwrite, `clearFields` delete, untouched fields survive).
pub fn merge_metadata(base: MetadataData, patch: &MetadataData) -> MetadataData {
    let mut dst = base;
    macro_rules! scalar {
        ($field:ident, $name:expr) => {
            if patch.clear_fields.iter().any(|c| c == $name) {
                dst.$field = None;
            } else if let Some(v) = &patch.$field {
                dst.$field = Some(v.clone());
            }
        };
    }
    scalar!(title, "title");
    scalar!(subtitle, "subtitle");
    scalar!(grouping, "grouping");
    scalar!(artist, "artist");
    scalar!(album, "album");
    scalar!(album_artist, "albumArtist");
    scalar!(composer, "composer");
    scalar!(lyricist, "lyricist");
    scalar!(conductor, "conductor");
    scalar!(remixer, "remixer");
    scalar!(genre, "genre");
    scalar!(date, "date");
    scalar!(year, "year");
    scalar!(release_date, "releaseDate");
    scalar!(original_year, "originalYear");
    scalar!(bpm, "bpm");
    scalar!(initial_key, "initialKey");
    scalar!(isrc, "isrc");
    scalar!(copyright, "copyright");
    scalar!(publisher, "publisher");
    scalar!(encoded_by, "encodedBy");
    scalar!(encoder_settings, "encoderSettings");
    scalar!(language, "language");
    scalar!(mood, "mood");
    scalar!(media_type, "mediaType");
    scalar!(compilation, "compilation");
    scalar!(movement, "movement");
    scalar!(movement_index, "movementIndex");
    scalar!(title_sort, "titleSort");
    scalar!(artist_sort, "artistSort");
    scalar!(album_sort, "albumSort");
    scalar!(album_artist_sort, "albumArtistSort");
    scalar!(composer_sort, "composerSort");
    scalar!(artist_url, "artistUrl");
    scalar!(audio_source_url, "audioSourceUrl");
    scalar!(publisher_url, "publisherUrl");
    scalar!(copyright_url, "copyrightUrl");
    scalar!(comment, "comment");
    scalar!(unsynced_lyrics, "unsyncedLyrics");
    scalar!(synced_lyrics_lrc, "syncedLyricsLrc");
    scalar!(url, "url");

    // track / disc raw-vs-number interplay
    if patch.clear_fields.iter().any(|c| c == "track") {
        dst.track = None;
        dst.track_number = None;
        dst.track_total = None;
    }
    if patch.clear_fields.iter().any(|c| c == "trackNumber") {
        dst.track_number = None;
    }
    if patch.clear_fields.iter().any(|c| c == "trackTotal") {
        dst.track_total = None;
    }
    if patch.track_number.is_some() || patch.track_total.is_some() {
        dst.track = None;
        if let Some(n) = patch.track_number {
            dst.track_number = Some(n);
        }
        if let Some(t) = patch.track_total {
            dst.track_total = Some(t);
        }
    } else if let Some(raw) = &patch.track {
        dst.track = Some(raw.clone());
        let (n, t) = parse_slash_pair(raw);
        dst.track_number = n;
        dst.track_total = t;
    }
    if patch.clear_fields.iter().any(|c| c == "disc") {
        dst.disc = None;
        dst.disc_number = None;
        dst.disc_total = None;
    }
    if patch.clear_fields.iter().any(|c| c == "discNumber") {
        dst.disc_number = None;
    }
    if patch.clear_fields.iter().any(|c| c == "discTotal") {
        dst.disc_total = None;
    }
    if patch.disc_number.is_some() || patch.disc_total.is_some() {
        dst.disc = None;
        if let Some(n) = patch.disc_number {
            dst.disc_number = Some(n);
        }
        if let Some(t) = patch.disc_total {
            dst.disc_total = Some(t);
        }
    } else if let Some(raw) = &patch.disc {
        dst.disc = Some(raw.clone());
        let (n, t) = parse_slash_pair(raw);
        dst.disc_number = n;
        dst.disc_total = t;
    }

    if let Some(ut) = &patch.user_text {
        let map = dst.user_text.get_or_insert_with(BTreeMap::new);
        for (k, v) in ut {
            if v.is_empty() {
                map.remove(k);
            } else {
                map.insert(k.clone(), v.clone());
            }
        }
        if map.is_empty() {
            dst.user_text = None;
        }
    }
    if let Some(rg) = &patch.replay_gain {
        let d = dst.replay_gain.get_or_insert_with(Default::default);
        if let Some(v) = rg.track_gain {
            d.track_gain = Some(v);
        }
        if let Some(v) = rg.track_peak {
            d.track_peak = Some(v);
        }
        if let Some(v) = rg.album_gain {
            d.album_gain = Some(v);
        }
        if let Some(v) = rg.album_peak {
            d.album_peak = Some(v);
        }
    }
    if let Some(pop) = &patch.popularimeter {
        let d = dst.popularimeter.get_or_insert_with(Default::default);
        if pop.email.is_some() {
            d.email = pop.email.clone();
        }
        if let Some(r) = pop.rating {
            d.rating = Some(r);
            d.stars = Some(((r as f64 / 51.0) * 100.0).round() / 100.0);
        } else if let Some(s) = pop.stars {
            d.stars = Some(s);
            d.rating = Some((s * 51.0).round().clamp(0.0, 255.0) as i32);
        }
        if let Some(pc) = pop.play_count {
            d.play_count = Some(pc);
        }
    }
    if let Some(ch) = &patch.chapters {
        if !ch.is_empty() {
            dst.chapters = Some(ch.clone());
            dst.has_chapters = Some(true);
        }
    }
    if let Some(pics) = &patch.pictures {
        if !pics.is_empty() {
            dst.pictures = Some(pics.clone());
            dst.has_cover_art = Some(true);
        }
    }
    if let Some(privs) = &patch.private_frames {
        if !privs.is_empty() {
            let map: BTreeMap<String, String> = dst
                .private_frames
                .take()
                .unwrap_or_default()
                .into_iter()
                .map(|p| (p.owner, p.data_hex))
                .collect();
            let mut map = map;
            for pf in privs {
                if pf.data_hex.is_empty() {
                    map.remove(&pf.owner);
                } else {
                    map.insert(pf.owner.clone(), pf.data_hex.clone());
                }
            }
            dst.private_frames = Some(
                map.into_iter()
                    .map(|(owner, data_hex)| PrivateFrameData { owner, data_hex })
                    .collect(),
            );
        }
    }
    if let Some(urls) = &patch.urls {
        if !urls.is_empty() {
            dst.urls = Some(urls.clone());
        }
    }
    // refresh derived flags from actual content
    dst.has_cover_art = Some(dst.pictures.as_ref().map_or(false, |p| !p.is_empty()));
    dst.has_chapters = Some(dst.chapters.as_ref().map_or(false, |c| !c.is_empty()));
    dst.has_synced_lyrics = Some(dst.synced_lyrics_lrc.is_some());
    dst
}

// ---------------- encode ----------------

pub fn encode_file(
    job_id: &str,
    input: &Path,
    output: &Path,
    opts: &EncodeOptions,
    meta: Option<&MetadataData>,
    cancel: &AtomicBool,
    progress: ProgressFn,
) -> Result<EncodeResult, String> {
    let in_size = std::fs::metadata(input).map(|m| m.len() as i64).unwrap_or(0);
    let fin_raw = fopen_path(input, false);
    if fin_raw.is_null() {
        return Err(format!("cannot open {}", input.display()));
    }
    let fin = CFileGuard(fin_raw);
    let wr = WavReaderGuard(unsafe { wav_reader_open(fin.0) });
    if wr.0.is_null() {
        return Err(format!(
            "cannot parse WAV: {} (expected PCM 8/16/24/32-bit or float32 WAV)",
            input.display()
        ));
    }
    let sample_rate = unsafe { wav_reader_sample_rate(wr.0) };
    let channels = unsafe { wav_reader_channels(wr.0) };
    if !(1..=2).contains(&channels) {
        return Err(format!("unsupported channel count {}", channels));
    }

    // Keep CStrings alive for the whole encode (the core may retain pointers).
    let fmt_cs = opts.sample_format.as_ref().map(|s| cstring(s));
    let tag_cs = opts.encoder_tag.as_ref().map(|s| cstring(s));

    let mut cfg = DPCMEncConfig {
        sample_rate: 0,
        channels: 0,
        sample_format: std::ptr::null(),
        max_bitrate_kbps: 0.0,
        frame_mode_fixed: 0,
        fixed_frame_size: 0,
        min_frame_size: 0,
        max_frame_size: 0,
        overlap_samples: 0,
        enable_crc16: 0,
        min_sample_rate: 0,
        nyquist_headroom: 0.0,
        stereo_threshold: 0.0,
        release_time_ms: 0,
        stereo_mode: 0,
        psychoacoustic: 0,
        intensity_stereo: 0,
        allow_format_switch: 0,
        bit_reservoir: 0,
        mdct_block_size: 0,
        min_bit_depth: 0,
        max_bit_depth: 0,
        allow_float32: 0,
        encoder_tag: std::ptr::null(),
    };
    unsafe { dpcm_enc_config_defaults(&mut cfg) };
    cfg.sample_rate = sample_rate;
    cfg.channels = channels;
    if let Some(cs) = &fmt_cs {
        cfg.sample_format = cs.as_ptr();
    }
    if let Some(v) = opts.max_bitrate_kbps {
        cfg.max_bitrate_kbps = v;
    }
    if let Some(fm) = &opts.frame_mode {
        cfg.frame_mode_fixed = match fm.to_lowercase().as_str() {
            "fixed" => 1,
            "auto" => 0,
            other => return Err(format!("bad frame-mode {}", other)),
        };
    }
    if let Some(v) = opts.fixed_frame_size {
        cfg.fixed_frame_size = v;
    }
    if let Some(v) = opts.min_frame_size {
        cfg.min_frame_size = v;
    }
    if let Some(v) = opts.max_frame_size {
        cfg.max_frame_size = v;
    }
    if let Some(v) = opts.overlap_samples {
        cfg.overlap_samples = v;
    }
    if let Some(v) = opts.enable_crc16 {
        cfg.enable_crc16 = v as i32;
    }
    if let Some(v) = opts.min_sample_rate {
        cfg.min_sample_rate = v;
    }
    if let Some(v) = opts.nyquist_headroom {
        cfg.nyquist_headroom = v;
    }
    if let Some(v) = opts.release_time_ms {
        cfg.release_time_ms = v;
    }
    if let Some(sm) = &opts.stereo_mode {
        cfg.stereo_mode = match sm.to_lowercase().as_str() {
            "joint" | "ms" | "midside" => 1,
            "lr" | "dual" => 2,
            "auto" => 0,
            other => return Err(format!("bad stereo-mode {}", other)),
        };
    }
    if let Some(v) = opts.stereo_threshold {
        cfg.stereo_threshold = v;
    }
    if let Some(v) = opts.psychoacoustic {
        cfg.psychoacoustic = v as i32;
    }
    if let Some(v) = opts.intensity_stereo {
        cfg.intensity_stereo = v as i32;
    }
    if let Some(v) = opts.allow_format_switch {
        cfg.allow_format_switch = v as i32;
    }
    if let Some(v) = opts.bit_reservoir {
        cfg.bit_reservoir = v as i32;
    }
    if let Some(v) = opts.mdct_block_size {
        cfg.mdct_block_size = v;
    }
    if let Some(v) = opts.min_bit_depth {
        cfg.min_bit_depth = v;
    }
    if let Some(v) = opts.max_bit_depth {
        cfg.max_bit_depth = v;
    }
    if let Some(v) = opts.allow_float32 {
        cfg.allow_float32 = v as i32;
    }
    if let Some(cs) = &tag_cs {
        cfg.encoder_tag = cs.as_ptr();
    }

    let enc = EncGuard(unsafe {
        let _create_guard = CORE_CREATE_LOCK.lock().unwrap();
        dpcm_encoder_create(&cfg)
    });
    if enc.0.is_null() {
        return Err("encoder init failed (bad config?)".into());
    }
    let meta_guard = meta.map(native_meta_from_data);
    let fout_raw = fopen_path(output, true);
    if fout_raw.is_null() {
        return Err(format!("cannot create {}", output.display()));
    }
    let fout = CFileGuard(fout_raw);
    let meta_ptr: *const DPCMMetadata = match &meta_guard {
        Some(g) => &g.0,
        None => std::ptr::null(),
    };
    let writer = WriterGuard(unsafe { dpcm_file_writer_create(fout.0, enc.0, meta_ptr) });
    if writer.0.is_null() {
        return Err("file writer init failed".into());
    }
    // The writer encodes the META payload at creation; the metadata struct
    // is no longer borrowed afterwards (same as native/main.c usage).
    drop(meta_guard);

    let mut lbuf = vec![0f32; 8192];
    let mut rbuf = vec![0f32; 8192];
    let mut samples_done: i64 = 0;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        let n = unsafe {
            wav_reader_read(
                wr.0,
                lbuf.as_mut_ptr(),
                rbuf.as_mut_ptr(),
                8192,
            )
        };
        if n < 0 {
            return Err("wav read error".into());
        }
        if n == 0 {
            break;
        }
        samples_done += n as i64;
        let mut frames: *mut DPCMOutFrame = std::ptr::null_mut();
        let mut count: i32 = 0;
        let rc = unsafe {
            dpcm_encoder_write(
                enc.0,
                lbuf.as_ptr(),
                rbuf.as_ptr(),
                n,
                &mut frames,
                &mut count,
            )
        };
        if rc < 0 {
            if !frames.is_null() {
                unsafe { dpcm_frames_free(frames, count) };
            }
            return Err("encode failed".into());
        }
        let wrc = if count > 0 {
            unsafe { dpcm_file_writer_write(writer.0, frames, count) }
        } else {
            0
        };
        if !frames.is_null() {
            unsafe { dpcm_frames_free(frames, count) };
        }
        if wrc < 0 {
            return Err("encode failed (write)".into());
        }
        let pos = ftell_file(fin.0);
        progress(ProgressEvent {
            job_id: job_id.into(),
            phase: "encoding".into(),
            done: samples_done,
            total: 0,
            percent: if in_size > 0 {
                Some((pos as f64 / in_size as f64 * 100.0).min(100.0))
            } else {
                None
            },
            bytes_in: pos,
            bytes_out: ftell_file(fout.0),
        });
    }
    {
        let mut frames: *mut DPCMOutFrame = std::ptr::null_mut();
        let mut count: i32 = 0;
        let rc = unsafe { dpcm_encoder_finish(enc.0, &mut frames, &mut count) };
        if rc < 0 {
            if !frames.is_null() {
                unsafe { dpcm_frames_free(frames, count) };
            }
            return Err("encode finish failed".into());
        }
        let wrc = if count > 0 {
            unsafe { dpcm_file_writer_write(writer.0, frames, count) }
        } else {
            0
        };
        if !frames.is_null() {
            unsafe { dpcm_frames_free(frames, count) };
        }
        if wrc < 0 || unsafe { dpcm_file_writer_finish(writer.0) } < 0 {
            return Err("encode finish failed (write)".into());
        }
    }
    let output_bytes = std::fs::metadata(output).map(|m| m.len()).unwrap_or(0);
    progress(ProgressEvent {
        job_id: job_id.into(),
        phase: "done".into(),
        done: samples_done,
        total: samples_done,
        percent: Some(100.0),
        bytes_in: in_size,
        bytes_out: output_bytes as i64,
    });
    Ok(EncodeResult {
        job_id: job_id.into(),
        output_path: output.display().to_string(),
        output_bytes,
        input_samples: samples_done,
        sample_rate,
        channels,
    })
}

// ---------------- decode ----------------

pub fn decode_file(
    job_id: &str,
    input: &Path,
    output: &Path,
    opts: &DecodeOptions,
    cancel: &AtomicBool,
    progress: ProgressFn,
) -> Result<DecodeResult, String> {
    let in_size = std::fs::metadata(input).map(|m| m.len() as i64).unwrap_or(0);
    let fin_raw = fopen_path(input, false);
    if fin_raw.is_null() {
        return Err(format!("cannot open {}", input.display()));
    }
    let fin = CFileGuard(fin_raw);

    let mut dec_cfg = DPCMDecConfig {
        suppress_noise: 1,
        info_total_output: 0,
    };
    unsafe { dpcm_dec_config_defaults(&mut dec_cfg) };
    if let Some(v) = opts.suppress_noise {
        dec_cfg.suppress_noise = v as i32;
    }

    let reader = ReaderGuard(unsafe {
        let _create_guard = CORE_CREATE_LOCK.lock().unwrap();
        dpcm_file_reader_open(fin.0, &dec_cfg)
    });
    if reader.0.is_null() {
        return Err(format!("cannot parse .dpcm: {}", input.display()));
    }
    let (base_rate, total_output) = unsafe {
        let info = &*dpcm_file_reader_info(reader.0);
        (
            info.base_rate,
            if info.has_info != 0 {
                info.info_total_output as i64
            } else {
                0
            },
        )
    };

    let use_float = matches!(
        opts.wav_format.as_deref().map(|s| s.to_lowercase()).as_deref(),
        Some("float32")
    );
    if let Some(wf) = &opts.wav_format {
        if !matches!(wf.to_lowercase().as_str(), "pcm16" | "float32") {
            return Err(format!("bad wav-format {}", wf));
        }
    }

    let fout_raw = fopen_path(output, true);
    if fout_raw.is_null() {
        return Err(format!("cannot create {}", output.display()));
    }
    let fout = CFileGuard(fout_raw);
    let ww = WavWriterGuard(unsafe { wav_writer_create(fout.0, base_rate, 2, use_float as i32) });
    if ww.0.is_null() {
        return Err("wav writer init failed".into());
    }

    let start_seconds = opts.start_seconds.unwrap_or(0.0);
    if start_seconds > 0.0 {
        let target = (start_seconds * base_rate as f64 + 0.5) as i64;
        if unsafe { dpcm_file_reader_seek(reader.0, target, std::ptr::null_mut()) } < 0 {
            return Err("seek failed (input not seekable?)".into());
        }
    }

    let mut samples_done: i64 = 0;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        let mut l: *const f32 = std::ptr::null();
        let mut r: *const f32 = std::ptr::null();
        let mut samples: i32 = 0;
        let rc = unsafe { dpcm_file_reader_read(reader.0, &mut l, &mut r, &mut samples) };
        if rc == 1 {
            break;
        }
        if rc < 0 {
            return Err("decode failed".into());
        }
        if samples > 0 {
            if unsafe { wav_writer_write(ww.0, l, r, samples) } < 0 {
                return Err("wav write failed".into());
            }
            samples_done += samples as i64;
        }
        progress(ProgressEvent {
            job_id: job_id.into(),
            phase: "decoding".into(),
            done: samples_done,
            total: total_output,
            percent: if total_output > 0 {
                Some((samples_done as f64 / total_output as f64 * 100.0).min(100.0))
            } else {
                None
            },
            bytes_in: ftell_file(fin.0),
            bytes_out: ftell_file(fout.0),
        });
    }
    if unsafe { wav_writer_finish(ww.0) } < 0 {
        return Err("wav finish failed".into());
    }
    let output_bytes = std::fs::metadata(output).map(|m| m.len()).unwrap_or(0);
    progress(ProgressEvent {
        job_id: job_id.into(),
        phase: "done".into(),
        done: samples_done,
        total: total_output,
        percent: Some(100.0),
        bytes_in: in_size,
        bytes_out: output_bytes as i64,
    });
    Ok(DecodeResult {
        job_id: job_id.into(),
        output_path: output.display().to_string(),
        output_bytes,
        output_samples: samples_done,
        sample_rate: base_rate,
        start_seconds,
    })
}

// ---------------- header helpers ----------------

fn u16le(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([b[off], b[off + 1]])
}
fn u32le(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}
fn read_rate(b: &[u8], off: usize, is24: bool) -> u32 {
    if is24 {
        b[off] as u32 | (b[off + 1] as u32) << 8 | (b[off + 2] as u32) << 16
    } else {
        u16le(b, off) as u32
    }
}

pub struct Byte5Info {
    pub format_id: i32,
    pub sample_format: &'static str,
    pub bit_depth: i32,
    pub is_float: bool,
    pub is_adpcm: bool,
    #[allow(dead_code)]
    pub is_mdct: bool,
    pub auto_bit_depth: bool,
    pub is24: bool,
}

const FORMAT_NAMES: [&str; 9] = [
    "auto", "uint8", "int16", "int24", "int32", "float32", "adpcm4", "adpcm3", "mdct",
];
const FORMAT_BITS: [i32; 9] = [0, 8, 16, 24, 32, 32, 4, 3, 16];

/// Mirror of JS `parseHeaderByte5`.
pub fn parse_header_byte5(raw: u8) -> Byte5Info {
    let mk = |fid: i32, is24: bool| Byte5Info {
        format_id: fid,
        sample_format: FORMAT_NAMES.get(fid as usize).copied().unwrap_or("int16"),
        bit_depth: FORMAT_BITS.get(fid as usize).copied().unwrap_or(16),
        is_float: fid == 5,
        is_adpcm: fid == 6 || fid == 7,
        is_mdct: fid == 8,
        auto_bit_depth: fid == 0,
        is24,
    };
    if raw & 0xC0 == 0xC0 {
        let fid = (raw & 0x0F) as i32;
        return mk(if fid <= 8 { fid } else { 2 }, true);
    }
    if raw == 0 {
        return mk(0, false);
    }
    if raw == (0x20 | 16) {
        return mk(8, false);
    }
    let is_float = raw & 0x80 != 0;
    let is_adpcm = raw & 0x40 != 0;
    let bits = (raw & 0x3F) as i32;
    let fid = if is_adpcm {
        if bits == 3 { 7 } else { 6 }
    } else if bits == 8 && !is_float {
        1
    } else if bits == 24 && !is_float {
        3
    } else if bits == 32 && is_float {
        5
    } else if bits == 32 {
        4
    } else {
        2
    };
    mk(fid, false)
}

struct GlobalHeader {
    is24: bool,
    rate_bytes: usize,
    global_size: usize,
    frame_header_size: usize,
    info_payload_size: usize,
    base_rate: i32,
    declared_frames: u32,
    fmt: Byte5Info,
}

fn parse_global_header(bytes: &[u8]) -> Result<GlobalHeader, String> {
    if bytes.len() < 12 {
        return Err("File size smaller than 12-byte DPCM Global Header.".into());
    }
    let magic = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    if magic != 0x4450434D {
        return Err(format!(
            "Invalid Magic Number: expected 0x4450434D (\"DPCM\"), got 0x{:x}",
            magic
        ));
    }
    if bytes[4] != 1 {
        return Err(format!(
            "Unsupported DPCM version: {} (expected 1)",
            bytes[4]
        ));
    }
    let fmt = parse_header_byte5(bytes[5]);
    let (global_size, frame_header_size, info_payload_size, rate_bytes) = if fmt.is24 {
        (13, 15, 67, 3)
    } else {
        (12, 14, 64, 2)
    };
    if bytes.len() < global_size {
        return Err(format!(
            "File size smaller than {}-byte DPCM Global Header.",
            global_size
        ));
    }
    Ok(GlobalHeader {
        is24: fmt.is24,
        rate_bytes,
        global_size,
        frame_header_size,
        info_payload_size,
        base_rate: read_rate(bytes, 6, fmt.is24) as i32,
        declared_frames: u32le(bytes, 6 + rate_bytes),
        fmt,
    })
}

/// (schemaVersion, crcValid) from a META payload header.
fn meta_payload_info(payload: &[u8]) -> Option<(u16, bool)> {
    if payload.len() < 16 {
        return None;
    }
    let schema = u16le(payload, 4);
    let expected = u32le(payload, 12);
    let actual = unsafe { ff_dpcm_crc32(payload.as_ptr(), 16, payload.len()) };
    Some((schema, expected == 0 || expected == actual))
}

fn parse_meta_payload(payload: &[u8]) -> Option<MetadataData> {
    if payload.len() < 16 {
        return None;
    }
    let mut m = DPCMMetadata {
        kv: std::ptr::null_mut(),
        nb_kv: 0,
        cap_kv: 0,
        chapters: std::ptr::null_mut(),
        nb_chapters: 0,
        cap_chapters: 0,
        pics: std::ptr::null_mut(),
        nb_pics: 0,
        cap_pics: 0,
    };
    unsafe { dpcm_meta_init(&mut m) };
    let guard = MetaGuard(m);
    let rc = unsafe {
        dpcm_meta_parse(
            payload.as_ptr(),
            payload.len() as i32,
            &guard.0 as *const DPCMMetadata as *mut DPCMMetadata,
        )
    };
    if rc < 0 {
        return None;
    }
    Some(data_from_native(
        &guard.0 as *const DPCMMetadata,
        meta_payload_info(payload),
    ))
}

/// Scan leading system frames (INFO/META) manually — same walk as JS
/// `DPCMInspector.inspect()` step 1 and `DPCMMetadata.write()`.
struct LeadingScan {
    info_payload_off: Option<usize>,
    info_frame_end: usize, // == global_size when no INFO
    meta_range: Option<(usize, usize)>, // (start, end) of first META frame
    has_crc16_flag: Option<bool>,       // from INFO flags, when INFO present
    meta_stored_crc16: u16,
    first_audio_stored_crc16: u16,
}

fn scan_leading(bytes: &[u8], gh: &GlobalHeader) -> LeadingScan {
    let rb = gh.rate_bytes;
    let fh = gh.frame_header_size;
    let mut scan = LeadingScan {
        info_payload_off: None,
        info_frame_end: gh.global_size,
        meta_range: None,
        has_crc16_flag: None,
        meta_stored_crc16: 0,
        first_audio_stored_crc16: 0,
    };
    let mut ptr = gh.global_size;
    while ptr + fh <= bytes.len() {
        let sync = u16le(bytes, ptr);
        if sync != 0xAA55 {
            break;
        }
        let rate = read_rate(bytes, ptr + 2, gh.is24);
        let ch = bytes[ptr + 2 + rb] & 0x0F;
        let payload_len = u32le(bytes, ptr + 3 + rb) as usize;
        let frame_end = ptr + fh + payload_len;
        if rate != 0 || frame_end > bytes.len() {
            // first audio frame: remember its stored CRC (JS write() rule c)
            if rate != 0 && sync == 0xAA55 {
                scan.first_audio_stored_crc16 = u16le(bytes, ptr + 10 + rb);
            }
            break;
        }
        if ch == 0
            && payload_len >= gh.info_payload_size
            && &bytes[ptr + fh..ptr + fh + 4] == b"INFO"
        {
            scan.info_payload_off = Some(ptr + fh);
            let flags = u16le(bytes, ptr + fh + 6);
            scan.has_crc16_flag = Some(flags & 0x20 != 0);
            scan.info_frame_end = frame_end;
            ptr = frame_end;
            continue;
        }
        if ch == 4 && payload_len >= 16 && &bytes[ptr + fh..ptr + fh + 4] == b"META" {
            if scan.meta_range.is_none() {
                scan.meta_range = Some((ptr, frame_end));
                scan.meta_stored_crc16 = u16le(bytes, ptr + 10 + rb);
            }
            ptr = frame_end;
            continue;
        }
        break;
    }
    scan
}

// ---------------- get metadata ----------------

pub fn get_metadata(path: &Path) -> Result<GetMetadataResult, String> {
    let bytes = std::fs::read(path)
        .map_err(|e| format!("cannot read {}: {}", path.display(), e))?;
    let gh = parse_global_header(&bytes)?;
    let leading = scan_leading(&bytes, &gh);

    let fin_raw = fopen_path(path, false);
    if fin_raw.is_null() {
        return Err(format!("cannot open {}", path.display()));
    }
    let fin = CFileGuard(fin_raw);
    let reader = ReaderGuard(unsafe {
        let _create_guard = CORE_CREATE_LOCK.lock().unwrap();
        dpcm_file_reader_open(fin.0, std::ptr::null())
    });
    if reader.0.is_null() {
        return Err(format!("cannot parse .dpcm: {}", path.display()));
    }
    let (info_basic, metadata) = unsafe {
        let info = &*dpcm_file_reader_info(reader.0);
        let tag = {
            let mut v: Vec<u8> = Vec::new();
            for &c in info.encoder_tag.iter() {
                if c == 0 {
                    break;
                }
                v.push(c as u8);
            }
            String::from_utf8_lossy(&v).into_owned()
        };
        let basic = FileInfoBasic {
            base_rate: info.base_rate,
            is24: info.is24 != 0,
            frame_header_size: info.frame_header_size,
            global_format_id: info.global_format_id,
            sample_format: Some(
                FORMAT_NAMES
                    .get(info.global_format_id as usize)
                    .copied()
                    .unwrap_or("int16")
                    .to_string(),
            ),
            has_info: info.has_info != 0,
            audio_frames: if info.has_info != 0 {
                Some(info.info_audio_frames)
            } else {
                None
            },
            total_output_samples: if info.has_info != 0 {
                Some(info.info_total_output)
            } else {
                None
            },
            encoder_tag: tag,
        };
        let mut meta_data = data_from_native(info.metadata, None);
        // schema/crc from the raw META payload (reader API doesn't expose it)
        if let Some((ms, me)) = leading.meta_range {
            let payload = &bytes[ms + gh.frame_header_size..me];
            if let Some((schema, crc_ok)) = meta_payload_info(payload) {
                meta_data.schema_version = Some(schema);
                meta_data.crc_valid = Some(crc_ok);
            }
        }
        let has_any = !meta_data.is_empty()
            || meta_data.pictures.as_ref().map_or(false, |p| !p.is_empty())
            || meta_data.chapters.as_ref().map_or(false, |c| !c.is_empty());
        (basic, if has_any || leading.meta_range.is_some() { Some(meta_data) } else { None })
    };
    Ok(GetMetadataResult {
        path: path.display().to_string(),
        info: info_basic,
        metadata,
    })
}

// ---------------- patch metadata in place ----------------

pub fn patch_metadata(
    path: &Path,
    mode: &str,
    input: Option<&MetadataData>,
    enable_crc16: Option<bool>,
) -> Result<PatchResult, String> {
    if !matches!(mode, "write" | "update" | "remove") {
        return Err(format!("bad patch mode {}", mode));
    }
    let bytes = std::fs::read(path)
        .map_err(|e| format!("cannot read {}: {}", path.display(), e))?;
    let gh = parse_global_header(&bytes)?;
    let leading = scan_leading(&bytes, &gh);
    let rb = gh.rate_bytes;

    // Mirror JS write(): CRC16 detection when the caller didn't specify.
    let has_crc16 = match enable_crc16 {
        Some(v) => v,
        None => {
            let mut v = leading.has_crc16_flag.unwrap_or(false);
            if leading.meta_stored_crc16 != 0 {
                v = true;
            }
            if leading.first_audio_stored_crc16 != 0 {
                v = true;
            }
            v
        }
    };

    let final_data: Option<MetadataData> = match mode {
        "remove" => None,
        "write" => input.cloned(),
        _ => {
            // update
            let base = match leading.meta_range {
                Some((ms, me)) => parse_meta_payload(
                    &bytes[ms + gh.frame_header_size..me],
                )
                .unwrap_or_default(),
                None => MetadataData::default(),
            };
            Some(merge_metadata(
                base,
                &input.cloned().unwrap_or_default(),
            ))
        }
    };

    // Build the new META frame (empty data -> no frame, like JS).
    let mut new_frame: Vec<u8> = Vec::new();
    if let Some(data) = &final_data {
        if !data.is_empty() {
            let guard = native_meta_from_data(data);
            let mut out_ptr: *mut u8 = std::ptr::null_mut();
            let mut out_len: i32 = 0;
            let rc = unsafe {
                dpcm_meta_encode(
                    &guard.0 as *const DPCMMetadata,
                    &mut out_ptr,
                    &mut out_len,
                )
            };
            if rc >= 0 && !out_ptr.is_null() && out_len > 0 {
                let payload =
                    unsafe { std::slice::from_raw_parts(out_ptr, out_len as usize) }.to_vec();
                unsafe { libc::free(out_ptr as *mut std::ffi::c_void) };
                let total = gh.frame_header_size + payload.len();
                new_frame = vec![0u8; total];
                new_frame[0] = 0x55;
                new_frame[1] = 0xAA;
                // rate field stays 0 (system frame)
                new_frame[2 + rb] = 4; // CH_META
                new_frame[3 + rb..7 + rb]
                    .copy_from_slice(&(payload.len() as u32).to_le_bytes());
                new_frame[gh.frame_header_size..].copy_from_slice(&payload);
                if has_crc16 {
                    let crc = unsafe {
                        ff_dpcm_frame_crc16(new_frame.as_ptr(), total, gh.is24 as i32)
                    };
                    new_frame[10 + rb..12 + rb].copy_from_slice(&crc.to_le_bytes());
                }
            }
        }
    }

    let has_existing_meta = leading.meta_range.is_some();
    let has_new_meta = !new_frame.is_empty();
    let prefix_end = leading
        .meta_range
        .map(|(s, _)| s)
        .unwrap_or(leading.info_frame_end);
    let suffix_start = leading
        .meta_range
        .map(|(_, e)| e)
        .unwrap_or(leading.info_frame_end);

    let mut rebuilt: Vec<u8> = Vec::with_capacity(
        prefix_end + new_frame.len() + (bytes.len() - suffix_start),
    );
    rebuilt.extend_from_slice(&bytes[..prefix_end]);
    rebuilt.extend_from_slice(&new_frame);
    rebuilt.extend_from_slice(&bytes[suffix_start..]);

    // totalFrames adjustment (unless live stream) — JS write() rule.
    // NOTE: JS deliberately does NOT touch the INFO hasMetadata flag here.
    let total_off = 6 + rb;
    let declared = gh.declared_frames;
    if declared != 0xFFFF_FFFF {
        let mut updated = declared;
        if !has_existing_meta && has_new_meta {
            updated += 1;
        } else if has_existing_meta && !has_new_meta && updated > 0 {
            updated -= 1;
        }
        rebuilt[total_off..total_off + 4].copy_from_slice(&updated.to_le_bytes());
    }

    // Atomic-ish replace: write sibling temp, then rename over the original.
    let tmp: PathBuf = {
        let mut s = path.as_os_str().to_os_string();
        s.push(".dpcm-studio.tmp");
        PathBuf::from(s)
    };
    std::fs::write(&tmp, &rebuilt)
        .map_err(|e| format!("cannot write {}: {}", tmp.display(), e))?;
    match std::fs::rename(&tmp, path) {
        Ok(()) => {}
        Err(_) => {
            // Windows: rename won't overwrite an existing destination.
            std::fs::remove_file(path).ok();
            std::fs::rename(&tmp, path)
                .map_err(|e| format!("cannot replace {}: {}", path.display(), e))?;
        }
    }
    Ok(PatchResult {
        output_path: path.display().to_string(),
        output_bytes: rebuilt.len() as u64,
        has_metadata: has_new_meta,
    })
}

// ---------------- inspector ----------------

fn round2(v: f64) -> f64 {
    // JS `+(x).toFixed(2)`
    (v * 100.0).round() / 100.0
}

fn check_frame_at(
    bytes: &[u8],
    ptr: usize,
    gh: &GlobalHeader,
) -> Option<DPCMFrameCheck> {
    let mut chk = DPCMFrameCheck {
        valid: 0,
        incomplete: 0,
        is_system: 0,
        is_info: 0,
        is_meta: 0,
        header_size: 0,
        total_bytes: 0,
        active_rate: 0,
        channel_mode: 0,
        format_id: 0,
        bytes_per_sample: 0.0,
        sample_count: 0,
        missing_samples: 0,
        overlap_samples: 0,
    };
    unsafe {
        ff_dpcm_validate_frame(
            bytes.as_ptr(),
            bytes.len() as i32,
            ptr as i32,
            gh.base_rate,
            gh.fmt.format_id,
            gh.is24 as i32,
            MAX_INPUT_SAMPLES,
            &mut chk,
        )
    };
    if chk.valid != 0 {
        Some(chk)
    } else {
        None
    }
}

pub fn inspect_file(path: &Path, deep_scan: bool) -> Result<InspectorReport, String> {
    let bytes = std::fs::read(path)
        .map_err(|e| format!("cannot read {}: {}", path.display(), e))?;
    let mut r = InspectorReport {
        file_size_bytes: bytes.len() as u64,
        ..Default::default()
    };
    let gh = match parse_global_header(&bytes) {
        Ok(g) => g,
        Err(e) => {
            r.error = Some(e);
            r.summary = format_summary(&r);
            return Ok(r);
        }
    };
    let rb = gh.rate_bytes;
    let fh = gh.frame_header_size;
    let base_rate = gh.base_rate;
    let is_live = gh.declared_frames == 0xFFFF_FFFF;
    let ref_pcm_bit_depth = if gh.fmt.auto_bit_depth || gh.fmt.is_adpcm {
        16
    } else {
        gh.fmt.bit_depth
    };

    r.header.version = 1;
    r.header.is24_bit_rate = gh.is24;
    r.header.bit_depth = if gh.fmt.auto_bit_depth {
        serde_json::Value::String("auto".into())
    } else {
        serde_json::Value::from(gh.fmt.bit_depth)
    };
    r.header.is_float = gh.fmt.is_float;
    r.header.is_adpcm = gh.fmt.is_adpcm;
    r.header.auto_bit_depth = gh.fmt.auto_bit_depth;
    r.header.sample_format = gh.fmt.sample_format.to_string();
    r.header.base_sample_rate = base_rate;
    r.header.declared_frames = gh.declared_frames;
    r.header.is_live_stream = is_live;
    r.info_frame.frame_mode = "unknown".into();

    let mut audio_start = gh.global_size;
    let mut expected_audio_frames: i64 = if is_live {
        0x7FFF_FFFF
    } else {
        gh.declared_frames as i64
    };
    let mut meta_frame_count: i64 = 0;

    // 1. Leading system frames (same walk as JS inspect()).
    let mut sys_ptr = gh.global_size;
    while sys_ptr + fh <= bytes.len() {
        let sync = u16le(&bytes, sys_ptr);
        let rate = read_rate(&bytes, sys_ptr + 2, gh.is24);
        let ch = bytes[sys_ptr + 2 + rb] & 0x0F;
        let payload_len = u32le(&bytes, sys_ptr + 3 + rb) as usize;
        let p = sys_ptr + fh;
        let frame_end = p + payload_len;
        if sync != 0xAA55 || rate != 0 || frame_end > bytes.len() {
            break;
        }
        if ch == 0
            && payload_len >= gh.info_payload_size
            && &bytes[p..p + 4] == b"INFO"
        {
            r.info_frame.present = true;
            r.info_frame.version = u16le(&bytes, p + 4) as i32;
            let flags = u16le(&bytes, p + 6);
            r.info_frame.frame_mode = if flags & 1 != 0 { "auto" } else { "fixed" }.into();
            r.info_frame.has_crc32 = flags & 2 != 0;
            r.info_frame.has_frame_crc16 = flags & 0x20 != 0;
            r.info_frame.has_metadata = flags & 0x40 != 0;
            r.info_frame.psychoacoustic = flags & 0x80 != 0;
            expected_audio_frames = u32le(&bytes, p + 8) as i64;
            r.stream.audio_frames = expected_audio_frames as u64;
            r.stream.total_output_samples = u32le(&bytes, p + 12) as u64;
            r.stream.total_stored_samples = u32le(&bytes, p + 16) as u64;
            r.stream.duration_sec =
                f64::from_le_bytes(bytes[p + 20..p + 28].try_into().unwrap());
            r.sample_rate.min_hz = read_rate(&bytes, p + 28, gh.is24) as i32;
            r.sample_rate.max_hz = read_rate(&bytes, p + 28 + rb, gh.is24) as i32;
            r.sample_rate.time_weighted_avg_hz =
                read_rate(&bytes, p + 28 + rb * 2, gh.is24) as i32;
            let tail = p + 28 + rb * 3;
            r.channels.mono_frames = u32le(&bytes, tail) as u64;
            r.channels.stereo_frames = u32le(&bytes, tail + 4) as u64;
            r.info_frame.expected_crc32 = u32le(&bytes, tail + 12);
            let mut tag = String::new();
            for i in 0..14 {
                let c = bytes[tail + 16 + i];
                if c == 0 {
                    break;
                }
                tag.push(c as char);
            }
            r.info_frame.encoder_tag = tag;
            audio_start = frame_end;
            sys_ptr = frame_end;
            continue;
        }
        if ch == 4 && payload_len >= 16 && &bytes[p..p + 4] == b"META" {
            r.info_frame.has_metadata = true;
            meta_frame_count += 1;
            r.metadata = parse_meta_payload(&bytes[p..frame_end]);
            audio_start = frame_end;
            sys_ptr = frame_end;
            continue;
        }
        break;
    }
    if !r.info_frame.present && !is_live && meta_frame_count > 0 {
        expected_audio_frames = (gh.declared_frames as i64 - meta_frame_count).max(0);
    }

    if r.info_frame.present && !deep_scan {
        r.valid = true;
        if r.stream.duration_sec > 0.0 {
            let avg_kbps = bytes.len() as f64 * 8.0 / (r.stream.duration_sec * 1000.0);
            let uncomp = base_rate as f64 * 2.0 * ref_pcm_bit_depth as f64 / 1000.0;
            r.bitrate.avg_kbps = round2(avg_kbps);
            r.bitrate.uncompressed_stereo_kbps = round2(uncomp);
            r.bitrate.space_savings_pct = round2((1.0 - avg_kbps / uncomp) * 100.0);
        }
        r.summary = format_summary(&r);
        return Ok(r);
    }

    // 2. Full audio scan (mirror of JS inspect()).
    let mut ptr = audio_start;
    let mut parsed_frames: u64 = 0;
    let mut corrupted_frames: u64 = 0;
    let mut recovered_frames: u64 = 0;
    let mut skipped_bytes: u64 = 0;
    let mut total_duration = 0.0f64;
    let mut total_stored: i64 = 0;
    let mut total_exact_out: i64 = 0;
    let mut total_overlap: i64 = 0;
    let mut net_missing: i64 = 0;
    let mut mdct_cursor = 0.0f64;
    let mut mdct_seg_frames: u64 = 0;
    let (mut mono_f, mut lr_f, mut joint_f) = (0u64, 0u64, 0u64);
    let (mut mono_d, mut lr_d, mut joint_d) = (0.0f64, 0.0f64, 0.0f64);
    let mut min_hz = i32::MAX;
    let mut max_hz: i32 = 0;
    let mut weighted_hz = 0.0f64;
    let mut min_kbps = f64::INFINITY;
    let mut max_kbps = 0.0f64;
    let mut rate_bucket_sec = [0.0f64; 5];
    let mut bitdepth_sec = [0.0f64; 9];

    while ptr + fh <= bytes.len() {
        let chk = match check_frame_at(&bytes, ptr, &gh) {
            Some(c) => c,
            None => {
                corrupted_frames += 1;
                if r.error.is_none() {
                    r.error = Some(format!(
                        "Corrupted frame detected at byte offset {}",
                        ptr
                    ));
                }
                let mut found: Option<usize> = None;
                let mut scan = ptr + 1;
                while scan + 1 < bytes.len() {
                    if bytes[scan] == 0x55 && bytes[scan + 1] == 0xAA {
                        if let Some(c) = check_frame_at(&bytes, scan, &gh) {
                            if c.valid != 0 {
                                found = Some(scan);
                                break;
                            }
                        }
                    }
                    scan += 1;
                }
                match found {
                    Some(f) if f > ptr => {
                        skipped_bytes += (f - ptr) as u64;
                        recovered_frames += 1;
                        ptr = f;
                        continue;
                    }
                    _ => {
                        skipped_bytes += (bytes.len() - ptr) as u64;
                        break;
                    }
                }
            }
        };
        if chk.is_system != 0 {
            if chk.is_meta != 0 && r.metadata.is_none() {
                r.info_frame.has_metadata = true;
                let payload =
                    &bytes[ptr + fh..ptr + chk.total_bytes as usize];
                r.metadata = parse_meta_payload(payload);
            }
            ptr += chk.total_bytes as usize;
            continue;
        }
        // hasCrc16: stored CRC matches the computed frame CRC (JS rule).
        {
            let total = chk.total_bytes as usize;
            let stored = u16le(&bytes, ptr + 10 + rb);
            if stored != 0
                && unsafe {
                    ff_dpcm_frame_crc16(
                        bytes[ptr..].as_ptr(),
                        total,
                        gh.is24 as i32,
                    )
                } == stored
            {
                r.info_frame.has_frame_crc16 = true;
            }
        }

        let active_rate = chk.active_rate as i32;
        let sample_count = chk.sample_count as i64;
        let missing = chk.missing_samples as i64;
        let overlap = chk.overlap_samples as i64;

        let step_ratio = active_rate as f64 / base_rate as f64;
        let base_decoded = if active_rate == base_rate {
            sample_count
        } else {
            (sample_count as f64 / step_ratio).round().max(1.0) as i64
        };
        let full_decoded = (base_decoded + missing).max(1);

        let (exact_out, effective_overlap) = if chk.format_id == 8 {
            // FORMAT_MDCT
            let eff = ((sample_count * base_rate as i64) as f64
                / active_rate as f64)
                .round() as i64;
            let exact = if mdct_seg_frames == 0 {
                mdct_cursor = 0.0;
                0
            } else {
                let next = mdct_cursor
                    + sample_count as f64 * base_rate as f64 / active_rate as f64;
                let frame_base = next.round() - mdct_cursor.round();
                mdct_cursor = next;
                if r.info_frame.present && r.stream.total_output_samples > 0 {
                    let rem = (r.stream.total_output_samples as i64 - total_exact_out)
                        .max(0);
                    (frame_base as i64).min(rem)
                } else {
                    frame_base as i64
                }
            };
            mdct_seg_frames += 1;
            (exact, eff)
        } else {
            mdct_seg_frames = 0;
            ((full_decoded - overlap).max(1), overlap)
        };

        let frame_duration = exact_out as f64 / base_rate as f64;
        total_duration += frame_duration;
        total_stored += sample_count;
        total_exact_out += exact_out;
        total_overlap += effective_overlap;
        net_missing += missing;

        if active_rate < min_hz {
            min_hz = active_rate;
        }
        if active_rate > max_hz {
            max_hz = active_rate;
        }
        weighted_hz += active_rate as f64 * frame_duration;

        if frame_duration > 0.0 {
            let eff_dur = if chk.format_id == 8 {
                sample_count as f64 / active_rate as f64
            } else {
                frame_duration
            };
            if eff_dur > 0.0 {
                let kbps = chk.total_bytes as f64 * 8.0 / (eff_dur * 1000.0);
                if kbps < min_kbps {
                    min_kbps = kbps;
                }
                if kbps > max_kbps {
                    max_kbps = kbps;
                }
            }
        }

        if (1..=8).contains(&chk.format_id) {
            bitdepth_sec[chk.format_id as usize] += frame_duration;
        }
        match chk.channel_mode {
            1 => {
                mono_f += 1;
                mono_d += frame_duration;
            }
            3 => {
                joint_f += 1;
                joint_d += frame_duration;
            }
            _ => {
                lr_f += 1;
                lr_d += frame_duration;
            }
        }
        let bucket = if active_rate < 12000 {
            0
        } else if active_rate < 24000 {
            1
        } else if active_rate < 40000 {
            2
        } else if active_rate <= 48000 {
            3
        } else {
            4
        };
        rate_bucket_sec[bucket] += frame_duration;

        ptr += chk.total_bytes as usize;
        parsed_frames += 1;
    }

    if !is_live && (parsed_frames as i64) < expected_audio_frames && r.error.is_none() {
        r.stream.truncated = true;
        r.error = Some(format!(
            "Expected {} audio frames, EOF reached at {}",
            expected_audio_frames, parsed_frames
        ));
    }
    r.valid = corrupted_frames == 0 && !r.stream.truncated && (parsed_frames > 0 || is_live);
    r.stream.audio_frames = parsed_frames;
    r.stream.corrupted_frames = corrupted_frames;
    r.stream.recovered_frames = recovered_frames;
    r.stream.skipped_corrupted_bytes = skipped_bytes;
    r.stream.duration_sec = total_duration;
    r.stream.total_output_samples = total_exact_out as u64;
    r.stream.total_stored_samples = total_stored as u64;
    r.stream.total_overlap_samples = total_overlap as u64;
    r.stream.net_missing_samples_compensated = net_missing;

    if parsed_frames > 0 && total_duration > 0.0 {
        r.sample_rate.min_hz = min_hz;
        r.sample_rate.max_hz = max_hz;
        r.sample_rate.time_weighted_avg_hz =
            (weighted_hz / total_duration).round() as i32;
        let inv = 100.0 / total_duration;
        r.sample_rate.distribution_pct.low_under_12k = round2(rate_bucket_sec[0] * inv);
        r.sample_rate.distribution_pct.mid_12k_24k = round2(rate_bucket_sec[1] * inv);
        r.sample_rate.distribution_pct.high_24k_40k = round2(rate_bucket_sec[2] * inv);
        r.sample_rate.distribution_pct.full_40k_48k = round2(rate_bucket_sec[3] * inv);
        r.sample_rate.distribution_pct.hires_48k_plus = round2(rate_bucket_sec[4] * inv);
        r.bit_depth_distribution_pct.adpcm3 = round2(bitdepth_sec[7] * inv);
        r.bit_depth_distribution_pct.adpcm4 = round2(bitdepth_sec[6] * inv);
        r.bit_depth_distribution_pct.uint8 = round2(bitdepth_sec[1] * inv);
        r.bit_depth_distribution_pct.int16 = round2(bitdepth_sec[2] * inv);
        r.bit_depth_distribution_pct.int24 = round2(bitdepth_sec[3] * inv);
        r.bit_depth_distribution_pct.int32 = round2(bitdepth_sec[4] * inv);
        r.bit_depth_distribution_pct.float32 = round2(bitdepth_sec[5] * inv);
        r.bit_depth_distribution_pct.mdct = round2(bitdepth_sec[8] * inv);
        r.channels.mono_frames = mono_f;
        r.channels.lr_stereo_frames = lr_f;
        r.channels.joint_stereo_frames = joint_f;
        r.channels.stereo_frames = lr_f + joint_f;
        r.channels.mono_time_pct = round2(mono_d * inv);
        r.channels.lr_stereo_time_pct = round2(lr_d * inv);
        r.channels.joint_stereo_time_pct = round2(joint_d * inv);
        r.channels.stereo_time_pct = round2((lr_d + joint_d) * inv);
        let avg_kbps = bytes.len() as f64 * 8.0 / (total_duration * 1000.0);
        let uncomp = base_rate as f64 * 2.0 * ref_pcm_bit_depth as f64 / 1000.0;
        r.bitrate.avg_kbps = round2(avg_kbps);
        r.bitrate.min_instant_kbps = round2(if min_kbps.is_infinite() { 0.0 } else { min_kbps });
        r.bitrate.max_instant_kbps = round2(max_kbps);
        r.bitrate.uncompressed_stereo_kbps = round2(uncomp);
        r.bitrate.space_savings_pct = round2(if uncomp > 0.0 {
            (1.0 - avg_kbps / uncomp) * 100.0
        } else {
            0.0
        });
    }

    r.summary = format_summary(&r);
    Ok(r)
}

/// Mirror of JS `DPCMInspector.formatSummary()`.
pub fn format_summary(r: &InspectorReport) -> String {
    // Round the TOTAL duration to milliseconds first, then split — rounding
    // only the seconds remainder yields "60.000" (e.g. "1:60.000").
    let total_ms = (r.stream.duration_sec * 1000.0).round() as i64;
    let mins = total_ms / 60000;
    let secs = (total_ms % 60000) as f64 / 1000.0;
    let bd = &r.bit_depth_distribution_pct;
    let fmt_label = if r.header.sample_format == "mdct" {
        "Pure MDCT (Dynamic Sample Rate, Dynamic SFB Quantizer, & Bit Reservoir)".to_string()
    } else if r.header.auto_bit_depth {
        format!(
            "AUTO Bit-Depth (3a:{}% | 4a:{}% | 8u:{}% | 16s:{}% | 24s:{}% | 32s:{}% | 32f:{}% | mdct:{}%)",
            bd.adpcm3, bd.adpcm4, bd.uint8, bd.int16, bd.int24, bd.int32, bd.float32, bd.mdct
        )
    } else {
        let bd_str = match &r.header.bit_depth {
            serde_json::Value::Number(n) => n.to_string(),
            serde_json::Value::String(s) => s.clone(),
            _ => "?".into(),
        };
        let kind = if r.header.sample_format.starts_with("adpcm") {
            "IMA ADPCM"
        } else if r.header.is_float {
            "floating-point"
        } else if bd_str == "8" {
            "unsigned"
        } else {
            "signed"
        };
        format!("{}-bit {} ({})", bd_str, kind, r.header.sample_format)
    };
    let status = if r.valid {
        "VALID".to_string()
    } else {
        format!(
            "RECOVERABLE / INVALID ({} | recovered={}f, skipped={}B)",
            r.error.as_deref().unwrap_or(""),
            r.stream.recovered_frames,
            r.stream.skipped_corrupted_bytes
        )
    };
    let mode_part = if r.header.is_live_stream {
        "LIVE STREAM (Unbounded)".to_string()
    } else if r.info_frame.present {
        format!(
            "FILE ({} | mode={} | CRC32=0x{:X} | CRC16={} | ID3Meta={})",
            r.info_frame.encoder_tag,
            r.info_frame.frame_mode,
            r.info_frame.expected_crc32,
            if r.info_frame.has_frame_crc16 { "ON" } else { "OFF" },
            if r.info_frame.has_metadata { "YES" } else { "NO" }
        )
    } else {
        "LEGACY STREAM".to_string()
    };
    let mut lines = vec![
        "=== .DPCM STREAM METADATA ===".to_string(),
        format!("Status          : {}", status),
        format!(
            "Format          : DPCM v{} | {} | Base {} Hz",
            r.header.version, fmt_label, r.header.base_sample_rate
        ),
        format!("Stream Mode     : {}", mode_part),
        format!(
            "Duration        : {}:{:06.3} ({:.3}s | {} out samples | overlap={} | delta={})",
            mins,
            secs,
            r.stream.duration_sec,
            r.stream.total_output_samples,
            r.stream.total_overlap_samples,
            r.stream.net_missing_samples_compensated
        ),
        format!(
            "Audio Frames    : {} valid frames | {} recovered ({} corrupt bytes skipped)",
            r.stream.audio_frames, r.stream.recovered_frames, r.stream.skipped_corrupted_bytes
        ),
        format!(
            "Dynamic Rate    : Min {} Hz | Avg {} Hz | Max {} Hz",
            r.sample_rate.min_hz, r.sample_rate.time_weighted_avg_hz, r.sample_rate.max_hz
        ),
        format!(
            "Channel Folding : Mono {}% ({}f) | Joint M/S {}% ({}f) | L/R {}% ({}f)",
            r.channels.mono_time_pct,
            r.channels.mono_frames,
            r.channels.joint_stereo_time_pct,
            r.channels.joint_stereo_frames,
            r.channels.lr_stereo_time_pct,
            r.channels.lr_stereo_frames
        ),
        format!(
            "Bitrate         : Avg {} kbps ({}% saved vs {} kbps Stereo PCM)",
            r.bitrate.avg_kbps, r.bitrate.space_savings_pct, r.bitrate.uncompressed_stereo_kbps
        ),
    ];
    if let Some(m) = &r.metadata {
        let mut parts: Vec<String> = Vec::new();
        let push = |parts: &mut Vec<String>, label: &str, v: &Option<String>| {
            if let Some(s) = v {
                if !s.is_empty() {
                    parts.push(format!("{}=\"{}\"", label, s));
                }
            }
        };
        push(&mut parts, "Title", &m.title);
        push(&mut parts, "Artist", &m.artist);
        push(&mut parts, "Album", &m.album);
        if let Some(t) = m.track_number {
            parts.push(format!("Track={}", t));
        }
        push(&mut parts, "Date", &m.date);
        push(&mut parts, "Genre", &m.genre);
        push(&mut parts, "BPM", &m.bpm);
        push(&mut parts, "Key", &m.initial_key);
        if let Some(pics) = &m.pictures {
            if let Some(first) = pics.first() {
                parts.push(format!(
                    "CoverArt={} ({}, {}B)",
                    pics.len(),
                    first.mime_type.as_deref().unwrap_or("image/jpeg"),
                    first.byte_length.unwrap_or(0)
                ));
            }
        }
        if let Some(ch) = &m.chapters {
            if !ch.is_empty() {
                parts.push(format!("Chapters={}", ch.len()));
            }
        }
        lines.push(format!(
            "ID3v2.4 Tags    : {}",
            if parts.is_empty() {
                "0 raw frames".to_string()
            } else {
                parts.join(" | ")
            }
        ));
    }
    lines.join("\n")
}

// ---------------- WAV probe ----------------

pub fn probe_wav(path: &Path) -> Result<WavInfo, String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)
        .map_err(|e| format!("cannot open {}: {}", path.display(), e))?;
    let file_bytes = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buf = vec![0u8; 65536];
    let n = f.read(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(n);
    if n < 12 || &buf[0..4] != b"RIFF" {
        return Err("not a WAV file (missing RIFF header)".into());
    }
    let mut sample_rate = 0i32;
    let mut channels = 0i32;
    let mut bits = 0i32;
    let mut audio_format = 0i32;
    let mut data_bytes: u64 = 0;
    let mut off = 12usize;
    while off + 8 <= buf.len() {
        let chunk = &buf[off..off + 4];
        let size = u32le(&buf, off + 4) as usize;
        if chunk == b"fmt " && off + 8 + 16 <= buf.len() {
            audio_format = u16le(&buf, off + 8) as i32;
            channels = u16le(&buf, off + 10) as i32;
            sample_rate = u32le(&buf, off + 12) as i32;
            bits = u16le(&buf, off + 22) as i32;
        } else if chunk == b"data" {
            data_bytes = size as u64;
            break;
        }
        off += 8 + size + (size % 2);
    }
    if sample_rate == 0 {
        return Err("cannot parse WAV fmt chunk".into());
    }
    let bytes_per_frame = (channels.max(1) * ((bits.max(8)) / 8).max(1)) as u64;
    let duration_sec = if sample_rate > 0 && bytes_per_frame > 0 {
        data_bytes as f64 / (sample_rate as u64 * bytes_per_frame) as f64
    } else {
        0.0
    };
    Ok(WavInfo {
        path: path.display().to_string(),
        sample_rate,
        channels,
        bits_per_sample: bits,
        audio_format,
        data_bytes,
        duration_sec,
        file_bytes,
    })
}

// ---------------- tests ----------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    fn test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dpcm-web-test-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_test_wav(path: &Path, seconds: f64, sample_rate: i32) {
        let fout = fopen_path(path, true);
        assert!(!fout.is_null());
        let fout_g = CFileGuard(fout);
        let ww = WavWriterGuard(unsafe { wav_writer_create(fout_g.0, sample_rate, 2, 0) });
        assert!(!ww.0.is_null());
        let n = (seconds * sample_rate as f64) as usize;
        let mut l = vec![0f32; 1024];
        let mut r = vec![0f32; 1024];
        let mut done = 0usize;
        while done < n {
            let m = (n - done).min(1024);
            for i in 0..m {
                let t = (done + i) as f64 / sample_rate as f64;
                l[i] = (0.5 * (2.0 * std::f64::consts::PI * 440.0 * t).sin()) as f32;
                r[i] = (0.4 * (2.0 * std::f64::consts::PI * 554.0 * t).sin()) as f32;
            }
            assert_eq!(unsafe { wav_writer_write(ww.0, l.as_ptr(), r.as_ptr(), m as i32) }, 0);
            done += m;
        }
        assert_eq!(unsafe { wav_writer_finish(ww.0) }, 0);
    }

    fn no_progress() -> impl Fn(ProgressEvent) {
        |_| {}
    }

    #[test]
    fn encode_decode_inspect_roundtrip_and_metadata_patch() {
        let dir = test_dir("roundtrip");
        let wav = dir.join("in.wav");
        write_test_wav(&wav, 0.3, 48000);
        let cancel = AtomicBool::new(false);

        // encode int16 with metadata
        let dpcm = dir.join("out.dpcm");
        let mut meta = MetadataData::default();
        meta.title = Some("Test Title".into());
        meta.artist = Some("Tester".into());
        meta.track_number = Some(3);
        meta.track_total = Some(12);
        meta.replay_gain = Some(ReplayGain {
            track_gain: Some(-7.25),
            ..Default::default()
        });
        meta.synced_lyrics_lrc = Some("[00:00.10]hello\n[00:00.20]world\n".into());
        meta.chapters = Some(vec![ChapterData {
            id: None,
            title: "Intro".into(),
            subtitle: None,
            url: None,
            start_time_ms: 0,
            end_time_ms: 150,
        }]);
        let res = encode_file(
            "t-enc",
            &wav,
            &dpcm,
            &EncodeOptions::default(),
            Some(&meta),
            &cancel,
            &no_progress(),
        )
        .expect("encode");
        assert!(res.output_bytes > 12);
        let bytes = std::fs::read(&dpcm).unwrap();
        assert_eq!(&bytes[0..4], b"DPCM");
        assert_eq!(bytes[4], 1);

        // byte-compare against the standalone native CLI (same defaults, no tags there)
        let cli = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../native/dpcm.exe");
        if cli.exists() {
            let cli_out = dir.join("cli.dpcm");
            let st = std::process::Command::new(&cli)
                .args(["enc"])
                .arg(&wav)
                .arg(&cli_out)
                .status()
                .expect("run native dpcm.exe");
            assert!(st.success());
            // CLI file has no META; compare our file encoded without metadata instead.
            let plain = dir.join("plain.dpcm");
            encode_file(
                "t-enc2",
                &wav,
                &plain,
                &EncodeOptions::default(),
                None,
                &cancel,
                &no_progress(),
            )
            .expect("encode plain");
            assert_eq!(
                std::fs::read(&plain).unwrap(),
                std::fs::read(&cli_out).unwrap(),
                "Rust-core encode must be byte-identical to native CLI"
            );
            }

        // decode
        let wav2 = dir.join("back.wav");
        let dres = decode_file(
            "t-dec",
            &dpcm,
            &wav2,
            &DecodeOptions::default(),
            &cancel,
            &no_progress(),
        )
        .expect("decode");
        assert!(dres.output_samples > 10000, "samples={}", dres.output_samples);

        // inspect (deep)
        let report = inspect_file(&dpcm, true).expect("inspect");
        assert!(report.valid, "error={:?}", report.error);
        assert_eq!(report.header.sample_format, "int16");
        assert!(report.stream.duration_sec > 0.25 && report.stream.duration_sec < 0.35);
        assert!(report.summary.contains(".DPCM STREAM METADATA"));
        let m = report.metadata.expect("metadata in report");
        assert_eq!(m.title.as_deref(), Some("Test Title"));

        // get_metadata
        let gm = get_metadata(&dpcm).expect("get_metadata");
        assert!(gm.info.has_info);
        let m2 = gm.metadata.expect("metadata");
        assert_eq!(m2.track_number, Some(3));
        assert_eq!(m2.replay_gain.unwrap().track_gain, Some(-7.25));

        // patch update: change artist, add user text; title must survive
        let mut patch = MetadataData::default();
        patch.artist = Some("New Artist".into());
        patch.user_text = Some(BTreeMap::from([("MOOD-X".to_string(), "happy".to_string())]));
        patch_metadata(&dpcm, "update", Some(&patch), None).expect("patch update");
        let gm2 = get_metadata(&dpcm).expect("get after update");
        let m3 = gm2.metadata.expect("metadata after update");
        assert_eq!(m3.title.as_deref(), Some("Test Title"));
        assert_eq!(m3.artist.as_deref(), Some("New Artist"));
        assert_eq!(
            m3.user_text.unwrap().get("MOOD-X").map(|s| s.as_str()),
            Some("happy")
        );
        // audio untouched: still valid deep scan
        assert!(inspect_file(&dpcm, true).expect("inspect2").valid);

        // patch update with clear: delete genre-less title
        let mut patch2 = MetadataData::default();
        patch2.clear_fields = vec!["title".into()];
        patch_metadata(&dpcm, "update", Some(&patch2), None).expect("patch clear");
        let m4 = get_metadata(&dpcm).unwrap().metadata.expect("meta4");
        assert_eq!(m4.title, None);
        assert_eq!(m4.artist.as_deref(), Some("New Artist"));

        // patch remove
        patch_metadata(&dpcm, "remove", None, None).expect("patch remove");
        let gm3 = get_metadata(&dpcm).unwrap();
        assert!(gm3.metadata.is_none() || gm3.metadata.unwrap().is_empty());
        assert!(inspect_file(&dpcm, true).expect("inspect3").valid);

        // probe wav
        let wi = probe_wav(&wav).expect("probe");
        assert_eq!(wi.sample_rate, 48000);
        assert_eq!(wi.channels, 2);
        assert!((wi.duration_sec - 0.3).abs() < 0.01);
    }

    #[test]
    fn mdct_encode_smoke() {
        let dir = test_dir("mdct");
        let wav = dir.join("in.wav");
        write_test_wav(&wav, 0.3, 48000);
        let cancel = AtomicBool::new(false);
        let dpcm = dir.join("mdct.dpcm");
        let opts = EncodeOptions {
            sample_format: Some("mdct".into()),
            max_bitrate_kbps: Some(128.0),
            ..Default::default()
        };
        encode_file("t-mdct", &wav, &dpcm, &opts, None, &cancel, &no_progress()).expect("mdct encode");
        let report = inspect_file(&dpcm, true).expect("inspect mdct");
        assert!(report.valid, "error={:?}", report.error);
        assert_eq!(report.header.sample_format, "mdct");
        let wav2 = dir.join("back.wav");
        decode_file("t-mdct-dec", &dpcm, &wav2, &DecodeOptions::default(), &cancel, &no_progress())
            .expect("mdct decode");
    }

    #[test]
    fn format_summary_no_60_seconds_carry() {
        let mut r = InspectorReport::default();
        r.header.sample_format = "int16".into();
        r.header.bit_depth = serde_json::json!(16);
        // Just under 2:00 — must round UP to 2:00.000, never "1:60.000".
        r.stream.duration_sec = 119.9999999;
        let s = format_summary(&r);
        assert!(s.contains("Duration        : 2:00.000"), "{s}");
        assert!(!s.contains(":60."), "{s}");
        r.stream.duration_sec = 59.9999;
        let s = format_summary(&r);
        assert!(s.contains("Duration        : 1:00.000"), "{s}");
        r.stream.duration_sec = 125.5;
        let s = format_summary(&r);
        assert!(s.contains("Duration        : 2:05.500"), "{s}");
    }

    #[test]
    fn cancelled_encode_aborts() {
        let dir = test_dir("cancel");
        let wav = dir.join("in.wav");
        write_test_wav(&wav, 0.3, 48000);
        let cancel = AtomicBool::new(true);
        let dpcm = dir.join("x.dpcm");
        let r = encode_file(
            "t-cancel",
            &wav,
            &dpcm,
            &EncodeOptions::default(),
            None,
            &cancel,
            &no_progress(),
        );
        assert_eq!(r.err().as_deref(), Some(CANCELLED));
    }
}
