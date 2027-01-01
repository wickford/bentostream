pub mod hls_rewriter;
pub mod manifest;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use chrono::Utc;
use tokio::sync::RwLock;

use crate::adblock::hls_rewriter::{
    analyze_and_strip_media_playlist, parse_master_variants, pick_matching_variant,
    promote_prefetch_segments, rewrite_master_playlist,
};
use crate::adblock::manifest::ManifestManager;
use crate::models::{
    AdblockEvent, AdblockManifest, AdblockStats, AdblockStatusResponse, AppSettings,
    ClientIntegrityRecord, ExternalProxyConfig, ManifestStatus, PipelineProbeResult, StrategyKind,
    TokenProfile, WebAuthSession,
};
use crate::twitch_gql::TwitchGqlClient;

const MAX_RECENT_EVENTS: usize = 40;
const BACKUP_CACHE_TTL: Duration = Duration::from_secs(25);
const CLEAN_MEDIA_TTL: Duration = Duration::from_secs(45);

#[derive(Debug, Clone)]
pub struct MasterPlaylistOutcome {
    pub playlist: String,
    pub restricted_bitrates: Vec<String>,
    pub used_turbo: bool,
}

#[derive(Debug, Clone)]
pub struct MediaPlaylistOutcome {
    pub playlist: String,
    pub ad_action: Option<String>,
    pub ad_break_duration_secs: Option<u32>,
    pub prefetch_promoted: usize,
}

#[derive(Debug, Clone)]
struct CachedBackup {
    profile_name: String,
    media_url: String,
    expires_at: Instant,
}

#[derive(Debug, Clone)]
struct CachedCleanMedia {
    playlist: String,
    saved_at: Instant,
}

#[derive(Debug, Clone)]
pub struct AdblockEngine {
    manifest_mgr: Arc<RwLock<ManifestManager>>,
    stats: Arc<RwLock<AdblockStats>>,
    backup_cache: Arc<RwLock<HashMap<(String, String), CachedBackup>>>,
    last_clean_media: Arc<RwLock<HashMap<(String, String), CachedCleanMedia>>>,
}

impl AdblockEngine {
    pub fn new(manifest_mgr: ManifestManager, initial_strategy: StrategyKind) -> Self {
        let stats = AdblockStats {
            active_strategy: initial_strategy,
            ..Default::default()
        };
        Self {
            manifest_mgr: Arc::new(RwLock::new(manifest_mgr)),
            stats: Arc::new(RwLock::new(stats)),
            backup_cache: Arc::new(RwLock::new(HashMap::new())),
            last_clean_media: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub async fn active_manifest(&self) -> AdblockManifest {
        self.manifest_mgr.read().await.manifest().clone()
    }

    pub async fn status_snapshot(&self, active_strategy: StrategyKind) -> AdblockStatusResponse {
        let mgr = self.manifest_mgr.read().await;
        let mut stats = self.stats.read().await.clone();
        stats.active_strategy = active_strategy;
        AdblockStatusResponse {
            manifest: mgr.manifest().clone(),
            status: mgr.status().clone(),
            stats,
        }
    }

    pub async fn check_manifest_update(
        &self,
        gql: &TwitchGqlClient,
        remote_url: &str,
    ) -> Result<ManifestStatus> {
        let mut mgr = self.manifest_mgr.write().await;
        mgr.check_for_update(gql.http(), remote_url).await
    }

    pub async fn load_verified_route_a_script(
        &self,
        gql: &TwitchGqlClient,
    ) -> Result<(String, String, bool)> {
        let mgr = self.manifest_mgr.read().await;
        mgr.load_verified_route_a_script(gql.http()).await
    }

    pub async fn reset_stats(&self, active_strategy: StrategyKind) {
        let mut s = self.stats.write().await;
        *s = AdblockStats {
            active_strategy,
            ..Default::default()
        };
        self.backup_cache.write().await.clear();
        self.last_clean_media.write().await.clear();
    }

    async fn record_event(&self, channel: &str, kind: &str, detail: String) {
        let mut s = self.stats.write().await;
        s.recent_events.insert(
            0,
            AdblockEvent {
                timestamp: Utc::now(),
                channel: channel.to_lowercase(),
                kind: kind.to_string(),
                detail,
            },
        );
        if s.recent_events.len() > MAX_RECENT_EVENTS {
            s.recent_events.truncate(MAX_RECENT_EVENTS);
        }
    }

    /// Fetches a master HLS playlist according to the active strategy and rewrites
    /// variant URIs so media playlists pass through the local BentoStream proxy.
    ///
    /// When an optional first-party Twitch website `auth-token` (`web_auth`) is configured:
    /// - If the account has Twitch Turbo, an authenticated `site` token is tried FIRST for
    ///   native zero-interruption ad-free playback + unlocked subscriber bitrates.
    /// - If anonymous playback hits `chansub.restricted_bitrates` (subscriber-only 1080p)
    ///   or forbidden status, an authenticated `site` fallback is attempted automatically.
    /// - Third-party Device Code OAuth tokens are NEVER forwarded here.
    pub async fn fetch_proxied_master_playlist(
        &self,
        gql: &TwitchGqlClient,
        settings: &AppSettings,
        channel: &str,
        proxy_base_url: &str,
        codecs_override: Option<&str>,
        web_auth: Option<&WebAuthSession>,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<MasterPlaylistOutcome> {
        let manifest = self.active_manifest().await;
        let strategy = settings.active_strategy;

        {
            let mut s = self.stats.write().await;
            s.playlists_intercepted += 1;
            s.active_strategy = strategy;
        }

        // First-party Twitch Turbo fast path (native ad-free + sub bitrates via web auth-token)
        if let Some(wa) = web_auth.filter(|w| w.has_turbo && !w.auth_token.is_empty()) {
            let turbo_profile = TokenProfile {
                name: "web_turbo".to_string(),
                platform: "web".to_string(),
                player_type: "site".to_string(),
                client_id: None,
            };
            if let Ok(tok) = gql
                .fetch_playback_access_token(
                    &manifest,
                    channel,
                    &turbo_profile,
                    Some(&wa.auth_token),
                    integrity,
                )
                .await
            {
                if !tok.is_forbidden {
                    if let Ok(master_m3u8) = gql
                        .fetch_usher_master_playlist(
                            &manifest,
                            channel,
                            &tok,
                            settings.low_latency,
                            codecs_override,
                        )
                        .await
                    {
                        self.record_event(
                            channel,
                            "turbo_master",
                            format!(
                                "Loaded native Twitch Turbo master via @{} (hide_ads={:?})",
                                wa.login, tok.hide_ads
                            ),
                        )
                        .await;
                        return Ok(MasterPlaylistOutcome {
                            playlist: rewrite_master_playlist(
                                &master_m3u8,
                                channel,
                                proxy_base_url,
                            ),
                            restricted_bitrates: tok.restricted_bitrates,
                            used_turbo: true,
                        });
                    }
                }
            }
        }

        // Strategy: External TTV Proxy first (or failover)
        if matches!(strategy, StrategyKind::ExternalTtvProxy) {
            if let Some((proxy_name, raw)) =
                self.try_external_proxies(gql, &manifest, settings, channel).await
            {
                {
                    let mut s = self.stats.write().await;
                    s.external_proxy_hits += 1;
                }
                self.record_event(
                    channel,
                    "external_proxy",
                    format!("Served clean master playlist via {}", proxy_name),
                )
                .await;
                return Ok(MasterPlaylistOutcome {
                    playlist: rewrite_master_playlist(&raw, channel, proxy_base_url),
                    restricted_bitrates: vec![],
                    used_turbo: false,
                });
            }
        }

        // Primary profiles selection based on strategy
        let profiles = match strategy {
            StrategyKind::Passthrough => {
                let mut site_only: Vec<_> = manifest
                    .gql
                    .primary_profiles
                    .iter()
                    .filter(|p| p.player_type == "site" && p.platform == "web")
                    .cloned()
                    .collect();
                if site_only.is_empty() {
                    site_only = manifest.gql.primary_profiles.clone();
                }
                site_only
            }
            _ => manifest.gql.primary_profiles.clone(),
        };

        let mut last_err = None;
        for profile in &profiles {
            // Never forward third-party Device Code OAuth tokens to Twitch's first-party GQL Client-ID.
            match gql
                .fetch_playback_access_token(&manifest, channel, profile, None, integrity)
                .await
            {
                Ok(mut tok) if !tok.is_forbidden => {
                    // If anonymous playback has subscriber-restricted bitrates and the user has
                    // configured a first-party web auth-token, upgrade to an authenticated token
                    // so sub-only 1080p/Source qualities unlock seamlessly.
                    if !tok.restricted_bitrates.is_empty() {
                        if let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) {
                            let auth_profile = TokenProfile {
                                name: "web_sub_unlock".to_string(),
                                platform: "web".to_string(),
                                player_type: "site".to_string(),
                                client_id: None,
                            };
                            if let Ok(auth_tok) = gql
                                .fetch_playback_access_token(
                                    &manifest,
                                    channel,
                                    &auth_profile,
                                    Some(&wa.auth_token),
                                    integrity,
                                )
                                .await
                            {
                                if !auth_tok.is_forbidden
                                    && auth_tok.restricted_bitrates.len()
                                        < tok.restricted_bitrates.len()
                                {
                                    tok = auth_tok;
                                }
                            }
                        }
                    }

                    match gql
                        .fetch_usher_master_playlist(
                            &manifest,
                            channel,
                            &tok,
                            settings.low_latency,
                            codecs_override,
                        )
                        .await
                    {
                        Ok(master_m3u8) => {
                            self.record_event(
                                channel,
                                "master_loaded",
                                format!(
                                    "Loaded HLS master via profile '{}' ({})",
                                    tok.profile_name,
                                    strategy.as_str()
                                ),
                            )
                            .await;
                            return Ok(MasterPlaylistOutcome {
                                playlist: rewrite_master_playlist(
                                    &master_m3u8,
                                    channel,
                                    proxy_base_url,
                                ),
                                restricted_bitrates: tok.restricted_bitrates,
                                used_turbo: tok.hide_ads.unwrap_or(false)
                                    && web_auth.map(|w| w.has_turbo).unwrap_or(false),
                            });
                        }
                        Err(e) => {
                            last_err = Some(e);
                        }
                    }
                }
                Ok(tok) => {
                    last_err = Some(anyhow!(
                        "token forbidden ({:?}) for profile {}",
                        tok.forbidden_reason,
                        profile.name
                    ));
                }
                Err(e) => {
                    last_err = Some(e);
                }
            }
        }

        // Authenticated web auth-token fallback for sub-only streams when anonymous failed
        if let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) {
            let sub_profile = TokenProfile {
                name: "web_auth_fallback".to_string(),
                platform: "web".to_string(),
                player_type: "site".to_string(),
                client_id: None,
            };
            if let Ok(tok) = gql
                .fetch_playback_access_token(
                    &manifest,
                    channel,
                    &sub_profile,
                    Some(&wa.auth_token),
                    integrity,
                )
                .await
            {
                if !tok.is_forbidden {
                    if let Ok(master_m3u8) = gql
                        .fetch_usher_master_playlist(
                            &manifest,
                            channel,
                            &tok,
                            settings.low_latency,
                            codecs_override,
                        )
                        .await
                    {
                        self.record_event(
                            channel,
                            "web_auth_fallback",
                            format!("Loaded master playlist via first-party @{}", wa.login),
                        )
                        .await;
                        return Ok(MasterPlaylistOutcome {
                            playlist: rewrite_master_playlist(
                                &master_m3u8,
                                channel,
                                proxy_base_url,
                            ),
                            restricted_bitrates: tok.restricted_bitrates,
                            used_turbo: wa.has_turbo,
                        });
                    }
                }
            }
        }

        // Last resort in AutoFailover: try enabled external proxies if GQL failed
        if matches!(strategy, StrategyKind::AutoFailover) {
            if let Some((proxy_name, raw)) =
                self.try_external_proxies(gql, &manifest, settings, channel).await
            {
                let mut s = self.stats.write().await;
                s.external_proxy_hits += 1;
                drop(s);
                self.record_event(
                    channel,
                    "external_proxy_failover",
                    format!("Failover master playlist via {}", proxy_name),
                )
                .await;
                return Ok(MasterPlaylistOutcome {
                    playlist: rewrite_master_playlist(&raw, channel, proxy_base_url),
                    restricted_bitrates: vec![],
                    used_turbo: false,
                });
            }
        }

        Err(last_err.unwrap_or_else(|| anyhow!("unable to load HLS stream for '{}'", channel)))
    }

    /// Fetches a media playlist, inspects for stitched ad segments, applies cached backup
    /// clean-stream swapping or local segment stripping per strategy, and promotes clean
    /// `#EXT-X-TWITCH-PREFETCH` live-edge hints when true low-latency prefetch is enabled.
    pub async fn fetch_clean_media_playlist(
        &self,
        gql: &TwitchGqlClient,
        settings: &AppSettings,
        channel: &str,
        upstream_url: &str,
        quality: &str,
        proxy_base_url: &str,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<MediaPlaylistOutcome> {
        let manifest = self.active_manifest().await;
        let strategy = settings.active_strategy;
        let raw_media = gql.fetch_text_url(upstream_url).await?;
        let cache_key = (channel.to_lowercase(), quality.to_lowercase());
        let enable_prefetch = settings.low_latency && settings.prefetch_low_latency;

        {
            let mut s = self.stats.write().await;
            s.media_playlists_rewritten += 1;
            s.active_strategy = strategy;
        }

        if matches!(strategy, StrategyKind::Passthrough) {
            if enable_prefetch {
                let (promoted, urls) = promote_prefetch_segments(&raw_media, proxy_base_url);
                if !urls.is_empty() {
                    self.stats.write().await.prefetch_segments_promoted += urls.len() as u64;
                }
                return Ok(MediaPlaylistOutcome {
                    playlist: promoted,
                    ad_action: None,
                    ad_break_duration_secs: None,
                    prefetch_promoted: urls.len(),
                });
            }
            return Ok(MediaPlaylistOutcome {
                playlist: raw_media,
                ad_action: None,
                ad_break_duration_secs: None,
                prefetch_promoted: 0,
            });
        }

        let analyzed =
            analyze_and_strip_media_playlist(&raw_media, &manifest.ad_detection, true);

        if !analyzed.ad_detected {
            // Save clean playlist snapshot so we can avoid 0-segment stalls if a future break strips all segments
            if analyzed.live_segments_remaining > 0 {
                let mut cache = self.last_clean_media.write().await;
                if cache.len() > 24 {
                    cache.retain(|_, v| v.saved_at.elapsed() < CLEAN_MEDIA_TTL);
                }
                cache.insert(
                    cache_key,
                    CachedCleanMedia {
                        playlist: raw_media.clone(),
                        saved_at: Instant::now(),
                    },
                );
            }

            if enable_prefetch {
                let (promoted, urls) = promote_prefetch_segments(&raw_media, proxy_base_url);
                if !urls.is_empty() {
                    self.stats.write().await.prefetch_segments_promoted += urls.len() as u64;
                }
                return Ok(MediaPlaylistOutcome {
                    playlist: promoted,
                    ad_action: None,
                    ad_break_duration_secs: None,
                    prefetch_promoted: urls.len(),
                });
            }

            return Ok(MediaPlaylistOutcome {
                playlist: raw_media,
                ad_action: None,
                ad_break_duration_secs: None,
                prefetch_promoted: 0,
            });
        }

        {
            let mut s = self.stats.write().await;
            s.ad_breaks_detected += 1;
        }

        // In AutoFailover or GqlClientSpoof, attempt fetching a clean backup stream variant first
        // (reusing the cached backup media URL for 25s during an active ad break).
        if matches!(
            strategy,
            StrategyKind::AutoFailover | StrategyKind::GqlClientSpoof
        ) {
            if let Some((backup_profile, clean_backup)) = self
                .try_backup_clean_media(gql, &manifest, settings, channel, quality, integrity)
                .await
            {
                {
                    let mut s = self.stats.write().await;
                    s.backup_swaps += 1;
                }
                self.record_event(
                    channel,
                    "backup_swap",
                    format!(
                        "Detected ad markers ({}); swapped to clean '{}' backup stream",
                        analyzed.markers_matched.join(", "),
                        backup_profile
                    ),
                )
                .await;
                return Ok(MediaPlaylistOutcome {
                    playlist: clean_backup,
                    ad_action: Some(format!("backup:{}", backup_profile)),
                    ad_break_duration_secs: analyzed.ad_break_duration_secs,
                    prefetch_promoted: 0,
                });
            }
        }

        // Local HLS strip fallback (or primary for LocalHlsStrip strategy)
        if analyzed.ad_segments_removed > 0 {
            let mut s = self.stats.write().await;
            s.ad_segments_stripped += analyzed.ad_segments_removed as u64;
        }
        self.record_event(
            channel,
            "ad_stripped",
            format!(
                "Stripped {} stitched ad segment(s) [{}]",
                analyzed.ad_segments_removed,
                analyzed.markers_matched.join(", ")
            ),
        )
        .await;

        // Avoid serving a 0-segment broken playlist during full pre-roll/mid-roll breaks
        // when we have a recent clean playlist snapshot in memory.
        let final_playlist = if analyzed.live_segments_remaining == 0 {
            let cached_clean = {
                let guard = self.last_clean_media.read().await;
                guard
                    .get(&cache_key)
                    .filter(|c| c.saved_at.elapsed() < CLEAN_MEDIA_TTL)
                    .map(|c| c.playlist.clone())
            };
            cached_clean.unwrap_or(analyzed.playlist)
        } else {
            analyzed.playlist
        };

        Ok(MediaPlaylistOutcome {
            playlist: final_playlist,
            ad_action: Some("stripped".to_string()),
            ad_break_duration_secs: analyzed.ad_break_duration_secs,
            prefetch_promoted: 0,
        })
    }

    async fn try_backup_clean_media(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        settings: &AppSettings,
        channel: &str,
        desired_quality: &str,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Option<(String, String)> {
        let key = (channel.to_lowercase(), desired_quality.to_lowercase());

        // Fast path: reuse cached clean backup variant URL for 25s during an ongoing ad break
        let cached = {
            let guard = self.backup_cache.read().await;
            guard
                .get(&key)
                .filter(|c| Instant::now() < c.expires_at)
                .cloned()
        };
        if let Some(entry) = cached {
            if let Ok(backup_media) = gql.fetch_text_url(&entry.media_url).await {
                let check = analyze_and_strip_media_playlist(
                    &backup_media,
                    &manifest.ad_detection,
                    false,
                );
                if !check.ad_detected && check.live_segments_remaining > 0 {
                    return Some((entry.profile_name, backup_media));
                }
            }
            // Cached backup expired or picked up an ad — evict and re-resolve below
            self.backup_cache.write().await.remove(&key);
        }

        for profile in &manifest.gql.backup_profiles {
            let Ok(tok) = gql
                .fetch_playback_access_token(manifest, channel, profile, None, integrity)
                .await
            else {
                continue;
            };
            if tok.is_forbidden {
                continue;
            }
            // Use safe H.264 for clean backup failover streams so any GPU decodes seamlessly
            let Ok(master) = gql
                .fetch_usher_master_playlist(
                    manifest,
                    channel,
                    &tok,
                    settings.low_latency,
                    Some("h264"),
                )
                .await
            else {
                continue;
            };
            let variants = parse_master_variants(&master);
            let Some(chosen) = pick_matching_variant(&variants, desired_quality) else {
                continue;
            };
            let Ok(backup_media) = gql.fetch_text_url(&chosen.url).await else {
                continue;
            };
            let check =
                analyze_and_strip_media_playlist(&backup_media, &manifest.ad_detection, false);
            if !check.ad_detected && check.live_segments_remaining > 0 {
                let mut guard = self.backup_cache.write().await;
                if guard.len() > 24 {
                    guard.retain(|_, v| Instant::now() < v.expires_at);
                }
                guard.insert(
                    key,
                    CachedBackup {
                        profile_name: profile.name.clone(),
                        media_url: chosen.url.clone(),
                        expires_at: Instant::now() + BACKUP_CACHE_TTL,
                    },
                );
                return Some((profile.name.clone(), backup_media));
            }
        }
        None
    }

    async fn try_external_proxies(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        settings: &AppSettings,
        channel: &str,
    ) -> Option<(String, String)> {
        let mut candidates: Vec<ExternalProxyConfig> = settings
            .custom_proxies
            .iter()
            .chain(manifest.external_proxies.iter())
            .filter(|p| p.enabled && !p.url_template.trim().is_empty())
            .cloned()
            .collect();
        candidates.sort_by_key(|p| p.priority);

        for proxy in candidates {
            let url = proxy
                .url_template
                .replace("{channel}", &channel.to_lowercase());
            if let Ok(body) = gql.fetch_text_url(&url).await {
                if body.contains("#EXTM3U") {
                    return Some((proxy.name, body));
                }
            }
        }
        None
    }

    /// Phase 0 Feasibility Pipeline Probe: tests live GQL PlaybackAccessToken,
    /// Usher master playlist ladder, and media playlist ad-marker inspection.
    pub async fn run_pipeline_probe(
        &self,
        gql: &TwitchGqlClient,
        settings: &AppSettings,
        channel: &str,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> PipelineProbeResult {
        let manifest = self.active_manifest().await;
        let started = Instant::now();
        let clean_channel = channel.trim().to_lowercase();

        let profile = match manifest.gql.primary_profiles.first() {
            Some(p) => p.clone(),
            None => {
                return PipelineProbeResult {
                    channel: clean_channel,
                    gql_latency_ms: 0,
                    token_profile_used: None,
                    hide_ads: None,
                    adblock_flag: None,
                    is_forbidden: false,
                    forbidden_reason: None,
                    master_playlist_ok: false,
                    qualities: vec![],
                    media_playlist_ok: false,
                    total_segments: 0,
                    ad_markers_found: vec![],
                    sample_lines: vec![],
                    error: Some("no primary GQL token profiles configured".to_string()),
                }
            }
        };

        let tok = match gql
            .fetch_playback_access_token(&manifest, &clean_channel, &profile, None, integrity)
            .await
        {
            Ok(t) => t,
            Err(e) => {
                return PipelineProbeResult {
                    channel: clean_channel,
                    gql_latency_ms: started.elapsed().as_millis() as u64,
                    token_profile_used: Some(profile.name),
                    hide_ads: None,
                    adblock_flag: None,
                    is_forbidden: false,
                    forbidden_reason: None,
                    master_playlist_ok: false,
                    qualities: vec![],
                    media_playlist_ok: false,
                    total_segments: 0,
                    ad_markers_found: vec![],
                    sample_lines: vec![],
                    error: Some(e.to_string()),
                };
            }
        };

        let gql_latency_ms = started.elapsed().as_millis() as u64;

        let master = match gql
            .fetch_usher_master_playlist(&manifest, &clean_channel, &tok, settings.low_latency, None)
            .await
        {
            Ok(m) => m,
            Err(e) => {
                return PipelineProbeResult {
                    channel: clean_channel,
                    gql_latency_ms,
                    token_profile_used: Some(tok.profile_name),
                    hide_ads: tok.hide_ads,
                    adblock_flag: tok.adblock,
                    is_forbidden: tok.is_forbidden,
                    forbidden_reason: tok.forbidden_reason,
                    master_playlist_ok: false,
                    qualities: vec![],
                    media_playlist_ok: false,
                    total_segments: 0,
                    ad_markers_found: vec![],
                    sample_lines: vec![],
                    error: Some(e.to_string()),
                };
            }
        };

        let variants = parse_master_variants(&master);
        let qualities = variants.iter().map(|v| v.option.clone()).collect();

        if let Some(first) = variants.first() {
            match gql.fetch_text_url(&first.url).await {
                Ok(media) => {
                    let analyzed =
                        analyze_and_strip_media_playlist(&media, &manifest.ad_detection, false);
                    let sample_lines = media
                        .lines()
                        .take(14)
                        .map(|s| s.to_string())
                        .collect();

                    PipelineProbeResult {
                        channel: clean_channel,
                        gql_latency_ms,
                        token_profile_used: Some(tok.profile_name),
                        hide_ads: tok.hide_ads,
                        adblock_flag: tok.adblock,
                        is_forbidden: tok.is_forbidden,
                        forbidden_reason: tok.forbidden_reason,
                        master_playlist_ok: true,
                        qualities,
                        media_playlist_ok: true,
                        total_segments: analyzed.total_segments,
                        ad_markers_found: analyzed.markers_matched,
                        sample_lines,
                        error: None,
                    }
                }
                Err(e) => PipelineProbeResult {
                    channel: clean_channel,
                    gql_latency_ms,
                    token_profile_used: Some(tok.profile_name),
                    hide_ads: tok.hide_ads,
                    adblock_flag: tok.adblock,
                    is_forbidden: tok.is_forbidden,
                    forbidden_reason: tok.forbidden_reason,
                    master_playlist_ok: true,
                    qualities,
                    media_playlist_ok: false,
                    total_segments: 0,
                    ad_markers_found: vec![],
                    sample_lines: vec![],
                    error: Some(e.to_string()),
                },
            }
        } else {
            PipelineProbeResult {
                channel: clean_channel,
                gql_latency_ms,
                token_profile_used: Some(tok.profile_name),
                hide_ads: tok.hide_ads,
                adblock_flag: tok.adblock,
                is_forbidden: tok.is_forbidden,
                forbidden_reason: tok.forbidden_reason,
                master_playlist_ok: true,
                qualities,
                media_playlist_ok: false,
                total_segments: 0,
                ad_markers_found: vec![],
                sample_lines: vec![],
                error: Some("no playable variants parsed from master playlist".to_string()),
            }
        }
    }
}
