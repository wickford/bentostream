pub mod hls_rewriter;
pub mod manifest;

use std::sync::Arc;
use std::time::Instant;

use anyhow::{anyhow, Result};
use chrono::Utc;
use tokio::sync::RwLock;

use crate::adblock::hls_rewriter::{
    analyze_and_strip_media_playlist, parse_master_variants, pick_matching_variant,
    rewrite_master_playlist,
};
use crate::adblock::manifest::ManifestManager;
use crate::models::{
    AdblockEvent, AdblockManifest, AdblockStats, AdblockStatusResponse, AppSettings,
    ExternalProxyConfig, ManifestStatus, PipelineProbeResult, StrategyKind,
};
use crate::twitch_gql::TwitchGqlClient;

const MAX_RECENT_EVENTS: usize = 40;

#[derive(Debug, Clone)]
pub struct AdblockEngine {
    manifest_mgr: Arc<RwLock<ManifestManager>>,
    stats: Arc<RwLock<AdblockStats>>,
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
    pub async fn fetch_proxied_master_playlist(
        &self,
        gql: &TwitchGqlClient,
        settings: &AppSettings,
        oauth_token: Option<&str>,
        channel: &str,
        proxy_base_url: &str,
    ) -> Result<String> {
        let manifest = self.active_manifest().await;
        let strategy = settings.active_strategy;

        {
            let mut s = self.stats.write().await;
            s.playlists_intercepted += 1;
            s.active_strategy = strategy;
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
                return Ok(rewrite_master_playlist(&raw, channel, proxy_base_url));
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
            // For ad-blocking strategies, intentionally omit user OAuth on spoofed embed/ios
            // token requests unless falling back to site_default, matching clean-token patterns.
            let use_oauth = if profile.player_type == "site" && profile.platform == "web" {
                oauth_token
            } else {
                None
            };

            match gql
                .fetch_playback_access_token(&manifest, channel, profile, use_oauth)
                .await
            {
                Ok(tok) if !tok.is_forbidden => {
                    match gql
                        .fetch_usher_master_playlist(&manifest, channel, &tok, settings.low_latency)
                        .await
                    {
                        Ok(master_m3u8) => {
                            self.record_event(
                                channel,
                                "master_loaded",
                                format!(
                                    "Loaded HLS master via profile '{}' ({})",
                                    profile.name,
                                    strategy.as_str()
                                ),
                            )
                            .await;
                            return Ok(rewrite_master_playlist(
                                &master_m3u8,
                                channel,
                                proxy_base_url,
                            ));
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
                return Ok(rewrite_master_playlist(&raw, channel, proxy_base_url));
            }
        }

        Err(last_err.unwrap_or_else(|| anyhow!("unable to load HLS stream for '{}'", channel)))
    }

    /// Fetches a media playlist, inspects for stitched ad segments, and applies
    /// either backup clean stream swapping or local segment stripping per strategy.
    pub async fn fetch_clean_media_playlist(
        &self,
        gql: &TwitchGqlClient,
        settings: &AppSettings,
        channel: &str,
        upstream_url: &str,
        quality: &str,
    ) -> Result<String> {
        let manifest = self.active_manifest().await;
        let strategy = settings.active_strategy;
        let raw_media = gql.fetch_text_url(upstream_url).await?;

        {
            let mut s = self.stats.write().await;
            s.media_playlists_rewritten += 1;
            s.active_strategy = strategy;
        }

        if matches!(strategy, StrategyKind::Passthrough) {
            return Ok(raw_media);
        }

        let analyzed =
            analyze_and_strip_media_playlist(&raw_media, &manifest.ad_detection, true);

        if !analyzed.ad_detected {
            return Ok(raw_media);
        }

        {
            let mut s = self.stats.write().await;
            s.ad_breaks_detected += 1;
        }

        // In AutoFailover or GqlClientSpoof, attempt fetching a clean backup stream variant first
        if matches!(
            strategy,
            StrategyKind::AutoFailover | StrategyKind::GqlClientSpoof
        ) {
            if let Some((backup_profile, clean_backup)) = self
                .try_backup_clean_media(gql, &manifest, settings, channel, quality)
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
                return Ok(clean_backup);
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

        Ok(analyzed.playlist)
    }

    async fn try_backup_clean_media(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        settings: &AppSettings,
        channel: &str,
        desired_quality: &str,
    ) -> Option<(String, String)> {
        for profile in &manifest.gql.backup_profiles {
            let Ok(tok) = gql
                .fetch_playback_access_token(manifest, channel, profile, None)
                .await
            else {
                continue;
            };
            if tok.is_forbidden {
                continue;
            }
            let Ok(master) = gql
                .fetch_usher_master_playlist(manifest, channel, &tok, settings.low_latency)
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
            if !check.ad_detected {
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
            .fetch_playback_access_token(&manifest, &clean_channel, &profile, None)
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
            .fetch_usher_master_playlist(&manifest, &clean_channel, &tok, settings.low_latency)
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
