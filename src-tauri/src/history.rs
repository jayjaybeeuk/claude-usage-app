//! Usage history (30-day retention). Kept in its own file: it grows to
//! thousands of entries, and settings.json is rewritten on every change.

use serde_json::Value;
use std::collections::HashSet;
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

use crate::debug_log;
use crate::settings;

const HISTORY_FILE: &str = "usage_history.json";
const HISTORY_KEY: &str = "usageHistory";
const RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;

fn timestamp(entry: &Value) -> Option<i64> {
    entry.get("timestamp").and_then(|t| t.as_i64())
}

/// Entries at or after `cutoff`; entries without a timestamp are dropped.
fn entries_since(mut history: Vec<Value>, cutoff: i64) -> Vec<Value> {
    history.retain(|e| timestamp(e).is_some_and(|t| t >= cutoff));
    history
}

/// Combine two histories in time order, keeping `current` where both have an
/// entry for the same moment.
fn merge(legacy: Vec<Value>, current: Vec<Value>) -> Vec<Value> {
    let known: HashSet<i64> = current.iter().filter_map(timestamp).collect();
    let mut merged: Vec<Value> = legacy
        .into_iter()
        .filter(|e| timestamp(e).is_none_or(|t| !known.contains(&t)))
        .chain(current)
        .collect();
    merged.sort_by_key(timestamp);
    merged
}

fn load(app: &AppHandle) -> Vec<Value> {
    app.store(HISTORY_FILE)
        .ok()
        .and_then(|store| store.get(HISTORY_KEY))
        .and_then(|v| match v {
            Value::Array(entries) => Some(entries),
            _ => None,
        })
        .unwrap_or_default()
}

fn save(app: &AppHandle, history: Vec<Value>) -> Result<(), String> {
    let store = app.store(HISTORY_FILE).map_err(|e| e.to_string())?;
    store.set(HISTORY_KEY, Value::Array(history));
    store.save().map_err(|e| e.to_string())
}

/// Older versions kept the history in settings.json. Move it to its own file,
/// removing the old copy only once the new one is on disk.
pub fn migrate_from_settings(app: &AppHandle) {
    let Some(legacy) = settings::get(app, HISTORY_KEY) else { return };
    let legacy = legacy.as_array().cloned().unwrap_or_default();
    let count = legacy.len();
    match save(app, merge(legacy, load(app))) {
        Ok(()) => {
            settings::delete(app, HISTORY_KEY);
            debug_log!("Moved {count} usage history entries out of settings.json");
        }
        Err(e) => eprintln!("Failed to move usage history: {e}"),
    }
}

/// `since_timestamp` (Unix ms) limits what is sent to the renderer.
#[tauri::command]
pub fn get_usage_history(app: AppHandle, since_timestamp: Option<i64>) -> Value {
    let history = load(&app);
    Value::Array(match since_timestamp {
        Some(cutoff) => entries_since(history, cutoff),
        None => history,
    })
}

#[tauri::command]
pub fn save_usage_history_entry(app: AppHandle, entry: Value) -> bool {
    let mut history = load(&app);
    history.push(entry);
    save(&app, entries_since(history, settings::now_ms() - RETENTION_MS)).is_ok()
}

#[tauri::command]
pub fn clear_usage_history(app: AppHandle) -> bool {
    save(&app, Vec::new()).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(timestamp: i64, session: i64) -> Value {
        json!({ "timestamp": timestamp, "session": session })
    }

    #[test]
    fn filters_by_timestamp() {
        let history = vec![at(1, 0), at(5, 0), at(9, 0), json!({ "session": 1 })];
        assert_eq!(entries_since(history, 5), vec![at(5, 0), at(9, 0)]);
    }

    #[test]
    fn migration_keeps_entries_from_both_files() {
        // Both exist after downgrading and upgrading again
        let merged = merge(vec![at(1, 10), at(3, 30)], vec![at(2, 20), at(3, 31)]);
        assert_eq!(merged, vec![at(1, 10), at(2, 20), at(3, 31)]);
        assert_eq!(merge(vec![at(1, 10)], vec![]), vec![at(1, 10)]);
    }
}
