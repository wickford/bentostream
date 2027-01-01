import React, { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Gift,
  LayoutGrid,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { api, openExternalUrl } from "../api/client";
import type {
  AppSettings,
  ChannelStatus,
  DropCampaignItem,
  DropsOverviewResponse,
  PublicWebAuthSession,
} from "../types";
import { formatViewers } from "../utils/format";

interface DropsModalProps {
  settings: AppSettings;
  webAuth: PublicWebAuthSession | null;
  initialOverview: DropsOverviewResponse | null;
  onClose: () => void;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onOverviewUpdated: (overview: DropsOverviewResponse) => void;
  onWatchChannel: (login: string, info?: ChannelStatus, forceLive?: boolean) => void;
  onAddToMultiView: (login: string, info?: ChannelStatus) => void;
  onOpenAuthModal: () => void;
}

type DropsTab = "inventory" | "campaigns" | "streams";

function formatShortDate(iso: string): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

export const DropsModal: React.FC<DropsModalProps> = ({
  settings,
  webAuth,
  initialOverview,
  onClose,
  onSaveSettings,
  onOverviewUpdated,
  onWatchChannel,
  onAddToMultiView,
  onOpenAuthModal,
}) => {
  const [tab, setTab] = useState<DropsTab>(
    webAuth?.connected ? "inventory" : "streams"
  );
  const [overview, setOverview] = useState<DropsOverviewResponse | null>(initialOverview);
  const [loading, setLoading] = useState(!initialOverview);
  const [searchQuery, setSearchQuery] = useState("");
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(
    null
  );

  const refreshDrops = async () => {
    setLoading(true);
    setFeedback(null);
    try {
      const next = await api.getDropsOverview();
      setOverview(next);
      onOverviewUpdated(next);
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to refresh Twitch Drops",
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    refreshDrops();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const claimableCount = useMemo(() => {
    if (!overview) return 0;
    let count = 0;
    for (const c of overview.in_progress_campaigns) {
      for (const d of c.drops) {
        if (d.can_claim) count += 1;
      }
    }
    return count;
  }, [overview]);

  const filteredCampaigns = useMemo(() => {
    const list = overview?.active_campaigns ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) =>
        c.game_name.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        c.drops.some((d) => d.name.toLowerCase().includes(q))
    );
  }, [overview, searchQuery]);

  const filteredStreams = useMemo(() => {
    const list = overview?.live_drops_streams ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.game_name.toLowerCase().includes(q) ||
        s.display_name.toLowerCase().includes(q) ||
        s.title.toLowerCase().includes(q)
    );
  }, [overview, searchQuery]);

  const handleClaimDrop = async (dropInstanceId: string) => {
    setClaimingId(dropInstanceId);
    setFeedback(null);
    try {
      const res = await api.claimDropReward(dropInstanceId);
      setFeedback({
        kind: res.claimed ? "success" : "error",
        text: res.message,
      });
      if (res.claimed) {
        await refreshDrops();
      }
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to claim Drop reward",
      });
    } finally {
      setClaimingId(null);
    }
  };

  const handleFindStreamForGame = (campaign: DropCampaignItem) => {
    setSearchQuery(campaign.game_name);
    setTab("streams");
  };

  const handleWatchDropsStream = (
    item: DropsOverviewResponse["live_drops_streams"][number],
    addToBento: boolean
  ) => {
    const statusObj: ChannelStatus = {
      id: item.channel_id,
      login: item.login,
      display_name: item.display_name,
      profile_image_url: item.avatar_url,
      description: null,
      is_live: true,
      stream: {
        id: "",
        title: item.title,
        viewers_count: item.viewers_count,
        started_at: "",
        game_name: item.game_name,
        game_id: item.game_id,
        preview_image_url: null,
      },
    };
    if (addToBento) {
      onAddToMultiView(item.login, statusObj);
    } else {
      onWatchChannel(item.login, statusObj, true);
    }
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card drops-modal-card"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Twitch Drops Tracker"
      >
        <div className="modal-header">
          <h2>
            <Gift size={18} color="var(--accent-matcha)" />
            <span>Twitch Drops Tracker</span>
            {claimableCount > 0 && (
              <span className="meta-chip matcha mono">{claimableCount} ready to claim</span>
            )}
          </h2>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              className="icon-btn"
              onClick={refreshDrops}
              disabled={loading}
              title="Refresh Drops & campaigns"
            >
              <RefreshCw size={14} className={loading ? "spin" : ""} />
            </button>
            <button className="icon-btn" onClick={onClose} title="Close">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          {feedback && (
            <div className={`notice-banner ${feedback.kind}`}>{feedback.text}</div>
          )}

          {/* Tab Strip + Search */}
          <div className="drops-toolbar">
            <div className="drops-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "inventory"}
                className={`drops-tab-btn ${tab === "inventory" ? "active" : ""}`}
                onClick={() => setTab("inventory")}
              >
                My Inventory
                {overview?.in_progress_campaigns.length ? (
                  <span className="drops-tab-count">
                    {overview.in_progress_campaigns.length}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "campaigns"}
                className={`drops-tab-btn ${tab === "campaigns" ? "active" : ""}`}
                onClick={() => setTab("campaigns")}
              >
                Campaigns
                {overview?.active_campaigns.length ? (
                  <span className="drops-tab-count">{overview.active_campaigns.length}</span>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "streams"}
                className={`drops-tab-btn ${tab === "streams" ? "active" : ""}`}
                onClick={() => setTab("streams")}
              >
                Live Drops Streams
                {overview?.live_drops_streams.length ? (
                  <span className="drops-tab-count">{overview.live_drops_streams.length}</span>
                ) : null}
              </button>
            </div>

            {tab !== "inventory" && (
              <div className="points-search-wrap" style={{ flex: 1, minWidth: 180 }}>
                <Search size={13} color="var(--ink-muted)" />
                <input
                  className="text-input"
                  style={{ height: 30, fontSize: 12 }}
                  placeholder="Filter by game or streamer…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
            )}
          </div>

          {/* Auto-Claim toggle bar */}
          {webAuth?.connected && (
            <div className="drops-autoclaim-bar">
              <label className="points-toggle-row" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={settings.auto_claim_drops}
                  onChange={() =>
                    onSaveSettings({
                      ...settings,
                      auto_claim_drops: !settings.auto_claim_drops,
                    })
                  }
                />
                <span>Auto-claim completed Drops rewards in the background</span>
              </label>
              <span className="meta-chip mono">
                Session claimed: {overview?.session_drops_claimed ?? 0}
              </span>
            </div>
          )}

          {/* Tab 1: Personal Inventory & Progress */}
          {tab === "inventory" && (
            <>
              {!webAuth?.connected ? (
                <div className="panel-section">
                  <div className="points-auth-callout">
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 700, color: "var(--ink-primary)" }}>
                        Connect your optional First-Party Twitch Web Session
                      </div>
                      <div style={{ fontSize: 12, color: "var(--ink-secondary)", marginTop: 3 }}>
                        Twitch&apos;s Drops Inventory &amp; one-click claiming require a first-party{" "}
                        <code>auth-token</code> cookie (which also unlocks Turbo ad-free streams,
                        sub-only VODs, and background +50 Channel Points auto-claim). Meanwhile,{" "}
                        <strong>Live Drops Streams</strong> works right now with zero login.
                      </div>
                    </div>
                    <button
                      className="pill-btn primary"
                      onClick={() => {
                        onClose();
                        onOpenAuthModal();
                      }}
                    >
                      <Sparkles size={13} />
                      Set Up Web Session
                    </button>
                  </div>
                </div>
              ) : loading && !overview ? (
                <div className="drops-empty">Loading your Twitch Drops inventory…</div>
              ) : (overview?.in_progress_campaigns.length ?? 0) === 0 ? (
                <div className="drops-empty">
                  No Drops campaigns currently in progress. Watch any channel in{" "}
                  <button
                    type="button"
                    className="link-inline-btn"
                    onClick={() => setTab("streams")}
                  >
                    Live Drops Streams
                  </button>{" "}
                  to start earning rewards!
                </div>
              ) : (
                <div className="drops-campaign-list">
                  {overview!.in_progress_campaigns.map((camp) => (
                    <div key={camp.id} className="drops-campaign-card">
                      <div className="drops-campaign-head">
                        {camp.game_box_art_url && (
                          <img
                            className="drops-box-art"
                            src={camp.game_box_art_url}
                            alt={camp.game_name}
                          />
                        )}
                        <div className="drops-campaign-meta">
                          <div className="drops-campaign-title">{camp.name}</div>
                          <div className="drops-campaign-sub">
                            <strong>{camp.game_name}</strong>
                            {camp.end_at ? ` · Ends ${formatShortDate(camp.end_at)}` : ""}
                          </div>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                            {camp.is_account_connected ? (
                              <span className="meta-chip matcha">
                                <CheckCircle2 size={10} /> Account Linked
                              </span>
                            ) : camp.account_link_url ? (
                              <button
                                className="pill-btn"
                                style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                                onClick={() => openExternalUrl(camp.account_link_url!)}
                              >
                                <ExternalLink size={10} /> Link Game Account
                              </button>
                            ) : (
                              <span className="meta-chip amber">Game Account Not Linked</span>
                            )}
                            <button
                              className="pill-btn"
                              style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                              onClick={() => handleFindStreamForGame(camp)}
                            >
                              Find Live Stream
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="drops-rewards-grid">
                        {camp.drops.map((drop) => {
                          const pct =
                            drop.required_minutes > 0
                              ? Math.min(
                                  100,
                                  Math.round((drop.current_minutes / drop.required_minutes) * 100)
                                )
                              : 0;
                          const thumb = drop.benefits[0]?.image_url;
                          return (
                            <div
                              key={drop.id}
                              className={`drops-reward-row ${drop.can_claim ? "claimable" : ""}`}
                            >
                              {thumb ? (
                                <img className="drops-reward-thumb" src={thumb} alt="" />
                              ) : (
                                <div className="drops-reward-thumb fallback">
                                  <Gift size={16} color="var(--accent-matcha)" />
                                </div>
                              )}
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div className="drops-reward-name">
                                  {drop.benefits[0]?.name || drop.name}
                                </div>
                                <div className="drops-reward-progress-line">
                                  <div className="points-progress-track" style={{ flex: 1 }}>
                                    <div
                                      className={`points-progress-fill ${
                                        drop.is_claimed || drop.can_claim ? "eligible" : ""
                                      }`}
                                      style={{ width: `${pct}%` }}
                                    />
                                  </div>
                                  <span className="mono" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                                    {drop.current_minutes}/{drop.required_minutes}m ({pct}%)
                                  </span>
                                </div>
                              </div>
                              <div>
                                {drop.is_claimed ? (
                                  <span className="meta-chip matcha">Claimed</span>
                                ) : drop.can_claim && drop.drop_instance_id ? (
                                  <button
                                    className="pill-btn primary"
                                    style={{ height: 28, fontSize: 11.5 }}
                                    disabled={claimingId === drop.drop_instance_id}
                                    onClick={() => handleClaimDrop(drop.drop_instance_id!)}
                                  >
                                    {claimingId === drop.drop_instance_id ? "Claiming…" : "Claim"}
                                  </button>
                                ) : (
                                  <span className="meta-chip mono">{pct}%</span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {/* Tab 2: All Active Campaigns */}
          {tab === "campaigns" && (
            <>
              {!webAuth?.connected ? (
                <div className="panel-section">
                  <div className="points-auth-callout">
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 700, color: "var(--ink-primary)" }}>
                        Sign into Twitch Web Session for full campaign catalogs
                      </div>
                      <div style={{ fontSize: 12, color: "var(--ink-secondary)", marginTop: 3 }}>
                        Twitch gates its full campaign directory behind a logged-in web session.
                        Connect once in Account Settings, or browse{" "}
                        <strong>Live Drops Streams</strong> right now without signing in.
                      </div>
                    </div>
                    <button
                      className="pill-btn primary"
                      onClick={() => {
                        onClose();
                        onOpenAuthModal();
                      }}
                    >
                      Open Account Settings
                    </button>
                  </div>
                </div>
              ) : filteredCampaigns.length === 0 ? (
                <div className="drops-empty">
                  {loading
                    ? "Loading active Twitch Drops campaigns…"
                    : "No active campaigns matched your search."}
                </div>
              ) : (
                <div className="drops-campaign-list">
                  {filteredCampaigns.slice(0, 30).map((camp) => (
                    <div key={camp.id} className="drops-campaign-card">
                      <div className="drops-campaign-head">
                        {camp.game_box_art_url && (
                          <img
                            className="drops-box-art"
                            src={camp.game_box_art_url}
                            alt={camp.game_name}
                          />
                        )}
                        <div className="drops-campaign-meta">
                          <div className="drops-campaign-title">{camp.name}</div>
                          <div className="drops-campaign-sub">
                            <strong>{camp.game_name}</strong> · {camp.drops.length} reward
                            {camp.drops.length === 1 ? "" : "s"}
                            {camp.end_at ? ` · Ends ${formatShortDate(camp.end_at)}` : ""}
                          </div>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 5 }}>
                            <span
                              className={`meta-chip mono ${
                                camp.status === "ACTIVE" ? "matcha" : "amber"
                              }`}
                            >
                              {camp.status}
                            </span>
                            <button
                              className="pill-btn"
                              style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                              onClick={() => handleFindStreamForGame(camp)}
                            >
                              Find Live Stream
                            </button>
                            {camp.details_url && (
                              <button
                                className="pill-btn"
                                style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                                onClick={() => openExternalUrl(camp.details_url!)}
                              >
                                <ExternalLink size={10} /> Details
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {/* Tab 3: Live Drops-Enabled Streams (always works anonymously!) */}
          {tab === "streams" && (
            <>
              {filteredStreams.length === 0 ? (
                <div className="drops-empty">
                  {loading
                    ? "Scanning live Drops-enabled streams…"
                    : "No live Drops-enabled streams matched your filter."}
                </div>
              ) : (
                <div className="drops-streams-grid">
                  {filteredStreams.map((s) => (
                    <div key={s.login} className="drops-stream-card">
                      <div className="drops-stream-head">
                        {s.avatar_url ? (
                          <img className="drops-stream-avatar" src={s.avatar_url} alt="" />
                        ) : (
                          <span className="avatar-fallback">{s.login[0]}</span>
                        )}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div className="drops-stream-name">{s.display_name}</div>
                          <div className="drops-stream-game">{s.game_name}</div>
                        </div>
                        <span className="meta-chip vermilion mono">
                          <Users size={10} />
                          {formatViewers(s.viewers_count)}
                        </span>
                      </div>
                      <div className="drops-stream-title" title={s.title}>
                        {s.title}
                      </div>
                      <div style={{ display: "flex", gap: 6, marginTop: "auto" }}>
                        <button
                          className="pill-btn primary flex-1"
                          style={{ height: 28, fontSize: 11.5 }}
                          onClick={() => handleWatchDropsStream(s, false)}
                        >
                          <Play size={11} />
                          Watch
                        </button>
                        <button
                          className="pill-btn"
                          style={{ height: 28, fontSize: 11.5 }}
                          onClick={() => handleWatchDropsStream(s, true)}
                          title="Add to Bento multi-view"
                        >
                          <LayoutGrid size={11} />
                          + Bento
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
