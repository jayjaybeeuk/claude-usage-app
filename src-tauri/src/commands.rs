//! Window controls, settings, usage history, and auto-start commands,
//! ported from the Electron IPC handlers.

use serde_json::{json, Value};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_opener::OpenerExt;

use crate::debug_log;
use crate::settings;

pub const WIDGET_WIDTH: f64 = 480.0;
pub const WINDOW_POSITION_DEBOUNCE_MS: u64 = 500;

// Keep in sync with src/shared/refresh-interval.ts (used by the renderer).
const MIN_REFRESH_MINUTES: i64 = 1;
const MAX_REFRESH_MINUTES: i64 = 20;
const DEFAULT_REFRESH_MINUTES: i64 = 5;

const VALID_THEMES: [&str; 5] = ["purple", "lilac", "orange", "green", "metallic"];
const VALID_BACKGROUND_HUES: [&str; 6] = ["match", "purple", "lilac", "orange", "green", "metallic"];

fn clamp_refresh_minutes(value: f64) -> i64 {
    if !value.is_finite() {
        return DEFAULT_REFRESH_MINUTES;
    }
    (value.round() as i64).clamp(MIN_REFRESH_MINUTES, MAX_REFRESH_MINUTES)
}

// ─── Window controls ─────────────────────────────────────────────────────────

/// Debounce writing window position to disk so rapid Move events during window
/// dragging do not cause synchronous disk I/O thrashing.
pub fn debounce_save_window_position(app: &AppHandle, x: f64, y: f64) {
    let state = app.state::<crate::state::AppState>();
    *state.pending_window_position.lock().unwrap() = Some((x, y));

    let mut debounce_guard = state.window_position_debounce.lock().unwrap();
    if let Some(prev) = debounce_guard.take() {
        prev.abort();
    }

    let handle = app.clone();
    *debounce_guard = Some(tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(WINDOW_POSITION_DEBOUNCE_MS)).await;
        flush_window_position(&handle);
    }));
}

/// Immediately flush any pending debounced window position to settings.json.
/// Called when the window is hidden, closed, or when the app is exiting.
pub fn flush_window_position(app: &AppHandle) {
    let state = app.state::<crate::state::AppState>();
    if let Some(task) = state.window_position_debounce.lock().unwrap().take() {
        task.abort();
    }
    let pos = state.pending_window_position.lock().unwrap().take();
    if let Some((x, y)) = pos {
        settings::set(app, "windowPosition", json!({ "x": x, "y": y }));
    }
}

/// Logical-pixel rectangle: x, y, width, height.
type Rect = (f64, f64, f64, f64);

/// Whether enough of the title bar would be on some monitor to grab and drag.
fn title_bar_reachable(x: f64, y: f64, monitors: &[Rect]) -> bool {
    const TITLE_BAR_HEIGHT: f64 = 36.0;
    const MIN_WIDTH: f64 = 80.0;
    const MIN_HEIGHT: f64 = 20.0;
    monitors.iter().any(|&(mx, my, mw, mh)| {
        let width = (x + WIDGET_WIDTH).min(mx + mw) - x.max(mx);
        let height = (y + TITLE_BAR_HEIGHT).min(my + mh) - y.max(my);
        width >= MIN_WIDTH && height >= MIN_HEIGHT
    })
}

/// Move the widget to its saved position, unless that is no longer on any
/// connected screen (e.g. an unplugged monitor), in which case centre it.
pub fn restore_window_position(app: &AppHandle, win: &tauri::WebviewWindow) {
    let Some(pos) = settings::get(app, "windowPosition") else { return };
    let (Some(x), Some(y)) = (
        pos.get("x").and_then(|v| v.as_f64()),
        pos.get("y").and_then(|v| v.as_f64()),
    ) else {
        return;
    };
    let monitors: Vec<Rect> = win
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let pos = m.position().to_logical::<f64>(m.scale_factor());
            let size = m.size().to_logical::<f64>(m.scale_factor());
            (pos.x, pos.y, size.width, size.height)
        })
        .collect();
    // An empty list means the monitors could not be queried: trust the setting.
    if monitors.is_empty() || title_bar_reachable(x, y, &monitors) {
        let _ = win.set_position(LogicalPosition::new(x, y));
    } else {
        debug_log!("Saved window position ({x}, {y}) is off-screen, centering");
        let _ = win.center();
    }
}

#[tauri::command]
pub fn minimize_window(app: AppHandle) {
    flush_window_position(&app);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

#[tauri::command]
pub fn close_window(app: AppHandle) {
    // Hide to tray on all platforms (X button = minimize to tray).
    flush_window_position(&app);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

#[tauri::command]
pub fn resize_window(app: AppHandle, height: f64) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_size(LogicalSize::new(WIDGET_WIDTH, height));
    }
}

#[tauri::command]
pub fn get_window_position(app: AppHandle) -> Option<Value> {
    let win = app.get_webview_window("main")?;
    let scale = win.scale_factor().ok()?;
    let pos = win.outer_position().ok()?.to_logical::<f64>(scale);
    let size = win.outer_size().ok()?.to_logical::<f64>(scale);
    Some(json!({ "x": pos.x, "y": pos.y, "width": size.width, "height": size.height }))
}

#[tauri::command]
pub fn set_window_position(app: AppHandle, x: f64, y: f64) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        win.set_position(LogicalPosition::new(x, y)).is_ok()
    } else {
        false
    }
}

#[tauri::command]
pub fn open_external(app: AppHandle, url: String) {
    let _ = app.opener().open_url(url, None::<&str>);
}

#[tauri::command]
pub fn get_platform() -> &'static str {
    // Node-style platform names, matching what the renderer expects.
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => {
            if other == "linux" {
                "linux"
            } else {
                other
            }
        }
    }
}

// ─── Usage history (30-day retention) ────────────────────────────────────────

#[tauri::command]
pub fn get_usage_history(app: AppHandle) -> Value {
    settings::get(&app, "usageHistory").unwrap_or_else(|| json!([]))
}

#[tauri::command]
pub fn save_usage_history_entry(app: AppHandle, entry: Value) -> bool {
    let mut history = settings::get(&app, "usageHistory")
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    history.push(entry);
    // Prune entries older than 30 days.
    let cutoff = settings::now_ms() - 30 * 24 * 60 * 60 * 1000;
    history.retain(|e| {
        e.get("timestamp")
            .and_then(|t| t.as_i64())
            .map(|t| t >= cutoff)
            .unwrap_or(false)
    });
    settings::set(&app, "usageHistory", Value::Array(history));
    true
}

#[tauri::command]
pub fn clear_usage_history(app: AppHandle) -> bool {
    settings::set(&app, "usageHistory", json!([]));
    true
}

// ─── Refresh interval / theme settings ───────────────────────────────────────

#[tauri::command]
pub fn get_refresh_interval(app: AppHandle) -> i64 {
    let saved = settings::get(&app, "refreshIntervalMinutes")
        .and_then(|v| v.as_f64())
        .unwrap_or(DEFAULT_REFRESH_MINUTES as f64);
    clamp_refresh_minutes(saved)
}

#[tauri::command]
pub fn set_refresh_interval(app: AppHandle, minutes: f64) -> i64 {
    let clamped = clamp_refresh_minutes(minutes);
    settings::set(&app, "refreshIntervalMinutes", json!(clamped));
    clamped
}

#[tauri::command]
pub fn get_theme(app: AppHandle) -> String {
    settings::get_string(&app, "theme").unwrap_or_else(|| "purple".into())
}

#[tauri::command]
pub fn set_theme(app: AppHandle, theme: String) -> String {
    let valid = if VALID_THEMES.contains(&theme.as_str()) {
        theme
    } else {
        "purple".into()
    };
    settings::set(&app, "theme", json!(valid));
    valid
}

#[tauri::command]
pub fn get_background_hue(app: AppHandle) -> String {
    settings::get_string(&app, "backgroundHue").unwrap_or_else(|| "match".into())
}

#[tauri::command]
pub fn set_background_hue(app: AppHandle, background_hue: String) -> String {
    let valid = if VALID_BACKGROUND_HUES.contains(&background_hue.as_str()) {
        background_hue
    } else {
        "match".into()
    };
    settings::set(&app, "backgroundHue", json!(valid));
    valid
}

// ─── Auto-start ──────────────────────────────────────────────────────────────

#[tauri::command]
pub fn is_auto_start_supported() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows"))
}

#[tauri::command]
pub fn get_auto_start(app: AppHandle) -> bool {
    if !is_auto_start_supported() {
        return false;
    }
    settings::get(&app, "autoStartEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

#[tauri::command]
pub fn set_auto_start(app: AppHandle, enabled: bool) -> bool {
    if !is_auto_start_supported() {
        return false;
    }
    let autolaunch = app.autolaunch();
    let result = if enabled {
        autolaunch.enable()
    } else {
        autolaunch.disable()
    };
    match result {
        Ok(()) => {
            settings::set(&app, "autoStartEnabled", json!(enabled));
            enabled
        }
        Err(e) => {
            debug_log!("Failed to set auto-start: {e}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_screen_positions_are_detected() {
        let laptop = (0.0, 0.0, 1512.0, 982.0);
        let external = (1512.0, -200.0, 2560.0, 1440.0);
        assert!(title_bar_reachable(100.0, 100.0, &[laptop]));
        assert!(title_bar_reachable(2776.0, 54.0, &[laptop, external]));
        // The external monitor was unplugged
        assert!(!title_bar_reachable(2776.0, 54.0, &[laptop]));
        // Windows parks minimised windows here
        assert!(!title_bar_reachable(-32000.0, -32000.0, &[laptop]));
        // Partly off the edge is fine while it can still be grabbed
        assert!(title_bar_reachable(-300.0, 10.0, &[laptop]));
        assert!(!title_bar_reachable(-460.0, 10.0, &[laptop]));
        assert!(!title_bar_reachable(100.0, 975.0, &[laptop]));
    }

    #[test]
    fn clamps_refresh_minutes_into_range() {
        assert_eq!(clamp_refresh_minutes(5.0), 5);
        assert_eq!(clamp_refresh_minutes(0.0), 1);
        assert_eq!(clamp_refresh_minutes(-3.0), 1);
        assert_eq!(clamp_refresh_minutes(99.0), 20);
        assert_eq!(clamp_refresh_minutes(7.6), 8);
        assert_eq!(clamp_refresh_minutes(f64::NAN), DEFAULT_REFRESH_MINUTES);
        assert_eq!(clamp_refresh_minutes(f64::INFINITY), DEFAULT_REFRESH_MINUTES);
        assert_eq!(clamp_refresh_minutes(f64::NEG_INFINITY), DEFAULT_REFRESH_MINUTES);
        assert_eq!(clamp_refresh_minutes(MIN_REFRESH_MINUTES as f64), MIN_REFRESH_MINUTES);
        assert_eq!(clamp_refresh_minutes(MAX_REFRESH_MINUTES as f64), MAX_REFRESH_MINUTES);
        assert_eq!(clamp_refresh_minutes(DEFAULT_REFRESH_MINUTES as f64), DEFAULT_REFRESH_MINUTES);
        assert_eq!(clamp_refresh_minutes((MIN_REFRESH_MINUTES - 1) as f64), MIN_REFRESH_MINUTES);
        assert_eq!(clamp_refresh_minutes((MAX_REFRESH_MINUTES + 1) as f64), MAX_REFRESH_MINUTES);
        assert_eq!(clamp_refresh_minutes(1.4), 1);
        assert_eq!(clamp_refresh_minutes(1.5), 2);
    }

    #[test]
    fn reports_node_style_platform_names() {
        let platform = get_platform();
        assert!(["darwin", "win32", "linux"].contains(&platform));
        #[cfg(target_os = "macos")]
        assert_eq!(platform, "darwin");
    }

    #[test]
    fn auto_start_support_matches_desktop_platforms() {
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        assert!(is_auto_start_supported());
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        assert!(!is_auto_start_supported());
    }

    #[test]
    fn app_state_pending_window_position_updates() {
        let state = crate::state::AppState::default();
        assert!(state.pending_window_position.lock().unwrap().is_none());
        assert!(state.window_position_debounce.lock().unwrap().is_none());

        *state.pending_window_position.lock().unwrap() = Some((120.0, 240.0));
        assert_eq!(*state.pending_window_position.lock().unwrap(), Some((120.0, 240.0)));

        let taken = state.pending_window_position.lock().unwrap().take();
        assert_eq!(taken, Some((120.0, 240.0)));
        assert!(state.pending_window_position.lock().unwrap().is_none());
    }
}

/// Align the OS launch agent with the stored setting on startup, mirroring
/// the Electron sync-on-ready behavior.
pub fn sync_auto_start(app: &AppHandle) {
    if !is_auto_start_supported() {
        return;
    }
    let stored = settings::get(app, "autoStartEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let autolaunch = app.autolaunch();
    let system = autolaunch.is_enabled().unwrap_or(false);
    if stored != system {
        debug_log!("Syncing auto-start setting: {stored} vs system: {system}");
        let result = if stored {
            autolaunch.enable()
        } else {
            autolaunch.disable()
        };
        if let Err(e) = result {
            debug_log!("Failed to sync auto-start setting on startup: {e}");
        }
    }
}
