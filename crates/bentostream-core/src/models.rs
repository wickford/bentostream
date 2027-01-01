use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum StrategyKind {
    #[default]
    AutoFailover,
    LocalHlsStrip,
    GqlClientSpoof,
    ExternalTtvProxy,
    Passthrough,
}

impl StrategyKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            StrategyKind::AutoFailover => "auto_failover",
            StrategyKind::LocalHlsStrip => "local_hls_strip",
            StrategyKind::GqlClientSpoof => "gql_client_spoof",
            StrategyKind::ExternalTtvProxy => "external_ttv_proxy",
            StrategyKind::Passthrough => "passthrough",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub color: String,
    pub collapsed: bool,
    pub order: i32,
    pub channels: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderStore {
    pub version: u32,
    pub folders: Vec<Folder>,
    pub unfiled_channels: Vec<String>,
    pub pinned_channels: Vec<String>,
    pub show_offline: bool,
    pub updated_at: DateTime<Utc>,
}

impl Default for FolderStore {
    fn default() -> Self {
        Self {
            version: 1,
            folders: vec![
                Folder {
                    id: "favorites".to_string(),
                    name: "Favorites".to_string(),
                    color: "vermilion".to_string(),
                    collapsed: false,
                    order: 0,
                    channels: vec!["jynxzi".to_string(), "caedrel".to_string(), "lirik".to_string()],
                },
                Folder {
                    id: "fps-esports".to_string(),
                    name: "FPS & Competitive".to_string(),
                    color: "amber".to_string(),
                    collapsed: false,
                    order: 1,
                    channels: vec!["shroud".to_string(), "tarik".to_string(), "summit1g".to_string()],
                },
                Folder {
                    id: "dev-tech".to_string(),
                    name: "Dev & Tech".to_string(),
                    color: "matcha".to_string(),
                    collapsed: false,
                    order: 2,
                    channels: vec!["theprimeagen".to_string(), "piratesoftware".to_string()],
                },
            ],
            unfiled_channels: vec!["zackrawrr".to_string()],
            pinned_channels: vec![],
            show_offline: true,
            updated_at: Utc::now(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExternalProxyConfig {
    pub name: String,
    pub url_template: String,
    pub enabled: bool,
    pub priority: u32,
}

fn default_true() -> bool {
    true
}

fn default_bento_layout() -> String {
    "grid".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    pub active_strategy: StrategyKind,
    pub remote_manifest_url: String,
    pub auto_update_rules: bool,
    pub twitch_client_id: Option<String>,
    pub low_latency: bool,
    pub prefer_native_chat: bool,
    pub route_a_inject_script: bool,
    pub custom_proxies: Vec<ExternalProxyConfig>,
    #[serde(default = "default_true")]
    pub watch_streak_tracking: bool,
    #[serde(default = "default_true")]
    pub auto_sync_rewards_panel: bool,
    #[serde(default = "default_bento_layout")]
    pub bento_layout: String,
    #[serde(default = "default_true")]
    pub auto_downgrade_unfocused: bool,
    #[serde(default)]
    pub audio_follows_focus: bool,
    #[serde(default = "default_true")]
    pub chat_backfill_enabled: bool,
    #[serde(default = "default_true")]
    pub live_notifications_enabled: bool,
    #[serde(default = "default_true")]
    pub live_notifications_sound: bool,
    #[serde(default)]
    pub live_notifications_folders: Vec<String>,
    #[serde(default = "default_true")]
    pub auto_switch_on_offline: bool,
    #[serde(default = "default_true")]
    pub auto_follow_raids: bool,
    #[serde(default = "default_true")]
    pub auto_claim_channel_points: bool,
    #[serde(default = "default_true")]
    pub auto_claim_drops: bool,
    #[serde(default)]
    pub prefetch_low_latency: bool,
    #[serde(default = "default_true")]
    pub ll_parts_origin: bool,
    #[serde(default = "default_true")]
    pub auto_claim_moments: bool,
    #[serde(default = "default_true")]
    pub mention_notifications_enabled: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            active_strategy: StrategyKind::AutoFailover,
            remote_manifest_url:
                "https://raw.githubusercontent.com/wickford/bentostream/main/rules/adblock-manifest.json"
                    .to_string(),
            auto_update_rules: true,
            twitch_client_id: None,
            low_latency: true,
            prefer_native_chat: true,
            route_a_inject_script: true,
            custom_proxies: vec![],
            watch_streak_tracking: true,
            auto_sync_rewards_panel: true,
            bento_layout: "grid".to_string(),
            auto_downgrade_unfocused: true,
            audio_follows_focus: false,
            chat_backfill_enabled: true,
            live_notifications_enabled: true,
            live_notifications_sound: true,
            live_notifications_folders: vec![],
            auto_switch_on_offline: true,
            auto_follow_raids: true,
            auto_claim_channel_points: true,
            auto_claim_drops: true,
            prefetch_low_latency: false,
            ll_parts_origin: true,
            auto_claim_moments: true,
            mention_notifications_enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthSession {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
    pub user_id: String,
    pub login: String,
    pub display_name: String,
    pub profile_image_url: Option<String>,
    pub scopes: Vec<String>,
    pub obtained_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicAuthSession {
    pub user_id: String,
    pub login: String,
    pub display_name: String,
    pub profile_image_url: Option<String>,
    pub scopes: Vec<String>,
    pub obtained_at: DateTime<Utc>,
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub needs_reauth: bool,
}

impl From<&AuthSession> for PublicAuthSession {
    fn from(s: &AuthSession) -> Self {
        Self {
            user_id: s.user_id.clone(),
            login: s.login.clone(),
            display_name: s.display_name.clone(),
            profile_image_url: s.profile_image_url.clone(),
            scopes: s.scopes.clone(),
            obtained_at: s.obtained_at,
            expires_at: s.expires_at,
            needs_reauth: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenProfile {
    pub name: String,
    pub platform: String,
    pub player_type: String,
    pub client_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GqlConfig {
    pub endpoint: String,
    pub usher_base: String,
    pub client_id: String,
    pub player_version: String,
    pub supported_codecs: String,
    pub primary_profiles: Vec<TokenProfile>,
    pub backup_profiles: Vec<TokenProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdDetectionRules {
    pub daterange_classes: Vec<String>,
    pub daterange_markers: Vec<String>,
    pub extinf_markers: Vec<String>,
    pub segment_url_markers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RouteAScriptRef {
    pub url: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdblockManifest {
    pub schema_version: u32,
    pub version: String,
    pub updated_at: String,
    pub default_strategy: StrategyKind,
    pub gql: GqlConfig,
    pub ad_detection: AdDetectionRules,
    pub external_proxies: Vec<ExternalProxyConfig>,
    pub route_a_script: RouteAScriptRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestStatus {
    pub version: String,
    pub source: String,
    pub sha256: String,
    pub verified: bool,
    pub updated_at: String,
    pub remote_url: String,
    pub last_checked_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdblockEvent {
    pub timestamp: DateTime<Utc>,
    pub channel: String,
    pub kind: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AdblockStats {
    pub playlists_intercepted: u64,
    pub media_playlists_rewritten: u64,
    pub ad_breaks_detected: u64,
    pub ad_segments_stripped: u64,
    pub backup_swaps: u64,
    pub external_proxy_hits: u64,
    #[serde(default)]
    pub prefetch_segments_promoted: u64,
    pub active_strategy: StrategyKind,
    pub recent_events: Vec<AdblockEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdblockStatusResponse {
    pub manifest: AdblockManifest,
    pub status: ManifestStatus,
    pub stats: AdblockStats,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveStreamInfo {
    pub id: String,
    pub title: String,
    pub viewers_count: u64,
    pub started_at: String,
    pub game_name: String,
    #[serde(default)]
    pub game_id: Option<String>,
    pub preview_image_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelStatus {
    pub id: String,
    pub login: String,
    pub display_name: String,
    pub profile_image_url: Option<String>,
    pub description: Option<String>,
    pub is_live: bool,
    pub stream: Option<LiveStreamInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelPointsCustomReward {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub cost: u64,
    pub is_enabled: bool,
    pub is_paused: bool,
    pub is_in_stock: bool,
    pub is_user_input_required: bool,
    pub background_color: Option<String>,
    pub cooldown_expires_at: Option<String>,
    pub image_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelPointsAutomaticReward {
    pub id: String,
    pub reward_type: String,
    pub cost: u64,
    pub default_cost: u64,
    pub is_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommunityGoalItem {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    pub is_in_stock: bool,
    pub points_contributed: u64,
    pub amount_needed: u64,
    pub per_stream_user_maximum_contribution: u64,
    pub status: String,
    #[serde(default)]
    pub background_color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelPointsInfo {
    pub channel_id: String,
    pub login: String,
    pub points_name: String,
    pub is_enabled: bool,
    pub image_url: Option<String>,
    pub custom_rewards: Vec<ChannelPointsCustomReward>,
    pub automatic_rewards: Vec<ChannelPointsAutomaticReward>,
    #[serde(default)]
    pub community_goals: Vec<CommunityGoalItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchHeartbeatChannelReq {
    pub login: String,
    pub channel_id: String,
    pub broadcast_id: String,
    #[serde(default)]
    pub game_name: Option<String>,
    #[serde(default)]
    pub game_id: Option<String>,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub hidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchSessionStatus {
    pub login: String,
    pub channel_id: String,
    pub broadcast_id: String,
    pub minutes_watched: u32,
    pub streak_eligible: bool,
    pub streak_minutes_remaining: u32,
    pub next_orb_in_minutes: u32,
    pub orb_due: bool,
    pub last_heartbeat_at: Option<DateTime<Utc>>,
    pub last_http_status: Option<u16>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchTrackerSnapshot {
    pub enabled: bool,
    pub authenticated: bool,
    pub spade_url: String,
    pub max_concurrent_channels: usize,
    pub active_channels: Vec<String>,
    pub total_heartbeats_sent: u64,
    pub sessions: Vec<WatchSessionStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QualityOption {
    pub name: String,
    pub resolution: Option<String>,
    pub bandwidth: Option<u64>,
    pub codecs: Option<String>,
    pub frame_rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PipelineProbeResult {
    pub channel: String,
    pub gql_latency_ms: u64,
    pub token_profile_used: Option<String>,
    pub hide_ads: Option<bool>,
    pub adblock_flag: Option<bool>,
    pub is_forbidden: bool,
    pub forbidden_reason: Option<String>,
    pub master_playlist_ok: bool,
    pub qualities: Vec<QualityOption>,
    pub media_playlist_ok: bool,
    pub total_segments: usize,
    pub ad_markers_found: Vec<String>,
    pub sample_lines: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceAuthStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceAuthPollResult {
    pub status: String,
    pub session: Option<PublicAuthSession>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmoteItem {
    pub code: String,
    pub url: String,
    pub provider: String,
    pub animated: bool,
    pub zero_width: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmoteBundle {
    pub channel_id: String,
    pub emotes: Vec<EmoteItem>,
    pub counts: EmoteCounts,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct EmoteCounts {
    pub seven_tv: usize,
    pub bttv: usize,
    pub ffz: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthResponse {
    pub status: String,
    pub version: String,
    pub proxy_port: u16,
    pub data_dir: String,
    pub active_strategy: StrategyKind,
    pub manifest_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VodItem {
    pub id: String,
    pub title: String,
    pub length_seconds: u64,
    pub view_count: u64,
    pub published_at: String,
    pub thumbnail_url: Option<String>,
    pub game_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClipQuality {
    pub quality: String,
    pub frame_rate: f64,
    pub playback_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClipItem {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub duration_seconds: u64,
    pub view_count: u64,
    pub created_at: String,
    pub thumbnail_url: Option<String>,
    pub curator_name: String,
    pub game_name: String,
    pub qualities: Vec<ClipQuality>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelArchiveResponse {
    pub login: String,
    pub vods: Vec<VodItem>,
    pub clips: Vec<ClipItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentMessagesResponse {
    pub channel: String,
    pub messages: Vec<String>,
}

/// Optional first-party Twitch web `auth-token` cookie session stored locally (0600 on Unix).
/// Never serialized to the frontend; only `PublicWebAuthSession` is exposed over HTTP.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebAuthSession {
    pub auth_token: String,
    pub user_id: String,
    pub login: String,
    pub display_name: String,
    #[serde(default)]
    pub has_turbo: bool,
    #[serde(default)]
    pub has_prime: bool,
    pub verified_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicWebAuthSession {
    pub connected: bool,
    pub user_id: Option<String>,
    pub login: Option<String>,
    pub display_name: Option<String>,
    pub has_turbo: bool,
    pub has_prime: bool,
    pub verified_at: Option<DateTime<Utc>>,
}

impl PublicWebAuthSession {
    pub fn disconnected() -> Self {
        Self {
            connected: false,
            user_id: None,
            login: None,
            display_name: None,
            has_turbo: false,
            has_prime: false,
            verified_at: None,
        }
    }
}

impl From<&WebAuthSession> for PublicWebAuthSession {
    fn from(s: &WebAuthSession) -> Self {
        Self {
            connected: true,
            user_id: Some(s.user_id.clone()),
            login: Some(s.login.clone()),
            display_name: Some(s.display_name.clone()),
            has_turbo: s.has_turbo,
            has_prime: s.has_prime,
            verified_at: Some(s.verified_at),
        }
    }
}

/// Cached Twitch Kasada/KPSDK `Client-Integrity` token minted by BentoStream's hidden WebView.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientIntegrityRecord {
    pub token: String,
    pub device_id: String,
    pub user_agent: String,
    /// Unix epoch milliseconds when the token expires.
    pub expires_at_ms: i64,
    pub obtained_at: DateTime<Utc>,
}

impl ClientIntegrityRecord {
    /// Returns true if the token has at least 90 seconds of remaining validity.
    pub fn is_fresh(&self) -> bool {
        let now_ms = Utc::now().timestamp_millis();
        !self.token.trim().is_empty() && self.expires_at_ms > now_ms + 90_000
    }

    pub fn remaining_seconds(&self) -> i64 {
        ((self.expires_at_ms - Utc::now().timestamp_millis()) / 1000).max(0)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicClientIntegrityStatus {
    pub has_token: bool,
    pub valid: bool,
    pub expires_at_ms: Option<i64>,
    pub remaining_seconds: i64,
    pub device_id_prefix: Option<String>,
    pub obtained_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub is_bad_bot: Option<bool>,
    #[serde(default)]
    pub bot_check_detail: Option<String>,
}

/// Inspects a Twitch `Client-Integrity` token (PASETO `v4.public.<b64>` or JWT `hdr.payload.sig`)
/// for the `is_bad_bot` claim without exposing or logging the raw token.
pub fn inspect_integrity_bot_flag(token: &str) -> Option<bool> {
    use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
    use base64::Engine;

    let trimmed = token.trim();
    if trimmed.is_empty() {
        return None;
    }

    let parts: Vec<&str> = trimmed.split('.').collect();
    // PASETO v4.public.<payload+sig> places payload in segment 2; standard JWT uses segment 1.
    let candidates: Vec<&str> = match parts.len() {
        n if n >= 3 => vec![parts[2], parts[1]],
        2 => vec![parts[1], parts[0]],
        _ => vec![trimmed],
    };

    for seg in candidates {
        let clean_seg = seg.trim_end_matches('=');
        let decoded = URL_SAFE_NO_PAD
            .decode(clean_seg)
            .or_else(|_| STANDARD_NO_PAD.decode(clean_seg))
            .ok();
        let Some(bytes) = decoded else {
            continue;
        };
        let lossy = String::from_utf8_lossy(&bytes);
        if let Some(flag) = extract_is_bad_bot_from_text(&lossy) {
            return Some(flag);
        }
    }

    None
}

fn extract_is_bad_bot_from_text(text: &str) -> Option<bool> {
    // Try balanced JSON object extraction first (handles PASETO payloads with trailing binary Ed25519 signature).
    if let Some(start) = text.find('{') {
        let slice = &text[start..];
        let mut depth = 0i32;
        let mut in_str = false;
        let mut escape = false;
        let mut end_idx = None;
        for (i, ch) in slice.char_indices() {
            if in_str {
                if escape {
                    escape = false;
                } else if ch == '\\' {
                    escape = true;
                } else if ch == '"' {
                    in_str = false;
                }
                continue;
            }
            match ch {
                '"' => in_str = true,
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        end_idx = Some(i + ch.len_utf8());
                        break;
                    }
                }
                _ => {}
            }
        }
        if let Some(end) = end_idx {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&slice[..end]) {
                if let Some(raw) = val.get("is_bad_bot") {
                    if let Some(b) = raw.as_bool() {
                        return Some(b);
                    }
                    if let Some(s) = raw.as_str() {
                        let lower = s.trim().to_ascii_lowercase();
                        if lower == "true" {
                            return Some(true);
                        }
                        if lower == "false" {
                            return Some(false);
                        }
                    }
                }
            }
        }
    }

    // Fallback scan if JSON header was partially truncated
    if let Some(pos) = text.find("\"is_bad_bot\"") {
        let rest = &text[pos + "\"is_bad_bot\"".len()..];
        let rest = rest.trim_start_matches(|c: char| c.is_whitespace() || c == ':');
        let rest = rest.trim_start_matches('"');
        if rest.starts_with("true") {
            return Some(true);
        }
        if rest.starts_with("false") {
            return Some(false);
        }
    }

    None
}

impl PublicClientIntegrityStatus {
    pub fn empty() -> Self {
        Self {
            has_token: false,
            valid: false,
            expires_at_ms: None,
            remaining_seconds: 0,
            device_id_prefix: None,
            obtained_at: None,
            is_bad_bot: None,
            bot_check_detail: None,
        }
    }
}

impl From<&ClientIntegrityRecord> for PublicClientIntegrityStatus {
    fn from(r: &ClientIntegrityRecord) -> Self {
        let prefix = if r.device_id.len() >= 8 {
            Some(format!("{}…", &r.device_id[..8]))
        } else if !r.device_id.is_empty() {
            Some(r.device_id.clone())
        } else {
            None
        };
        let is_bad_bot = inspect_integrity_bot_flag(&r.token);
        let bot_check_detail = Some(match is_bad_bot {
            Some(false) => "Clean (is_bad_bot=false)".to_string(),
            Some(true) => "Flagged by Twitch (is_bad_bot=true) — re-mint recommended".to_string(),
            None => "Claim not present in token payload".to_string(),
        });
        Self {
            has_token: !r.token.is_empty(),
            valid: r.is_fresh(),
            expires_at_ms: Some(r.expires_at_ms),
            remaining_seconds: r.remaining_seconds(),
            device_id_prefix: prefix,
            obtained_at: Some(r.obtained_at),
            is_bad_bot,
            bot_check_detail,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelPointsBalanceItem {
    pub channel_id: String,
    pub login: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub balance: u64,
    pub points_name: String,
    pub points_icon_url: Option<String>,
    pub has_available_claim: bool,
    pub available_claim_id: Option<String>,
    pub available_claim_points: u64,
    pub last_updated: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PointsLeaderboardResponse {
    pub authenticated: bool,
    pub total_balance: u64,
    pub session_orbs_claimed: u32,
    pub session_bonus_points: u64,
    pub channels: Vec<ChannelPointsBalanceItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoClaimOrbEvent {
    pub channel_id: String,
    pub login: String,
    pub points_earned: u64,
    pub new_balance: u64,
    pub claimed_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoClaimPointsResponse {
    pub authenticated: bool,
    pub checked: usize,
    pub claimed: Vec<AutoClaimOrbEvent>,
    pub session_orbs_claimed: u32,
    pub session_bonus_points: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DropBenefitItem {
    pub id: String,
    pub name: String,
    pub image_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DropRewardProgress {
    pub id: String,
    pub name: String,
    pub required_minutes: u32,
    pub current_minutes: u32,
    pub is_claimed: bool,
    pub drop_instance_id: Option<String>,
    pub can_claim: bool,
    pub benefits: Vec<DropBenefitItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DropCampaignItem {
    pub id: String,
    pub name: String,
    pub game_id: String,
    pub game_name: String,
    pub game_box_art_url: Option<String>,
    pub status: String,
    pub start_at: String,
    pub end_at: String,
    pub details_url: Option<String>,
    pub account_link_url: Option<String>,
    pub is_account_connected: bool,
    pub allowed_channels: Vec<String>,
    pub drops: Vec<DropRewardProgress>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DropsLiveStreamItem {
    pub channel_id: String,
    pub login: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub title: String,
    pub viewers_count: u64,
    pub game_id: Option<String>,
    pub game_name: String,
    pub game_box_art_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DropsOverviewResponse {
    pub web_auth_connected: bool,
    pub active_campaigns: Vec<DropCampaignItem>,
    pub in_progress_campaigns: Vec<DropCampaignItem>,
    pub live_drops_streams: Vec<DropsLiveStreamItem>,
    pub session_drops_claimed: u32,
    pub fetched_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaimDropResult {
    pub drop_instance_id: String,
    pub status: String,
    pub claimed: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinRaidResult {
    pub raid_id: String,
    pub joined: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MakePredictionResult {
    pub event_id: String,
    pub outcome_id: String,
    pub points: u64,
    pub accepted: bool,
    pub error_code: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaimMomentResult {
    pub moment_id: String,
    pub claimed: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContributeGoalResult {
    pub channel_id: String,
    pub goal_id: String,
    pub amount: u64,
    pub contributed: bool,
    pub error_code: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelAvailableDropItem {
    pub id: String,
    pub name: String,
    pub game_name: String,
    pub end_at: String,
    pub details_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelAvailableDropsResponse {
    pub channel_id: String,
    pub drops_active: bool,
    pub campaigns: Vec<ChannelAvailableDropItem>,
}

#[cfg(test)]
mod integrity_bot_tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;

    #[test]
    fn parses_paseto_v4_integrity_token_clean_and_flagged() {
        let mut clean_bytes = br#"{"is_bad_bot":"false","exp":"2027-01-02T00:00:00Z"}"#.to_vec();
        clean_bytes.extend_from_slice(&[0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03]);
        let clean_tok = format!("v4.public.{}", URL_SAFE_NO_PAD.encode(&clean_bytes));
        assert_eq!(inspect_integrity_bot_flag(&clean_tok), Some(false));

        let mut bad_bytes = br#"{"is_bad_bot":"true","ver":1}"#.to_vec();
        bad_bytes.extend_from_slice(&[0xff, 0x00, 0xfe]);
        let bad_tok = format!("v4.public.{}", URL_SAFE_NO_PAD.encode(&bad_bytes));
        assert_eq!(inspect_integrity_bot_flag(&bad_tok), Some(true));
    }

    #[test]
    fn parses_standard_jwt_boolean_bot_flag_and_handles_invalid() {
        let hdr = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA"}"#);
        let payload = URL_SAFE_NO_PAD.encode(br#"{"is_bad_bot":true,"sub":"123"}"#);
        let jwt = format!("{}.{}.sigbytes", hdr, payload);
        assert_eq!(inspect_integrity_bot_flag(&jwt), Some(true));
        assert_eq!(inspect_integrity_bot_flag("not-a-valid-token"), None);
    }
}
