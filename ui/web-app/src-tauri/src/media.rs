//! OS-level player controls: system tray menu, Windows System Media
//! Transport Controls (SMTC) session (taskbar / volume-flyout media
//! card and hardware media keys), and global media-key shortcuts.
//!
//! The frontend reports playback state via the `set_media_state`
//! command; OS button presses come back as `media-command` /
//! `media-seek` events handled by the Player tab. Everything here is
//! best-effort: any failure is logged and the feature is skipped, the
//! app must still start.

use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};

pub struct MediaState(pub Mutex<MediaInner>);

pub(crate) struct MediaInner {
    toggle_item: Option<MenuItem<tauri::Wry>>,
    tray: Option<TrayIcon<tauri::Wry>>,
    #[cfg(windows)]
    smtc: Option<windows::Media::SystemMediaTransportControls>,
}

impl Default for MediaState {
    fn default() -> Self {
        Self(Mutex::new(MediaInner {
            toggle_item: None,
            tray: None,
            #[cfg(windows)]
            smtc: None,
        }))
    }
}

fn emit_command(app: &AppHandle, action: &str) {
    let _ = app.emit("media-command", action.to_string());
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<(MenuItem<tauri::Wry>, TrayIcon<tauri::Wry>)> {
    let toggle = MenuItem::with_id(app, "media-toggle", "Play/Pause", true, None::<&str>)?;
    let prev = MenuItem::with_id(app, "media-prev", "Previous Track", true, None::<&str>)?;
    let next = MenuItem::with_id(app, "media-next", "Next Track", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "media-stop", "Stop", true, None::<&str>)?;
    let show = MenuItem::with_id(app, "media-show", "Show DPCM Studio", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&toggle, &prev, &next, &stop, &separator, &show])?;

    let mut builder = TrayIconBuilder::new().tooltip("DPCM Studio");
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let tray = builder
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "media-toggle" => emit_command(app, "toggle"),
            "media-next" => emit_command(app, "next"),
            "media-prev" => emit_command(app, "previous"),
            "media-stop" => emit_command(app, "stop"),
            "media-show" => show_main_window(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { .. } = event {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok((toggle, tray))
}

/// Build the tray menu, register global media keys, and (on Windows)
/// create the SMTC session. Called from the app setup hook.
pub fn init(app: &AppHandle) {
    match build_tray(app) {
        Ok((toggle, tray)) => {
            if let Ok(mut inner) = app.state::<MediaState>().0.lock() {
                inner.toggle_item = Some(toggle);
                inner.tray = Some(tray);
            }
        }
        Err(e) => eprintln!("[media] tray unavailable: {e}"),
    }

    register_media_keys(app);

    #[cfg(windows)]
    init_smtc(app);
}

fn register_media_keys(app: &AppHandle) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    for key in ["MediaPlayPause", "MediaNextTrack", "MediaPreviousTrack", "MediaStop"] {
        if let Err(e) = app.global_shortcut().register(key) {
            eprintln!("[media] global shortcut {key} unavailable: {e}");
        }
    }
}

#[derive(serde::Deserialize)]
pub struct MediaStatePayload {
    pub playing: bool,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub position: f64,
    pub duration: f64,
    pub rate: f64,
}

/// Frontend → OS: refresh tray label/tooltip and the SMTC session.
#[tauri::command]
pub fn set_media_state(
    media: State<'_, MediaState>,
    payload: MediaStatePayload,
) -> Result<(), String> {
    let inner = media.0.lock().map_err(|e| e.to_string())?;
    if let Some(item) = &inner.toggle_item {
        let _ = item.set_text(if payload.playing { "Pause" } else { "Play" });
    }
    if let Some(tray) = &inner.tray {
        let tip = if payload.title.is_empty() {
            "DPCM Studio".to_string()
        } else {
            format!("DPCM Studio — {}", payload.title)
        };
        let _ = tray.set_tooltip(Some(&tip));
    }
    #[cfg(windows)]
    if let Some(controls) = &inner.smtc {
        update_smtc(controls, &payload);
    }
    Ok(())
}

#[cfg(windows)]
fn span(seconds: f64) -> windows::Foundation::TimeSpan {
    windows::Foundation::TimeSpan {
        Duration: ((seconds.max(0.0)) * 10_000_000.0) as i64,
    }
}

#[cfg(windows)]
fn update_smtc(
    controls: &windows::Media::SystemMediaTransportControls,
    payload: &MediaStatePayload,
) {
    use windows::core::HSTRING;
    use windows::Media::{
        MediaPlaybackStatus, MediaPlaybackType, SystemMediaTransportControlsTimelineProperties,
    };

    let status = if payload.playing {
        MediaPlaybackStatus::Playing
    } else if payload.duration > 0.0 && payload.position > 0.0 {
        MediaPlaybackStatus::Paused
    } else {
        MediaPlaybackStatus::Stopped
    };
    let _ = controls.SetPlaybackStatus(status);
    if payload.rate > 0.0 && payload.rate.is_finite() {
        let _ = controls.SetPlaybackRate(payload.rate);
    }

    if let Ok(updater) = controls.DisplayUpdater() {
        let _ = updater.SetType(MediaPlaybackType::Music);
        if let Ok(music) = updater.MusicProperties() {
            let title = HSTRING::from(payload.title.clone());
            let _ = music.SetTitle(&title);
            if !payload.artist.is_empty() {
                let artist = HSTRING::from(payload.artist.clone());
                let _ = music.SetArtist(&artist);
            }
            if !payload.album.is_empty() {
                let album = HSTRING::from(payload.album.clone());
                let _ = music.SetAlbumTitle(&album);
            }
        }
        let _ = updater.Update();
    }

    if payload.duration > 0.0 {
        if let Ok(timeline) = SystemMediaTransportControlsTimelineProperties::new() {
            let _ = timeline.SetStartTime(span(0.0));
            let _ = timeline.SetEndTime(span(payload.duration));
            let _ = timeline.SetMinSeekTime(span(0.0));
            let _ = timeline.SetMaxSeekTime(span(payload.duration));
            let _ = timeline.SetPosition(span(payload.position));
            let _ = controls.UpdateTimelineProperties(&timeline);
        }
    }
}

#[cfg(windows)]
fn init_smtc(app: &AppHandle) {
    use windows::Foundation::TypedEventHandler;
    use windows::Media::{
        MediaPlaybackType, SystemMediaTransportControls, SystemMediaTransportControlsButton,
        SystemMediaTransportControlsButtonPressedEventArgs,
                PlaybackPositionChangeRequestedEventArgs,
    };
    use windows::Win32::System::WinRT::ISystemMediaTransportControlsInterop;

    let result = (|| -> windows::core::Result<()> {
        let window = match app.get_webview_window("main") {
            Some(w) => w,
            None => return Ok(()),
        };
        let hwnd = match window.hwnd() {
            Ok(h) => h,
            Err(_) => return Ok(()),
        };
        let interop: ISystemMediaTransportControlsInterop =
            windows::core::factory::<SystemMediaTransportControls, _>()?;
        let controls: SystemMediaTransportControls = unsafe { interop.GetForWindow(hwnd)? };
        controls.SetIsEnabled(true)?;
        controls.SetIsPlayEnabled(true)?;
        controls.SetIsPauseEnabled(true)?;
        controls.SetIsStopEnabled(true)?;
        controls.SetIsNextEnabled(true)?;
        controls.SetIsPreviousEnabled(true)?;
        let updater = controls.DisplayUpdater()?;
        updater.SetType(MediaPlaybackType::Music)?;
        updater.Update()?;

        let app_btn = app.clone();
        let _ = controls.ButtonPressed(&TypedEventHandler::new(
            move |_s: windows::core::Ref<SystemMediaTransportControls>,
                  e: windows::core::Ref<SystemMediaTransportControlsButtonPressedEventArgs>| {
            if let Some(args) = e.as_ref() {
                if let Ok(button) = args.Button() {
                let action = match button {
                    SystemMediaTransportControlsButton::Play => Some("play"),
                    SystemMediaTransportControlsButton::Pause => Some("pause"),
                    SystemMediaTransportControlsButton::Stop => Some("stop"),
                    SystemMediaTransportControlsButton::Next => Some("next"),
                    SystemMediaTransportControlsButton::Previous => Some("previous"),
                    _ => None,
                };
                    if let Some(a) = action {
                        let _ = app_btn.emit("media-command", a.to_string());
                    }
                }
            }
            Ok(())
        }));

        let app_seek = app.clone();
        let _ = controls.PlaybackPositionChangeRequested(&TypedEventHandler::new(
            move |_s: windows::core::Ref<SystemMediaTransportControls>,
                  e: windows::core::Ref<
        PlaybackPositionChangeRequestedEventArgs,
            >| {
                if let Some(args) = e.as_ref() {
                    if let Ok(pos) = args.RequestedPlaybackPosition() {
                        let secs = pos.Duration as f64 / 10_000_000.0;
                        let _ = app_seek.emit("media-seek", secs);
                    }
                }
                Ok(())
            },
        ));

        if let Ok(mut inner) = app.state::<MediaState>().0.lock() {
            inner.smtc = Some(controls);
        }
        Ok(())
    })();
    if let Err(e) = result {
        eprintln!("[media] SMTC unavailable: {e}");
    }
}
