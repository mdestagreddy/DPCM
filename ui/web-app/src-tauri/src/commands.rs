//! Tauri commands. Encode/decode run on blocking threads (they drive the C
//! core in chunks) and stream `dpcm://progress` events to the frontend.

use crate::core;
use crate::model::*;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone)]
pub struct Jobs(pub Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>);

impl Jobs {
    fn register(&self, job_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        self.0
            .lock()
            .unwrap()
            .insert(job_id.to_string(), flag.clone());
        flag
    }
    fn unregister(&self, job_id: &str) {
        self.0.lock().unwrap().remove(job_id);
    }
}

fn progress_emitter(app: AppHandle) -> impl Fn(ProgressEvent) {
    move |ev| {
        let _ = app.emit("dpcm://progress", ev);
    }
}

#[tauri::command]
pub async fn cancel_job(state: tauri::State<'_, Jobs>, job_id: String) -> Result<(), String> {
    if let Some(flag) = state.0.lock().unwrap().get(&job_id) {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn encode_file(
    app: AppHandle,
    state: tauri::State<'_, Jobs>,
    job_id: String,
    input_path: String,
    output_path: String,
    options: EncodeOptions,
    metadata: Option<MetadataData>,
) -> Result<EncodeResult, String> {
    let cancel = state.register(&job_id);
    let app2 = app.clone();
    let jobs = state.inner().clone();
    let job_id2 = job_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let emit = progress_emitter(app2);
        let r = core::encode_file(
            &job_id2,
            &PathBuf::from(&input_path),
            &PathBuf::from(&output_path),
            &options,
            metadata.as_ref(),
            &cancel,
            &emit,
        );
        jobs.unregister(&job_id2);
        r
    })
    .await
    .map_err(|e| e.to_string())?;
    result
}

#[tauri::command]
pub async fn decode_file(
    app: AppHandle,
    state: tauri::State<'_, Jobs>,
    job_id: String,
    input_path: String,
    output_path: String,
    options: DecodeOptions,
) -> Result<DecodeResult, String> {
    let cancel = state.register(&job_id);
    let app2 = app.clone();
    let jobs = state.inner().clone();
    let job_id2 = job_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let emit = progress_emitter(app2);
        let r = core::decode_file(
            &job_id2,
            &PathBuf::from(&input_path),
            &PathBuf::from(&output_path),
            &options,
            &cancel,
            &emit,
        );
        jobs.unregister(&job_id2);
        r
    })
    .await
    .map_err(|e| e.to_string())?;
    result
}

/// Decode a .dpcm file to a WAV inside the app cache dir so the WebView can
/// play it via the asset protocol (DPCMPlayer equivalent).
#[tauri::command]
pub async fn decode_for_player(
    app: AppHandle,
    state: tauri::State<'_, Jobs>,
    job_id: String,
    input_path: String,
    suppress_noise: Option<bool>,
) -> Result<DecodeResult, String> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("app cache dir: {}", e))?;
    std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    let output = cache.join(format!("player-{}.wav", job_id));
    let opts = DecodeOptions {
        suppress_noise,
        wav_format: Some("pcm16".into()),
        start_seconds: None,
    };
    let cancel = state.register(&job_id);
    let app2 = app.clone();
    let jobs = state.inner().clone();
    let job_id2 = job_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let emit = progress_emitter(app2);
        let r = core::decode_file(
            &job_id2,
            &PathBuf::from(&input_path),
            &output,
            &opts,
            &cancel,
            &emit,
        );
        jobs.unregister(&job_id2);
        r
    })
    .await
    .map_err(|e| e.to_string())?;
    result
}

#[tauri::command]
pub async fn inspect_file(
    path: String,
    deep_scan: Option<bool>,
) -> Result<InspectorReport, String> {
    let deep = deep_scan.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || core::inspect_file(&PathBuf::from(path), deep))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_metadata(path: String) -> Result<GetMetadataResult, String> {
    tauri::async_runtime::spawn_blocking(move || core::get_metadata(&PathBuf::from(path)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn patch_metadata(
    path: String,
    mode: String,
    metadata: Option<MetadataData>,
    enable_crc16: Option<bool>,
) -> Result<PatchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        core::patch_metadata(&PathBuf::from(path), &mode, metadata.as_ref(), enable_crc16)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn probe_wav(path: String) -> Result<WavInfo, String> {
    core::probe_wav(&PathBuf::from(path))
}

/// Read a whole file as base64 (cover art picked from disk).
#[tauri::command]
pub fn read_file_base64(path: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    let bytes = std::fs::read(&path).map_err(|e| format!("cannot read {}: {}", path, e))?;
    Ok(B64.encode(bytes))
}

/// Read a text file (LRC import).
#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {}", path, e))
}

const PROJECT_REPO_URL: &str = "https://github.com/mdestagreddy/DPCM";

/// Open the project repository in the user's default browser (spawned
/// OS handler — the WebView itself must never navigate away from the app).
#[tauri::command]
pub fn open_project_repo() -> Result<(), String> {
    open_url(PROJECT_REPO_URL)
}

fn open_url(url: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn();
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(url).spawn();
    #[cfg(target_os = "linux")]
    let result = std::process::Command::new("xdg-open").arg(url).spawn();
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    let result = std::process::Command::new("open").arg(url).spawn();
    result.map(|_| ()).map_err(|e| format!("cannot open browser: {}", e))
}

/// Path handed to the app by the OS file association (double-clicked
/// `.dpcm`): consumed once by the frontend chooser via
/// `take_pending_open_file`, or pushed live via the `dpcm://open-file`
/// event when a second instance forwards its argv (single-instance).
pub struct OpenFileState(pub Arc<Mutex<Option<String>>>);

impl OpenFileState {
    pub fn queue(&self, path: String) {
        *self.0.lock().unwrap() = Some(path);
    }
}

/// First existing `.dpcm` argument (skips argv[0] and unrelated flags).
pub fn find_dpcm_arg(args: impl IntoIterator<Item = String>) -> Option<String> {
    args.into_iter().skip(1).find(|a| {
        a.to_lowercase().ends_with(".dpcm") && std::path::Path::new(a).exists()
    })
}

#[tauri::command]
pub fn take_pending_open_file(
    state: tauri::State<'_, OpenFileState>,
) -> Option<String> {
    state.0.lock().unwrap().take()
}

/// Write a text file (LRC export).
#[tauri::command]
pub fn write_text_file(path: String, text: String) -> Result<(), String> {
    std::fs::write(&path, text).map_err(|e| format!("cannot write {}: {}", path, e))
}
