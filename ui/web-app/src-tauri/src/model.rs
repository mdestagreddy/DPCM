//! Serde models shared between the Tauri commands and the TypeScript UI.
//! Metadata field names mirror the JS `DPCMMetadata.decodePayload()` output
//! (camelCase); mapping to the native C core's snake_case keys lives in
//! `core.rs`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChapterData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub start_time_ms: u32,
    pub end_time_ms: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PictureData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub picture_type: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub picture_type_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byte_length: Option<usize>,
    /// base64-encoded image bytes (input and output).
    pub data_base64: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplayGain {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_gain: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_peak: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album_gain: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album_peak: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Popularimeter {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// POPM rating byte 0..=255.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stars: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub play_count: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommentData {
    pub language: String,
    pub description: String,
    pub text: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UrlData {
    pub description: String,
    pub url: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PrivateFrameData {
    pub owner: String,
    /// hex-encoded private data (matches the native `dpcm_priv_<owner>` keys).
    pub data_hex: String,
}

/// Full metadata object. Every field is optional so the same struct can be
/// used for encode-time tagging, in-place patching and read-back.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetadataData {
    // -- ID3 text fields (JS ID3_TEXT_FIELD_TO_FRAME keys) --
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub grouping: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub composer: Option<String>,
    pub lyricist: Option<String>,
    pub conductor: Option<String>,
    pub remixer: Option<String>,
    pub genre: Option<String>,
    pub date: Option<String>,
    pub year: Option<String>,
    pub release_date: Option<String>,
    pub original_year: Option<String>,
    pub bpm: Option<String>,
    pub initial_key: Option<String>,
    pub isrc: Option<String>,
    pub copyright: Option<String>,
    pub publisher: Option<String>,
    pub encoded_by: Option<String>,
    pub encoder_settings: Option<String>,
    pub language: Option<String>,
    pub mood: Option<String>,
    pub media_type: Option<String>,
    pub compilation: Option<String>,
    pub movement: Option<String>,
    pub movement_index: Option<String>,
    pub title_sort: Option<String>,
    pub artist_sort: Option<String>,
    pub album_sort: Option<String>,
    pub album_artist_sort: Option<String>,
    pub composer_sort: Option<String>,
    pub artist_url: Option<String>,
    pub audio_source_url: Option<String>,
    pub publisher_url: Option<String>,
    pub copyright_url: Option<String>,
    // -- slash pair numbers (TRCK / TPOS) --
    pub track: Option<String>,
    pub track_number: Option<i32>,
    pub track_total: Option<i32>,
    pub disc: Option<String>,
    pub disc_number: Option<i32>,
    pub disc_total: Option<i32>,
    // -- comments / lyrics --
    pub comment: Option<String>,
    pub unsynced_lyrics: Option<String>,
    /// LRC text; the native core converts it to a SYLT frame on encode and
    /// converts SYLT back to LRC text on parse (key `synced_lyrics`).
    pub synced_lyrics_lrc: Option<String>,
    pub url: Option<String>,
    // -- structured --
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comments: Option<Vec<CommentData>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lyrics_entries: Option<Vec<CommentData>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub urls: Option<Vec<UrlData>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_text: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay_gain: Option<ReplayGain>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub popularimeter: Option<Popularimeter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chapters: Option<Vec<ChapterData>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pictures: Option<Vec<PictureData>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub private_frames: Option<Vec<PrivateFrameData>>,
    /// Raw/unknown text frames preserved as `dpcm_raw_<ID>` keys (output only;
    /// accepted back on input, re-emitted by the native core when present).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_frames: Option<BTreeMap<String, String>>,
    // -- read-only helpers (output) --
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_version: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crc_valid: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_cover_art: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_chapters: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_synced_lyrics: Option<bool>,
    /// CamelCase field names to delete in `update` patch mode (mirrors the
    /// JS `DPCMMetadata.update()` rule "null deletes the field").
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub clear_fields: Vec<String>,
}

impl MetadataData {
    /// True when nothing taggable is set (an empty META frame is skipped,
    /// exactly like JS `encodePayload` returning 0 bytes).
    pub fn is_empty(&self) -> bool {
        let scalars = [
            &self.title, &self.subtitle, &self.grouping, &self.artist, &self.album,
            &self.album_artist, &self.composer, &self.lyricist, &self.conductor,
            &self.remixer, &self.genre, &self.date, &self.year, &self.release_date,
            &self.original_year, &self.bpm, &self.initial_key, &self.isrc,
            &self.copyright, &self.publisher, &self.encoded_by, &self.encoder_settings,
            &self.language, &self.mood, &self.media_type, &self.compilation,
            &self.movement, &self.movement_index, &self.title_sort, &self.artist_sort,
            &self.album_sort, &self.album_artist_sort, &self.composer_sort,
            &self.artist_url, &self.audio_source_url, &self.publisher_url,
            &self.copyright_url, &self.track, &self.disc, &self.comment,
            &self.unsynced_lyrics, &self.synced_lyrics_lrc, &self.url,
        ];
        if scalars.iter().any(|s| s.as_ref().map_or(false, |v| !v.is_empty())) {
            return false;
        }
        if self.track_number.is_some() || self.track_total.is_some()
            || self.disc_number.is_some() || self.disc_total.is_some() {
            return false;
        }
        fn nonempty<T>(v: &Option<Vec<T>>) -> bool {
            v.as_ref().map_or(false, |x| !x.is_empty())
        }
        if nonempty(&self.chapters) || nonempty(&self.pictures) || nonempty(&self.private_frames)
            || nonempty(&self.urls) || nonempty(&self.comments) {
            return false;
        }
        if self.user_text.as_ref().map_or(false, |m| !m.is_empty()) {
            return false;
        }
        if self.replay_gain.as_ref().map_or(false, |r| r.track_gain.is_some() || r.track_peak.is_some() || r.album_gain.is_some() || r.album_peak.is_some()) {
            return false;
        }
        if self.popularimeter.is_some() {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EncodeOptions {
    /// auto|uint8|int16|int24|int32|float32|adpcm3|adpcm4|mdct (aliases adpcm/3a/4a also accepted by the core)
    pub sample_format: Option<String>,
    /// kbit/s, 0 = unlimited
    pub max_bitrate_kbps: Option<f64>,
    /// auto|fixed
    pub frame_mode: Option<String>,
    pub fixed_frame_size: Option<i32>,
    pub min_frame_size: Option<i32>,
    pub max_frame_size: Option<i32>,
    pub overlap_samples: Option<i32>,
    pub enable_crc16: Option<bool>,
    pub min_sample_rate: Option<i32>,
    pub nyquist_headroom: Option<f64>,
    pub release_time_ms: Option<i32>,
    /// auto|joint|lr
    pub stereo_mode: Option<String>,
    pub stereo_threshold: Option<f64>,
    pub psychoacoustic: Option<bool>,
    pub intensity_stereo: Option<bool>,
    pub allow_format_switch: Option<bool>,
    pub bit_reservoir: Option<bool>,
    pub mdct_block_size: Option<i32>,
    pub min_bit_depth: Option<i32>,
    pub max_bit_depth: Option<i32>,
    pub allow_float32: Option<bool>,
    pub encoder_tag: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DecodeOptions {
    pub suppress_noise: Option<bool>,
    /// pcm16|float32
    pub wav_format: Option<String>,
    pub start_seconds: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub job_id: String,
    pub phase: String,
    pub done: i64,
    /// 0 = unknown total
    pub total: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    pub bytes_in: i64,
    pub bytes_out: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncodeResult {
    pub job_id: String,
    pub output_path: String,
    pub output_bytes: u64,
    pub input_samples: i64,
    pub sample_rate: i32,
    pub channels: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodeResult {
    pub job_id: String,
    pub output_path: String,
    pub output_bytes: u64,
    pub output_samples: i64,
    pub sample_rate: i32,
    pub start_seconds: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WavInfo {
    pub path: String,
    pub sample_rate: i32,
    pub channels: i32,
    pub bits_per_sample: i32,
    pub audio_format: i32,
    pub data_bytes: u64,
    pub duration_sec: f64,
    pub file_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfoBasic {
    pub base_rate: i32,
    pub is24: bool,
    pub frame_header_size: i32,
    pub global_format_id: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample_format: Option<String>,
    pub has_info: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_frames: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_output_samples: Option<u32>,
    pub encoder_tag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetMetadataResult {
    pub path: String,
    pub info: FileInfoBasic,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<MetadataData>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchResult {
    pub output_path: String,
    pub output_bytes: u64,
    pub has_metadata: bool,
}

// ---------- inspector report (mirrors JS DPCMInspector.report) ----------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspHeader {
    pub version: i32,
    /// number, or "auto" in auto-bit-depth mode (JS quirk, kept).
    pub bit_depth: serde_json::Value,
    pub is_float: bool,
    pub is_adpcm: bool,
    pub auto_bit_depth: bool,
    pub is24_bit_rate: bool,
    pub sample_format: String,
    pub base_sample_rate: i32,
    pub declared_frames: u32,
    pub is_live_stream: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspInfoFrame {
    pub present: bool,
    pub version: i32,
    pub frame_mode: String,
    pub has_crc32: bool,
    pub has_frame_crc16: bool,
    pub has_metadata: bool,
    pub expected_crc32: u32,
    pub encoder_tag: String,
    pub psychoacoustic: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspStream {
    pub audio_frames: u64,
    pub corrupted_frames: u64,
    pub recovered_frames: u64,
    pub skipped_corrupted_bytes: u64,
    pub truncated: bool,
    pub duration_sec: f64,
    pub total_output_samples: u64,
    pub total_stored_samples: u64,
    pub total_overlap_samples: u64,
    pub net_missing_samples_compensated: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspRateDistribution {
    pub low_under_12k: f64,
    pub mid_12k_24k: f64,
    pub high_24k_40k: f64,
    pub full_40k_48k: f64,
    pub hires_48k_plus: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspSampleRate {
    pub min_hz: i32,
    pub max_hz: i32,
    pub time_weighted_avg_hz: i32,
    pub distribution_pct: InspRateDistribution,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspBitDepthDistribution {
    pub adpcm3: f64,
    pub adpcm4: f64,
    pub uint8: f64,
    pub int16: f64,
    pub int24: f64,
    pub int32: f64,
    pub float32: f64,
    pub mdct: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspChannels {
    pub mono_frames: u64,
    pub lr_stereo_frames: u64,
    pub joint_stereo_frames: u64,
    pub stereo_frames: u64,
    pub mono_time_pct: f64,
    pub lr_stereo_time_pct: f64,
    pub joint_stereo_time_pct: f64,
    pub stereo_time_pct: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspBitrate {
    pub avg_kbps: f64,
    pub min_instant_kbps: f64,
    pub max_instant_kbps: f64,
    pub uncompressed_stereo_kbps: f64,
    pub space_savings_pct: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InspectorReport {
    pub valid: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub file_size_bytes: u64,
    pub header: InspHeader,
    pub info_frame: InspInfoFrame,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<MetadataData>,
    pub stream: InspStream,
    pub sample_rate: InspSampleRate,
    pub bit_depth_distribution_pct: InspBitDepthDistribution,
    pub channels: InspChannels,
    pub bitrate: InspBitrate,
    /// One-line-per-field text summary, mirror of JS `formatSummary()`.
    pub summary: String,
}
