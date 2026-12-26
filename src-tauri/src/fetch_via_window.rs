//! Fetches JSON from a URL using a persistent background WebviewWindow.
//!
//! Why this exists (ported from the Electron implementation):
//! Claude.ai uses Cloudflare protection and blocks plain HTTP clients
//! (wrong TLS fingerprint / headers). By loading the URL in a hidden
//! webview we ride on the shared browser cookie store and a genuine
//! browser network stack, bypassing the bot detection.
//!
//! To prevent process churn, CPU spikes, and memory bloat from creating and
//! destroying OS webview windows for every request, a single persistent
//! background WebviewWindow is kept alive on a cheap claude.ai-origin page
//! (https://claude.ai/robots.txt). API requests are dispatched via
//! same-origin `fetch()` in JavaScript inside that persistent context.
//! Results are reported back to Rust through `report_fetch_result`
//! (allowed for claude.ai remote origins via the `remote-fetch` capability).

use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::Value;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::{oneshot, Mutex};

use crate::debug_log;
use crate::state::{AppState, FetchResponse};

const CHALLENGE_SIGNATURES: &[(&str, &str)] = &[
    ("Just a moment", "CloudflareBlocked"),
    ("Enable JavaScript and cookies to continue", "CloudflareChallenge"),
];

/// Statuses that say nothing about the session: rate limiting and server-side
/// failures (including Cloudflare's 52x "origin down" pages).
fn is_transient_status(status: u16) -> bool {
    status == 408 || status == 429 || status >= 500
}

/// A claude.ai-origin page that is cheap to load; used as a home base for the
/// persistent worker webview context so it sits directly on the claude.ai origin.
pub const CLAUDE_COOKIE_PAGE: &str = "https://claude.ai/robots.txt";

/// Label prefix for the persistent background fetch worker webview. Each worker
/// gets a fresh suffix: destroying a window is asynchronous, so reusing the
/// label for its replacement could fail with "label already exists".
/// Matches `api-fetch-*` in capabilities/remote-fetch.json.
const WORKER_LABEL_PREFIX: &str = "api-fetch-worker";

/// How much longer Rust waits than the in-page timeout. A healthy worker always
/// reports within its own timeout, so silence past this means it is hung.
const WORKER_GRACE_MS: u64 = 5000;

static WORKER_INIT_LOCK: Mutex<()> = Mutex::const_new(());

/// Takes the current worker label if it is `expected` (or any, when None), so
/// that several requests failing on one worker cannot tear down its replacement.
fn take_worker_label(current: &mut Option<String>, expected: Option<&str>) -> Option<String> {
    match expected {
        Some(label) if current.as_deref() != Some(label) => None,
        _ => current.take(),
    }
}

fn retire_worker(app: &AppHandle, expected: Option<&str>) {
    let taken = {
        let state = app.state::<AppState>();
        let mut current = state.fetch_worker.lock().unwrap();
        take_worker_label(&mut current, expected)
    };
    if let Some(win) = taken.and_then(|label| app.get_webview_window(&label)) {
        let _ = win.destroy();
    }
}

/// Destroys the persistent background fetch worker if it exists.
pub fn destroy_worker_window(app: &AppHandle) {
    retire_worker(app, None);
}

/// The loaded and ready worker window, if there is one.
fn ready_worker(app: &AppHandle) -> Option<WebviewWindow> {
    let label = app.state::<AppState>().fetch_worker.lock().unwrap().clone()?;
    app.get_webview_window(&label)
}

/// Generates the initialization script injected into the worker webview window.
/// Polls for `window.__TAURI_INTERNALS__.invoke` and notifies Rust of readiness
/// by reporting under the worker's own window label.
fn build_worker_init_script(label: &str) -> String {
    r#"(function() {
  var attempts = 0;
  function notifyReady() {
    attempts++;
    if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {
      try {
        window.__TAURI_INTERNALS__.invoke('report_fetch_result', {
          label: __LABEL__,
          body: 'ready'
        });
        return;
      } catch (e) {}
    }
    if (attempts < 50) {
      setTimeout(notifyReady, 50);
    }
  }
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    notifyReady();
  } else {
    window.addEventListener('DOMContentLoaded', notifyReady);
  }
})();"#
        .replace("__LABEL__", &serde_json::to_string(label).unwrap())
}

/// Generates the JavaScript evaluated in the worker webview to execute an API fetch.
pub fn build_fetch_script(
    url: &str,
    label: &str,
    set_cookie: Option<&str>,
    timeout_ms: u64,
) -> String {
    let cookie_stmt = match set_cookie {
        Some(c) => format!(
            "try {{ document.cookie = {}; }} catch (e) {{}}",
            serde_json::to_string(c).unwrap_or_else(|_| "\"\"".into())
        ),
        None => String::new(),
    };

    format!(
        r#"(function() {{
  {cookie_stmt}
  var LABEL = {label};
  var URL = {url};
  var TIMEOUT = {timeout_ms};
  function report(body, status) {{
    try {{
      window.__TAURI_INTERNALS__.invoke('report_fetch_result', {{ label: LABEL, body: body, status: status }});
    }} catch (e) {{}}
  }}
  try {{
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function() {{
      try {{ controller.abort(); }} catch (e) {{}}
    }}, TIMEOUT) : null;
    window.fetch(URL, {{
      method: 'GET',
      credentials: 'include',
      signal: controller ? controller.signal : undefined,
      headers: {{
        'Accept': 'application/json, text/plain, */*'
      }}
    }}).then(function(res) {{
      return res.text().then(function(text) {{
        if (timer) clearTimeout(timer);
        report(text, res.status);
      }});
    }}).catch(function(err) {{
      if (timer) clearTimeout(timer);
      var msg = (err && (err.name === 'AbortError' || err.message === 'The user aborted a request.'))
        ? 'Request timeout'
        : (err && err.message ? err.message : String(err));
      report('FetchError: ' + msg);
    }});
  }} catch (e) {{
    report('FetchError: ' + (e && e.message ? e.message : String(e)));
  }}
}})();"#,
        cookie_stmt = cookie_stmt,
        label = serde_json::to_string(label).unwrap(),
        url = serde_json::to_string(url).unwrap(),
        timeout_ms = timeout_ms,
    )
}

/// Ensures the persistent background fetch worker window is running, loaded,
/// and ready to process requests. Spawns the window lazily if not yet initialized.
async fn ensure_worker_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(win) = ready_worker(app) {
        return Ok(win);
    }

    let _guard = WORKER_INIT_LOCK.lock().await;

    // Double-check after acquiring lock in case another task initialized it
    if let Some(win) = ready_worker(app) {
        return Ok(win);
    }

    let state = app.state::<AppState>();
    let id = state.fetch_counter.fetch_add(1, Ordering::SeqCst);
    let label = format!("{WORKER_LABEL_PREFIX}-{id}");

    let parsed: tauri::Url = CLAUDE_COOKIE_PAGE
        .parse()
        .map_err(|e| format!("InvalidUrl: {e}"))?;

    let (ready_tx, ready_rx) = oneshot::channel::<FetchResponse>();
    state.fetch_pending.lock().unwrap().insert(label.clone(), ready_tx);

    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(parsed))
        .title(WORKER_LABEL_PREFIX)
        .visible(false)
        .inner_size(800.0, 600.0)
        .skip_taskbar(true)
        .initialization_script(build_worker_init_script(&label))
        .build()
        .map_err(|e| {
            state.fetch_pending.lock().unwrap().remove(&label);
            format!("WorkerWindowCreateFailed: {e}")
        })?;

    // Wait for the worker to load robots.txt and signal readiness
    let error = match tokio::time::timeout(Duration::from_millis(15000), ready_rx).await {
        Ok(Ok(_)) => {
            *state.fetch_worker.lock().unwrap() = Some(label);
            debug_log!("Persistent API fetch worker initialized and ready");
            return Ok(window);
        }
        Ok(Err(_)) => "Worker initialization cancelled",
        Err(_) => "Worker initialization timeout",
    };
    let _ = window.destroy();
    state.fetch_pending.lock().unwrap().remove(&label);
    Err(error.into())
}

fn truncate(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Fetch `url` inside a persistent hidden webview window and parse the body as JSON.
pub async fn fetch_via_window(
    app: &AppHandle,
    url: &str,
    set_cookie: Option<&str>,
    timeout_ms: u64,
) -> Result<Value, String> {
    let response = fetch_body_via_window(app, url, set_cookie, timeout_ms).await?;
    parse_fetch_body(response.status, &response.body)
}

/// Detect known block/failure signatures before attempting JSON parse.
/// Challenges are matched before the status because Cloudflare may serve them
/// as a 503; any other 5xx/429 is an outage, whatever its body looks like.
fn parse_fetch_body(status: Option<u16>, body: &str) -> Result<Value, String> {
    for (pattern, error) in CHALLENGE_SIGNATURES {
        if body.contains(pattern) {
            return Err(format!("{error}: {}", truncate(body, 200)));
        }
    }
    if let Some(status) = status.filter(|s| is_transient_status(*s)) {
        return Err(format!("HttpError:{status}: {}", truncate(body, 200)));
    }
    if body.contains("<html") {
        return Err(format!("UnexpectedHTML: {}", truncate(body, 200)));
    }

    serde_json::from_str::<Value>(body).map_err(|_| format!("InvalidJSON: {}", truncate(body, 200)))
}

/// Fetches raw response body using the persistent background webview worker context.
/// If the worker is closed or hung, a new one is started for the next request.
pub async fn fetch_body_via_window(
    app: &AppHandle,
    url: &str,
    set_cookie: Option<&str>,
    timeout_ms: u64,
) -> Result<FetchResponse, String> {
    let _parsed: tauri::Url = url
        .parse()
        .map_err(|e| format!("InvalidUrl: {e}"))?;

    let state = app.state::<AppState>();
    let id = state.fetch_counter.fetch_add(1, Ordering::SeqCst);
    let label = format!("api-fetch-{id}");

    let (tx, rx) = oneshot::channel::<FetchResponse>();
    state
        .fetch_pending
        .lock()
        .unwrap()
        .insert(label.clone(), tx);

    let result = run_in_worker(app, &build_fetch_script(url, &label, set_cookie, timeout_ms), rx, timeout_ms).await;
    state.fetch_pending.lock().unwrap().remove(&label);

    let response = result?;
    match response.body.strip_prefix("FetchError: ") {
        Some(err_msg) => Err(err_msg.to_string()),
        None => Ok(response),
    }
}

/// Runs a fetch script in the worker and waits for its report.
async fn run_in_worker(
    app: &AppHandle,
    script: &str,
    rx: oneshot::Receiver<FetchResponse>,
    timeout_ms: u64,
) -> Result<FetchResponse, String> {
    let mut window = ensure_worker_window(app).await?;

    if let Err(e) = window.eval(script) {
        debug_log!("Worker eval failed, restarting worker: {e}");
        retire_worker(app, Some(window.label()));
        window = ensure_worker_window(app)
            .await
            .map_err(|e2| format!("WorkerReinitFailed: {e2} (original eval error: {e})"))?;
        window
            .eval(script)
            .map_err(|e3| format!("WorkerEvalFailed: {e3}"))?;
    }

    let wait = Duration::from_millis(timeout_ms + WORKER_GRACE_MS);
    match tokio::time::timeout(wait, rx).await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(_)) => Err("Request cancelled".into()),
        Err(_) => {
            // Even a failed request reports back, so the page itself is gone
            // (e.g. the OS killed its process). Start afresh next time.
            debug_log!("Fetch worker unresponsive, discarding it");
            retire_worker(app, Some(window.label()));
            Err("Request timeout".into())
        }
    }
}

/// Resolves a pending hidden-window fetch or worker readiness event.
/// Invoked by scripts running inside `api-fetch-*` windows
/// (see capabilities/remote-fetch.json).
#[tauri::command]
pub fn report_fetch_result(
    state: tauri::State<'_, AppState>,
    label: String,
    body: String,
    status: Option<u16>,
) {
    if let Some(tx) = state.fetch_pending.lock().unwrap().remove(&label) {
        let _ = tx.send(FetchResponse { status, body });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_valid_json_bodies() {
        assert_eq!(parse_fetch_body(Some(200), "{\"a\": 1}").unwrap(), json!({ "a": 1 }));
        assert_eq!(parse_fetch_body(Some(200), "[1, 2]").unwrap(), json!([1, 2]));
        // API error payloads are still valid JSON and pass through
        assert_eq!(
            parse_fetch_body(Some(200), "{\"error\": \"Unauthorized\"}").unwrap(),
            json!({ "error": "Unauthorized" })
        );
    }

    #[test]
    fn detects_cloudflare_block_signatures() {
        let err = parse_fetch_body(Some(200), "Just a moment...").unwrap_err();
        assert!(err.starts_with("CloudflareBlocked:"));

        let err = parse_fetch_body(Some(200), "Enable JavaScript and cookies to continue").unwrap_err();
        assert!(err.starts_with("CloudflareChallenge:"));

        let err = parse_fetch_body(Some(200), "<html><body>nope</body></html>").unwrap_err();
        assert!(err.starts_with("UnexpectedHTML:"));
    }

    #[test]
    fn outage_pages_are_not_mistaken_for_a_lost_session() {
        let page = "<!DOCTYPE html><html><body>Bad gateway</body></html>";
        for status in [429, 500, 502, 521] {
            let err = parse_fetch_body(Some(status), page).unwrap_err();
            assert!(err.starts_with(&format!("HttpError:{status}")), "{err}");
        }
        // JSON errors with those statuses are outages too, not usage data
        let err = parse_fetch_body(Some(529), "{\"type\":\"error\"}").unwrap_err();
        assert!(err.starts_with("HttpError:529"));
        // A real challenge is still recognised when served as a 503
        let err = parse_fetch_body(Some(503), "<html>Just a moment...</html>").unwrap_err();
        assert!(err.starts_with("CloudflareBlocked"));
    }

    #[test]
    fn reports_invalid_json_with_a_truncated_preview() {
        let long_body = "x".repeat(500);
        let err = parse_fetch_body(Some(200), &long_body).unwrap_err();
        assert!(err.starts_with("InvalidJSON: "));
        assert_eq!(err.len(), "InvalidJSON: ".len() + 200);
    }

    #[test]
    fn truncate_respects_char_boundaries() {
        assert_eq!(truncate("hello", 10), "hello");
        assert_eq!(truncate("hello", 2), "he");
        // Multibyte characters are counted as chars, not bytes
        assert_eq!(truncate("héllo", 2), "hé");
    }

    #[test]
    fn a_hung_worker_is_only_retired_once() {
        let mut current = Some("api-fetch-worker-1".to_string());
        assert_eq!(
            take_worker_label(&mut current, Some("api-fetch-worker-1")).as_deref(),
            Some("api-fetch-worker-1")
        );
        // A second request that failed on worker 1 must not touch worker 2
        current = Some("api-fetch-worker-2".to_string());
        assert_eq!(take_worker_label(&mut current, Some("api-fetch-worker-1")), None);
        assert_eq!(current.as_deref(), Some("api-fetch-worker-2"));
        // Logout retires whichever worker is current
        assert!(take_worker_label(&mut current, None).is_some());
        assert_eq!(current, None);
    }

    #[test]
    fn builds_worker_init_script_with_invoke_call() {
        let script = build_worker_init_script("api-fetch-worker-7");
        assert!(script.contains("label: \"api-fetch-worker-7\""));
        assert!(script.contains("report_fetch_result"));
        assert!(script.contains("window.__TAURI_INTERNALS__"));
    }

    #[test]
    fn builds_fetch_script_without_cookie() {
        let script = build_fetch_script("https://claude.ai/api/test", "api-fetch-42", None, 30000);
        assert!(script.contains("var LABEL = \"api-fetch-42\";"));
        assert!(script.contains("var URL = \"https://claude.ai/api/test\";"));
        assert!(script.contains("var TIMEOUT = 30000;"));
        assert!(!script.contains("document.cookie ="));
        assert!(script.contains("window.fetch"));
        assert!(script.contains("AbortController"));
        assert!(script.contains("report(text, res.status)"));
    }

    #[test]
    fn builds_fetch_script_with_cookie() {
        let script = build_fetch_script(
            "https://claude.ai/api/test",
            "api-fetch-43",
            Some("sessionKey=sk-ant-test; domain=.claude.ai"),
            15000,
        );
        assert!(script.contains("var LABEL = \"api-fetch-43\";"));
        assert!(script.contains("document.cookie = \"sessionKey=sk-ant-test; domain=.claude.ai\""));
        assert!(script.contains("var TIMEOUT = 15000;"));
    }
}
