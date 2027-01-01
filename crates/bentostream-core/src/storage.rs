use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use chrono::Utc;
use serde::de::DeserializeOwned;
use serde::Serialize;
use uuid::Uuid;

use crate::models::{
    AppSettings, AuthSession, ClientIntegrityRecord, Folder, FolderStore, WebAuthSession,
};

const FOLDERS_FILE: &str = "folders.json";
const SETTINGS_FILE: &str = "settings.json";
const AUTH_FILE: &str = "auth.json";
const WEB_AUTH_FILE: &str = "web_auth.json";
const CLIENT_INTEGRITY_FILE: &str = "client_integrity.json";
const MANIFEST_CACHE_FILE: &str = "manifest-cache.json";

#[derive(Debug, Clone)]
pub struct AppStorage {
    data_dir: PathBuf,
}

impl AppStorage {
    pub fn new_default() -> Result<Self> {
        let dir = if let Ok(custom) = std::env::var("BENTOSTREAM_DATA_DIR") {
            PathBuf::from(custom)
        } else {
            dirs::data_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join("BentoStream")
        };
        Self::new(dir)
    }

    pub fn new(data_dir: PathBuf) -> Result<Self> {
        fs::create_dir_all(&data_dir)
            .with_context(|| format!("failed to create data directory {:?}", data_dir))?;
        Ok(Self { data_dir })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn manifest_cache_path(&self) -> PathBuf {
        self.data_dir.join(MANIFEST_CACHE_FILE)
    }

    pub fn load_folders(&self) -> Result<FolderStore> {
        let path = self.data_dir.join(FOLDERS_FILE);
        if !path.exists() {
            let store = FolderStore::default();
            self.save_folders(&store)?;
            return Ok(store);
        }
        let mut store: FolderStore = read_json(&path)?;
        normalize_folder_store(&mut store);
        Ok(store)
    }

    pub fn save_folders(&self, store: &FolderStore) -> Result<()> {
        let mut normalized = store.clone();
        normalize_folder_store(&mut normalized);
        normalized.updated_at = Utc::now();
        write_json_atomic(&self.data_dir.join(FOLDERS_FILE), &normalized)
    }

    pub fn load_settings(&self) -> Result<AppSettings> {
        let path = self.data_dir.join(SETTINGS_FILE);
        if !path.exists() {
            let settings = AppSettings::default();
            self.save_settings(&settings)?;
            return Ok(settings);
        }
        read_json(&path)
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<()> {
        write_json_atomic(&self.data_dir.join(SETTINGS_FILE), settings)
    }

    pub fn load_auth(&self) -> Result<Option<AuthSession>> {
        let path = self.data_dir.join(AUTH_FILE);
        if !path.exists() {
            return Ok(None);
        }
        let session: AuthSession = read_json(&path)?;
        Ok(Some(session))
    }

    pub fn save_auth(&self, session: &AuthSession) -> Result<()> {
        write_secret_json_atomic(&self.data_dir.join(AUTH_FILE), session)
    }

    pub fn clear_auth(&self) -> Result<()> {
        let path = self.data_dir.join(AUTH_FILE);
        if path.exists() {
            fs::remove_file(&path)?;
        }
        Ok(())
    }

    pub fn load_web_auth(&self) -> Result<Option<WebAuthSession>> {
        let path = self.data_dir.join(WEB_AUTH_FILE);
        if !path.exists() {
            return Ok(None);
        }
        let session: WebAuthSession = read_json(&path)?;
        Ok(Some(session))
    }

    pub fn save_web_auth(&self, session: &WebAuthSession) -> Result<()> {
        write_secret_json_atomic(&self.data_dir.join(WEB_AUTH_FILE), session)
    }

    pub fn clear_web_auth(&self) -> Result<()> {
        let path = self.data_dir.join(WEB_AUTH_FILE);
        if path.exists() {
            fs::remove_file(&path)?;
        }
        Ok(())
    }

    pub fn load_client_integrity(&self) -> Result<Option<ClientIntegrityRecord>> {
        let path = self.data_dir.join(CLIENT_INTEGRITY_FILE);
        if !path.exists() {
            return Ok(None);
        }
        let rec: ClientIntegrityRecord = read_json(&path)?;
        Ok(Some(rec))
    }

    pub fn save_client_integrity(&self, rec: &ClientIntegrityRecord) -> Result<()> {
        write_secret_json_atomic(&self.data_dir.join(CLIENT_INTEGRITY_FILE), rec)
    }

    pub fn clear_client_integrity(&self) -> Result<()> {
        let path = self.data_dir.join(CLIENT_INTEGRITY_FILE);
        if path.exists() {
            fs::remove_file(&path)?;
        }
        Ok(())
    }
}

pub fn normalize_login(raw: &str) -> String {
    raw.trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("www.")
        .trim_start_matches("twitch.tv/")
        .split('/')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase()
}

pub fn normalize_folder_store(store: &mut FolderStore) {
    let mut assigned = HashSet::new();
    store.folders.sort_by_key(|f| f.order);

    for (idx, folder) in store.folders.iter_mut().enumerate() {
        folder.order = idx as i32;
        if folder.id.trim().is_empty() {
            folder.id = Uuid::new_v4().to_string();
        }
        let mut deduped = Vec::new();
        for ch in &folder.channels {
            let norm = normalize_login(ch);
            if !norm.is_empty() && assigned.insert(norm.clone()) {
                deduped.push(norm);
            }
        }
        folder.channels = deduped;
    }

    let mut unfiled_dedup = Vec::new();
    for ch in &store.unfiled_channels {
        let norm = normalize_login(ch);
        if !norm.is_empty() && assigned.insert(norm.clone()) {
            unfiled_dedup.push(norm);
        }
    }
    store.unfiled_channels = unfiled_dedup;

    let mut pinned_seen = HashSet::new();
    store.pinned_channels = store
        .pinned_channels
        .iter()
        .map(|c| normalize_login(c))
        .filter(|c| !c.is_empty() && pinned_seen.insert(c.clone()))
        .collect();
}

/// Imports either a native BentoStream FolderStore JSON OR a legacy
/// `twitch-folders` extension map (`{ "FPS": ["streamerA", "streamerB"] }`).
pub fn import_folders_json(existing: &FolderStore, raw_json: &str, merge: bool) -> Result<FolderStore> {
    if let Ok(mut parsed) = serde_json::from_str::<FolderStore>(raw_json) {
        if !merge {
            normalize_folder_store(&mut parsed);
            return Ok(parsed);
        }
        let mut merged = existing.clone();
        for incoming in parsed.folders {
            if let Some(target) = merged
                .folders
                .iter_mut()
                .find(|f| f.name.eq_ignore_ascii_case(&incoming.name))
            {
                target.channels.extend(incoming.channels);
            } else {
                merged.folders.push(Folder {
                    id: if incoming.id.is_empty() {
                        Uuid::new_v4().to_string()
                    } else {
                        incoming.id
                    },
                    name: incoming.name,
                    color: incoming.color,
                    collapsed: incoming.collapsed,
                    order: merged.folders.len() as i32,
                    channels: incoming.channels,
                });
            }
        }
        merged.unfiled_channels.extend(parsed.unfiled_channels);
        normalize_folder_store(&mut merged);
        return Ok(merged);
    }

    // Fallback: twitch-folders map format { "Folder Name": ["login1", "login2"] }
    let map: HashMap<String, Vec<String>> = serde_json::from_str(raw_json)
        .context("JSON must be a BentoStream FolderStore or a { \"Folder\": [\"channel\"] } map")?;

    let palette = ["vermilion", "amber", "matcha", "cobalt", "coral", "slate"];
    let mut base = if merge {
        existing.clone()
    } else {
        FolderStore {
            version: 1,
            folders: vec![],
            unfiled_channels: vec![],
            pinned_channels: vec![],
            show_offline: existing.show_offline,
            updated_at: Utc::now(),
        }
    };

    let mut entries: Vec<(String, Vec<String>)> = map.into_iter().collect();
    entries.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));

    for (idx, (name, channels)) in entries.into_iter().enumerate() {
        let trimmed = name.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(target) = base
            .folders
            .iter_mut()
            .find(|f| f.name.eq_ignore_ascii_case(&trimmed))
        {
            target.channels.extend(channels);
        } else {
            let color = palette[(base.folders.len() + idx) % palette.len()].to_string();
            base.folders.push(Folder {
                id: Uuid::new_v4().to_string(),
                name: trimmed,
                color,
                collapsed: false,
                order: base.folders.len() as i32,
                channels,
            });
        }
    }

    normalize_folder_store(&mut base);
    Ok(base)
}

pub fn move_channel(store: &mut FolderStore, login: &str, target_folder_id: Option<&str>) {
    let norm = normalize_login(login);
    if norm.is_empty() {
        return;
    }

    for folder in &mut store.folders {
        folder.channels.retain(|c| c != &norm);
    }
    store.unfiled_channels.retain(|c| c != &norm);

    if let Some(fid) = target_folder_id {
        if let Some(target) = store.folders.iter_mut().find(|f| f.id == fid) {
            target.channels.push(norm);
        } else {
            store.unfiled_channels.push(norm);
        }
    } else {
        store.unfiled_channels.push(norm);
    }

    normalize_folder_store(store);
}

pub fn remove_channel(store: &mut FolderStore, login: &str) {
    let norm = normalize_login(login);
    for folder in &mut store.folders {
        folder.channels.retain(|c| c != &norm);
    }
    store.unfiled_channels.retain(|c| c != &norm);
    store.pinned_channels.retain(|c| c != &norm);
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T> {
    let text = fs::read_to_string(path)
        .with_context(|| format!("failed to read {:?}", path))?;
    serde_json::from_str(&text).with_context(|| format!("failed to parse JSON from {:?}", path))
}

pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(value)?;
    fs::write(&tmp, json).with_context(|| format!("failed to write temp file {:?}", tmp))?;
    fs::rename(&tmp, path)
        .with_context(|| format!("failed to atomically replace {:?}", path))?;
    Ok(())
}

/// Writes sensitive local credentials atomically with restrictive owner-only permissions (0600 on Unix).
pub fn write_secret_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(value)?;
    fs::write(&tmp, json).with_context(|| format!("failed to write temp file {:?}", tmp))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path)
        .with_context(|| format!("failed to atomically replace {:?}", path))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn normalizes_twitch_urls_and_deduplicates() {
        assert_eq!(normalize_login("https://www.twitch.tv/Shroud?referrer=raid"), "shroud");
        assert_eq!(normalize_login("  LIRIK  "), "lirik");
    }

    #[test]
    fn atomic_persistence_and_move_channel() {
        let dir = tempdir().unwrap();
        let storage = AppStorage::new(dir.path().to_path_buf()).unwrap();
        let mut store = storage.load_folders().unwrap();
        assert!(!store.folders.is_empty());

        move_channel(&mut store, "shroud", Some("favorites"));
        storage.save_folders(&store).unwrap();

        let reloaded = storage.load_folders().unwrap();
        let fav = reloaded.folders.iter().find(|f| f.id == "favorites").unwrap();
        assert!(fav.channels.contains(&"shroud".to_string()));
        let fps = reloaded.folders.iter().find(|f| f.id == "fps-esports").unwrap();
        assert!(!fps.channels.contains(&"shroud".to_string()));
    }

    #[test]
    fn imports_legacy_twitch_folders_extension_format() {
        let existing = FolderStore::default();
        let raw = r#"{"Cozy": ["Ludwig", "https://twitch.tv/Northernlion"], "Favorites": ["xqc"]}"#;
        let imported = import_folders_json(&existing, raw, true).unwrap();
        let cozy = imported.folders.iter().find(|f| f.name == "Cozy").unwrap();
        assert_eq!(cozy.channels, vec!["ludwig", "northernlion"]);
        let fav = imported.folders.iter().find(|f| f.name == "Favorites").unwrap();
        assert!(fav.channels.contains(&"xqc".to_string()));
    }

    #[test]
    fn persists_web_auth_and_client_integrity_with_strict_perms() {
        let dir = tempdir().unwrap();
        let storage = AppStorage::new(dir.path().to_path_buf()).unwrap();

        let web_sess = WebAuthSession {
            auth_token: "secret_token_value_1234567890".to_string(),
            user_id: "42".to_string(),
            login: "tester".to_string(),
            display_name: "Tester".to_string(),
            has_turbo: true,
            has_prime: false,
            verified_at: Utc::now(),
        };
        storage.save_web_auth(&web_sess).unwrap();
        let loaded_web = storage.load_web_auth().unwrap().unwrap();
        assert_eq!(loaded_web.login, "tester");
        assert!(loaded_web.has_turbo);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.path().join(WEB_AUTH_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        storage.clear_web_auth().unwrap();
        assert!(storage.load_web_auth().unwrap().is_none());

        let integrity = ClientIntegrityRecord {
            token: "v4.public.test".to_string(),
            device_id: "abcdef1234567890abcdef1234567890".to_string(),
            user_agent: "Mozilla/5.0".to_string(),
            expires_at_ms: Utc::now().timestamp_millis() + 3_600_000,
            obtained_at: Utc::now(),
        };
        assert!(integrity.is_fresh());
        storage.save_client_integrity(&integrity).unwrap();
        let loaded_int = storage.load_client_integrity().unwrap().unwrap();
        assert_eq!(loaded_int.device_id, integrity.device_id);
        storage.clear_client_integrity().unwrap();
        assert!(storage.load_client_integrity().unwrap().is_none());
    }
}
