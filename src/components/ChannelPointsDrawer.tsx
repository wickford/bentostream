import React, { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Coins,
  ExternalLink,
  Flame,
  Gift,
  Play,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  Target,
  Trophy,
  X,
} from "lucide-react";
import {
  api,
  closeTwitchRewardsPanel,
  isTauriDesktop,
  isTwitchRewardsPanelOpen,
} from "../api/client";
import type {
  AppSettings,
  ChannelPointsInfo,
  CommunityGoalItem,
  PointsLeaderboardResponse,
  PublicAuthSession,
  PublicWebAuthSession,
  SessionPointsEarnings,
  WatchTrackerSnapshot,
} from "../types";

interface ChannelPointsDrawerProps {
  channel: string;
  displayName: string;
  channelPoints: ChannelPointsInfo | null;
  loadingPoints: boolean;
  watchSnapshot: WatchTrackerSnapshot | null;
  authSession: PublicAuthSession | null;
  webAuth: PublicWebAuthSession | null;
  settings: AppSettings;
  activeChannels: string[];
  sessionEarnings?: SessionPointsEarnings;
  liveCommunityGoals?: CommunityGoalItem[];
  onGoalContributed?: (channelId: string, goalId: string, amount: number) => void;
  onClose: () => void;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onOpenFirstPartyRewards: (channel: string) => Promise<void>;
  onAckOrbClaimed: (channel: string) => Promise<void>;
  onRefreshPoints: () => void;
  onOpenAuth: () => void;
  onSelectChannel?: (login: string) => void;
}

const STREAK_TIERS = [
  { streams: "2 streams", bonus: "+300" },
  { streams: "3 streams", bonus: "+350" },
  { streams: "4 streams", bonus: "+400" },
  { streams: "5+ streams", bonus: "+450" },
];

function formatReasonLabel(code: string): string {
  switch (code.toUpperCase()) {
    case "WATCH":
      return "Watch";
    case "CLAIM":
      return "Bonus Orbs";
    case "WATCH_STREAK":
      return "Watch Streak";
    case "RAID":
      return "Raids";
    case "PREDICTION":
      return "Predictions";
    case "COMMUNITY_GOAL":
      return "Goals";
    case "CHEER":
      return "Cheer";
    default:
      return code
        .toLowerCase()
        .split("_")
        .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
        .join(" ");
  }
}

function formatAutomaticRewardType(raw: string): string {
  switch (raw) {
    case "SEND_HIGHLIGHTED_MESSAGE":
    case "HIGHLIGHT_MESSAGE":
      return "Highlight My Message";
    case "SINGLE_MESSAGE_BYPASS_SUB_MODE":
      return "Send a Message in Sub-Only Mode";
    case "RANDOM_SUB_EMOTE_UNLOCK":
      return "Unlock a Random Sub Emote";
    case "CHOSEN_SUB_EMOTE_UNLOCK":
      return "Choose an Emote to Unlock";
    case "CHOSEN_MODIFIED_SUB_EMOTE_UNLOCK":
      return "Modify a Single Emote";
    case "CELEBRATION":
      return "On-Screen Celebration";
    case "GIGANTIFY_AN_EMOTE":
      return "Gigantify an Emote";
    case "MESSAGE_EFFECT":
      return "Message Effects";
    default:
      return raw
        .toLowerCase()
        .split("_")
        .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
        .join(" ");
  }
}

export const ChannelPointsDrawer: React.FC<ChannelPointsDrawerProps> = ({
  channel,
  displayName,
  channelPoints,
  loadingPoints,
  watchSnapshot,
  authSession,
  webAuth,
  settings,
  activeChannels,
  sessionEarnings,
  liveCommunityGoals,
  onGoalContributed,
  onClose,
  onSaveSettings,
  onOpenFirstPartyRewards,
  onAckOrbClaimed,
  onRefreshPoints,
  onOpenAuth,
  onSelectChannel,
}) => {
  const [drawerTab, setDrawerTab] = useState<"channel" | "leaderboard">("channel");
  const [rewardQuery, setRewardQuery] = useState("");
  const [panelOpen, setPanelOpen] = useState(false);
  const [savingToggle, setSavingToggle] = useState(false);
  const [leaderboard, setLeaderboard] = useState<PointsLeaderboardResponse | null>(null);
  const [loadingLeaderboard, setLoadingLeaderboard] = useState(false);
  const [claimingOrbs, setClaimingOrbs] = useState(false);
  const [claimFeedback, setClaimFeedback] = useState<string | null>(null);
  const [goalAmounts, setGoalAmounts] = useState<Record<string, string>>({});
  const [contributingGoalId, setContributingGoalId] = useState<string | null>(null);

  const normChannel = channel.toLowerCase();
  const isAuthed = Boolean(authSession && !authSession.needs_reauth);

  const mergedGoals = useMemo(() => {
    const byId = new Map<string, CommunityGoalItem>();
    for (const g of channelPoints?.community_goals ?? []) {
      byId.set(g.id, g);
    }
    for (const g of liveCommunityGoals ?? []) {
      byId.set(g.id, g);
    }
    return Array.from(byId.values()).filter(
      (g) => g.status !== "ARCHIVED" && g.status !== "DELETED"
    );
  }, [channelPoints?.community_goals, liveCommunityGoals]);

  const focusedLiveBalance = useMemo(() => {
    const cid = channelPoints?.channel_id;
    if (!cid || !sessionEarnings) return null;
    return cid in sessionEarnings.liveBalancesByChannelId
      ? sessionEarnings.liveBalancesByChannelId[cid]
      : null;
  }, [channelPoints?.channel_id, sessionEarnings]);

  const reasonEntries = useMemo(() => {
    if (!sessionEarnings) return [];
    return Object.entries(sessionEarnings.byReason)
      .filter(([, pts]) => pts > 0)
      .sort((a, b) => b[1] - a[1]);
  }, [sessionEarnings]);

  const currentSession = useMemo(
    () => watchSnapshot?.sessions.find((s) => s.login === normChannel) ?? null,
    [watchSnapshot, normChannel]
  );

  const filteredRewards = useMemo(() => {
    const all = channelPoints?.custom_rewards ?? [];
    const q = rewardQuery.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (r) => r.title.toLowerCase().includes(q) || r.prompt.toLowerCase().includes(q)
    );
  }, [channelPoints, rewardQuery]);

  const enabledAutoRewards = useMemo(
    () => (channelPoints?.automatic_rewards ?? []).filter((r) => r.is_enabled),
    [channelPoints]
  );

  useEffect(() => {
    let mounted = true;
    isTwitchRewardsPanelOpen().then((open) => {
      if (mounted) setPanelOpen(open);
    });
    return () => {
      mounted = false;
    };
  }, [channel]);

  const refreshLeaderboard = async () => {
    if (!webAuth?.connected) return;
    setLoadingLeaderboard(true);
    try {
      const res = await api.getPointsLeaderboard();
      setLeaderboard(res);
    } catch {
      // ignore transient errors
    } finally {
      setLoadingLeaderboard(false);
    }
  };

  useEffect(() => {
    if (drawerTab === "leaderboard" && webAuth?.connected && !leaderboard) {
      refreshLeaderboard();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawerTab, webAuth?.connected]);

  const handleClaimOrbsNow = async () => {
    if (!webAuth?.connected) return;
    setClaimingOrbs(true);
    setClaimFeedback(null);
    try {
      const targets = Array.from(new Set([normChannel, ...activeChannels]));
      const res = await api.autoClaimPointsOrbs(targets);
      if (res.claimed.length > 0) {
        const total = res.claimed.reduce((acc, ev) => acc + ev.points_earned, 0);
        setClaimFeedback(
          `Claimed +${total.toLocaleString()} bonus points across ${res.claimed.length} channel${
            res.claimed.length === 1 ? "" : "s"
          }!`
        );
      } else {
        setClaimFeedback(`Checked ${res.checked} active channel(s) — no bonus orb ready right now.`);
      }
      if (drawerTab === "leaderboard") {
        await refreshLeaderboard();
      }
    } catch (err) {
      setClaimFeedback(err instanceof Error ? err.message : "Auto-claim check failed");
    } finally {
      setClaimingOrbs(false);
    }
  };

  const handleToggleSetting = async (
    key:
      | "watch_streak_tracking"
      | "auto_sync_rewards_panel"
      | "auto_claim_channel_points"
      | "auto_claim_moments"
  ) => {
    setSavingToggle(true);
    try {
      await onSaveSettings({ ...settings, [key]: !settings[key] });
    } finally {
      setSavingToggle(false);
    }
  };

  const handleContributeGoal = async (goal: CommunityGoalItem, explicitAmount?: number) => {
    if (!webAuth?.connected || !channelPoints?.channel_id) return;
    const raw = explicitAmount ?? Math.floor(Number(goalAmounts[goal.id] ?? "100") || 0);
    if (raw <= 0) {
      setClaimFeedback("Enter a contribution amount greater than 0.");
      return;
    }
    setContributingGoalId(goal.id);
    setClaimFeedback(null);
    try {
      const res = await api.contributeCommunityGoal(channelPoints.channel_id, goal.id, raw);
      setClaimFeedback(res.message);
      if (res.contributed) {
        onGoalContributed?.(channelPoints.channel_id, goal.id, raw);
      }
    } catch (err) {
      setClaimFeedback(err instanceof Error ? err.message : "Failed to contribute to goal");
    } finally {
      setContributingGoalId(null);
    }
  };

  const handleLaunchPanel = async () => {
    await onOpenFirstPartyRewards(normChannel);
    if (isTauriDesktop()) {
      setPanelOpen(true);
    }
  };

  const handleCloseDockedPanel = async () => {
    await closeTwitchRewardsPanel();
    setPanelOpen(false);
  };

  const pointsName = channelPoints?.points_name || "Channel Points";
  const minutesWatched = currentSession?.minutes_watched ?? 0;
  const streakPct = Math.min(100, Math.round((minutesWatched / 10) * 100));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card points-modal-card"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={`Channel Points & Watch Streak for ${displayName}`}
      >
        <div className="modal-header">
          <h2>
            {channelPoints?.image_url ? (
              <img className="points-header-icon" src={channelPoints.image_url} alt="" />
            ) : (
              <Coins size={18} color="var(--accent-amber)" />
            )}
            <span>
              {displayName} — {pointsName} &amp; Watch Streak
            </span>
          </h2>
          <button className="icon-btn" onClick={onClose} title="Close">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="drops-tabs" role="tablist" style={{ alignSelf: "flex-start" }}>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === "channel"}
              className={`drops-tab-btn ${drawerTab === "channel" ? "active" : ""}`}
              onClick={() => setDrawerTab("channel")}
            >
              <Flame size={12} /> This Channel
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === "leaderboard"}
              className={`drops-tab-btn ${drawerTab === "leaderboard" ? "active" : ""}`}
              onClick={() => setDrawerTab("leaderboard")}
            >
              <Trophy size={12} /> Points Leaderboard
            </button>
          </div>

          {claimFeedback && <div className="notice-banner success">{claimFeedback}</div>}

          {drawerTab === "leaderboard" ? (
            <div className="panel-section">
              <div className="panel-section-title">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Trophy size={15} color="var(--accent-amber)" />
                  Cross-Channel Points Leaderboard
                </span>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  {webAuth?.connected && (
                    <>
                      <button
                        className="pill-btn primary"
                        style={{ height: 26, fontSize: 11.5 }}
                        onClick={handleClaimOrbsNow}
                        disabled={claimingOrbs}
                      >
                        <Sparkles size={11} />
                        {claimingOrbs ? "Checking…" : "Claim +50 Orbs Now"}
                      </button>
                      <button
                        className="icon-btn"
                        onClick={refreshLeaderboard}
                        disabled={loadingLeaderboard}
                        title="Refresh balances across tracked channels"
                      >
                        <RefreshCw size={13} className={loadingLeaderboard ? "spin" : ""} />
                      </button>
                    </>
                  )}
                </div>
              </div>

              {!webAuth?.connected ? (
                <div className="points-auth-callout">
                  <div>
                    <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-primary)" }}>
                      Connect Optional First-Party Web Session to read balances &amp; auto-claim orbs
                    </div>
                    <div style={{ fontSize: 12, color: "var(--ink-secondary)", marginTop: 2 }}>
                      Reading live Channel Points balances across your tracked channels and
                      auto-claiming +50 bonus chests uses your optional local Twitch{" "}
                      <code>auth-token</code>.
                    </div>
                  </div>
                  <button className="pill-btn primary" onClick={onOpenAuth}>
                    Set Up Web Session
                  </button>
                </div>
              ) : (
                <>
                  <div className="points-telemetry-row">
                    <div className="points-stat-tile">
                      <span className="points-stat-label">Total Tracked Points</span>
                      <span className="points-stat-value mono">
                        {(leaderboard?.total_balance ?? 0).toLocaleString()}
                      </span>
                    </div>
                    <div className="points-stat-tile">
                      <span className="points-stat-label">Orbs Auto-Claimed</span>
                      <span className="points-stat-value mono" style={{ color: "var(--accent-matcha)" }}>
                        {leaderboard?.session_orbs_claimed ?? 0} (+
                        {(leaderboard?.session_bonus_points ?? 0).toLocaleString()} pts)
                      </span>
                    </div>
                    <div className="points-stat-tile">
                      <span className="points-stat-label">Channels Ranked</span>
                      <span className="points-stat-value mono">
                        {leaderboard?.channels.length ?? 0}
                      </span>
                    </div>
                  </div>

                  {loadingLeaderboard && !leaderboard ? (
                    <div className="points-empty">Fetching Channel Points balances across your folders…</div>
                  ) : (leaderboard?.channels.length ?? 0) === 0 ? (
                    <div className="points-empty">
                      No Channel Points balances returned yet. Add channels to your sidebar or hit
                      Refresh.
                    </div>
                  ) : (
                    <div className="points-leaderboard-list">
                      {leaderboard!.channels.map((item, idx) => (
                        <div key={item.login} className="leaderboard-row">
                          <span className={`leaderboard-rank mono ${idx < 3 ? "top" : ""}`}>
                            #{idx + 1}
                          </span>
                          {item.avatar_url ? (
                            <img className="leaderboard-avatar" src={item.avatar_url} alt="" />
                          ) : (
                            <span className="avatar-fallback" style={{ width: 28, height: 28 }}>
                              {item.login[0]}
                            </span>
                          )}
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div className="leaderboard-name">{item.display_name}</div>
                            <div className="leaderboard-currency">
                              {item.points_icon_url && (
                                <img
                                  className="leaderboard-currency-icon"
                                  src={item.points_icon_url}
                                  alt=""
                                />
                              )}
                              <span>{item.points_name}</span>
                            </div>
                          </div>
                          {item.has_available_claim && (
                            <span className="meta-chip matcha mono">+50 Ready</span>
                          )}
                          <span className="leaderboard-balance mono">
                            {item.balance.toLocaleString()}
                          </span>
                          {onSelectChannel && (
                            <button
                              className="icon-btn"
                              onClick={() => {
                                onSelectChannel(item.login);
                                onClose();
                              }}
                              title={`Open ${item.display_name}`}
                            >
                              <Play size={12} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <>
              {/* Section 1: Watch Streak & Passive Points Tracker */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Flame size={15} color="var(--accent-amber)" />
                First-Party Watch Streak &amp; Passive Points
              </span>
              {!isAuthed ? (
                <span className="meta-chip amber">Sign in required</span>
              ) : !settings.watch_streak_tracking ? (
                <span className="meta-chip">Tracking Paused</span>
              ) : currentSession?.streak_eligible ? (
                <span className="meta-chip matcha">
                  <CheckCircle2 size={11} />
                  Streak Eligible ({minutesWatched}m)
                </span>
              ) : (
                <span className="meta-chip amber mono">
                  {minutesWatched}m / 10m to streak
                </span>
              )}
            </div>

            {!isAuthed ? (
              <div className="points-auth-callout">
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ink-primary)" }}>
                    Connect your Twitch account to credit watch time
                  </div>
                  <div style={{ fontSize: 12, color: "var(--ink-secondary)", marginTop: 2 }}>
                    BentoStream sends official Twitch watch-time heartbeats tied to your Twitch user
                    ID so you earn passive {pointsName} and build Watch Streaks while watching
                    ad-free.
                  </div>
                </div>
                <button className="pill-btn primary" onClick={onOpenAuth}>
                  Connect Twitch
                </button>
              </div>
            ) : (
              <>
                <div className="points-progress-wrap">
                  <div className="points-progress-meta">
                    <span>
                      {currentSession?.streak_eligible
                        ? "Watch Streak threshold met for this broadcast!"
                        : `Watch ${Math.max(0, 10 - minutesWatched)} more minute${
                            10 - minutesWatched === 1 ? "" : "s"
                          } to count toward your consecutive Watch Streak`}
                    </span>
                    <span className="mono">{streakPct}%</span>
                  </div>
                  <div className="points-progress-track">
                    <div
                      className={`points-progress-fill ${
                        currentSession?.streak_eligible ? "eligible" : ""
                      }`}
                      style={{ width: `${streakPct}%` }}
                    />
                  </div>
                </div>

                <div className="points-telemetry-row">
                  <div className="points-stat-tile">
                    <span className="points-stat-label">Bonus +50 Orb</span>
                    {currentSession?.orb_due ? (
                      <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3 }}>
                        <span className="meta-chip matcha">
                          <span className="orb-pulse-dot" />
                          Ready to claim
                        </span>
                        <button
                          className="pill-btn"
                          style={{ height: 22, fontSize: 11, padding: "0 7px" }}
                          onClick={() => onAckOrbClaimed(normChannel)}
                          title="Reset 15-minute orb countdown after claiming"
                        >
                          Reset timer
                        </button>
                      </div>
                    ) : (
                      <span className="points-stat-value mono">
                        ~{currentSession?.next_orb_in_minutes ?? 15}m remaining
                      </span>
                    )}
                  </div>

                  <div className="points-stat-tile">
                    <span className="points-stat-label">Watch Heartbeat</span>
                    <span className="points-stat-value mono">
                      {currentSession?.last_error
                        ? currentSession.last_error
                        : currentSession?.last_http_status
                          ? `HTTP ${currentSession.last_http_status} OK · ${
                              watchSnapshot?.total_heartbeats_sent ?? 0
                            } sent`
                          : settings.watch_streak_tracking
                            ? "Warming up (~15s)…"
                            : "Disabled"}
                    </span>
                  </div>

                  <div className="points-stat-tile">
                    <span className="points-stat-label">
                      Active Slots (max {watchSnapshot?.max_concurrent_channels ?? 2})
                    </span>
                    <span className="points-stat-value mono">
                      {watchSnapshot?.active_channels?.length
                        ? watchSnapshot.active_channels.join(", ")
                        : normChannel}
                    </span>
                  </div>
                </div>

                <div className="streak-tier-grid" aria-label="Twitch Watch Streak bonus tiers">
                  {STREAK_TIERS.map((tier) => (
                    <div key={tier.streams} className="streak-tier-pill">
                      <span className="streak-tier-streams">{tier.streams}</span>
                      <span className="streak-tier-bonus mono">{tier.bonus} pts</span>
                    </div>
                  ))}
                </div>
              </>
            )}

            <div className="points-toggles">
              <label className="points-toggle-row">
                <input
                  type="checkbox"
                  checked={settings.watch_streak_tracking}
                  disabled={savingToggle}
                  onChange={() => handleToggleSetting("watch_streak_tracking")}
                />
                <span>
                  Send Twitch watch-time heartbeats every 60s (up to 2 streams in Bento multi-view)
                </span>
              </label>

              <label className="points-toggle-row">
                <input
                  type="checkbox"
                  checked={settings.auto_claim_channel_points}
                  disabled={savingToggle}
                  onChange={() => handleToggleSetting("auto_claim_channel_points")}
                />
                <span>
                  Auto-claim +50 Channel Points bonus orbs instantly via PubSub while watching
                  {webAuth?.connected ? " (active)" : " (requires First-Party Web Session)"}
                </span>
              </label>

              <label className="points-toggle-row">
                <input
                  type="checkbox"
                  checked={settings.auto_claim_moments}
                  disabled={savingToggle}
                  onChange={() => handleToggleSetting("auto_claim_moments")}
                />
                <span>
                  Auto-claim Twitch Channel Moments badges when active
                  {webAuth?.connected ? " (PubSub)" : " (requires First-Party Web Session)"}
                </span>
              </label>

              <label className="points-toggle-row">
                <input
                  type="checkbox"
                  checked={settings.auto_sync_rewards_panel}
                  disabled={savingToggle}
                  onChange={() => handleToggleSetting("auto_sync_rewards_panel")}
                />
                <span>
                  Auto-sync the docked First-Party Twitch Rewards panel when switching channels
                </span>
              </label>
            </div>
          </div>

          {/* Real-Time PubSub Session Earnings Breakdown */}
          {webAuth?.connected && sessionEarnings && (
            <div className="panel-section">
              <div className="panel-section-title">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Radio size={14} color="var(--accent-matcha)" />
                  Real-Time Session Points Ledger
                </span>
                <span
                  className={`meta-chip mono ${
                    sessionEarnings.pubsubConnected ? "matcha" : "amber"
                  }`}
                >
                  {sessionEarnings.pubsubConnected ? "PubSub Live" : "Polling Fallback"}
                </span>
              </div>
              <div className="points-telemetry-row">
                <div className="points-stat-tile">
                  <span className="points-stat-label">Live Balance ({displayName})</span>
                  <span className="points-stat-value mono">
                    {focusedLiveBalance !== null
                      ? `${focusedLiveBalance.toLocaleString()} ${pointsName}`
                      : "Waiting for next gain…"}
                  </span>
                </div>
                <div className="points-stat-tile">
                  <span className="points-stat-label">Earned This Session</span>
                  <span className="points-stat-value mono" style={{ color: "var(--accent-matcha)" }}>
                    +{sessionEarnings.totalEarned.toLocaleString()} pts
                  </span>
                </div>
                <div className="points-stat-tile">
                  <span className="points-stat-label">Raids &amp; Moments</span>
                  <span className="points-stat-value mono">
                    {sessionEarnings.raidsJoined} raids · {sessionEarnings.momentsClaimed} moments
                  </span>
                </div>
              </div>
              {reasonEntries.length > 0 && (
                <div className="points-reason-pills">
                  {reasonEntries.map(([code, pts]) => (
                    <span key={code} className="meta-chip mono">
                      {formatReasonLabel(code)}: +{pts.toLocaleString()}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Active Community Goals (live via community-points-channel-v1 + initial GQL) */}
          {mergedGoals.length > 0 && (
            <div className="panel-section">
              <div className="panel-section-title">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Target size={14} color="var(--accent-cobalt)" />
                  Active Community Goals ({mergedGoals.length})
                </span>
                <span className="meta-chip mono">Live Progress</span>
              </div>
              <div className="community-goals-list">
                {mergedGoals.map((goal) => {
                  const pct =
                    goal.amount_needed > 0
                      ? Math.min(100, Math.round((goal.points_contributed / goal.amount_needed) * 100))
                      : 0;
                  const remaining = Math.max(0, goal.amount_needed - goal.points_contributed);
                  const customAmt = goalAmounts[goal.id] ?? "100";
                  const canContribute =
                    Boolean(webAuth?.connected) &&
                    goal.is_in_stock &&
                    goal.status === "STARTED" &&
                    remaining > 0;
                  return (
                    <div key={goal.id} className="community-goal-card">
                      <div className="community-goal-head">
                        <div style={{ minWidth: 0 }}>
                          <div className="community-goal-title">{goal.title}</div>
                          {goal.description && (
                            <div className="community-goal-desc">{goal.description}</div>
                          )}
                        </div>
                        <span
                          className={`meta-chip mono ${
                            goal.status === "FULFILLED" ? "matcha" : "amber"
                          }`}
                        >
                          {pct}%
                        </span>
                      </div>
                      <div className="points-progress-track">
                        <div
                          className="points-progress-fill eligible"
                          style={{
                            width: `${pct}%`,
                            backgroundColor: goal.background_color || undefined,
                          }}
                        />
                      </div>
                      <div className="community-goal-meta mono">
                        <span>
                          {goal.points_contributed.toLocaleString()} /{" "}
                          {goal.amount_needed.toLocaleString()} {pointsName}
                        </span>
                        {goal.per_stream_user_maximum_contribution > 0 && (
                          <span>
                            Max {goal.per_stream_user_maximum_contribution.toLocaleString()}/stream
                          </span>
                        )}
                      </div>
                      {canContribute ? (
                        <div className="community-goal-actions">
                          {[100, 500].map((amt) => (
                            <button
                              key={amt}
                              type="button"
                              className="pill-btn"
                              style={{ height: 24, fontSize: 11, padding: "0 8px" }}
                              disabled={contributingGoalId !== null}
                              onClick={() => handleContributeGoal(goal, amt)}
                            >
                              +{amt}
                            </button>
                          ))}
                          <input
                            type="number"
                            min={1}
                            max={Math.max(1, remaining)}
                            className="community-goal-input mono"
                            value={customAmt}
                            onChange={(e) =>
                              setGoalAmounts((prev) => ({ ...prev, [goal.id]: e.target.value }))
                            }
                            aria-label={`Points to contribute to ${goal.title}`}
                          />
                          <button
                            type="button"
                            className="pill-btn primary"
                            style={{ height: 24, fontSize: 11, padding: "0 9px" }}
                            disabled={contributingGoalId !== null}
                            onClick={() => handleContributeGoal(goal)}
                          >
                            {contributingGoalId === goal.id ? "Sending…" : "Contribute"}
                          </button>
                        </div>
                      ) : !webAuth?.connected && remaining > 0 ? (
                        <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                          Connect First-Party Web Session to contribute natively.
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Section 2: First-Party Click-to-Claim Orbs & Redemptions Panel */}
          <div className="panel-section points-companion-card">
            <div className="panel-section-title">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Gift size={15} color="var(--accent-matcha)" />
                Claim +50 Orbs, Redeem Rewards &amp; Share Watch Streaks
              </span>
              {panelOpen && <span className="meta-chip matcha">Docked &amp; Synced</span>}
            </div>
            <p className="points-helper-copy">
              Twitch requires a first-party <code>twitch.tv</code> session to click{" "}
              <strong>+50 bonus chests</strong>, submit <strong>custom redemptions</strong>, vote in{" "}
              <strong>predictions</strong>, or share a <strong>Watch Streak milestone</strong>. Open
              the docked companion panel once—your Twitch login persists across restarts and follows
              your active BentoStream channel automatically.
            </p>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <button
                id="btn-drawer-open-rewards-panel"
                className="pill-btn primary"
                onClick={handleLaunchPanel}
              >
                <ExternalLink size={13} />
                {panelOpen
                  ? `Focus First-Party Panel (#${normChannel})`
                  : `Open Docked First-Party Panel (#${normChannel})`}
              </button>
              {panelOpen && isTauriDesktop() && (
                <button className="pill-btn" onClick={handleCloseDockedPanel}>
                  Close Docked Panel
                </button>
              )}
            </div>
          </div>

          {/* Section 3: Broadcaster Rewards Catalog */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Sparkles size={14} color="var(--accent-amber)" />
                {displayName}&apos;s {pointsName} Rewards
                {channelPoints ? ` (${channelPoints.custom_rewards.length})` : ""}
              </span>
              <button
                className="icon-btn"
                onClick={onRefreshPoints}
                title="Refresh rewards catalog"
                disabled={loadingPoints}
              >
                <RefreshCw size={13} className={loadingPoints ? "spin" : ""} />
              </button>
            </div>

            {loadingPoints && !channelPoints ? (
              <div className="points-empty">Loading {displayName}&apos;s rewards catalog…</div>
            ) : !channelPoints || !channelPoints.is_enabled ? (
              <div className="points-empty">
                Channel Points are not currently enabled for <strong>{displayName}</strong>.
              </div>
            ) : (
              <>
                {channelPoints.custom_rewards.length > 6 && (
                  <div className="points-search-wrap">
                    <Search size={13} color="var(--ink-muted)" />
                    <input
                      className="points-search-input"
                      placeholder={`Filter ${channelPoints.custom_rewards.length} rewards…`}
                      value={rewardQuery}
                      onChange={(e) => setRewardQuery(e.target.value)}
                    />
                  </div>
                )}

                {filteredRewards.length === 0 ? (
                  <div className="points-empty">
                    {channelPoints.custom_rewards.length === 0
                      ? `${displayName} has no custom rewards configured right now.`
                      : "No rewards match your filter."}
                  </div>
                ) : (
                  <div className="rewards-grid">
                    {filteredRewards.map((reward) => {
                      const available =
                        reward.is_enabled && !reward.is_paused && reward.is_in_stock;
                      return (
                        <button
                          key={reward.id}
                          type="button"
                          className={`reward-card ${available ? "" : "reward-card-disabled"}`}
                          onClick={handleLaunchPanel}
                          title={
                            available
                              ? `Open First-Party Panel to redeem "${reward.title}"`
                              : `"${reward.title}" is currently unavailable`
                          }
                        >
                          <div
                            className="reward-icon-box"
                            style={{
                              backgroundColor: reward.background_color || "#252b34",
                            }}
                          >
                            {reward.image_url ? (
                              <img src={reward.image_url} alt="" />
                            ) : (
                              <Gift size={16} color="#fff" />
                            )}
                          </div>
                          <div className="reward-card-content">
                            <div className="reward-card-top">
                              <span className="reward-card-title">{reward.title}</span>
                              <span className="reward-cost-pill mono">
                                {reward.cost.toLocaleString()}
                              </span>
                            </div>
                            {reward.prompt && (
                              <p className="reward-card-prompt">{reward.prompt}</p>
                            )}
                            <div className="reward-meta-tags">
                              {reward.is_user_input_required && (
                                <span className="reward-tag">Text Input</span>
                              )}
                              {reward.is_paused && <span className="reward-tag warn">Paused</span>}
                              {!reward.is_in_stock && (
                                <span className="reward-tag warn">Out of Stock</span>
                              )}
                              {!reward.is_enabled && (
                                <span className="reward-tag warn">Disabled</span>
                              )}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {enabledAutoRewards.length > 0 && (
                  <div className="auto-rewards-strip">
                    <span className="auto-rewards-heading">Built-in Twitch Rewards:</span>
                    {enabledAutoRewards.map((ar) => (
                      <button
                        key={ar.id}
                        type="button"
                        className="auto-reward-chip"
                        onClick={handleLaunchPanel}
                        title="Redeem in First-Party Panel"
                      >
                        <span>{formatAutomaticRewardType(ar.reward_type)}</span>
                        <span className="mono">{ar.cost.toLocaleString()}</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
            </>
          )}
        </div>

        <div className="modal-footer">
          <span style={{ marginRight: "auto", fontSize: 11.5, color: "var(--ink-muted)" }}>
            Spade endpoint: <code className="mono">{watchSnapshot?.spade_url ?? "spade.twitch.tv/track"}</code>
          </span>
          <button className="pill-btn" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
