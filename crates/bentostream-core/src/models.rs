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
    #[serde(default = "default_true")]
    pub audio_follows_focus: bool,
    #[serde(default = "default_true")]
    pub chat_backfill_enabled: bool,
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
            audio_follows_focus: true,
            chat_backfill_enabled: true,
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
pub struct ChannelPointsInfo {
    pub channel_id: String,
    pub login: String,
    pub points_name: String,
    pub is_enabled: bool,
    pub image_url: Option<String>,
    pub custom_rewards: Vec<ChannelPointsCustomReward>,
    pub automatic_rewards: Vec<ChannelPointsAutomaticReward>,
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
