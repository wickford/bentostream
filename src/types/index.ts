export type StrategyKind =
  | "auto_failover"
  | "local_hls_strip"
  | "gql_client_spoof"
  | "external_ttv_proxy"
  | "passthrough";

export type FolderColor =
  | "vermilion"
  | "amber"
  | "matcha"
  | "cobalt"
  | "coral"
  | "slate";

export interface Folder {
  id: string;
  name: string;
  color: FolderColor | string;
  collapsed: boolean;
  order: number;
  channels: string[];
}

export interface FolderStore {
  version: number;
  folders: Folder[];
  unfiled_channels: string[];
  pinned_channels: string[];
  show_offline: boolean;
  updated_at: string;
}

export interface ExternalProxyConfig {
  name: string;
  url_template: string;
  enabled: boolean;
  priority: number;
}

export interface AppSettings {
  active_strategy: StrategyKind;
  remote_manifest_url: string;
  auto_update_rules: boolean;
  twitch_client_id: string | null;
  low_latency: boolean;
  prefer_native_chat: boolean;
  route_a_inject_script: boolean;
  custom_proxies: ExternalProxyConfig[];
  watch_streak_tracking: boolean;
  auto_sync_rewards_panel: boolean;
  bento_layout: "grid" | "spotlight" | string;
  auto_downgrade_unfocused: boolean;
  audio_follows_focus: boolean;
  chat_backfill_enabled: boolean;
  live_notifications_enabled: boolean;
  live_notifications_sound: boolean;
  live_notifications_folders: string[];
  auto_switch_on_offline: boolean;
  auto_follow_raids: boolean;
  auto_claim_channel_points: boolean;
  auto_claim_drops: boolean;
  prefetch_low_latency: boolean;
  ll_parts_origin: boolean;
  auto_claim_moments: boolean;
  mention_notifications_enabled: boolean;
}

export interface PublicAuthSession {
  user_id: string;
  login: string;
  display_name: string;
  profile_image_url: string | null;
  scopes: string[];
  obtained_at: string;
  expires_at?: string | null;
  needs_reauth?: boolean;
}

export interface LiveStreamInfo {
  id: string;
  title: string;
  viewers_count: number;
  started_at: string;
  game_name: string;
  game_id?: string | null;
  preview_image_url: string | null;
}

export interface ChannelStatus {
  id: string;
  login: string;
  display_name: string;
  profile_image_url: string | null;
  description: string | null;
  is_live: boolean;
  stream: LiveStreamInfo | null;
}

export interface ChannelPointsCustomReward {
  id: string;
  title: string;
  prompt: string;
  cost: number;
  is_enabled: boolean;
  is_paused: boolean;
  is_in_stock: boolean;
  is_user_input_required: boolean;
  background_color: string | null;
  cooldown_expires_at: string | null;
  image_url: string | null;
}

export interface ChannelPointsAutomaticReward {
  id: string;
  reward_type: string;
  cost: number;
  default_cost: number;
  is_enabled: boolean;
}

export interface CommunityGoalItem {
  id: string;
  title: string;
  description?: string | null;
  is_in_stock: boolean;
  points_contributed: number;
  amount_needed: number;
  per_stream_user_maximum_contribution: number;
  status: string;
  background_color?: string | null;
}

export interface ChannelPointsInfo {
  channel_id: string;
  login: string;
  points_name: string;
  is_enabled: boolean;
  image_url: string | null;
  custom_rewards: ChannelPointsCustomReward[];
  automatic_rewards: ChannelPointsAutomaticReward[];
  community_goals?: CommunityGoalItem[];
}

export interface WatchHeartbeatChannelReq {
  login: string;
  channel_id: string;
  broadcast_id: string;
  game_name?: string | null;
  game_id?: string | null;
  muted?: boolean;
  hidden?: boolean;
}

export interface WatchSessionStatus {
  login: string;
  channel_id: string;
  broadcast_id: string;
  minutes_watched: number;
  streak_eligible: boolean;
  streak_minutes_remaining: number;
  next_orb_in_minutes: number;
  orb_due: boolean;
  last_heartbeat_at: string | null;
  last_http_status: number | null;
  last_error: string | null;
}

export interface WatchTrackerSnapshot {
  enabled: boolean;
  authenticated: boolean;
  spade_url: string;
  max_concurrent_channels: number;
  active_channels: string[];
  total_heartbeats_sent: number;
  sessions: WatchSessionStatus[];
}

export interface TokenProfile {
  name: string;
  platform: string;
  player_type: string;
  client_id: string | null;
}

export interface AdblockManifest {
  schema_version: number;
  version: string;
  updated_at: string;
  default_strategy: StrategyKind;
  gql: {
    endpoint: string;
    usher_base: string;
    client_id: string;
    player_version: string;
    supported_codecs: string;
    primary_profiles: TokenProfile[];
    backup_profiles: TokenProfile[];
  };
  ad_detection: {
    daterange_classes: string[];
    daterange_markers: string[];
    extinf_markers: string[];
    segment_url_markers: string[];
  };
  external_proxies: ExternalProxyConfig[];
  route_a_script: {
    url: string;
    sha256: string;
  };
}

export interface ManifestStatus {
  version: string;
  source: string;
  sha256: string;
  verified: boolean;
  updated_at: string;
  remote_url: string;
  last_checked_at: string | null;
  last_error: string | null;
}

export interface AdblockEvent {
  timestamp: string;
  channel: string;
  kind: string;
  detail: string;
}

export interface AdblockStats {
  playlists_intercepted: number;
  media_playlists_rewritten: number;
  ad_breaks_detected: number;
  ad_segments_stripped: number;
  backup_swaps: number;
  external_proxy_hits: number;
  prefetch_segments_promoted?: number;
  active_strategy: StrategyKind;
  recent_events: AdblockEvent[];
}

export interface AdblockStatusResponse {
  manifest: AdblockManifest;
  status: ManifestStatus;
  stats: AdblockStats;
}

export interface QualityOption {
  name: string;
  resolution: string | null;
  bandwidth: number | null;
  codecs: string | null;
  frame_rate: number | null;
}

export interface PipelineProbeResult {
  channel: string;
  gql_latency_ms: number;
  token_profile_used: string | null;
  hide_ads: boolean | null;
  adblock_flag: boolean | null;
  is_forbidden: boolean;
  forbidden_reason: string | null;
  master_playlist_ok: boolean;
  qualities: QualityOption[];
  media_playlist_ok: boolean;
  total_segments: number;
  ad_markers_found: string[];
  sample_lines: string[];
  error: string | null;
}

export interface DeviceAuthStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface DeviceAuthPollResult {
  status: "pending" | "authorized" | "expired" | "error";
  session: PublicAuthSession | null;
  message: string | null;
}

export interface EmoteItem {
  code: string;
  url: string;
  provider: "7tv" | "bttv" | "ffz" | string;
  animated: boolean;
  zero_width: boolean;
}

export interface EmoteBundle {
  channel_id: string;
  emotes: EmoteItem[];
  counts: {
    seven_tv: number;
    bttv: number;
    ffz: number;
  };
}

export interface HealthResponse {
  status: string;
  version: string;
  proxy_port: number;
  data_dir: string;
  active_strategy: StrategyKind;
  manifest_version: string;
}

export interface IrcCredentials {
  authenticated: boolean;
  expired?: boolean;
  login: string | null;
  token: string | null;
}

export interface RefreshAuthResponse {
  refreshed: boolean;
  expired: boolean;
  session: PublicAuthSession | null;
}

export interface AuthConfig {
  has_bundled_client_id: boolean;
  has_custom_client_id: boolean;
  one_click_ready: boolean;
}

export type ClipPeriod = "LAST_DAY" | "LAST_WEEK" | "LAST_MONTH" | "ALL_TIME";

export interface VodItem {
  id: string;
  title: string;
  length_seconds: number;
  view_count: number;
  published_at: string;
  thumbnail_url: string | null;
  game_name: string;
}

export interface ClipQuality {
  quality: string;
  frame_rate: number;
  playback_url: string;
}

export interface ClipItem {
  id: string;
  slug: string;
  title: string;
  duration_seconds: number;
  view_count: number;
  created_at: string;
  thumbnail_url: string | null;
  curator_name: string;
  game_name: string;
  qualities: ClipQuality[];
}

export interface ChannelArchiveResponse {
  login: string;
  vods: VodItem[];
  clips: ClipItem[];
}

export interface RecentMessagesResponse {
  channel: string;
  messages: string[];
}

export interface PublicWebAuthSession {
  connected: boolean;
  user_id: string | null;
  login: string | null;
  display_name: string | null;
  has_turbo: boolean;
  has_prime: boolean;
  verified_at: string | null;
}

export interface PublicClientIntegrityStatus {
  has_token: boolean;
  valid: boolean;
  expires_at_ms: number | null;
  remaining_seconds: number;
  device_id_prefix: string | null;
  obtained_at: string | null;
  is_bad_bot?: boolean | null;
  bot_check_detail?: string | null;
}

export interface ChannelPointsBalanceItem {
  channel_id: string;
  login: string;
  display_name: string;
  avatar_url: string | null;
  balance: number;
  points_name: string;
  points_icon_url: string | null;
  has_available_claim: boolean;
  available_claim_id: string | null;
  available_claim_points: number;
  last_updated: string;
}

export interface PointsLeaderboardResponse {
  authenticated: boolean;
  total_balance: number;
  session_orbs_claimed: number;
  session_bonus_points: number;
  channels: ChannelPointsBalanceItem[];
}

export interface AutoClaimOrbEvent {
  channel_id: string;
  login: string;
  points_earned: number;
  new_balance: number;
  claimed_at: string;
}

export interface AutoClaimPointsResponse {
  authenticated: boolean;
  checked: number;
  claimed: AutoClaimOrbEvent[];
  session_orbs_claimed: number;
  session_bonus_points: number;
}

export interface ClaimOrbByIdResponse {
  claimed: boolean;
  event: AutoClaimOrbEvent | null;
  session_orbs_claimed: number;
  session_bonus_points: number;
}

export interface DropBenefitItem {
  id: string;
  name: string;
  image_url: string | null;
}

export interface DropRewardProgress {
  id: string;
  name: string;
  required_minutes: number;
  current_minutes: number;
  is_claimed: boolean;
  drop_instance_id: string | null;
  can_claim: boolean;
  benefits: DropBenefitItem[];
}

export interface DropCampaignItem {
  id: string;
  name: string;
  game_id: string;
  game_name: string;
  game_box_art_url: string | null;
  status: string;
  start_at: string;
  end_at: string;
  details_url: string | null;
  account_link_url: string | null;
  is_account_connected: boolean;
  allowed_channels: string[];
  drops: DropRewardProgress[];
}

export interface DropsLiveStreamItem {
  channel_id: string;
  login: string;
  display_name: string;
  avatar_url: string | null;
  title: string;
  viewers_count: number;
  game_id: string | null;
  game_name: string;
  game_box_art_url: string | null;
}

export interface DropsOverviewResponse {
  web_auth_connected: boolean;
  active_campaigns: DropCampaignItem[];
  in_progress_campaigns: DropCampaignItem[];
  live_drops_streams: DropsLiveStreamItem[];
  session_drops_claimed: number;
  fetched_at: string;
}

export interface ClaimDropResult {
  drop_instance_id: string;
  status: string;
  claimed: boolean;
  message: string;
}

export interface PubSubCredentials {
  authenticated: boolean;
  user_id: string | null;
  auth_token: string | null;
}

export interface JoinRaidResult {
  raid_id: string;
  joined: boolean;
  message: string;
}

export interface MakePredictionResult {
  event_id: string;
  outcome_id: string;
  points: number;
  accepted: boolean;
  error_code: string | null;
  message: string;
}

export interface ClaimMomentResult {
  moment_id: string;
  claimed: boolean;
  message: string;
}

export interface ContributeGoalResult {
  channel_id: string;
  goal_id: string;
  amount: number;
  contributed: boolean;
  error_code: string | null;
  message: string;
}

export interface ChannelAvailableDropItem {
  id: string;
  name: string;
  game_name: string;
  end_at: string;
  details_url: string | null;
}

export interface ChannelAvailableDropsResponse {
  channel_id: string;
  drops_active: boolean;
  campaigns: ChannelAvailableDropItem[];
}

export interface SessionPointsEarnings {
  totalEarned: number;
  byReason: Record<string, number>;
  momentsClaimed: number;
  raidsJoined: number;
  liveBalancesByChannelId: Record<string, number>;
  pubsubConnected: boolean;
}
