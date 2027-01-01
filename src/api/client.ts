import type {
  AdblockStatusResponse,
  AppSettings,
  ChannelPointsInfo,
  ChannelStatus,
  DeviceAuthPollResult,
  DeviceAuthStart,
  EmoteBundle,
  FolderStore,
  HealthResponse,
  IrcCredentials,
  ManifestStatus,
  PipelineProbeResult,
  PublicAuthSession,
  WatchHeartbeatChannelReq,
  WatchTrackerSnapshot,
} from "../types";
import { detectSupportedTwitchCodecs } from "../utils/codecs";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

let cachedBaseUrl: string | null = null;

export function isTauriDesktop(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

/**
 * Resolves the local Rust proxy base URL.
 * - In Tauri 2 desktop mode: asks the Rust backend for its ephemeral 127.0.0.1 port.
 * - In Vite dev / standalone server mode: uses same-origin relative paths ("").
 */
export async function resolveApiBase(): Promise<string> {
  if (cachedBaseUrl !== null) return cachedBaseUrl;
  if (isTauriDesktop()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const base = await invoke<string>("get_proxy_base_url");
      cachedBaseUrl = base.replace(/\/$/, "");
      return cachedBaseUrl;
    } catch {
      cachedBaseUrl = "http://127.0.0.1:14280";
      return cachedBaseUrl;
    }
  }
  cachedBaseUrl = "";
  return cachedBaseUrl;
}

export async function getHlsMasterUrl(channel: string, cacheBust?: number): Promise<string> {
  const base = await resolveApiBase();
  const params = new URLSearchParams();
  params.set("codecs", detectSupportedTwitchCodecs());
  if (cacheBust) params.set("t", String(cacheBust));
  return `${base}/api/hls/${encodeURIComponent(channel.toLowerCase())}/master.m3u8?${params.toString()}`;
}

export async function getVodMasterUrl(vodId: string): Promise<string> {
  const base = await resolveApiBase();
  const params = new URLSearchParams();
  params.set("codecs", detectSupportedTwitchCodecs());
  return `${base}/api/hls/vod/${encodeURIComponent(vodId)}/master.m3u8?${params.toString()}`;
}

export async function releaseLlOrigin(channel: string): Promise<void> {
  try {
    const base = await resolveApiBase();
    await fetch(
      `${base}/api/hls/ll/channel/${encodeURIComponent(channel.toLowerCase())}`,
      { method: "DELETE", keepalive: true }
    );
  } catch {
    // Best-effort cleanup; backend idle reaper frees inactive origins automatically
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const base = await resolveApiBase();
  const resp = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });

  const text = await resp.text();
  if (!resp.ok) {
    let msg = `Request failed (${resp.status})`;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) msg = parsed.error;
    } catch {
      if (text) msg = text;
    }
    throw new Error(msg);
  }
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriDesktop()) {
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(url);
      return;
    } catch {
      // Fallback to browser window
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export async function launchRouteASpike(
  injectScript: boolean,
  targetUrl?: string
): Promise<string> {
  if (!isTauriDesktop()) {
    throw new Error(
      "Route A WebView2 Spike requires the Tauri desktop .exe (running in browser preview mode)."
    );
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("open_route_a_spike", {
    injectScript,
    targetUrl: targetUrl ?? null,
  });
}

/**
 * Opens or focuses the docked first-party Twitch Rewards & Orbs panel directly on
 * `https://www.twitch.tv/popout/<channel>/chat?darkpopout` so +50 bonus orbs, custom
 * reward redemptions, predictions, and Watch Streak share buttons work natively.
 */
export async function openTwitchRewardsPanel(channel: string): Promise<string> {
  const clean = channel.trim().toLowerCase();
  if (!clean) throw new Error("Select a channel first.");
  if (isTauriDesktop()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<string>("open_twitch_rewards_window", { channel: clean });
  }
  const url = `https://www.twitch.tv/popout/${encodeURIComponent(clean)}/chat?darkpopout`;
  window.open(
    url,
    "bentostream-twitch-rewards",
    "width=400,height=780,menubar=no,toolbar=no,location=yes,status=no"
  );
  return `Opened Twitch Rewards & Orbs popup for ${clean}`;
}

export async function syncTwitchRewardsPanel(channel: string): Promise<boolean> {
  const clean = channel.trim().toLowerCase();
  if (!clean || !isTauriDesktop()) return false;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<boolean>("sync_twitch_rewards_channel", { channel: clean });
  } catch {
    return false;
  }
}

export async function closeTwitchRewardsPanel(): Promise<void> {
  if (!isTauriDesktop()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke<void>("close_twitch_rewards_window");
  } catch {
    // ignore
  }
}

export async function isTwitchRewardsPanelOpen(): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<boolean>("is_twitch_rewards_window_open");
  } catch {
    return false;
  }
}

export async function mintClientIntegrityToken(): Promise<
  import("../types").PublicClientIntegrityStatus
> {
  if (!isTauriDesktop()) {
    throw new Error(
      "Client-Integrity (KPSDK) hidden WebView minting requires the BentoStream desktop app."
    );
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<import("../types").PublicClientIntegrityStatus>("mint_client_integrity_token");
}

export async function captureTwitchWebCookie(): Promise<import("../types").PublicWebAuthSession> {
  if (!isTauriDesktop()) {
    throw new Error(
      "One-click Twitch web session capture requires the BentoStream desktop app (paste your auth-token manually in browser mode)."
    );
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<import("../types").PublicWebAuthSession>("capture_twitch_web_cookie");
}

export async function sendNativeDesktopNotification(
  title: string,
  body: string
): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<boolean>("send_desktop_notification", { title, body });
  } catch {
    return false;
  }
}

export const api = {
  health: () => request<HealthResponse>("/api/health"),

  // Folders
  getFolders: () => request<FolderStore>("/api/folders"),
  replaceFolders: (store: FolderStore) =>
    request<FolderStore>("/api/folders", {
      method: "PUT",
      body: JSON.stringify(store),
    }),
  createFolder: (name: string, color: string) =>
    request<FolderStore>("/api/folders", {
      method: "POST",
      body: JSON.stringify({ name, color }),
    }),
  updateFolder: (
    id: string,
    patch: Partial<{ name: string; color: string; collapsed: boolean; order: number; channels: string[] }>
  ) =>
    request<FolderStore>(`/api/folders/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteFolder: (id: string) =>
    request<FolderStore>(`/api/folders/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  addChannel: (login: string, folder_id: string | null) =>
    request<FolderStore>("/api/folders/channel", {
      method: "POST",
      body: JSON.stringify({ login, folder_id }),
    }),
  removeChannel: (login: string) =>
    request<FolderStore>(`/api/folders/channel/${encodeURIComponent(login)}`, {
      method: "DELETE",
    }),
  moveChannel: (login: string, target_folder_id: string | null) =>
    request<FolderStore>("/api/folders/move-channel", {
      method: "POST",
      body: JSON.stringify({ login, target_folder_id }),
    }),
  togglePin: (login: string) =>
    request<FolderStore>("/api/folders/pin", {
      method: "POST",
      body: JSON.stringify({ login }),
    }),
  importFolders: (json: string, merge = true) =>
    request<FolderStore>("/api/folders/import", {
      method: "POST",
      body: JSON.stringify({ json, merge }),
    }),

  // Settings
  getSettings: () => request<AppSettings>("/api/settings"),
  updateSettings: (settings: AppSettings) =>
    request<AppSettings>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(settings),
    }),

  // Twitch Live & Discovery
  getTopStreams: (limit = 24) => request<ChannelStatus[]>(`/api/twitch/live-top?limit=${limit}`),
  getChannelsStatus: (logins?: string[]) => {
    const q = logins && logins.length > 0 ? `?logins=${encodeURIComponent(logins.join(","))}` : "";
    return request<ChannelStatus[]>(`/api/twitch/channels${q}`);
  },
  searchChannels: (q: string) =>
    request<ChannelStatus[]>(`/api/twitch/search?q=${encodeURIComponent(q)}`),
  getChannelEmotes: (channelId: string) =>
    request<EmoteBundle>(`/api/twitch/emotes/${encodeURIComponent(channelId)}`),
  getChannelPoints: (login: string) =>
    request<ChannelPointsInfo>(
      `/api/twitch/channel-points/${encodeURIComponent(login.toLowerCase())}`
    ),
  getChannelArchive: (login: string, period: import("../types").ClipPeriod = "LAST_WEEK") =>
    request<import("../types").ChannelArchiveResponse>(
      `/api/twitch/archive/${encodeURIComponent(login.toLowerCase())}?period=${encodeURIComponent(period)}`
    ),
  getRecentMessages: (channel: string, limit = 50) =>
    request<import("../types").RecentMessagesResponse>(
      `/api/twitch/recent-messages/${encodeURIComponent(channel.toLowerCase())}?limit=${limit}`
    ),

  // Channel Points Leaderboard, Bonus Orb Auto-Claim & Drops Tracker
  getPointsLeaderboard: (logins?: string[]) => {
    const q = logins && logins.length > 0 ? `?logins=${encodeURIComponent(logins.join(","))}` : "";
    return request<import("../types").PointsLeaderboardResponse>(
      `/api/twitch/points/leaderboard${q}`
    );
  },
  autoClaimPointsOrbs: (channels: string[]) =>
    request<import("../types").AutoClaimPointsResponse>("/api/twitch/points/auto-claim", {
      method: "POST",
      body: JSON.stringify({ channels }),
    }),
  claimPointsOrbById: (channel_id: string, login: string, claim_id: string) =>
    request<import("../types").ClaimOrbByIdResponse>("/api/twitch/points/claim-orb", {
      method: "POST",
      body: JSON.stringify({ channel_id, login, claim_id }),
    }),
  joinRaid: (raid_id: string) =>
    request<import("../types").JoinRaidResult>("/api/twitch/raids/join", {
      method: "POST",
      body: JSON.stringify({ raid_id }),
    }),
  makePrediction: (event_id: string, outcome_id: string, points: number) =>
    request<import("../types").MakePredictionResult>("/api/twitch/predictions/bet", {
      method: "POST",
      body: JSON.stringify({ event_id, outcome_id, points }),
    }),
  claimMoment: (moment_id: string) =>
    request<import("../types").ClaimMomentResult>("/api/twitch/moments/claim", {
      method: "POST",
      body: JSON.stringify({ moment_id }),
    }),
  contributeCommunityGoal: (channel_id: string, goal_id: string, amount: number) =>
    request<import("../types").ContributeGoalResult>("/api/twitch/goals/contribute", {
      method: "POST",
      body: JSON.stringify({ channel_id, goal_id, amount }),
    }),
  getDropsOverview: () => request<import("../types").DropsOverviewResponse>("/api/twitch/drops"),
  claimDropReward: (drop_instance_id: string) =>
    request<import("../types").ClaimDropResult>("/api/twitch/drops/claim", {
      method: "POST",
      body: JSON.stringify({ drop_instance_id }),
    }),
  getChannelAvailableDrops: (channelId: string) =>
    request<import("../types").ChannelAvailableDropsResponse>(
      `/api/twitch/drops/channel/${encodeURIComponent(channelId)}`
    ),

  // Client-Integrity (KPSDK) Token Cache
  getClientIntegrity: () =>
    request<import("../types").PublicClientIntegrityStatus>("/api/twitch/client-integrity"),
  clearClientIntegrity: () =>
    request<import("../types").PublicClientIntegrityStatus>("/api/twitch/client-integrity", {
      method: "DELETE",
    }),

  // Watch Streak & Channel Points Watch-Time Tracking
  sendWatchHeartbeat: (channels: WatchHeartbeatChannelReq[]) =>
    request<WatchTrackerSnapshot>("/api/watch/heartbeat", {
      method: "POST",
      body: JSON.stringify({ channels }),
    }),
  getWatchStatus: () => request<WatchTrackerSnapshot>("/api/watch/status"),
  ackWatchOrb: (channel: string) =>
    request<WatchTrackerSnapshot>("/api/watch/orb-ack", {
      method: "POST",
      body: JSON.stringify({ channel }),
    }),

  // OAuth Device Code Flow & Optional First-Party Web auth-token
  getAuthConfig: () => request<import("../types").AuthConfig>("/api/auth/config"),
  getAuthSession: () => request<PublicAuthSession | null>("/api/auth/session"),
  getWebAuthSession: () => request<import("../types").PublicWebAuthSession>("/api/auth/web-token"),
  saveWebAuthToken: (auth_token: string) =>
    request<import("../types").PublicWebAuthSession>("/api/auth/web-token", {
      method: "POST",
      body: JSON.stringify({ auth_token }),
    }),
  clearWebAuthToken: () =>
    request<import("../types").PublicWebAuthSession>("/api/auth/web-token", {
      method: "DELETE",
    }),
  getIrcCredentials: () => request<IrcCredentials>("/api/auth/irc-credentials"),
  getPubSubCredentials: () =>
    request<import("../types").PubSubCredentials>("/api/auth/pubsub-credentials"),
  refreshAuth: () =>
    request<{ refreshed: boolean; expired: boolean; session: PublicAuthSession | null }>(
      "/api/auth/refresh",
      {
        method: "POST",
        body: JSON.stringify({}),
      }
    ),
  clearAuthSession: () => request<{ ok: boolean }>("/api/auth/session", { method: "DELETE" }),
  startDeviceAuth: (client_id?: string, use_bundled = false) =>
    request<DeviceAuthStart>("/api/auth/device/start", {
      method: "POST",
      body: JSON.stringify({
        client_id: use_bundled ? null : client_id ?? null,
        use_bundled,
      }),
    }),
  pollDeviceAuth: (device_code: string, client_id?: string) =>
    request<DeviceAuthPollResult>("/api/auth/device/poll", {
      method: "POST",
      body: JSON.stringify({ device_code, client_id: client_id ?? null }),
    }),
  syncFollows: () =>
    request<{ synced: number; folders: FolderStore }>("/api/auth/sync-follows", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  // Ad-Block Engine
  getAdblockStatus: () => request<AdblockStatusResponse>("/api/adblock/status"),
  checkAdblockUpdate: (remote_url?: string) =>
    request<ManifestStatus>("/api/adblock/check-update", {
      method: "POST",
      body: JSON.stringify({ remote_url: remote_url ?? null }),
    }),
  resetAdblockStats: () =>
    request<AdblockStatusResponse>("/api/adblock/reset-stats", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  getRouteAScript: () =>
    request<{ script: string; sha256: string; verified: boolean }>("/api/adblock/route-a-script"),

  // Phase 0 Diagnostics
  probePipeline: (channel: string) =>
    request<PipelineProbeResult>(`/api/diagnostics/probe/${encodeURIComponent(channel)}`),
};
