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
