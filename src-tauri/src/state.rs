use std::collections::HashMap;
use std::sync::atomic::AtomicU64;
use std::sync::Mutex;

use serde::Deserialize;
use tauri::async_runtime::JoinHandle;
use tokio::sync::oneshot;

/// Usage stats pushed from the renderer for tray display.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayStats {
    pub session: f64,
    pub weekly: f64,
    #[serde(default)]
    pub sonnet: f64,
    #[serde(default)]
    pub codex_session: Option<f64>,
    #[serde(default)]
    pub codex_weekly: Option<f64>,
    /// Additional Claude organizations beyond the primary one.
    #[serde(default)]
    pub orgs: Vec<TrayOrgStats>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayOrgStats {
    #[serde(default)]
    pub name: Option<String>,
    pub session: f64,
    pub weekly: f64,
}

/// What the hidden fetch window reports back for one request. `status` is
/// absent for non-HTTP messages (worker readiness, fetch exceptions).
#[derive(Debug)]
pub struct FetchResponse {
    pub status: Option<u16>,
    pub body: String,
}

#[derive(Default)]
pub struct AppState {
    pub tray_stats: Mutex<Option<TrayStats>>,
    /// Pending hidden-window fetches, keyed by window label. The init script
    /// running inside the hidden window resolves these via `report_fetch_result`.
    pub fetch_pending: Mutex<HashMap<String, oneshot::Sender<FetchResponse>>>,
    pub fetch_counter: AtomicU64,
    /// Window label of the ready background fetch worker, if any.
    pub fetch_worker: Mutex<Option<String>>,
    /// Pending window position to be saved to settings.json after debounce delay.
    pub pending_window_position: Mutex<Option<(f64, f64)>>,
    /// Active debounce timer task for window position persistence.
    pub window_position_debounce: Mutex<Option<JoinHandle<()>>>,
}
