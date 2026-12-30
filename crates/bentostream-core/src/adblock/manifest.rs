use std::fs;
use std::path::PathBuf;

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::models::{AdblockManifest, ManifestStatus};
use crate::storage::write_json_atomic;

pub const BUNDLED_MANIFEST_JSON: &str = include_str!("../../../../rules/adblock-manifest.json");
pub const BUNDLED_ROUTE_A_SCRIPT: &str = include_str!("../../../../rules/scripts/vaft-route-a.js");

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedManifestFile {
    raw_json: String,
    sha256: String,
    verified: bool,
    remote_url: String,
    fetched_at: chrono::DateTime<Utc>,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn verify_sha256(bytes: &[u8], expected_hex: &str) -> bool {
    let actual = sha256_hex(bytes);
    actual.eq_ignore_ascii_case(expected_hex.trim())
}

pub fn validate_manifest(manifest: &AdblockManifest) -> Result<()> {
    if manifest.schema_version != 1 {
        return Err(anyhow!(
            "unsupported manifest schema_version {} (expected 1)",
            manifest.schema_version
        ));
    }
    if manifest.gql.client_id.trim().is_empty() {
        return Err(anyhow!("manifest gql.client_id must not be empty"));
    }
    if manifest.gql.primary_profiles.is_empty() {
        return Err(anyhow!("manifest gql.primary_profiles must not be empty"));
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct ManifestManager {
    cache_path: PathBuf,
    active_manifest: AdblockManifest,
    status: ManifestStatus,
}

impl ManifestManager {
    pub fn load(cache_path: PathBuf, remote_url: String) -> Result<Self> {
        // Attempt loading verified cached manifest first; fall back safely to bundled default
        if cache_path.exists() {
            if let Ok(raw_cache) = fs::read_to_string(&cache_path) {
                if let Ok(cached) = serde_json::from_str::<CachedManifestFile>(&raw_cache) {
                    if verify_sha256(cached.raw_json.as_bytes(), &cached.sha256) {
                        if let Ok(manifest) = serde_json::from_str::<AdblockManifest>(&cached.raw_json)
                        {
                            if validate_manifest(&manifest).is_ok() {
                                let status = ManifestStatus {
                                    version: manifest.version.clone(),
                                    source: "cached_remote".to_string(),
                                    sha256: cached.sha256,
                                    verified: cached.verified,
                                    updated_at: manifest.updated_at.clone(),
                                    remote_url,
                                    last_checked_at: Some(cached.fetched_at),
                                    last_error: None,
                                };
                                return Ok(Self {
                                    cache_path,
                                    active_manifest: manifest,
                                    status,
                                });
                            }
                        }
                    }
                }
            }
        }

        let manifest: AdblockManifest = serde_json::from_str(BUNDLED_MANIFEST_JSON)
            .context("bundled adblock-manifest.json is invalid")?;
        validate_manifest(&manifest)?;
        let digest = sha256_hex(BUNDLED_MANIFEST_JSON.as_bytes());
        let status = ManifestStatus {
            version: manifest.version.clone(),
            source: "bundled_default".to_string(),
            sha256: digest,
            verified: true,
            updated_at: manifest.updated_at.clone(),
            remote_url,
            last_checked_at: None,
            last_error: None,
        };

        Ok(Self {
            cache_path,
            active_manifest: manifest,
            status,
        })
    }

    pub fn manifest(&self) -> &AdblockManifest {
        &self.active_manifest
    }

    pub fn status(&self) -> &ManifestStatus {
        &self.status
    }

    pub fn set_remote_url(&mut self, url: String) {
        self.status.remote_url = url;
    }

    /// Fetches remote manifest, verifies sibling `.sha256` digest when available,
    /// validates schema, and atomically caches the verified payload locally.
    pub async fn check_for_update(&mut self, http: &Client, remote_url: &str) -> Result<ManifestStatus> {
        self.status.remote_url = remote_url.to_string();
        self.status.last_checked_at = Some(Utc::now());

        let resp = match http.get(remote_url).send().await {
            Ok(r) => r,
            Err(e) => {
                let msg = format!("network fetch failed (keeping active rules): {}", e);
                self.status.last_error = Some(msg.clone());
                return Err(anyhow!(msg));
            }
        };

        if !resp.status().is_success() {
            let msg = format!(
                "remote manifest returned HTTP {} (keeping active rules)",
                resp.status()
            );
            self.status.last_error = Some(msg.clone());
            return Err(anyhow!(msg));
        }

        let raw_json = resp.text().await?;
        let computed_sha = sha256_hex(raw_json.as_bytes());

        // Try fetching sibling SHA-256 checksum file (`adblock-manifest.sha256`)
        let sha_url = remote_url.replace(".json", ".sha256");
        let mut verified = false;
        if sha_url != remote_url {
            if let Ok(sha_resp) = http.get(&sha_url).send().await {
                if sha_resp.status().is_success() {
                    let expected = sha_resp.text().await?;
                    let expected_token = expected.split_whitespace().next().unwrap_or("").trim();
                    if !expected_token.is_empty() {
                        if !verify_sha256(raw_json.as_bytes(), expected_token) {
                            let msg = format!(
                                "SHA-256 mismatch rejected! expected {}, got {}",
                                expected_token, computed_sha
                            );
                            self.status.last_error = Some(msg.clone());
                            return Err(anyhow!(msg));
                        }
                        verified = true;
                    }
                }
            }
        }

        let parsed: AdblockManifest = serde_json::from_str(&raw_json)
            .context("remote manifest JSON failed deserialization")?;
        validate_manifest(&parsed)?;

        let cached = CachedManifestFile {
            raw_json,
            sha256: computed_sha.clone(),
            verified,
            remote_url: remote_url.to_string(),
            fetched_at: Utc::now(),
        };
        write_json_atomic(&self.cache_path, &cached)?;

        self.active_manifest = parsed.clone();
        self.status = ManifestStatus {
            version: parsed.version,
            source: "remote_verified".to_string(),
            sha256: computed_sha,
            verified,
            updated_at: parsed.updated_at,
            remote_url: remote_url.to_string(),
            last_checked_at: Some(Utc::now()),
            last_error: None,
        };

        Ok(self.status.clone())
    }

    /// Fetches and SHA-256 verifies the Route A in-page script module, falling back
    /// to the bundled copy if offline (still verified against the manifest digest).
    pub async fn load_verified_route_a_script(&self, http: &Client) -> Result<(String, String, bool)> {
        let expected_sha = &self.active_manifest.route_a_script.sha256;
        let url = &self.active_manifest.route_a_script.url;

        if let Ok(resp) = http.get(url).send().await {
            if resp.status().is_success() {
                if let Ok(body) = resp.text().await {
                    if verify_sha256(body.as_bytes(), expected_sha) {
                        return Ok((body, expected_sha.clone(), true));
                    }
                }
            }
        }

        // Offline/fallback: verify bundled script against expected digest
        let actual = sha256_hex(BUNDLED_ROUTE_A_SCRIPT.as_bytes());
        let ok = actual.eq_ignore_ascii_case(expected_sha);
        Ok((BUNDLED_ROUTE_A_SCRIPT.to_string(), actual, ok))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn bundled_manifest_and_route_a_script_verify_sha256() {
        let dir = tempdir().unwrap();
        let mgr = ManifestManager::load(
            dir.path().join("manifest-cache.json"),
            "https://example.com/adblock-manifest.json".to_string(),
        )
        .unwrap();
        assert_eq!(mgr.manifest().schema_version, 1);
        assert!(mgr.status().verified);
        assert!(verify_sha256(
            BUNDLED_ROUTE_A_SCRIPT.as_bytes(),
            &mgr.manifest().route_a_script.sha256
        ));
    }

    #[test]
    fn rejects_invalid_sha256() {
        assert!(!verify_sha256(b"tampered payload", "0000000000000000"));
    }
}
