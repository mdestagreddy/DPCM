//! Raw FFI bindings to the vendored DPCM C core (`native/` in the monorepo).
//! Struct layouts mirror native/*.h exactly — do not reorder.

use std::ffi::{c_char, c_int, CString};
use std::path::Path;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct DPCMEncConfig {
    pub sample_rate: c_int,
    pub channels: c_int,
    pub sample_format: *const c_char,
    pub max_bitrate_kbps: f64,
    pub frame_mode_fixed: c_int,
    pub fixed_frame_size: c_int,
    pub min_frame_size: c_int,
    pub max_frame_size: c_int,
    pub overlap_samples: c_int,
    pub enable_crc16: c_int,
    pub min_sample_rate: c_int,
    pub nyquist_headroom: f64,
    pub stereo_threshold: f64,
    pub release_time_ms: c_int,
    pub stereo_mode: c_int,
    pub psychoacoustic: c_int,
    pub intensity_stereo: c_int,
    pub allow_format_switch: c_int,
    pub bit_reservoir: c_int,
    pub mdct_block_size: c_int,
    pub min_bit_depth: c_int,
    pub max_bit_depth: c_int,
    pub allow_float32: c_int,
    pub encoder_tag: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct DPCMDecConfig {
    pub suppress_noise: c_int,
    pub info_total_output: u32,
}

#[repr(C)]
pub struct DPCMOutFrame {
    pub data: *mut u8,
    pub len: c_int,
    pub pts: i64,
    pub duration: i64,
}

#[repr(C)]
pub struct DPCMKV {
    pub key: *mut c_char,
    pub value: *mut c_char,
}

#[repr(C)]
pub struct DPCMChapter {
    pub id: *mut c_char,
    pub title: *mut c_char,
    pub subtitle: *mut c_char,
    pub url: *mut c_char,
    pub start_ms: u32,
    pub end_ms: u32,
}

#[repr(C)]
pub struct DPCMPic {
    pub data: *mut u8,
    pub size: c_int,
    pub mime: [c_char; 64],
    pub pic_type: c_int,
    pub desc: *mut c_char,
}

#[repr(C)]
pub struct DPCMMetadata {
    pub kv: *mut DPCMKV,
    pub nb_kv: c_int,
    pub cap_kv: c_int,
    pub chapters: *mut DPCMChapter,
    pub nb_chapters: c_int,
    pub cap_chapters: c_int,
    pub pics: *mut DPCMPic,
    pub nb_pics: c_int,
    pub cap_pics: c_int,
}

#[repr(C)]
pub struct DPCMFileInfo {
    pub base_rate: c_int,
    pub is24: c_int,
    pub frame_header_size: c_int,
    pub global_format_id: c_int,
    pub has_info: c_int,
    pub info_audio_frames: u32,
    pub info_total_output: u32,
    pub encoder_tag: [c_char; 15],
    pub metadata: *const DPCMMetadata,
}

#[repr(C)]
pub struct DPCMFrameCheck {
    pub valid: c_int,
    pub incomplete: c_int,
    pub is_system: c_int,
    pub is_info: c_int,
    pub is_meta: c_int,
    pub header_size: c_int,
    pub total_bytes: c_int,
    pub active_rate: u32,
    pub channel_mode: c_int,
    pub format_id: c_int,
    pub bytes_per_sample: f64,
    pub sample_count: u32,
    pub missing_samples: c_int,
    pub overlap_samples: c_int,
}

pub enum DPCMEncoder {}
pub enum DPCMFileWriter {}
pub enum DPCMFileReader {}
pub enum WAVReader {}
pub enum WAVWriter {}
pub enum CFile {}

extern "C" {
    pub fn dpcm_enc_config_defaults(cfg: *mut DPCMEncConfig);
    pub fn dpcm_encoder_create(cfg: *const DPCMEncConfig) -> *mut DPCMEncoder;
    pub fn dpcm_encoder_destroy(enc: *mut DPCMEncoder);
    pub fn dpcm_encoder_write(
        enc: *mut DPCMEncoder,
        l: *const f32,
        r: *const f32,
        n: c_int,
        out: *mut *mut DPCMOutFrame,
        out_count: *mut c_int,
    ) -> c_int;
    pub fn dpcm_encoder_finish(
        enc: *mut DPCMEncoder,
        out: *mut *mut DPCMOutFrame,
        out_count: *mut c_int,
    ) -> c_int;
    pub fn dpcm_frames_free(frames: *mut DPCMOutFrame, count: c_int);

    pub fn dpcm_dec_config_defaults(cfg: *mut DPCMDecConfig);

    pub fn dpcm_file_writer_create(
        out: *mut CFile,
        enc: *mut DPCMEncoder,
        meta: *const DPCMMetadata,
    ) -> *mut DPCMFileWriter;
    pub fn dpcm_file_writer_write(w: *mut DPCMFileWriter, frames: *const DPCMOutFrame, count: c_int) -> c_int;
    pub fn dpcm_file_writer_finish(w: *mut DPCMFileWriter) -> c_int;
    pub fn dpcm_file_writer_free(w: *mut DPCMFileWriter);

    pub fn dpcm_file_reader_open(inf: *mut CFile, dec_cfg: *const DPCMDecConfig) -> *mut DPCMFileReader;
    pub fn dpcm_file_reader_info(r: *const DPCMFileReader) -> *const DPCMFileInfo;
    pub fn dpcm_file_reader_read(
        r: *mut DPCMFileReader,
        out_l: *mut *const f32,
        out_r: *mut *const f32,
        samples: *mut c_int,
    ) -> c_int;
    pub fn dpcm_file_reader_seek(r: *mut DPCMFileReader, sample_pos: i64, overshoot: *mut i64) -> c_int;
    pub fn dpcm_file_reader_close(r: *mut DPCMFileReader);

    pub fn dpcm_meta_init(m: *mut DPCMMetadata);
    pub fn dpcm_meta_free(m: *mut DPCMMetadata);
    pub fn dpcm_meta_set(m: *mut DPCMMetadata, key: *const c_char, value: *const c_char);
    #[allow(dead_code)]
    pub fn dpcm_meta_get(m: *const DPCMMetadata, key: *const c_char) -> *const c_char;
    pub fn dpcm_meta_add_chapter(m: *mut DPCMMetadata, ch: *mut DPCMChapter);
    pub fn dpcm_meta_add_pic(m: *mut DPCMMetadata, pic: *mut DPCMPic);
    pub fn dpcm_meta_encode(m: *const DPCMMetadata, out: *mut *mut u8, out_len: *mut c_int) -> c_int;
    pub fn dpcm_meta_parse(payload: *const u8, len: c_int, m: *mut DPCMMetadata) -> c_int;
    pub fn dpcm_detect_mime(data: *const u8, len: c_int, fallback: *const c_char) -> *const c_char;

    pub fn wav_reader_open(inf: *mut CFile) -> *mut WAVReader;
    pub fn wav_reader_channels(r: *const WAVReader) -> c_int;
    pub fn wav_reader_sample_rate(r: *const WAVReader) -> c_int;
    pub fn wav_reader_read(r: *mut WAVReader, l: *mut f32, rr: *mut f32, max_frames: c_int) -> c_int;
    pub fn wav_reader_close(r: *mut WAVReader);

    pub fn wav_writer_create(out: *mut CFile, sample_rate: c_int, channels: c_int, use_float: c_int) -> *mut WAVWriter;
    pub fn wav_writer_write(w: *mut WAVWriter, l: *const f32, r: *const f32, n: c_int) -> c_int;
    pub fn wav_writer_finish(w: *mut WAVWriter) -> c_int;
    pub fn wav_writer_free(w: *mut WAVWriter);

    pub fn ff_dpcm_validate_frame(
        buf: *const u8,
        avail: c_int,
        offset: c_int,
        base_rate: c_int,
        fallback_fmt: c_int,
        is24: c_int,
        max_input_samples: c_int,
        res: *mut DPCMFrameCheck,
    );
    pub fn ff_dpcm_frame_crc16(frame: *const u8, total_len: usize, is24: c_int) -> u16;
    pub fn ff_dpcm_crc32(bytes: *const u8, start: usize, end: usize) -> u32;
}

// ---------- small helpers ----------

pub fn cstring(s: &str) -> CString {
    CString::new(s).unwrap_or_else(|_| CString::new("").unwrap())
}

/// Open a C `FILE*` for `path` with mode "rb"/"wb". Wide-char API on Windows
/// so non-ASCII paths survive regardless of the ANSI codepage (same reason
/// native/main.c uses wmain + UTF-8 conversion).
pub fn fopen_path(path: &Path, write: bool) -> *mut CFile {
    let mode = if write { "wb" } else { "rb" };
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        extern "C" {
            fn _wfopen(path: *const u16, mode: *const u16) -> *mut CFile;
        }
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let wmode: Vec<u16> = mode.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe { _wfopen(wide.as_ptr(), wmode.as_ptr()) }
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::ffi::OsStrExt;
        // NUL-terminated byte path.
        let mut bytes = path.as_os_str().as_bytes().to_vec();
        bytes.push(0);
        unsafe { libc::fopen(bytes.as_ptr() as *const c_char, mode.as_ptr() as *const c_char) as *mut CFile }
    }
}

pub fn fclose_file(f: *mut CFile) {
    if !f.is_null() {
        unsafe {
            libc::fclose(f as *mut libc::FILE);
        }
    }
}

pub fn ftell_file(f: *mut CFile) -> i64 {
    if f.is_null() {
        return 0;
    }
    unsafe { libc::ftell(f as *mut libc::FILE) as i64 }
}

pub fn cstr_to_string(p: *const c_char) -> String {
    if p.is_null() {
        return String::new();
    }
    unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy().into_owned()
}
