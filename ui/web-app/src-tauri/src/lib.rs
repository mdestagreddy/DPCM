mod commands;
mod core;
mod ffi;
mod model;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::sync::atomic::AtomicBool;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::Jobs(Arc::new(Mutex::new(HashMap::<
            String,
            Arc<AtomicBool>,
        >::new()))))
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running DPCM Studio");
}
