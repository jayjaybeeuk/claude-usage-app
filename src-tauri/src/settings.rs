//! Persistent settings backed by tauri-plugin-store (JSON file in app data dir).
//! Sensitive credentials are stored in OS keyring via keyring crate.
//! Key names intentionally match the old electron-store schema for non-sensitive data.

use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

use keyring::Entry;

pub const STORE_FILE: &str = "settings.json";

// Keyring service name
const KEYRING_SERVICE: &str = "com.claudeusage.widget";

// Keys stored in keyring (encrypted)
const KEYRING_KEYS: &[&str] = &[
    "sessionKey",
    "organizationId",
    "codexAccessToken",
    "codexCookieName",
];

/// Check if a key should be stored in keyring (encrypted)
fn is_keyring_key(key: &str) -> bool {
    KEYRING_KEYS.contains(&key)
}

fn keyring_account(app: &AppHandle, key: &str) -> String {
    format!("{}-{}", app.config().identifier, key)
}

/// Entry for `key`, or None when the platform credential store is unavailable
/// (e.g. Linux without a Secret Service provider).
fn keyring_entry(app: &AppHandle, key: &str) -> Option<Entry> {
    match Entry::new(KEYRING_SERVICE, &keyring_account(app, key)) {
        Ok(entry) => Some(entry),
        Err(e) => {
            eprintln!("Failed to open keyring entry for {}: {}", key, e);
            None
        }
    }
}

/// Get value from keyring (decrypted)
fn get_from_keyring(app: &AppHandle, key: &str) -> Option<String> {
    if !is_keyring_key(key) {
        return None;
    }
    
    let Some(entry) = keyring_entry(app, key) else { return None };
    
    match entry.get_password() {
        Ok(password) => Some(password),
        Err(keyring::Error::NoEntry) => None,
        Err(e) => {
            eprintln!("Failed to get keyring password for {}: {}", key, e);
            None
        }
    }
}

/// Store a credential in the keyring. Unlike `set`, failure is reported: a
/// credential that was not stored means the login did not stick.
/// The renderer matches on the error prefix (ERROR_CODE in src/shared/constants.ts).
pub fn set_credential(app: &AppHandle, key: &str, value: &str) -> Result<(), String> {
    debug_assert!(is_keyring_key(key));
    let result = Entry::new(KEYRING_SERVICE, &keyring_account(app, key))
        .and_then(|entry| entry.set_password(value));
    if let Err(e) = result {
        eprintln!("Failed to set keyring password for {}: {}", key, e);
        return Err(format!("CredentialStoreFailed: {e}"));
    }
    // Drop any plain-text copy left by an older version.
    delete_from_store(app, key);
    Ok(())
}

/// Remove a key from settings.json, rewriting the file only if it was there.
fn delete_from_store(app: &AppHandle, key: &str) {
    if let Ok(store) = app.store(STORE_FILE) {
        if store.delete(key) {
            if let Err(e) = store.save() {
                eprintln!("Failed to save settings after removing {}: {}", key, e);
            }
        }
    }
}

#[derive(Debug, PartialEq)]
enum MigrationStep {
    /// The keyring cannot be read right now; try again on the next launch.
    Keep,
    /// The keyring already holds a newer value; drop the plain-text leftover.
    DropPlaintext,
    MoveToKeyring,
}

/// What to do with a plain-text credential, given the keyring lookup result.
fn migration_step(lookup: &keyring::Result<String>) -> MigrationStep {
    match lookup {
        Ok(_) => MigrationStep::DropPlaintext,
        Err(keyring::Error::NoEntry) => MigrationStep::MoveToKeyring,
        Err(_) => MigrationStep::Keep,
    }
}

/// Versions before keyring support kept credentials as plain text in
/// settings.json. Move any that remain into the keyring. The plain-text copy
/// is only removed once the keyring holds the value, so a missing or locked
/// credential store never loses a login.
pub fn migrate_plaintext_credentials(app: &AppHandle) {
    let Ok(store) = app.store(STORE_FILE) else { return };
    for key in KEYRING_KEYS {
        let plaintext = store.get(*key).and_then(|v| v.as_str().map(String::from));
        let Some(plaintext) = plaintext else { continue };
        let Some(entry) = keyring_entry(app, key) else { continue };
        match migration_step(&entry.get_password()) {
            MigrationStep::Keep => {}
            MigrationStep::DropPlaintext => delete_from_store(app, key),
            MigrationStep::MoveToKeyring => {
                // Removes the plain-text copy itself, on success only.
                let _ = set_credential(app, key, &plaintext);
            }
        }
    }
}

/// Delete value from keyring
fn delete_from_keyring(app: &AppHandle, key: &str) {
    if !is_keyring_key(key) {
        return;
    }
    
    let Some(entry) = keyring_entry(app, key) else { return };
    
    if let Err(e) = entry.delete_credential() {
        // Ignore "no entry" errors
        if !matches!(e, keyring::Error::NoEntry) {
            eprintln!("Failed to delete keyring credential for {}: {}", key, e);
        }
    }
}

pub fn get(app: &AppHandle, key: &str) -> Option<Value> {
    // Try keyring first for sensitive keys
    if is_keyring_key(key) {
        if let Some(val) = get_from_keyring(app, key) {
            return Some(serde_json::json!(val));
        }
    }
    
    // Fall back to store for non-sensitive keys
    app.store(STORE_FILE).ok().and_then(|s| s.get(key)).filter(|v| !v.is_null())
}

pub fn get_string(app: &AppHandle, key: &str) -> Option<String> {
    get(app, key).and_then(|v| v.as_str().map(String::from))
}

/// Store a non-sensitive value in settings.json. Credentials go through
/// `set_credential`.
pub fn set(app: &AppHandle, key: &str, value: Value) {
    debug_assert!(!is_keyring_key(key));
    if let Ok(store) = app.store(STORE_FILE) {
        store.set(key, value);
        let _ = store.save();
    }
}

pub fn delete(app: &AppHandle, key: &str) {
    // Delete from keyring if sensitive
    if is_keyring_key(key) {
        delete_from_keyring(app, key);
    }
    
    // Also delete from store
    if let Ok(store) = app.store(STORE_FILE) {
        store.delete(key);
        let _ = store.save();
    }
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Verbose logging gated behind DEBUG_LOG=1, mirroring the Electron debugLog().
pub fn debug_enabled() -> bool {
    std::env::var("DEBUG_LOG").map(|v| v == "1").unwrap_or(false)
}

/// Sanitize debug output - redact sensitive fields
pub fn sanitize_for_debug(value: &Value) -> Value {
    let mut sanitized = value.clone();
    if let Some(obj) = sanitized.as_object_mut() {
        for key in KEYRING_KEYS {
            if obj.contains_key(*key) {
                obj.insert(key.to_string(), serde_json::json!("[REDACTED]"));
            }
        }
        // Also redact common sensitive field names
        for key in ["access_token", "accessToken", "token", "cookie", "password", "secret", "authorization"] {
            if obj.contains_key(key) {
                obj.insert(key.to_string(), serde_json::json!("[REDACTED]"));
            }
        }
    }
    sanitized
}

#[macro_export]
macro_rules! debug_log {
    ($($arg:tt)*) => {
        if $crate::settings::debug_enabled() {
            let msg = format!($($arg)*);
            // Try to parse as JSON and sanitize if it looks like structured data
            if msg.starts_with('{') || msg.starts_with('[') {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&msg) {
                    let sanitized = $crate::settings::sanitize_for_debug(&val);
                    println!("[Debug] {}", serde_json::to_string(&sanitized).unwrap_or_else(|_| "[REDACTED]".to_string()));
                } else {
                    println!("[Debug] {}", msg);
                }
            } else {
                println!("[Debug] {}", msg);
            }
        }
    };
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plaintext_is_only_dropped_when_the_keyring_has_the_value() {
        assert_eq!(migration_step(&Ok("key".into())), MigrationStep::DropPlaintext);
        assert_eq!(migration_step(&Err(keyring::Error::NoEntry)), MigrationStep::MoveToKeyring);
        // Unavailable store: keep the plain-text login rather than lose it
        assert_eq!(migration_step(&Err(keyring::Error::NoDefaultStore)), MigrationStep::Keep);
    }

    #[test]
    fn test_is_keyring_key() {
        // Should return true for keys in KEYRING_KEYS
        assert!(is_keyring_key("sessionKey"));
        assert!(is_keyring_key("organizationId"));
        assert!(is_keyring_key("codexAccessToken"));
        assert!(is_keyring_key("codexCookieName"));

        // Should return false for arbitrary or similar keys
        assert!(!is_keyring_key(""));
        assert!(!is_keyring_key("randomKey"));
        assert!(!is_keyring_key("sessionkey")); // case sensitive
        assert!(!is_keyring_key("sessionKey2"));
        assert!(!is_keyring_key("otherKey"));
    }
}
