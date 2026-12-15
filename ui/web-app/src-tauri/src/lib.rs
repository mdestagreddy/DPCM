mod commands;
mod core;
mod ffi;
mod model;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::sync::atomic::AtomicBool;
use tauri::{Emitter, Manager};

/// Queue a `.dpcm` path for the frontend chooser and notify the window
/// (used by the single-instance argv forwarding and macOS Opened events).
fn queue_open_file(app: &tauri::AppHandle, path: String) {
    app.state::<commands::OpenFileState>().queue(path.clone());
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("dpcm://open-file", path);
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Cold start via file association: `dpcm-web.exe <file.dpcm>`.
    let initial_open = commands::find_dpcm_arg(std::env::args());

    let app = tauri::Builder::default()
        // Must be registered first: forwards argv of later launches to this
        // instance (Explorer double-click while the app is already open).
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(path) = commands::find_dpcm_arg(argv) {
                queue_open_file(app, path);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::Jobs(Arc::new(Mutex::new(HashMap::<
            String,
            Arc<AtomicBool>,
        >::new()))))
        .manage(commands::OpenFileState(Arc::new(Mutex::new(initial_open))))
        .invoke_handler(tauri::generate_handler![
            commands::encode_file,
            commands::decode_file,
            commands::decode_for_player,
            commands::cancel_job,
            commands::inspect_file,
            commands::get_metadata,
            commands::patch_metadata,
            commands::probe_wav,
            commands::read_file_base64,
            commands::read_text_file,
            commands::write_text_file,
            commands::take_pending_open_file,
            commands::open_project_repo,
        ])
        .build(tauri::generate_context!())
        .expect("error while building DPCM Studio");

    app.run(|_app_handle, event| {
        // macOS: Finder double-click delivers files as an Opened run event
        // instead of argv. (Variant only exists on macOS/iOS/Android.)
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
        if let tauri::RunEvent::Opened { urls } = event {
            for url in urls {
                if let Ok(path) = url.to_file_path() {
                    let s = path.to_string_lossy().into_owned();
                    if s.to_lowercase().ends_with(".dpcm") {
                        queue_open_file(_app_handle, s);
                    }
                }
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
        let _ = &event;
    });
}

#[cfg(test)]
mod tests {
    use super::commands::find_dpcm_arg;

    fn existing_dpcm(name: &str) -> String {
        let p = std::env::temp_dir().join(name);
        std::fs::write(&p, b"DPCM").unwrap();
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn find_dpcm_arg_picks_existing_dpcm() {
        let f = existing_dpcm("dpcm-web-arg-test.DPCM");
        let got = find_dpcm_arg(vec![
            "dpcm-web.exe".to_string(),
            "--flag".to_string(),
            f.clone(),
        ]);
        assert_eq!(got, Some(f));
    }

    #[test]
    fn find_dpcm_arg_skips_missing_and_non_dpcm() {
        let got = find_dpcm_arg(vec![
            "dpcm-web.exe".to_string(),
            "notes.txt".to_string(),
            r"C:\definitely\missing\nope.dpcm".to_string(),
        ]);
        assert_eq!(got, None);
    }
}
