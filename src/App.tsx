import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  BellRing,
  Columns2,
  Compass,
  Film,
  Flame,
  Gift,
  GripVertical,
  LayoutGrid,
  Leaf,
  MessageSquare,
  PanelRightOpen,
  Play,
  Radio,
  ShieldCheck,
  Users,
  Volume2,
  X,
} from "lucide-react";
import {
  api,
  isTauriDesktop,
  mintClientIntegrityToken,
  openTwitchRewardsPanel,
  syncTwitchRewardsPanel,
} from "./api/client";
import type { ChatMessage } from "./api/twitchChat";
import {
  TwitchPubSubClient,
  type ChannelPrediction,
  type PubSubEvent,
  type UserPredictionBet,
} from "./api/twitchPubSub";
import { AdblockModal } from "./components/AdblockModal";
import { AlertsSettingsModal } from "./components/AlertsSettingsModal";
import { AuthModal } from "./components/AuthModal";
import { BentoSelect } from "./components/BentoSelect";
import { ChannelArchiveView } from "./components/ChannelArchiveView";
import { ChannelPointsDrawer } from "./components/ChannelPointsDrawer";
import { ChatPanel } from "./components/ChatPanel";
import { DiagnosticsModal } from "./components/DiagnosticsModal";
import { DiscoverView } from "./components/DiscoverView";
import { DropsModal } from "./components/DropsModal";
import { AddChannelModal, BackupModal, FolderEditModal } from "./components/FolderModals";
import { HlsPlayer } from "./components/HlsPlayer";
import { Sidebar } from "./components/Sidebar";
import type {
  AdblockStatusResponse,
  AppSettings,
  ChannelAvailableDropsResponse,
  ChannelPointsInfo,
  ChannelStatus,
  CommunityGoalItem,
  DropsOverviewResponse,
  Folder,
  FolderStore,
  HealthResponse,
  PublicAuthSession,
  PublicWebAuthSession,
  SessionPointsEarnings,
  WatchHeartbeatChannelReq,
  WatchTrackerSnapshot,
} from "./types";
import { moveStreamByOffset, swapStreams } from "./utils/bentoOrder";
import { folderColorHex, formatUptime, formatViewers, strategyLabel } from "./utils/format";
import {
  fireDesktopNotification,
  pickAutoSwitchCandidate,
  playLiveChime,
  shouldNotifyForChannel,
} from "./utils/notifications";

interface LiveAlertItem {
  id: string;
  channel: ChannelStatus;
  createdAt: number;
}

interface PendingStreamSwitch {
  kind: "raid" | "offline";
  fromLogin: string;
  fromDisplayName: string;
  targetLogin: string;
  targetDisplayName: string;
  targetAvatarUrl: string | null;
  viewerCount: number;
  secondsLeft: number;
  raidBonusJoined?: boolean;
}

const EMPTY_FOLDERS: FolderStore = {
  version: 1,
  folders: [],
  unfiled_channels: [],
  pinned_channels: [],
  show_offline: true,
  updated_at: "",
};

const EMPTY_SESSION_EARNINGS: SessionPointsEarnings = {
  totalEarned: 0,
  byReason: {},
  momentsClaimed: 0,
  raidsJoined: 0,
  liveBalancesByChannelId: {},
  pubsubConnected: false,
};

const DEFAULT_SETTINGS: AppSettings = {
  active_strategy: "auto_failover",
  remote_manifest_url:
    "https://raw.githubusercontent.com/wickford/bentostream/main/rules/adblock-manifest.json",
  auto_update_rules: true,
  twitch_client_id: null,
  low_latency: true,
  prefer_native_chat: true,
  route_a_inject_script: true,
  custom_proxies: [],
  watch_streak_tracking: true,
  auto_sync_rewards_panel: true,
  bento_layout: "grid",
  auto_downgrade_unfocused: true,
  audio_follows_focus: false,
  chat_backfill_enabled: true,
  live_notifications_enabled: true,
  live_notifications_sound: true,
  live_notifications_folders: [],
  auto_switch_on_offline: true,
  auto_follow_raids: true,
  auto_claim_channel_points: true,
  auto_claim_drops: true,
  prefetch_low_latency: false,
  ll_parts_origin: true,
  auto_claim_moments: true,
  mention_notifications_enabled: true,
};

export const App: React.FC = () => {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [folderStore, setFolderStore] = useState<FolderStore>(EMPTY_FOLDERS);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [authSession, setAuthSession] = useState<PublicAuthSession | null>(null);
  const [webAuth, setWebAuth] = useState<PublicWebAuthSession | null>(null);
  const [adblockStatus, setAdblockStatus] = useState<AdblockStatusResponse | null>(null);
  const [dropsOverview, setDropsOverview] = useState<DropsOverviewResponse | null>(null);

  const [channelMap, setChannelMap] = useState<Record<string, ChannelStatus>>({});
  const [topStreams, setTopStreams] = useState<ChannelStatus[]>([]);
  const [loadingTop, setLoadingTop] = useState(true);
  const [refreshingLive, setRefreshingLive] = useState(false);

  // Playback & Workspace state
  const [activeChannels, setActiveChannels] = useState<string[]>([]);
  const [focusedChannel, setFocusedChannel] = useState<string | null>(null);
  const [archiveChannel, setArchiveChannel] = useState<string | null>(null);
  const [showingDiscover, setShowingDiscover] = useState(true);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [chatVisible, setChatVisible] = useState(true);
  const [theaterMode, setTheaterMode] = useState(false);
  const [playerTelemetry, setPlayerTelemetry] = useState<{
    resolution: string;
    codec: string;
    latencySec: number | null;
  } | null>(null);

  // Live Alerts, Auto-Switch, Real-Time PubSub Points/Predictions/Goals & Mentions
  const [liveAlerts, setLiveAlerts] = useState<LiveAlertItem[]>([]);
  const [pendingSwitch, setPendingSwitch] = useState<PendingStreamSwitch | null>(null);
  const [sessionEarnings, setSessionEarnings] =
    useState<SessionPointsEarnings>(EMPTY_SESSION_EARNINGS);
  const [predictionsByChannelId, setPredictionsByChannelId] = useState<
    Record<string, ChannelPrediction>
  >({});
  const [userPredictionsByEventId, setUserPredictionsByEventId] = useState<
    Record<string, UserPredictionBet>
  >({});
  const [dismissedPredictionIds, setDismissedPredictionIds] = useState<Record<string, boolean>>({});
  const [communityGoalsByChannelId, setCommunityGoalsByChannelId] = useState<
    Record<string, CommunityGoalItem[]>
  >({});
  const [channelDropsCache, setChannelDropsCache] = useState<
    Record<string, { data: ChannelAvailableDropsResponse; fetchedAt: number }>
  >({});
  const [unreadMentionsByChannel, setUnreadMentionsByChannel] = useState<Record<string, number>>(
    {}
  );

  // Modals & Toast
  const [editingFolder, setEditingFolder] = useState<{ open: boolean; folder: Folder | null }>({
    open: false,
    folder: null,
  });
  const [addChannelModal, setAddChannelModal] = useState<{
    open: boolean;
    defaultFolderId: string | null;
  }>({ open: false, defaultFolderId: null });
  const [backupOpen, setBackupOpen] = useState(false);
  const [adblockOpen, setAdblockOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [dropsOpen, setDropsOpen] = useState(false);
  const [alertsModalOpen, setAlertsModalOpen] = useState(false);
  const [pointsDrawerOpen, setPointsDrawerOpen] = useState(false);
  const [watchSnapshot, setWatchSnapshot] = useState<WatchTrackerSnapshot | null>(null);
  const [channelPointsMap, setChannelPointsMap] = useState<Record<string, ChannelPointsInfo>>({});
  const [loadingPoints, setLoadingPoints] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const channelMapRef = useRef(channelMap);
  channelMapRef.current = channelMap;
  const folderStoreRef = useRef(folderStore);
  folderStoreRef.current = folderStore;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const webAuthRef = useRef(webAuth);
  webAuthRef.current = webAuth;
  const activeChannelsRef = useRef(activeChannels);
  activeChannelsRef.current = activeChannels;
  const focusedChannelRef = useRef(focusedChannel);
  focusedChannelRef.current = focusedChannel;
  const showingDiscoverRef = useRef(showingDiscover);
  showingDiscoverRef.current = showingDiscover;
  const seededLiveSetRef = useRef<Set<string> | null>(null);
  const integrityMintPromiseRef = useRef<Promise<boolean> | null>(null);
  const joinedRaidIdsRef = useRef<Set<string>>(new Set());
  const claimedMomentIdsRef = useRef<Set<string>>(new Set());
  const claimedOrbIdsRef = useRef<Set<string>>(new Set());
  const lastMentionNotifyAtRef = useRef<Record<string, number>>({});

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3400);
  }, []);

  const trackedLogins = useMemo(() => {
    const s = new Set<string>();
    for (const f of folderStore.folders) {
      for (const ch of f.channels) s.add(ch);
    }
    for (const ch of folderStore.unfiled_channels) s.add(ch);
    return s;
  }, [folderStore]);

  const claimableDropsCount = useMemo(() => {
    if (!dropsOverview) return 0;
    let count = 0;
    for (const c of dropsOverview.in_progress_campaigns) {
      for (const d of c.drops) {
        if (d.can_claim) count += 1;
      }
    }
    return count;
  }, [dropsOverview]);

  const triggerOfflineAutoSwitch = useCallback((endedLogin: string) => {
    const clean = endedLogin.trim().toLowerCase();
    if (!clean) return;
    if (showingDiscoverRef.current || !activeChannelsRef.current.includes(clean)) return;
    if (!settingsRef.current.auto_switch_on_offline) return;

    const candidate = pickAutoSwitchCandidate(
      clean,
      folderStoreRef.current,
      channelMapRef.current,
      activeChannelsRef.current
    );
    if (!candidate) return;

    const endedInfo = channelMapRef.current[clean];
    setPendingSwitch((prev) => {
      // Never override an active raid countdown for the same channel
      if (prev && prev.fromLogin === clean && prev.kind === "raid") {
        return prev;
      }
      return {
        kind: "offline",
        fromLogin: clean,
        fromDisplayName: endedInfo?.display_name ?? clean,
        targetLogin: candidate.login,
        targetDisplayName: candidate.display_name,
        targetAvatarUrl: candidate.profile_image_url,
        viewerCount: candidate.stream?.viewers_count ?? 0,
        secondsLeft: 8,
      };
    });
  }, []);

  const pushLiveAlert = useCallback((ch: ChannelStatus) => {
    const id = `${ch.login}-${Date.now()}`;
    setLiveAlerts((prev) => {
      const deduped = prev.filter((a) => a.channel.login !== ch.login);
      return [{ id, channel: ch, createdAt: Date.now() }, ...deduped].slice(0, 3);
    });
    window.setTimeout(() => {
      setLiveAlerts((prev) => prev.filter((a) => a.id !== id));
    }, 14_000);
  }, []);

  const refreshTrackedChannels = useCallback(
    async (logins?: string[]) => {
      setRefreshingLive(true);
      try {
        const statuses = await api.getChannelsStatus(logins);
        setChannelMap((prev) => {
          const next = { ...prev };
          for (const ch of statuses) {
            next[ch.login] = ch;
          }
          return next;
        });

        // Only run live-now notification & offline transition diffs on full tracked polls
        if (!logins) {
          const currentLive = new Set(
            statuses.filter((c) => c.is_live).map((c) => c.login.toLowerCase())
          );
          const prevLive = seededLiveSetRef.current;

          if (prevLive === null) {
            // Seed initial live snapshot without firing startup notifications
            seededLiveSetRef.current = currentLive;
          } else {
            const curSettings = settingsRef.current;
            const curFolders = folderStoreRef.current;
            let chimedThisPoll = false;

            for (const ch of statuses) {
              const key = ch.login.toLowerCase();
              const wasLive = prevLive.has(key);

              // Offline -> Live transition
              if (ch.is_live && !wasLive) {
                if (
                  curSettings.live_notifications_enabled &&
                  shouldNotifyForChannel(curFolders, curSettings.live_notifications_folders, key)
                ) {
                  pushLiveAlert(ch);
                  if (curSettings.live_notifications_sound && !chimedThisPoll) {
                    playLiveChime();
                    chimedThisPoll = true;
                  }
                  const gameText = ch.stream?.game_name ? ` playing ${ch.stream.game_name}` : "";
                  fireDesktopNotification({
                    title: `${ch.display_name} is now LIVE`,
                    body: `${ch.stream?.title || `Now live${gameText}`}`,
                    icon: ch.profile_image_url,
                    onClick: () => {
                      setArchiveChannel(null);
                      setActiveChannels((prev) => (prev.includes(key) ? prev : [key]));
                      setFocusedChannel(key);
                      setShowingDiscover(false);
                    },
                  }).catch(() => {});
                }
              }

              // Live -> Offline transition on an actively watched stream
              if (!ch.is_live && wasLive) {
                triggerOfflineAutoSwitch(key);
              }
            }

            seededLiveSetRef.current = currentLive;
          }
        }
      } catch {
        // Ignore transient GQL errors
      } finally {
        setRefreshingLive(false);
      }
    },
    [pushLiveAlert, triggerOfflineAutoSwitch]
  );

  const refreshTopStreams = useCallback(async () => {
    setLoadingTop(true);
    try {
      const list = await api.getTopStreams(24);
      setTopStreams(list);
      setChannelMap((prev) => {
        const next = { ...prev };
        for (const ch of list) next[ch.login] = ch;
        return next;
      });
    } catch {
      // Offline / GQL unreachable
    } finally {
      setLoadingTop(false);
    }
  }, []);

  const refreshAdblockStatus = useCallback(async () => {
    try {
      const st = await api.getAdblockStatus();
      setAdblockStatus(st);
    } catch {
      // ignore
    }
  }, []);

  const refreshChannelPoints = useCallback(async (login: string) => {
    const norm = login.toLowerCase();
    setLoadingPoints(true);
    try {
      const info = await api.getChannelPoints(norm);
      setChannelPointsMap((prev) => ({ ...prev, [norm]: info }));
    } catch {
      // Ignore transient GQL errors
    } finally {
      setLoadingPoints(false);
    }
  }, []);

  // Bootstrap initial app state
  useEffect(() => {
    const init = async () => {
      try {
        const [h, f, s, a, wa, ab, ws] = await Promise.all([
          api.health(),
          api.getFolders(),
          api.getSettings(),
          api.getAuthSession(),
          api.getWebAuthSession().catch(() => null),
          api.getAdblockStatus(),
          api.getWatchStatus(),
        ]);
        setHealth(h);
        setFolderStore(f);
        setSettings({ ...DEFAULT_SETTINGS, ...s });
        setAuthSession(a);
        if (wa) setWebAuth(wa);
        setAdblockStatus(ab);
        setWatchSnapshot(ws);
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : "Unable to connect to BentoStream local backend"
        );
      }
      refreshTrackedChannels();
      refreshTopStreams();
    };
    init();
  }, [refreshTrackedChannels, refreshTopStreams, showToast]);

  // Periodic live status & ad-block stats refresh (every 45s)
  useEffect(() => {
    const timer = window.setInterval(() => {
      refreshTrackedChannels();
      refreshAdblockStatus();
    }, 45_000);
    return () => window.clearInterval(timer);
  }, [refreshTrackedChannels, refreshAdblockStatus]);

  // Load Channel Points catalog & auto-sync docked First-Party Rewards panel on channel focus
  useEffect(() => {
    if (!focusedChannel || showingDiscover) return;
    refreshChannelPoints(focusedChannel);
    if (settings.auto_sync_rewards_panel) {
      syncTwitchRewardsPanel(focusedChannel).catch(() => {});
    }
  }, [focusedChannel, showingDiscover, settings.auto_sync_rewards_panel, refreshChannelPoints]);

  // Ensure active channels have up-to-date channel_id & broadcast_id metadata for watch tracking
  useEffect(() => {
    if (activeChannels.length === 0) return;
    const missing = activeChannels.filter(
      (ch) => !channelMapRef.current[ch]?.id || !channelMapRef.current[ch]?.stream?.id
    );
    if (missing.length > 0) {
      refreshTrackedChannels(missing);
    }
  }, [activeChannels, refreshTrackedChannels]);

  // Official Twitch Spade `minute-watched` Watch Streak & Passive Channel Points heartbeat loop.
  // Prioritizes the focused stream + next active slot (Twitch credits up to 2 concurrent channels).
  useEffect(() => {
    if (
      showingDiscover ||
      activeChannels.length === 0 ||
      !settings.watch_streak_tracking ||
      !authSession ||
      authSession.needs_reauth
    ) {
      return;
    }

    let cancelled = false;

    const sendPulse = async () => {
      const ordered = focusedChannel && activeChannels.includes(focusedChannel)
        ? [focusedChannel, ...activeChannels.filter((c) => c !== focusedChannel)]
        : [...activeChannels];

      const payload: WatchHeartbeatChannelReq[] = [];
      for (const ch of ordered) {
        const info = channelMapRef.current[ch];
        if (!info?.id || !info.stream?.id) continue;
        payload.push({
          login: ch,
          channel_id: info.id,
          broadcast_id: info.stream.id,
          game_name: info.stream.game_name ?? null,
          game_id: info.stream.game_id ?? null,
          muted: false,
          hidden: document.visibilityState === "hidden",
        });
      }

      if (payload.length === 0) return;
      try {
        const snap = await api.sendWatchHeartbeat(payload);
        if (!cancelled) setWatchSnapshot(snap);
      } catch {
        // Ignore transient local/network errors
      }
    };

    const initialTimer = window.setTimeout(sendPulse, 15_000);
    const interval = window.setInterval(sendPulse, 60_000);
    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [
    showingDiscover,
    activeChannels,
    focusedChannel,
    settings.watch_streak_tracking,
    authSession?.user_id,
    authSession?.needs_reauth,
  ]);

  // Execute a raid follow or offline auto-switch, preserving the channel's Bento slot order
  const executePendingSwitch = useCallback(
    (sw: PendingStreamSwitch) => {
      const target = sw.targetLogin.toLowerCase();
      setPendingSwitch(null);
      setArchiveChannel(null);
      setShowingDiscover(false);

      setActiveChannels((prev) => {
        if (prev.includes(target)) {
          return prev.filter((c) => c !== sw.fromLogin);
        }
        const idx = prev.indexOf(sw.fromLogin);
        if (idx === -1) return [target];
        const next = [...prev];
        next[idx] = target;
        return next;
      });
      setFocusedChannel((prev) => (prev === sw.fromLogin || !prev ? target : prev));
      refreshTrackedChannels([target]);
      showToast(
        sw.kind === "raid"
          ? `Followed ${sw.fromDisplayName}'s raid → ${sw.targetDisplayName}`
          : `Stream ended — switched to ${sw.targetDisplayName}`
      );
    },
    [refreshTrackedChannels, showToast]
  );

  // 8-second cancellable countdown tick for Auto-Switch / Raid Follow banner
  useEffect(() => {
    if (!pendingSwitch) return;
    if (pendingSwitch.secondsLeft <= 0) {
      executePendingSwitch(pendingSwitch);
      return;
    }
    const t = window.setTimeout(() => {
      setPendingSwitch((prev) =>
        prev ? { ...prev, secondsLeft: prev.secondsLeft - 1 } : null
      );
    }, 1000);
    return () => window.clearTimeout(t);
  }, [pendingSwitch, executePendingSwitch]);

  // Cancel any pending switch if the user manually closes or navigates away from its source
  useEffect(() => {
    if (!pendingSwitch) return;
    if (showingDiscover || !activeChannels.includes(pendingSwitch.fromLogin)) {
      setPendingSwitch(null);
    }
  }, [pendingSwitch, showingDiscover, activeChannels]);

  // Helper: look up tracked/active channel info by Twitch numeric channel ID
  const findChannelById = useCallback((channelId: string): ChannelStatus | null => {
    for (const ch of Object.values(channelMapRef.current)) {
      if (ch.id === channelId) return ch;
    }
    return null;
  }, []);

  // Unified Real-Time Twitch PubSub client:
  // - Anonymous pool: video-playback-by-id, raid, predictions-channel-v1, community-points-channel-v1, community-moments-channel-v1
  // - Authenticated user socket (when Web Session connected): community-points-user-v1, predictions-user-v1
  const pubsubRef = useRef<TwitchPubSubClient | null>(null);
  useEffect(() => {
    const attemptJoinRaid = async (raidId: string): Promise<boolean> => {
      if (!raidId || !webAuthRef.current?.connected) return false;
      if (joinedRaidIdsRef.current.has(raidId)) return true;
      joinedRaidIdsRef.current.add(raidId);
      try {
        const res = await api.joinRaid(raidId);
        if (res.joined) {
          setSessionEarnings((prev) => ({
            ...prev,
            raidsJoined: prev.raidsJoined + 1,
          }));
          return true;
        }
        joinedRaidIdsRef.current.delete(raidId);
      } catch {
        joinedRaidIdsRef.current.delete(raidId);
      }
      return false;
    };

    const client = new TwitchPubSubClient({
      onUserPubSubStateChange: (connected) => {
        setSessionEarnings((prev) =>
          prev.pubsubConnected === connected ? prev : { ...prev, pubsubConnected: connected }
        );
      },
      onEvent: (ev: PubSubEvent) => {
        switch (ev.kind) {
          case "claim-available": {
            if (
              !settingsRef.current.auto_claim_channel_points ||
              !webAuthRef.current?.connected ||
              claimedOrbIdsRef.current.has(ev.claimId)
            ) {
              return;
            }
            claimedOrbIdsRef.current.add(ev.claimId);
            const chInfo = findChannelById(ev.channelId);
            const login = chInfo?.login ?? "";
            api
              .claimPointsOrbById(ev.channelId, login, ev.claimId)
              .then((res) => {
                if (res.claimed && res.event) {
                  const label = login ? `#${login}` : "channel";
                  showToast(
                    `Instant auto-claimed +${res.event.points_earned} Channel Points on ${label}`
                  );
                  if (res.event.new_balance > 0) {
                    setSessionEarnings((prev) => ({
                      ...prev,
                      liveBalancesByChannelId: {
                        ...prev.liveBalancesByChannelId,
                        [ev.channelId]: res.event!.new_balance,
                      },
                    }));
                  }
                  api
                    .getWatchStatus()
                    .then((snap) => setWatchSnapshot(snap))
                    .catch(() => {});
                }
              })
              .catch(() => {
                claimedOrbIdsRef.current.delete(ev.claimId);
              });
            return;
          }

          case "points-earned": {
            setSessionEarnings((prev) => {
              const prevReason = prev.byReason[ev.reasonCode] ?? 0;
              return {
                ...prev,
                totalEarned: prev.totalEarned + ev.pointsEarned,
                byReason: {
                  ...prev.byReason,
                  [ev.reasonCode]: prevReason + ev.pointsEarned,
                },
                liveBalancesByChannelId: {
                  ...prev.liveBalancesByChannelId,
                  [ev.channelId]: ev.newBalance,
                },
              };
            });
            return;
          }

          case "points-spent": {
            setSessionEarnings((prev) => ({
              ...prev,
              liveBalancesByChannelId: {
                ...prev.liveBalancesByChannelId,
                [ev.channelId]: ev.newBalance,
              },
            }));
            return;
          }

          case "stream-up": {
            const chInfo = findChannelById(ev.channelId);
            if (!chInfo) return;
            const key = chInfo.login.toLowerCase();
            // Short delay so Twitch GQL stream metadata catches up with PubSub edge
            window.setTimeout(async () => {
              try {
                const statuses = await api.getChannelsStatus([key]);
                const fresh = statuses[0];
                if (!fresh) return;
                setChannelMap((prev) => ({ ...prev, [fresh.login]: fresh }));

                const prevLive = seededLiveSetRef.current;
                if (fresh.is_live && prevLive && !prevLive.has(key)) {
                  prevLive.add(key);
                  const curSettings = settingsRef.current;
                  if (
                    curSettings.live_notifications_enabled &&
                    shouldNotifyForChannel(
                      folderStoreRef.current,
                      curSettings.live_notifications_folders,
                      key
                    )
                  ) {
                    pushLiveAlert(fresh);
                    if (curSettings.live_notifications_sound) {
                      playLiveChime();
                    }
                    const gameText = fresh.stream?.game_name
                      ? ` playing ${fresh.stream.game_name}`
                      : "";
                    fireDesktopNotification({
                      title: `${fresh.display_name} is now LIVE`,
                      body: `${fresh.stream?.title || `Now live${gameText}`}`,
                      icon: fresh.profile_image_url,
                      onClick: () => {
                        setArchiveChannel(null);
                        setActiveChannels((prev) => (prev.includes(key) ? prev : [key]));
                        setFocusedChannel(key);
                        setShowingDiscover(false);
                      },
                    }).catch(() => {});
                  }
                }
              } catch {
                // Ignore transient GQL fetch error
              }
            }, 1800);
            return;
          }

          case "stream-down": {
            const chInfo = findChannelById(ev.channelId);
            if (!chInfo) return;
            const key = chInfo.login.toLowerCase();
            if (seededLiveSetRef.current) {
              seededLiveSetRef.current.delete(key);
            }
            setChannelMap((prev) => {
              const existing = prev[key];
              if (!existing || !existing.is_live) return prev;
              return {
                ...prev,
                [key]: { ...existing, is_live: false, stream: null },
              };
            });
            triggerOfflineAutoSwitch(key);
            return;
          }

          case "viewcount": {
            const chInfo = findChannelById(ev.channelId);
            if (!chInfo) return;
            const key = chInfo.login.toLowerCase();
            setChannelMap((prev) => {
              const existing = prev[key];
              if (!existing?.stream || existing.stream.viewers_count === ev.viewers) {
                return prev;
              }
              return {
                ...prev,
                [key]: {
                  ...existing,
                  stream: { ...existing.stream, viewers_count: ev.viewers },
                },
              };
            });
            return;
          }

          case "raid-update": {
            if (!settingsRef.current.auto_follow_raids || showingDiscoverRef.current) return;
            const sourceLogin = activeChannelsRef.current.find(
              (ch) => channelMapRef.current[ch]?.id === ev.raid.sourceChannelId
            );
            if (!sourceLogin) return;
            // Register in the raid party early so Twitch awards the +250 Raid bonus
            attemptJoinRaid(ev.raid.raidId).then((joined) => {
              if (joined) {
                showToast(
                  `Joined raid party → ${ev.raid.targetDisplayName} (+250 pts bonus eligible)`
                );
              }
            });
            return;
          }

          case "raid-go": {
            if (!settingsRef.current.auto_follow_raids || showingDiscoverRef.current) return;
            const sourceLogin = activeChannelsRef.current.find(
              (ch) => channelMapRef.current[ch]?.id === ev.raid.sourceChannelId
            );
            if (!sourceLogin) return;
            const sourceInfo = channelMapRef.current[sourceLogin];
            const alreadyJoined = joinedRaidIdsRef.current.has(ev.raid.raidId);
            if (!alreadyJoined) {
              attemptJoinRaid(ev.raid.raidId).catch(() => {});
            }
            setPendingSwitch({
              kind: "raid",
              fromLogin: sourceLogin,
              fromDisplayName: sourceInfo?.display_name ?? sourceLogin,
              targetLogin: ev.raid.targetLogin,
              targetDisplayName: ev.raid.targetDisplayName,
              targetAvatarUrl: ev.raid.targetAvatarUrl,
              viewerCount: ev.raid.viewerCount,
              secondsLeft: 8,
              raidBonusJoined: alreadyJoined || Boolean(webAuthRef.current?.connected),
            });
            return;
          }

          case "prediction-event": {
            const pred = ev.prediction;
            setPredictionsByChannelId((prev) => ({
              ...prev,
              [pred.channelId]: pred,
            }));
            if (ev.updateType === "created") {
              setDismissedPredictionIds((prev) => {
                if (!prev[pred.eventId]) return prev;
                const next = { ...prev };
                delete next[pred.eventId];
                return next;
              });
            }
            if (pred.status === "RESOLVED" || pred.status === "CANCELED") {
              window.setTimeout(() => {
                setPredictionsByChannelId((prev) => {
                  const cur = prev[pred.channelId];
                  if (!cur || cur.eventId !== pred.eventId) return prev;
                  const next = { ...prev };
                  delete next[pred.channelId];
                  return next;
                });
              }, 60_000);
            }
            return;
          }

          case "prediction-made": {
            setUserPredictionsByEventId((prev) => ({
              ...prev,
              [ev.eventId]: {
                eventId: ev.eventId,
                channelId: ev.channelId,
                outcomeId: ev.outcomeId,
                points: ev.points,
              },
            }));
            return;
          }

          case "prediction-result": {
            setUserPredictionsByEventId((prev) => {
              const existing = prev[ev.eventId];
              return {
                ...prev,
                [ev.eventId]: {
                  eventId: ev.eventId,
                  channelId: ev.channelId || existing?.channelId || "",
                  outcomeId: ev.outcomeId || existing?.outcomeId || "",
                  points: ev.pointsPlaced || existing?.points || 0,
                  resultType: ev.resultType,
                  pointsWon: ev.pointsWon,
                },
              };
            });
            if (ev.resultType === "WIN") {
              showToast(`Prediction WON! +${ev.pointsWon.toLocaleString()} Channel Points`);
            } else if (ev.resultType === "REFUND") {
              showToast("Prediction canceled — wager refunded");
            }
            return;
          }

          case "moment-active": {
            if (
              !settingsRef.current.auto_claim_moments ||
              !webAuthRef.current?.connected ||
              claimedMomentIdsRef.current.has(ev.momentId)
            ) {
              return;
            }
            claimedMomentIdsRef.current.add(ev.momentId);
            const chInfo = findChannelById(ev.channelId);
            api
              .claimMoment(ev.momentId)
              .then((res) => {
                if (res.claimed) {
                  setSessionEarnings((prev) => ({
                    ...prev,
                    momentsClaimed: prev.momentsClaimed + 1,
                  }));
                  showToast(
                    `Auto-claimed Twitch Moment badge${chInfo ? ` on #${chInfo.login}` : ""}!`
                  );
                }
              })
              .catch(() => {
                claimedMomentIdsRef.current.delete(ev.momentId);
              });
            return;
          }

          case "community-goal": {
            setCommunityGoalsByChannelId((prev) => {
              const cur = prev[ev.channelId] ?? [];
              if (ev.action === "deleted") {
                return {
                  ...prev,
                  [ev.channelId]: cur.filter((g) => g.id !== ev.goal.id),
                };
              }
              const idx = cur.findIndex((g) => g.id === ev.goal.id);
              const nextList =
                idx === -1
                  ? [...cur, ev.goal]
                  : cur.map((g, i) => (i === idx ? ev.goal : g));
              return { ...prev, [ev.channelId]: nextList };
            });
            return;
          }
        }
      },
    });

    pubsubRef.current = client;
    return () => {
      client.disconnect();
      pubsubRef.current = null;
    };
  }, [findChannelById, pushLiveAlert, showToast, triggerOfflineAutoSwitch]);

  // Sync authenticated PubSub user topics whenever First-Party Web Session connects/disconnects
  useEffect(() => {
    if (!webAuth?.connected) {
      pubsubRef.current?.setUserCredentials(null, null);
      return;
    }
    let cancelled = false;
    api
      .getPubSubCredentials()
      .then((creds) => {
        if (cancelled) return;
        if (creds.authenticated && creds.user_id && creds.auth_token) {
          pubsubRef.current?.setUserCredentials(creds.user_id, creds.auth_token);
        } else {
          pubsubRef.current?.setUserCredentials(null, null);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [webAuth?.connected, webAuth?.user_id, webAuth?.verified_at]);

  // Sync anonymous PubSub topic subscriptions (watched Bento channels + tracked sidebar channels)
  const watchedPubSubIdsKey = useMemo(() => {
    if (showingDiscover) return "";
    return activeChannels
      .map((ch) => channelMap[ch]?.id || "")
      .filter(Boolean)
      .sort()
      .join(",");
  }, [showingDiscover, activeChannels, channelMap]);

  const trackedPubSubIdsKey = useMemo(() => {
    const ids: string[] = [];
    for (const login of trackedLogins) {
      const id = channelMap[login]?.id;
      if (id) ids.push(id);
    }
    return ids.sort().join(",");
  }, [trackedLogins, channelMap]);

  useEffect(() => {
    const watchedChannelIds = watchedPubSubIdsKey ? watchedPubSubIdsKey.split(",") : [];
    const trackedChannelIds = trackedPubSubIdsKey ? trackedPubSubIdsKey.split(",") : [];
    pubsubRef.current?.setSubscriptions({
      watchedChannelIds,
      trackedChannelIds,
      enableRaids: settings.auto_follow_raids,
      enableMoments: settings.auto_claim_moments,
    });
  }, [
    watchedPubSubIdsKey,
    trackedPubSubIdsKey,
    settings.auto_follow_raids,
    settings.auto_claim_moments,
  ]);

  // Safety-net Auto-Claim polling for +50 Channel Points Bonus Orbs.
  // When authenticated PubSub is live, instant `claim-available` events handle orbs immediately
  // and this loop relaxes to 4 minutes as a low-overhead backup.
  useEffect(() => {
    if (
      !webAuth?.connected ||
      !settings.auto_claim_channel_points ||
      showingDiscover ||
      activeChannels.length === 0
    ) {
      return;
    }

    let cancelled = false;
    const runClaim = async () => {
      try {
        const res = await api.autoClaimPointsOrbs(activeChannelsRef.current);
        if (cancelled || res.claimed.length === 0) return;
        const totalPts = res.claimed.reduce((sum, ev) => sum + ev.points_earned, 0);
        const names = res.claimed.map((ev) => `#${ev.login}`).join(", ");
        showToast(`Auto-claimed +${totalPts} Channel Points on ${names}`);
        api
          .getWatchStatus()
          .then((snap) => {
            if (!cancelled) setWatchSnapshot(snap);
          })
          .catch(() => {});
      } catch {
        // Ignore transient errors
      }
    };

    const pollMs = sessionEarnings.pubsubConnected ? 240_000 : 90_000;
    const initial = window.setTimeout(runClaim, 20_000);
    const interval = window.setInterval(runClaim, pollMs);
    return () => {
      cancelled = true;
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [
    webAuth?.connected,
    settings.auto_claim_channel_points,
    showingDiscover,
    activeChannels,
    sessionEarnings.pubsubConnected,
    showToast,
  ]);

  // Fetch per-channel Drops Active status (cached 3 minutes per channel ID)
  const focusedChannelIdForDrops =
    !showingDiscover && !archiveChannel && focusedChannel
      ? channelMap[focusedChannel]?.is_live
        ? channelMap[focusedChannel]?.id ?? null
        : null
      : null;

  useEffect(() => {
    if (!focusedChannelIdForDrops) return;
    const cached = channelDropsCache[focusedChannelIdForDrops];
    if (cached && Date.now() - cached.fetchedAt < 3 * 60_000) return;

    let cancelled = false;
    api
      .getChannelAvailableDrops(focusedChannelIdForDrops)
      .then((data) => {
        if (cancelled) return;
        setChannelDropsCache((prev) => ({
          ...prev,
          [focusedChannelIdForDrops]: { data, fetchedAt: Date.now() },
        }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [focusedChannelIdForDrops, webAuth?.connected, channelDropsCache]);

  // Clear unread @mention indicator when focusing a stream tab
  useEffect(() => {
    if (!focusedChannel) return;
    setUnreadMentionsByChannel((prev) => {
      if (!prev[focusedChannel]) return prev;
      const next = { ...prev };
      delete next[focusedChannel];
      return next;
    });
  }, [focusedChannel]);

  // Background @mention desktop alert handler from TwitchChatHub
  const handleBackgroundMention = useCallback(
    (ev: { channel: string; message: ChatMessage }) => {
      const ch = ev.channel.toLowerCase();
      if (ch !== focusedChannelRef.current) {
        setUnreadMentionsByChannel((prev) => ({
          ...prev,
          [ch]: (prev[ch] ?? 0) + 1,
        }));
      }

      if (!settingsRef.current.mention_notifications_enabled) return;
      const now = Date.now();
      const last = lastMentionNotifyAtRef.current[ch] ?? 0;
      if (now - last < 8_000) return;
      lastMentionNotifyAtRef.current[ch] = now;

      if (settingsRef.current.live_notifications_sound) {
        playLiveChime();
      }
      const chInfo = channelMapRef.current[ch];
      fireDesktopNotification({
        title: `@${ev.message.displayName} mentioned you in #${chInfo?.display_name ?? ch}`,
        body: ev.message.text.slice(0, 140),
        icon: chInfo?.profile_image_url ?? null,
        onClick: () => {
          setArchiveChannel(null);
          setShowingDiscover(false);
          setFocusedChannel(ch);
          setChatVisible(true);
        },
      }).catch(() => {});
    },
    []
  );

  // Background Drops Inventory refresh & Auto-Claim for completed Twitch Drops
  useEffect(() => {
    if (!webAuth?.connected) return;
    let cancelled = false;

    const checkDrops = async () => {
      try {
        const overview = await api.getDropsOverview();
        if (cancelled) return;
        setDropsOverview(overview);

        if (settingsRef.current.auto_claim_drops) {
          let claimedAny = false;
          for (const camp of overview.in_progress_campaigns) {
            for (const drop of camp.drops) {
              if (drop.can_claim && drop.drop_instance_id) {
                try {
                  const res = await api.claimDropReward(drop.drop_instance_id);
                  if (res.claimed && !cancelled) {
                    claimedAny = true;
                    showToast(`Auto-claimed Twitch Drop: ${drop.benefits[0]?.name || drop.name}!`);
                  }
                } catch {
                  // Ignore single-drop claim error
                }
              }
            }
          }
          if (claimedAny && !cancelled) {
            const refreshed = await api.getDropsOverview().catch(() => null);
            if (refreshed && !cancelled) setDropsOverview(refreshed);
          }
        }
      } catch {
        // Ignore transient Drops GQL errors
      }
    };

    const initial = window.setTimeout(checkDrops, 18_000);
    const interval = window.setInterval(checkDrops, 5 * 60_000);
    return () => {
      cancelled = true;
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [webAuth?.connected, showToast]);

  // Automatic Client-Integrity (KPSDK) hidden WebView fallback when Twitch gates PlaybackAccessToken
  const handleIntegrityRequired = useCallback(async (): Promise<boolean> => {
    if (!isTauriDesktop()) return false;
    if (integrityMintPromiseRef.current) {
      return integrityMintPromiseRef.current;
    }
    const p = mintClientIntegrityToken()
      .then((st) => {
        if (st.valid) {
          showToast("Minted fresh Twitch Client-Integrity token automatically");
          return true;
        }
        return false;
      })
      .catch(() => false)
      .finally(() => {
        integrityMintPromiseRef.current = null;
      });
    integrityMintPromiseRef.current = p;
    return p;
  }, [showToast]);

  // Keyboard shortcuts: T for theater, C for chat, B for sidebar
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "t" || e.key === "T") setTheaterMode((v) => !v);
      if (e.key === "c" || e.key === "C") setChatVisible((v) => !v);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!archiveChannel) return;
    if (!channelMapRef.current[archiveChannel]?.id) {
      refreshTrackedChannels([archiveChannel]);
    }
  }, [archiveChannel, refreshTrackedChannels]);

  const handleWatchChannel = (login: string, info?: ChannelStatus, forceLive = false) => {
    const norm = login.toLowerCase();
    if (info) {
      setChannelMap((prev) => ({ ...prev, [norm]: info }));
    }
    const known = info ?? channelMapRef.current[norm];
    if (!forceLive && known && !known.is_live) {
      setArchiveChannel(norm);
      setShowingDiscover(false);
      return;
    }
    setArchiveChannel(null);
    setActiveChannels((prev) => (prev.includes(norm) ? prev : [norm]));
    setFocusedChannel(norm);
    setShowingDiscover(false);
    // Refresh stats after stream connects
    window.setTimeout(() => refreshAdblockStatus(), 3500);
  };

  const handleAddToMultiView = (login: string, info?: ChannelStatus) => {
    const norm = login.toLowerCase();
    if (info) {
      setChannelMap((prev) => ({ ...prev, [norm]: info }));
    }
    setArchiveChannel(null);
    setActiveChannels((prev) => {
      if (prev.includes(norm)) return prev;
      if (prev.length >= 4) {
        showToast("Bento multi-view supports up to 4 simultaneous streams.");
        return prev;
      }
      return [...prev, norm];
    });
    setFocusedChannel(norm);
    setShowingDiscover(false);
    showToast(`Added ${info?.display_name ?? norm} to Bento view`);
  };

  const [streamDrag, setStreamDrag] = useState<{
    channel: string;
    startX: number;
    startY: number;
    x: number;
    y: number;
    active: boolean;
  } | null>(null);
  const [streamDropTarget, setStreamDropTarget] = useState<string | null>(null);
  const streamDragRef = useRef(streamDrag);
  const streamDropTargetRef = useRef(streamDropTarget);
  const suppressTabClickUntilRef = useRef<number>(0);

  streamDragRef.current = streamDrag;
  streamDropTargetRef.current = streamDropTarget;

  // Keep DOM order of <HlsPlayer> nodes stable so CSS Grid `order` reorders tiles
  // visually without reparenting or interrupting active HLS <video> elements.
  const stableDomChannels = useMemo(() => [...activeChannels].sort(), [activeChannels]);

  const handleSwapStreams = useCallback((fromChannel: string, toChannel: string) => {
    setActiveChannels((prev) => swapStreams(prev, fromChannel, toChannel));
  }, []);

  const handleMoveStreamSlot = useCallback((channel: string, delta: -1 | 1) => {
    setActiveChannels((prev) => moveStreamByOffset(prev, channel, delta));
  }, []);

  const handlePromoteSpotlight = useCallback((channel: string) => {
    setActiveChannels((prev) => {
      if (prev.length < 2 || prev[0] === channel) return prev;
      return swapStreams(prev, channel, prev[0]);
    });
    setFocusedChannel(channel);
  }, []);

  const startStreamPointerDrag = useCallback((e: React.PointerEvent, channel: string) => {
    if (e.button !== 0) return;
    setStreamDrag({
      channel,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      active: false,
    });
  }, []);

  useEffect(() => {
    if (!streamDrag) return;

    const findTargetChannel = (clientX: number, clientY: number): string | null => {
      const el = document.elementFromPoint(clientX, clientY);
      const slotEl = el?.closest?.("[data-bento-slot-channel]") as HTMLElement | null;
      return slotEl?.dataset.bentoSlotChannel ?? null;
    };

    const handlePointerMove = (e: PointerEvent) => {
      const cur = streamDragRef.current;
      if (!cur) return;
      const isNowActive = cur.active || Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY) >= 6;
      if (isNowActive && !cur.active) {
        document.body.classList.add("bento-dragging");
      }
      const next = { ...cur, x: e.clientX, y: e.clientY, active: isNowActive };
      streamDragRef.current = next;
      setStreamDrag(next);

      if (isNowActive) {
        const hovered = findTargetChannel(e.clientX, e.clientY);
        const validTarget = hovered && hovered !== cur.channel ? hovered : null;
        if (validTarget !== streamDropTargetRef.current) {
          streamDropTargetRef.current = validTarget;
          setStreamDropTarget(validTarget);
        }
      }
    };

    const finishDrag = (commit: boolean, clientX: number, clientY: number) => {
      document.body.classList.remove("bento-dragging");
      const cur = streamDragRef.current;
      if (cur?.active) {
        suppressTabClickUntilRef.current = Date.now() + 250;
        if (commit) {
          const target = findTargetChannel(clientX, clientY) ?? streamDropTargetRef.current;
          if (target && target !== cur.channel) {
            handleSwapStreams(cur.channel, target);
          }
        }
      }
      streamDragRef.current = null;
      streamDropTargetRef.current = null;
      setStreamDrag(null);
      setStreamDropTarget(null);
    };

    const onUp = (e: PointerEvent) => finishDrag(true, e.clientX, e.clientY);
    const onCancel = (e: PointerEvent) => finishDrag(false, e.clientX, e.clientY);

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      document.body.classList.remove("bento-dragging");
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, [Boolean(streamDrag), handleSwapStreams]);

  const handleCloseStream = (login: string) => {
    setActiveChannels((prev) => {
      const next = prev.filter((c) => c !== login);
      if (focusedChannel === login) {
        setFocusedChannel(next[0] ?? null);
      }
      if (next.length === 0) {
        setShowingDiscover(true);
      }
      return next;
    });
  };

  const handleToggleFolderCollapse = async (folder: Folder) => {
    try {
      const updated = await api.updateFolder(folder.id, { collapsed: !folder.collapsed });
      setFolderStore(updated);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to update folder");
    }
  };

  const handleSaveFolder = async (name: string, color: string) => {
    try {
      if (editingFolder.folder) {
        const updated = await api.updateFolder(editingFolder.folder.id, { name, color });
        setFolderStore(updated);
        showToast(`Updated folder "${name}"`);
      } else {
        const updated = await api.createFolder(name, color);
        setFolderStore(updated);
        showToast(`Created folder "${name}"`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to save folder");
      throw err;
    }
  };

  const handleDeleteFolder = async (folder: Folder) => {
    try {
      const updated = await api.deleteFolder(folder.id);
      setFolderStore(updated);
      showToast(`Deleted "${folder.name}" (channels moved to Unfiled)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to delete folder");
    }
  };

  const handleAddChannel = async (login: string, folderId: string | null) => {
    try {
      const updated = await api.addChannel(login, folderId);
      setFolderStore(updated);
      refreshTrackedChannels();
      showToast(`Added ${login} to your Bento sidebar`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to add channel");
      throw err;
    }
  };

  const handleMoveChannel = async (login: string, targetFolderId: string | null) => {
    try {
      const updated = await api.moveChannel(login, targetFolderId);
      setFolderStore(updated);
      const folderName =
        folderStore.folders.find((f) => f.id === targetFolderId)?.name ?? "Unfiled";
      showToast(`Moved ${login} → ${folderName}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to move channel");
    }
  };

  const handleRemoveChannel = async (login: string) => {
    try {
      const updated = await api.removeChannel(login);
      setFolderStore(updated);
      showToast(`Removed ${login}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to remove channel");
    }
  };

  const handleToggleShowOffline = async () => {
    try {
      const nextStore = { ...folderStore, show_offline: !folderStore.show_offline };
      setFolderStore(nextStore);
      const saved = await api.replaceFolders(nextStore);
      setFolderStore(saved);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to toggle offline filter");
    }
  };

  const handleImportFolders = async (rawJson: string, merge: boolean) => {
    const updated = await api.importFolders(rawJson, merge);
    setFolderStore(updated);
    refreshTrackedChannels();
    showToast("Folders imported and saved locally");
  };

  const handleSaveSettings = async (next: AppSettings) => {
    const saved = await api.updateSettings(next);
    setSettings(saved);
    refreshAdblockStatus();
  };

  const handleToggleChatMode = async () => {
    const next = { ...settings, prefer_native_chat: !settings.prefer_native_chat };
    await handleSaveSettings(next);
  };

  const handleAckOrbClaimed = useCallback(async (login: string) => {
    try {
      const snap = await api.ackWatchOrb(login);
      setWatchSnapshot(snap);
    } catch {
      // ignore
    }
  }, []);

  const handleOpenFirstPartyRewards = useCallback(
    async (login?: string) => {
      const target = (login || focusedChannel || "").toLowerCase();
      if (!target) return;
      try {
        const detail = await openTwitchRewardsPanel(target);
        showToast(detail);
        const sess = watchSnapshot?.sessions.find((s) => s.login === target);
        if (sess?.orb_due) {
          await handleAckOrbClaimed(target);
        }
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : "Failed to open Twitch Rewards panel"
        );
      }
    },
    [focusedChannel, watchSnapshot, handleAckOrbClaimed, showToast]
  );

  const focusedInfo = focusedChannel ? channelMap[focusedChannel] : null;
  const archiveInfo = archiveChannel ? channelMap[archiveChannel] ?? null : null;
  const effectiveChatChannel = archiveChannel ?? (showingDiscover ? null : focusedChannel);
  const effectiveChatInfo = effectiveChatChannel ? channelMap[effectiveChatChannel] ?? null : null;
  const effectiveChatActiveChannels = useMemo(
    () =>
      archiveChannel
        ? Array.from(new Set([...activeChannels, archiveChannel]))
        : activeChannels,
    [activeChannels, archiveChannel]
  );

  const focusedPoints = focusedChannel ? channelPointsMap[focusedChannel] ?? null : null;
  const focusedWatchSession = useMemo(
    () =>
      focusedChannel && watchSnapshot
        ? watchSnapshot.sessions.find((s) => s.login === focusedChannel) ?? null
        : null,
    [focusedChannel, watchSnapshot]
  );
  const focusedFolderId = useMemo(() => {
    if (!focusedChannel) return "";
    const match = folderStore.folders.find((f) => f.channels.includes(focusedChannel));
    return match?.id ?? "";
  }, [focusedChannel, folderStore]);

  const focusedChannelId = focusedInfo?.id ?? focusedPoints?.channel_id ?? null;
  const focusedPrediction = useMemo(() => {
    if (!focusedChannelId || archiveChannel || showingDiscover) return null;
    const pred = predictionsByChannelId[focusedChannelId] ?? null;
    if (!pred || dismissedPredictionIds[pred.eventId]) return null;
    return pred;
  }, [
    focusedChannelId,
    archiveChannel,
    showingDiscover,
    predictionsByChannelId,
    dismissedPredictionIds,
  ]);

  const focusedUserPredictionBet = focusedPrediction
    ? userPredictionsByEventId[focusedPrediction.eventId] ?? null
    : null;

  const focusedLiveBalance =
    focusedChannelId && focusedChannelId in sessionEarnings.liveBalancesByChannelId
      ? sessionEarnings.liveBalancesByChannelId[focusedChannelId]
      : null;

  const focusedLiveGoals = focusedChannelId
    ? communityGoalsByChannelId[focusedChannelId] ?? undefined
    : undefined;

  const focusedChannelDrops = focusedChannelId
    ? channelDropsCache[focusedChannelId]?.data ?? null
    : null;

  const isSpotlightLayout = settings.bento_layout === "spotlight" && activeChannels.length > 1;

  const shellClasses = [
    "app-shell",
    sidebarCollapsed ? "sidebar-collapsed" : "",
    !chatVisible ? "chat-hidden" : "",
    theaterMode ? "theater-mode" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={shellClasses}>
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        folderStore={folderStore}
        channelMap={channelMap}
        activeChannels={activeChannels}
        focusedChannel={focusedChannel}
        archiveChannel={archiveChannel}
        showingDiscover={showingDiscover}
        refreshing={refreshingLive}
        authSession={authSession}
        adblockStatus={adblockStatus}
        claimableDropsCount={claimableDropsCount}
        onSelectChannel={(login) => handleWatchChannel(login)}
        onAddToMultiView={(login) => handleAddToMultiView(login)}
        onOpenDiscover={() => {
          setArchiveChannel(null);
          setShowingDiscover(true);
        }}
        onRefreshLive={() => {
          refreshTrackedChannels();
          refreshTopStreams();
        }}
        onToggleFolderCollapse={handleToggleFolderCollapse}
        onMoveChannel={handleMoveChannel}
        onRemoveChannel={handleRemoveChannel}
        onToggleShowOffline={handleToggleShowOffline}
        onOpenCreateFolder={() => setEditingFolder({ open: true, folder: null })}
        onOpenEditFolder={(folder) => setEditingFolder({ open: true, folder })}
        onDeleteFolder={handleDeleteFolder}
        onOpenAddChannel={(fid) =>
          setAddChannelModal({ open: true, defaultFolderId: fid ?? null })
        }
        onOpenBackupModal={() => setBackupOpen(true)}
        onOpenAdblockModal={() => setAdblockOpen(true)}
        onOpenAuthModal={() => setAuthOpen(true)}
        onOpenDiagnosticsModal={() => setDiagnosticsOpen(true)}
        onOpenDropsModal={() => setDropsOpen(true)}
        onOpenAlertsModal={() => setAlertsModalOpen(true)}
      />

      <main className="main-stage">
        <header className="stage-topbar">
          <div className="stage-tabs">
            <button
              className={`stream-tab ${showingDiscover && !archiveChannel ? "active" : ""}`}
              onClick={() => {
                setArchiveChannel(null);
                setShowingDiscover(true);
              }}
            >
              <Compass size={13} />
              Discover Live
            </button>

            {activeChannels.map((ch, idx) => {
              const info = channelMap[ch];
              const isCurrent = !showingDiscover && !archiveChannel && focusedChannel === ch;
              const isTabDragging = Boolean(streamDrag?.active && streamDrag.channel === ch);
              const isTabTarget = Boolean(streamDrag?.active && streamDropTarget === ch);
              return (
                <div
                  key={ch}
                  data-bento-slot-channel={ch}
                  className={`stream-tab ${isCurrent ? "active" : ""} ${
                    isTabDragging ? "dragging-source" : ""
                  } ${isTabTarget ? "tab-drop-target" : ""}`}
                  onPointerDown={(e) => {
                    if (activeChannels.length > 1 && !(e.target as HTMLElement).closest("button")) {
                      startStreamPointerDrag(e, ch);
                    }
                  }}
                  onClick={() => {
                    if (Date.now() < suppressTabClickUntilRef.current) return;
                    setArchiveChannel(null);
                    setFocusedChannel(ch);
                    setShowingDiscover(false);
                  }}
                  role="button"
                  tabIndex={0}
                  title={
                    activeChannels.length > 1
                      ? `Slot #${idx + 1} · ${info?.display_name ?? ch} (drag to reorder)`
                      : info?.display_name ?? ch
                  }
                >
                  {activeChannels.length > 1 && (
                    <span className="stream-tab-slot">{idx + 1}</span>
                  )}
                  <span className="live-pulse-dot" />
                  <span>{info?.display_name ?? ch}</span>
                  {!isCurrent && (unreadMentionsByChannel[ch] ?? 0) > 0 && (
                    <span
                      className="stream-tab-mention-badge mono"
                      title={`${unreadMentionsByChannel[ch]} unread @mention(s) in #${ch}`}
                    >
                      @{unreadMentionsByChannel[ch]}
                    </span>
                  )}
                  <button
                    className="stream-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCloseStream(ch);
                    }}
                    title={`Close ${ch}`}
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}

            {archiveChannel && (
              <div
                className="stream-tab active"
                role="button"
                tabIndex={0}
                title={`${archiveInfo?.display_name ?? archiveChannel} VODs, Clips & Offline Chat`}
              >
                <Film size={12} color="var(--accent-amber)" />
                <span>{archiveInfo?.display_name ?? archiveChannel} · Archive</span>
                <button
                  className="stream-tab-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    setArchiveChannel(null);
                    if (activeChannels.length === 0) setShowingDiscover(true);
                  }}
                  title="Close archive view"
                >
                  <X size={12} />
                </button>
              </div>
            )}
          </div>

          <div className="stage-topbar-right">
            {!showingDiscover && !archiveChannel && activeChannels.length > 1 && (
              <>
                <button
                  id="btn-toggle-bento-layout"
                  className={`meta-chip mono ${isSpotlightLayout ? "vermilion" : ""}`}
                  onClick={() =>
                    handleSaveSettings({
                      ...settings,
                      bento_layout: isSpotlightLayout ? "grid" : "spotlight",
                    })
                  }
                  title={
                    isSpotlightLayout
                      ? "Spotlight layout active (1 primary + side stack) — click for equal Grid"
                      : "Equal Grid layout active — click for Spotlight (1 big + side stack)"
                  }
                >
                  {isSpotlightLayout ? <Columns2 size={11} /> : <LayoutGrid size={11} />}
                  {isSpotlightLayout ? "Spotlight" : `Grid ${activeChannels.length}x`}
                </button>
                <button
                  id="btn-toggle-eco-480p"
                  className={`meta-chip mono ${settings.auto_downgrade_unfocused ? "matcha" : ""}`}
                  onClick={() =>
                    handleSaveSettings({
                      ...settings,
                      auto_downgrade_unfocused: !settings.auto_downgrade_unfocused,
                    })
                  }
                  title="Auto-cap unfocused Bento tiles to ≤480p to save CPU, GPU & bandwidth"
                >
                  <Leaf size={11} />
                  Eco 480p
                </button>
                <button
                  id="btn-toggle-audio-focus"
                  className={`meta-chip mono ${settings.audio_follows_focus ? "amber" : ""}`}
                  onClick={() =>
                    handleSaveSettings({
                      ...settings,
                      audio_follows_focus: !settings.audio_follows_focus,
                    })
                  }
                  title="Clicking a Bento tile automatically unmutes it and mutes the other tiles"
                >
                  <Volume2 size={11} />
                  Audio Focus
                </button>
              </>
            )}
            <button
              className="meta-chip matcha mono"
              onClick={() => setAdblockOpen(true)}
              title="Open Ad-Block Engine & Telemetry"
            >
              <ShieldCheck size={12} />
              {strategyLabel(settings.active_strategy)}
            </button>
            {!chatVisible && (
              <button
                id="btn-show-chat"
                className="pill-btn"
                onClick={() => setChatVisible(true)}
                title="Show chat (C)"
              >
                <PanelRightOpen size={13} />
                Chat
              </button>
            )}
          </div>
        </header>

        <div className="stage-body">
          {archiveChannel ? (
            <ChannelArchiveView
              channel={archiveChannel}
              info={archiveInfo}
              onWatchLive={
                archiveInfo?.is_live
                  ? () => handleWatchChannel(archiveChannel, archiveInfo, true)
                  : undefined
              }
              onBackToLive={
                activeChannels.length > 0 ? () => setArchiveChannel(null) : undefined
              }
            />
          ) : showingDiscover || activeChannels.length === 0 ? (
            <DiscoverView
              streams={topStreams}
              loading={loadingTop}
              folders={folderStore.folders}
              trackedLogins={trackedLogins}
              onSearch={api.searchChannels}
              onRefreshTop={refreshTopStreams}
              onWatchChannel={handleWatchChannel}
              onAddToMultiView={handleAddToMultiView}
              onAddToFolder={handleAddChannel}
            />
          ) : (
            <div className="player-workspace">
              {pendingSwitch && (
                <div
                  className={`autoswitch-banner ${pendingSwitch.kind}`}
                  role="status"
                  aria-live="polite"
                >
                  <div className="autoswitch-banner-left">
                    <Radio
                      size={15}
                      color={
                        pendingSwitch.kind === "raid"
                          ? "var(--accent-vermilion)"
                          : "var(--accent-amber)"
                      }
                    />
                    {pendingSwitch.targetAvatarUrl && (
                      <img
                        className="autoswitch-avatar"
                        src={pendingSwitch.targetAvatarUrl}
                        alt=""
                      />
                    )}
                    <span className="autoswitch-text">
                      {pendingSwitch.kind === "raid" ? (
                        <>
                          <strong>{pendingSwitch.fromDisplayName}</strong> is raiding{" "}
                          <strong>{pendingSwitch.targetDisplayName}</strong>
                          {pendingSwitch.viewerCount > 0
                            ? ` (${formatViewers(pendingSwitch.viewerCount)} viewers)`
                            : ""}
                        </>
                      ) : (
                        <>
                          <strong>{pendingSwitch.fromDisplayName}</strong> went offline — switching
                          to <strong>{pendingSwitch.targetDisplayName}</strong>
                        </>
                      )}
                      {" "}in <strong className="mono">{pendingSwitch.secondsLeft}s</strong>
                    </span>
                    {pendingSwitch.kind === "raid" && pendingSwitch.raidBonusJoined && (
                      <span
                        className="meta-chip matcha mono"
                        title="Sent Twitch JoinRaid mutation — eligible for +250 Raid Channel Points"
                      >
                        +250 Raid Bonus
                      </span>
                    )}
                  </div>
                  <div className="autoswitch-actions">
                    <button
                      className="pill-btn primary"
                      style={{ height: 26, fontSize: 11.5 }}
                      onClick={() => executePendingSwitch(pendingSwitch)}
                    >
                      <ArrowRight size={12} />
                      Switch Now
                    </button>
                    <button
                      className="pill-btn"
                      style={{ height: 26, fontSize: 11.5 }}
                      onClick={() => setPendingSwitch(null)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <div
                className={`bento-grid count-${Math.min(4, activeChannels.length)} ${
                  isSpotlightLayout ? "layout-spotlight" : ""
                }`}
              >
                {stableDomChannels.map((ch) => {
                  const slotIndex = activeChannels.indexOf(ch);
                  const dragSourceInfo = streamDrag?.channel
                    ? channelMap[streamDrag.channel]
                    : null;
                  return (
                    <HlsPlayer
                      key={ch}
                      channel={ch}
                      displayName={channelMap[ch]?.display_name ?? ch}
                      previewImageUrl={channelMap[ch]?.stream?.preview_image_url ?? null}
                      avatarUrl={channelMap[ch]?.profile_image_url ?? null}
                      slotIndex={slotIndex}
                      lowLatency={settings.low_latency}
                      llPartsOrigin={settings.ll_parts_origin}
                      isFocused={focusedChannel === ch}
                      multiCount={activeChannels.length}
                      theaterMode={theaterMode}
                      autoDowngradeUnfocused={settings.auto_downgrade_unfocused}
                      audioFollowsFocus={settings.audio_follows_focus}
                      isSpotlightMode={isSpotlightLayout}
                      isDragging={Boolean(streamDrag?.active && streamDrag.channel === ch)}
                      isDropTarget={Boolean(streamDrag?.active && streamDropTarget === ch)}
                      dragSourceName={
                        streamDrag?.channel
                          ? dragSourceInfo?.display_name ?? streamDrag.channel
                          : null
                      }
                      onFocus={() => setFocusedChannel(ch)}
                      onClose={() => handleCloseStream(ch)}
                      onToggleTheater={() => setTheaterMode((v) => !v)}
                      onPromoteSpotlight={() => handlePromoteSpotlight(ch)}
                      onStartTileDrag={(e) => startStreamPointerDrag(e, ch)}
                      onMoveSlot={(delta) => handleMoveStreamSlot(ch, delta)}
                      onStreamEnded={triggerOfflineAutoSwitch}
                      onIntegrityRequired={handleIntegrityRequired}
                      onTelemetry={(t) => {
                        if (focusedChannel === ch) setPlayerTelemetry(t);
                      }}
                    />
                  );
                })}
              </div>

              {focusedChannel && (
                <section className="stream-info-bar" aria-label="Active stream details">
                  <div className="stream-info-left">
                    {focusedInfo?.profile_image_url ? (
                      <img
                        className="stream-info-avatar"
                        src={focusedInfo.profile_image_url}
                        alt={focusedInfo.display_name}
                      />
                    ) : (
                      <span
                        className="avatar-fallback"
                        style={{ width: 46, height: 46, fontSize: 18 }}
                      >
                        {focusedChannel[0]}
                      </span>
                    )}
                    <div className="stream-info-text">
                      <div className="stream-broadcaster-row">
                        <h1 className="stream-broadcaster-name">
                          {focusedInfo?.display_name ?? focusedChannel}
                        </h1>
                        {focusedInfo?.stream && (
                          <span className="meta-chip vermilion mono">
                            <Users size={11} />
                            {formatViewers(focusedInfo.stream.viewers_count)}
                          </span>
                        )}
                        {focusedInfo?.stream?.started_at && (
                          <span className="meta-chip mono">
                            {formatUptime(focusedInfo.stream.started_at)}
                          </span>
                        )}
                        {playerTelemetry?.resolution && (
                          <span className="meta-chip mono">
                            {playerTelemetry.resolution}
                            {playerTelemetry.codec ? ` · ${playerTelemetry.codec}` : ""}
                          </span>
                        )}
                      </div>
                      <p className="stream-title">
                        {focusedInfo?.stream?.title ?? "Live broadcast via BentoStream HLS Proxy"}
                      </p>
                      <div className="stream-tags-row">
                        {focusedInfo?.stream?.game_name && (
                          <span className="meta-chip">{focusedInfo.stream.game_name}</span>
                        )}
                        {focusedChannelDrops?.drops_active && (
                          <button
                            id="btn-stream-drops-active"
                            type="button"
                            className="meta-chip drops-active-pill"
                            onClick={() => setDropsOpen(true)}
                            title={`Drops Active on this channel: ${focusedChannelDrops.campaigns
                              .map((c) => c.name)
                              .join(" · ")} — click to view Drops Tracker`}
                          >
                            <Gift size={11} />
                            Drops Active
                            {focusedChannelDrops.campaigns.length > 1
                              ? ` (${focusedChannelDrops.campaigns.length})`
                              : ""}
                          </button>
                        )}
                        <span className="meta-chip matcha">
                          Local Proxy · {strategyLabel(settings.active_strategy)}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="stream-info-right">
                    <button
                      id="btn-stream-vods-clips"
                      className="pill-btn"
                      onClick={() => setArchiveChannel(focusedChannel)}
                      title="Browse this streamer's past broadcasts (VODs) and top Clips"
                    >
                      <Film size={13} />
                      VODs &amp; Clips
                    </button>
                    <button
                      id="btn-stream-points-streak"
                      className={`pill-btn ${
                        focusedWatchSession?.orb_due
                          ? "points-btn-orb"
                          : focusedWatchSession?.streak_eligible
                            ? "points-btn-eligible"
                            : ""
                      }`}
                      onClick={() => setPointsDrawerOpen(true)}
                      title="Open Watch Streak tracker, bonus orbs, and Channel Points rewards"
                    >
                      <Flame size={13} color={focusedWatchSession?.streak_eligible ? "var(--accent-matcha)" : "var(--accent-amber)"} />
                      {focusedWatchSession?.orb_due
                        ? "+50 Orb Ready"
                        : focusedWatchSession
                          ? `Streak ${focusedWatchSession.minutes_watched}m${
                              focusedWatchSession.streak_eligible ? " ✓" : "/10m"
                            }`
                          : focusedPoints?.points_name || "Points & Streak"}
                    </button>
                    <BentoSelect
                      direction="up"
                      align="right"
                      ariaLabel="Assign streamer to Bento folder"
                      value={focusedFolderId}
                      onChange={(val) => handleMoveChannel(focusedChannel, val || null)}
                      options={[
                        {
                          value: "",
                          label: "Folder: Unfiled",
                          dotColor: "var(--accent-slate)",
                        },
                        ...folderStore.folders.map((f) => ({
                          value: f.id,
                          label: `Folder: ${f.name}`,
                          dotColor: folderColorHex(f.color),
                        })),
                      ]}
                    />
                    <button
                      className="pill-btn"
                      onClick={() => setChatVisible((v) => !v)}
                    >
                      <MessageSquare size={13} />
                      {chatVisible ? "Hide Chat" : "Show Chat"}
                    </button>
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </main>

      <ChatPanel
        visible={chatVisible}
        channel={effectiveChatChannel}
        channelId={effectiveChatInfo?.id ?? null}
        activeChannels={effectiveChatActiveChannels}
        isOfflineChannel={Boolean(archiveChannel && !effectiveChatInfo?.is_live)}
        chatBackfillEnabled={settings.chat_backfill_enabled}
        authSession={authSession}
        webAuth={webAuth}
        preferNativeChat={settings.prefer_native_chat}
        channelPoints={archiveChannel || showingDiscover ? null : focusedPoints}
        watchSession={archiveChannel || showingDiscover ? null : focusedWatchSession}
        watchTrackingEnabled={settings.watch_streak_tracking}
        activePrediction={focusedPrediction}
        userPredictionBet={focusedUserPredictionBet}
        liveChannelBalance={archiveChannel || showingDiscover ? null : focusedLiveBalance}
        onToggleChatMode={handleToggleChatMode}
        onCloseChat={() => setChatVisible(false)}
        onOpenAuth={() => setAuthOpen(true)}
        onOpenPointsDrawer={() => setPointsDrawerOpen(true)}
        onOpenFirstPartyRewards={() => handleOpenFirstPartyRewards(effectiveChatChannel ?? undefined)}
        onSessionUpdate={(s) => setAuthSession(s)}
        onPredictionPlaced={(bet) =>
          setUserPredictionsByEventId((prev) => ({ ...prev, [bet.eventId]: bet }))
        }
        onDismissPrediction={(eventId) =>
          setDismissedPredictionIds((prev) => ({ ...prev, [eventId]: true }))
        }
        onBackgroundMention={handleBackgroundMention}
      />

      {/* Modals */}
      {pointsDrawerOpen && focusedChannel && (
        <ChannelPointsDrawer
          channel={focusedChannel}
          displayName={focusedInfo?.display_name ?? focusedChannel}
          channelPoints={focusedPoints}
          loadingPoints={loadingPoints}
          watchSnapshot={watchSnapshot}
          authSession={authSession}
          webAuth={webAuth}
          settings={settings}
          activeChannels={activeChannels}
          sessionEarnings={sessionEarnings}
          liveCommunityGoals={focusedLiveGoals}
          onGoalContributed={(cid, gid, amount) => {
            setCommunityGoalsByChannelId((prev) => {
              const base = prev[cid] ?? focusedPoints?.community_goals ?? [];
              return {
                ...prev,
                [cid]: base.map((g) =>
                  g.id === gid
                    ? { ...g, points_contributed: g.points_contributed + amount }
                    : g
                ),
              };
            });
          }}
          onClose={() => setPointsDrawerOpen(false)}
          onSaveSettings={handleSaveSettings}
          onOpenFirstPartyRewards={handleOpenFirstPartyRewards}
          onAckOrbClaimed={handleAckOrbClaimed}
          onRefreshPoints={() => refreshChannelPoints(focusedChannel)}
          onOpenAuth={() => {
            setPointsDrawerOpen(false);
            setAuthOpen(true);
          }}
          onSelectChannel={(login) => handleWatchChannel(login)}
        />
      )}
      {editingFolder.open && (
        <FolderEditModal
          folder={editingFolder.folder}
          onClose={() => setEditingFolder({ open: false, folder: null })}
          onSave={handleSaveFolder}
        />
      )}

      {addChannelModal.open && (
        <AddChannelModal
          folders={folderStore.folders}
          defaultFolderId={addChannelModal.defaultFolderId}
          onClose={() => setAddChannelModal({ open: false, defaultFolderId: null })}
          onAdd={handleAddChannel}
        />
      )}

      {backupOpen && (
        <BackupModal
          folderStore={folderStore}
          dataDir={health?.data_dir ?? "%APPDATA%/BentoStream"}
          onClose={() => setBackupOpen(false)}
          onImport={handleImportFolders}
        />
      )}

      {adblockOpen && (
        <AdblockModal
          settings={settings}
          status={adblockStatus}
          onClose={() => setAdblockOpen(false)}
          onSaveSettings={handleSaveSettings}
          onRefreshStatus={refreshAdblockStatus}
        />
      )}

      {authOpen && (
        <AuthModal
          settings={settings}
          session={authSession}
          webAuth={webAuth}
          onClose={() => setAuthOpen(false)}
          onSessionChange={(s) => setAuthSession(s)}
          onWebAuthChange={(wa) => setWebAuth(wa)}
          onFoldersSynced={(store, count) => {
            setFolderStore(store);
            refreshTrackedChannels();
            showToast(`Synced ${count} followed channels`);
          }}
        />
      )}

      {diagnosticsOpen && (
        <DiagnosticsModal
          health={health}
          defaultChannel={focusedChannel ?? topStreams[0]?.login ?? "jynxzi"}
          onClose={() => setDiagnosticsOpen(false)}
        />
      )}

      {dropsOpen && (
        <DropsModal
          settings={settings}
          webAuth={webAuth}
          initialOverview={dropsOverview}
          onClose={() => setDropsOpen(false)}
          onSaveSettings={handleSaveSettings}
          onOverviewUpdated={(ov) => setDropsOverview(ov)}
          onWatchChannel={handleWatchChannel}
          onAddToMultiView={handleAddToMultiView}
          onOpenAuthModal={() => setAuthOpen(true)}
        />
      )}

      {alertsModalOpen && (
        <AlertsSettingsModal
          settings={settings}
          folderStore={folderStore}
          onClose={() => setAlertsModalOpen(false)}
          onSaveSettings={handleSaveSettings}
          onTestInAppBanner={() => {
            const sample =
              topStreams[0] ??
              Object.values(channelMap).find((c) => c.is_live) ?? {
                id: "0",
                login: "bentostream",
                display_name: "BentoStream Test",
                profile_image_url: null,
                description: null,
                is_live: true,
                stream: {
                  id: "0",
                  title: "Live-now desktop notifications are active!",
                  viewers_count: 1337,
                  started_at: new Date().toISOString(),
                  game_name: "Just Chatting",
                  preview_image_url: null,
                },
              };
            pushLiveAlert(sample);
          }}
        />
      )}

      {streamDrag?.active && (
        <div
          className="drag-ghost-pill"
          style={{ left: streamDrag.x + 14, top: streamDrag.y + 12 }}
        >
          <GripVertical size={13} color="var(--ink-muted)" />
          {channelMap[streamDrag.channel]?.profile_image_url ? (
            <img
              className="drag-ghost-avatar"
              src={channelMap[streamDrag.channel].profile_image_url!}
              alt=""
            />
          ) : (
            <span className="drag-ghost-avatar-fallback">{streamDrag.channel[0]}</span>
          )}
          <span className="drag-ghost-name">
            {channelMap[streamDrag.channel]?.display_name ?? streamDrag.channel}
          </span>
          {streamDropTarget && (
            <span className="drag-ghost-target">
              ⇄ {channelMap[streamDropTarget]?.display_name ?? streamDropTarget}
            </span>
          )}
        </div>
      )}

      {/* Floating Live-Now Notification Banners */}
      {liveAlerts.length > 0 && (
        <div className="live-alerts-stack" aria-live="polite" aria-label="Live stream alerts">
          {liveAlerts.map((alert) => {
            const ch = alert.channel;
            return (
              <div key={alert.id} className="live-alert-card">
                <div className="live-alert-head">
                  {ch.profile_image_url ? (
                    <img className="live-alert-avatar" src={ch.profile_image_url} alt="" />
                  ) : (
                    <span className="avatar-fallback" style={{ width: 32, height: 32 }}>
                      {ch.login[0]}
                    </span>
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="live-alert-title">
                      <BellRing size={11} color="var(--accent-vermilion)" />
                      <span>{ch.display_name} is LIVE</span>
                    </div>
                    <div className="live-alert-game">
                      {ch.stream?.game_name ?? "Live"}
                    </div>
                  </div>
                  <button
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    onClick={() =>
                      setLiveAlerts((prev) => prev.filter((item) => item.id !== alert.id))
                    }
                    title="Dismiss alert"
                  >
                    <X size={12} />
                  </button>
                </div>
                {ch.stream?.title && (
                  <div className="live-alert-stream-title">{ch.stream.title}</div>
                )}
                <div className="live-alert-actions">
                  <button
                    className="pill-btn primary flex-1"
                    style={{ height: 25, fontSize: 11.5 }}
                    onClick={() => {
                      handleWatchChannel(ch.login, ch, true);
                      setLiveAlerts((prev) => prev.filter((item) => item.id !== alert.id));
                    }}
                  >
                    <Play size={11} />
                    Watch
                  </button>
                  <button
                    className="pill-btn"
                    style={{ height: 25, fontSize: 11.5 }}
                    onClick={() => {
                      handleAddToMultiView(ch.login, ch);
                      setLiveAlerts((prev) => prev.filter((item) => item.id !== alert.id));
                    }}
                  >
                    <LayoutGrid size={11} />
                    + Bento
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};

export default App;
