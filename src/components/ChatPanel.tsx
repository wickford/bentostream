import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Coins,
  ExternalLink,
  Flame,
  Gift,
  MessageSquare,
  PanelRightClose,
  Send,
  Sparkles,
} from "lucide-react";
import { api } from "../api/client";
import { tokenizeChatMessage } from "../api/emotes";
import { TwitchChatHub, type ChatMessage } from "../api/twitchChat";
import type {
  ChannelPointsInfo,
  EmoteBundle,
  EmoteItem,
  PublicAuthSession,
  WatchSessionStatus,
} from "../types";

interface ChatPanelProps {
  visible: boolean;
  channel: string | null;
  channelId: string | null;
  activeChannels: string[];
  authSession: PublicAuthSession | null;
  preferNativeChat: boolean;
  channelPoints?: ChannelPointsInfo | null;
  watchSession?: WatchSessionStatus | null;
  watchTrackingEnabled?: boolean;
  onToggleChatMode: () => void;
  onCloseChat: () => void;
  onOpenAuth: () => void;
  onOpenPointsDrawer?: () => void;
  onOpenFirstPartyRewards?: () => void;
  onSessionUpdate?: (session: PublicAuthSession | null) => void;
}

const MAX_MESSAGES = 220;
const MAX_EMOTE_CACHE = 8;

export const ChatPanel: React.FC<ChatPanelProps> = ({
  visible,
  channel,
  channelId,
  activeChannels,
  authSession,
  preferNativeChat,
  channelPoints,
  watchSession,
  watchTrackingEnabled = true,
  onToggleChatMode,
  onCloseChat,
  onOpenAuth,
  onOpenPointsDrawer,
  onOpenFirstPartyRewards,
  onSessionUpdate,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [lastReadDividerId, setLastReadDividerId] = useState<string | null>(null);
  const [connState, setConnState] = useState<"connecting" | "connected" | "disconnected">(
    "disconnected"
  );
  const [chatAuthMode, setChatAuthMode] = useState<"auth" | "anon" | "expired">("anon");
  const [emoteBundle, setEmoteBundle] = useState<EmoteBundle | null>(null);
  const [inputText, setInputText] = useState("");
  const [pausedScroll, setPausedScroll] = useState(false);

  const hubRef = useRef<TwitchChatHub | null>(null);
  const emoteCacheRef = useRef<Map<string, EmoteBundle>>(new Map());
  const listRef = useRef<HTMLDivElement | null>(null);
  const onSessionUpdateRef = useRef(onSessionUpdate);
  onSessionUpdateRef.current = onSessionUpdate;

  const activeChannelsKey = useMemo(
    () => activeChannels.map((c) => c.trim().toLowerCase()).filter(Boolean).join(","),
    [activeChannels]
  );

  const emoteMap = useMemo(() => {
    const map = new Map<string, EmoteItem>();
    if (emoteBundle) {
      for (const e of emoteBundle.emotes) {
        map.set(e.code, e);
      }
    }
    return map;
  }, [emoteBundle]);

  const rewardTitleMap = useMemo(() => {
    const map = new Map<string, { title: string; cost: number }>();
    if (channelPoints?.custom_rewards) {
      for (const r of channelPoints.custom_rewards) {
        map.set(r.id, { title: r.title, cost: r.cost });
      }
    }
    return map;
  }, [channelPoints]);

  // Load & cache 7TV + BTTV + FFZ emotes per broadcaster so Bento switches are instant
  useEffect(() => {
    if (!visible || !channel || !preferNativeChat) return;
    const key = channelId || "global";
    const cached = emoteCacheRef.current.get(key);
    if (cached) {
      setEmoteBundle(cached);
      return;
    }

    let active = true;
    api
      .getChannelEmotes(key)
      .then((bundle) => {
        if (!active) return;
        const cache = emoteCacheRef.current;
        cache.set(key, bundle);
        if (cache.size > MAX_EMOTE_CACHE) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        setEmoteBundle(bundle);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [visible, channel, channelId, preferNativeChat]);

  // Maintain ONE shared WebSocket IRC hub across all currently active Bento streams
  useEffect(() => {
    if (!preferNativeChat) {
      hubRef.current?.disconnect();
      hubRef.current = null;
      setConnState("disconnected");
      return;
    }

    let cancelled = false;
    let attemptedRefresh = false;

    const hub = new TwitchChatHub({
      maxMessagesPerChannel: MAX_MESSAGES,
      flushIntervalMs: 75,
      onStateChange: (s) => {
        if (!cancelled) setConnState(s);
      },
      onFocusedMessages: (_ch, nextMessages, dividerId) => {
        if (cancelled) return;
        setMessages(nextMessages);
        setLastReadDividerId(dividerId);
      },
      onAuthFailed: async () => {
        if (cancelled) return;
        if (!attemptedRefresh) {
          attemptedRefresh = true;
          hub.appendSystem("Twitch chat token expired — refreshing session…");
          try {
            const refreshed = await api.refreshAuth();
            if (cancelled) return;
            if (refreshed.session) {
              onSessionUpdateRef.current?.(refreshed.session);
            }
            if (refreshed.refreshed) {
              const freshCreds = await api.getIrcCredentials();
              if (!cancelled && freshCreds.authenticated && freshCreds.login && freshCreds.token) {
                setChatAuthMode("auth");
                hub.appendSystem("Session refreshed! Reconnected to live chat.");
                hub.setCredentials(freshCreds.login, freshCreds.token);
                return;
              }
            }
          } catch {
            // Fall through to anonymous read-only fallback
          }
        }
        setChatAuthMode("expired");
        hub.appendSystem(
          "Twitch session expired — switched to read-only chat so you still see messages. Click Reconnect below to send messages."
        );
        hub.setCredentials(null, null);
      },
    });

    hubRef.current = hub;
    return () => {
      cancelled = true;
      hub.disconnect();
      if (hubRef.current === hub) {
        hubRef.current = null;
      }
    };
  }, [preferNativeChat]);

  // Sync Twitch OAuth credentials into the shared hub without wiping buffered messages
  useEffect(() => {
    if (!preferNativeChat || !hubRef.current) return;
    let cancelled = false;

    const syncCreds = async () => {
      let login: string | null = null;
      let token: string | null = null;
      let mode: "auth" | "anon" | "expired" = "anon";
      try {
        const creds = await api.getIrcCredentials();
        if (creds.authenticated && creds.login && creds.token) {
          login = creds.login;
          token = creds.token;
          mode = "auth";
        } else if (creds.expired) {
          mode = "expired";
        }
      } catch {
        // Proceed anonymously
      }
      if (cancelled || !hubRef.current) return;
      setChatAuthMode(mode);
      hubRef.current.setCredentials(login, token);
      if (mode === "expired") {
        hubRef.current.appendSystem(
          "Your Twitch login expired — viewing chat in read-only mode. Click Reconnect below to send messages."
        );
      }
    };

    syncCreds();
    return () => {
      cancelled = true;
    };
  }, [preferNativeChat, authSession?.login, authSession?.obtained_at, authSession?.needs_reauth]);

  // Sync active Bento channels (JOIN new, PART + free closed) and focused channel view
  useEffect(() => {
    const hub = hubRef.current;
    if (!preferNativeChat || !hub) return;

    const channelsList = activeChannelsKey ? activeChannelsKey.split(",") : [];
    hub.setChannels(channelsList);

    const focusedTarget = visible && channel ? channel.toLowerCase() : null;
    hub.setFocusedChannel(focusedTarget);
    if (!focusedTarget) {
      setMessages([]);
      setLastReadDividerId(null);
    }
    setPausedScroll(false);
  }, [preferNativeChat, activeChannelsKey, channel, visible]);

  // Auto-scroll to bottom unless user scrolled up
  useEffect(() => {
    if (visible && !pausedScroll && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [visible, messages, pausedScroll]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPausedScroll(distanceFromBottom > 48);
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!channel || !inputText.trim() || !hubRef.current) return;
    if (hubRef.current.sendMessage(channel, inputText)) {
      setInputText("");
    } else {
      hubRef.current.appendSystem(
        "Message not sent — chat is still connecting or your Twitch login needs to be reconnected.",
        channel
      );
    }
  };

  if (!visible) {
    return null;
  }

  if (!channel) {
    return (
      <aside className="chat-rail" aria-label="Stream chat">
        <div className="chat-header">
          <div className="chat-header-title">
            <MessageSquare size={15} />
            <span>Stream Chat</span>
          </div>
          <button className="icon-btn" onClick={onCloseChat} title="Hide chat">
            <PanelRightClose size={15} />
          </button>
        </div>
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            textAlign: "center",
            color: "var(--ink-muted)",
            gap: 8,
          }}
        >
          <MessageSquare size={26} />
          <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-secondary)" }}>
            Select a stream to open live chat
          </div>
          <div style={{ fontSize: 12 }}>
            Connects anonymously with 7TV, BTTV, and FFZ emotes — zero login required.
          </div>
        </div>
      </aside>
    );
  }

  const parentHost =
    typeof window !== "undefined" ? window.location.hostname || "localhost" : "localhost";

  const canSendChat = chatAuthMode === "auth" && Boolean(authSession && !authSession.needs_reauth);
  const pointsName = channelPoints?.points_name || "Channel Points";
  const activeRewardsCount =
    channelPoints?.custom_rewards.filter((r) => r.is_enabled && !r.is_paused && r.is_in_stock)
      .length ?? 0;

  return (
    <aside className="chat-rail" aria-label={`Chat for ${channel}`}>
      <div className="chat-header">
        <div className="chat-header-title">
          <span className={`status-dot ${preferNativeChat ? connState : "connected"}`} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            #{channel}
          </span>
          {preferNativeChat && activeChannels.length > 1 && (
            <span
              className="chat-synced-badge"
              title={`1 shared IRC socket capturing all ${activeChannels.length} active Bento streams — switch freely without losing chat history`}
            >
              {activeChannels.length} synced
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            id="btn-toggle-chat-mode"
            className="pill-btn"
            style={{ height: 24, fontSize: 11, padding: "0 7px" }}
            onClick={onToggleChatMode}
            title="Switch between Native IRC Chat and Twitch Embed iframe"
          >
            {preferNativeChat ? (
              <>
                <ExternalLink size={11} /> Embed
              </>
            ) : (
              <>
                <Sparkles size={11} /> Native
              </>
            )}
          </button>
          <button className="icon-btn" onClick={onCloseChat} title="Hide chat">
            <PanelRightClose size={15} />
          </button>
        </div>
      </div>

      {preferNativeChat ? (
        <>
          <div className="chat-emote-bar">
            <span>
              7TV {emoteBundle?.counts.seven_tv ?? 0} · BTTV {emoteBundle?.counts.bttv ?? 0} · FFZ{" "}
              {emoteBundle?.counts.ffz ?? 0}
            </span>
            <span style={{ color: chatAuthMode === "expired" ? "var(--accent-amber)" : undefined }}>
              {chatAuthMode === "auth"
                ? "AUTH"
                : chatAuthMode === "expired"
                  ? "REAUTH NEEDED"
                  : "READ-ONLY"}
            </span>
          </div>

          <div ref={listRef} className="chat-messages" onScroll={handleScroll}>
            {messages.map((msg) => {
              const showDividerAfter = Boolean(
                lastReadDividerId && msg.id === lastReadDividerId
              );

              if (msg.isSystem) {
                return (
                  <React.Fragment key={msg.id}>
                    <div className="chat-msg system">{msg.text}</div>
                    {showDividerAfter && (
                      <div className="chat-unread-divider" role="separator">
                        <span>New while away</span>
                      </div>
                    )}
                  </React.Fragment>
                );
              }
              const segments = msg.text
                ? tokenizeChatMessage(msg.text, msg.emotesTag, emoteMap)
                : [];
              const rewardMeta = msg.customRewardId
                ? rewardTitleMap.get(msg.customRewardId)
                : undefined;
              const badgeTitle = rewardMeta
                ? `${rewardMeta.title} · ${rewardMeta.cost.toLocaleString()} ${pointsName}`
                : msg.highlightLabel;

              return (
                <React.Fragment key={msg.id}>
                  <div
                    className={`chat-msg ${msg.highlight ? `highlighted hl-${msg.highlight}` : ""}`}
                  >
                    {msg.highlight && (
                      <div className="chat-highlight-banner">
                        {msg.highlight === "watch-streak" ? (
                          <Flame size={11} />
                        ) : msg.highlight === "reward" ? (
                          <Gift size={11} />
                        ) : (
                          <Sparkles size={11} />
                        )}
                        <span>{badgeTitle || "Highlight"}</span>
                      </div>
                    )}
                    {msg.systemSubtitle && (
                      <div className="chat-highlight-subtitle">{msg.systemSubtitle}</div>
                    )}
                    {msg.text && (
                      <div>
                        {msg.badges.slice(0, 3).map((badge) => (
                          <span key={badge} className={`chat-badge ${badge}`}>
                            {badge === "broadcaster"
                              ? "LIVE"
                              : badge === "moderator"
                                ? "MOD"
                                : badge === "subscriber"
                                  ? "SUB"
                                  : badge.slice(0, 3)}
                          </span>
                        ))}
                        <span className="chat-author" style={{ color: msg.color }}>
                          {msg.displayName}:
                        </span>
                        <span style={{ fontStyle: msg.isAction ? "italic" : "normal" }}>
                          {segments.map((seg, i) =>
                            seg.type === "text" ? (
                              <React.Fragment key={i}>{seg.text}</React.Fragment>
                            ) : (
                              <img
                                key={i}
                                className="chat-emote"
                                src={seg.url}
                                alt={seg.code}
                                title={`${seg.code} (${seg.provider})`}
                                loading="lazy"
                              />
                            )
                          )}
                        </span>
                      </div>
                    )}
                  </div>
                  {showDividerAfter && (
                    <div className="chat-unread-divider" role="separator">
                      <span>New while away</span>
                    </div>
                  )}
                </React.Fragment>
              );
            })}

            {pausedScroll && (
              <button
                className="chat-paused-pill"
                onClick={() => {
                  setPausedScroll(false);
                  if (listRef.current) {
                    listRef.current.scrollTop = listRef.current.scrollHeight;
                  }
                }}
              >
                Chat paused — resume
              </button>
            )}
          </div>

          <div className="chat-points-bar">
            <button
              id="btn-chat-points-drawer"
              className="chat-points-trigger"
              onClick={onOpenPointsDrawer}
              title={`Open Watch Streak tracker & ${pointsName} rewards catalog`}
            >
              {channelPoints?.image_url ? (
                <img
                  className="chat-points-icon"
                  src={channelPoints.image_url}
                  alt=""
                />
              ) : (
                <Coins size={13} color="var(--accent-amber)" />
              )}
              <span className="chat-points-label">
                {pointsName}
                {activeRewardsCount > 0 ? ` (${activeRewardsCount})` : ""}
              </span>
              {watchSession ? (
                <span
                  className={`chat-streak-pill ${watchSession.streak_eligible ? "eligible" : ""}`}
                >
                  <Flame size={10} />
                  {watchSession.minutes_watched}m{watchSession.streak_eligible ? " ✓" : "/10m"}
                </span>
              ) : watchTrackingEnabled && authSession && !authSession.needs_reauth ? (
                <span className="chat-streak-pill">Tracking…</span>
              ) : null}
            </button>

            <button
              id="btn-open-first-party-rewards"
              className={`chat-orb-btn ${watchSession?.orb_due ? "orb-due" : ""}`}
              onClick={onOpenFirstPartyRewards}
              title="Open docked first-party Twitch panel to claim +50 bonus orbs, redeem rewards, and share Watch Streaks"
            >
              {watchSession?.orb_due ? (
                <>
                  <span className="orb-pulse-dot" />
                  +50 Orb
                </>
              ) : (
                <>
                  <Gift size={12} />
                  Orbs &amp; Redeem
                </>
              )}
            </button>
          </div>

          <div className="chat-composer">
            {canSendChat && authSession ? (
              <form className="chat-composer-form" onSubmit={handleSend}>
                <input
                  className="chat-input"
                  placeholder={
                    connState === "connected"
                      ? `Message #${channel} as ${authSession.display_name}...`
                      : `Connecting to #${channel}...`
                  }
                  value={inputText}
                  onChange={(e) => setInputText(e.target.value)}
                />
                <button
                  className="pill-btn primary"
                  type="submit"
                  disabled={connState !== "connected"}
                  title="Send message"
                >
                  <Send size={13} />
                </button>
              </form>
            ) : chatAuthMode === "expired" || authSession?.needs_reauth ? (
              <div className="chat-readonly-bar">
                <span style={{ color: "var(--accent-amber)" }}>Twitch session expired</span>
                <button className="pill-btn primary" onClick={onOpenAuth}>
                  Reconnect
                </button>
              </div>
            ) : (
              <div className="chat-readonly-bar">
                <span>Viewing anonymously</span>
                <button className="pill-btn" onClick={onOpenAuth}>
                  Sign in to chat
                </button>
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="chat-points-bar">
            <span style={{ fontSize: 11, color: "var(--ink-secondary)" }}>
              Need +50 bonus orbs or rewards?
            </span>
            <button
              className="chat-orb-btn"
              onClick={onOpenFirstPartyRewards}
              title="Open first-party twitch.tv popout window with full cookies & bonus orbs"
            >
              <Gift size={12} />
              First-Party Panel
            </button>
          </div>
          <iframe
            className="chat-iframe"
            title={`Twitch Embed Chat — ${channel}`}
            src={`https://www.twitch.tv/embed/${encodeURIComponent(channel)}/chat?darkpopout&parent=${encodeURIComponent(parentHost)}&parent=tauri.localhost&parent=localhost&parent=127.0.0.1`}
          />
        </>
      )}
    </aside>
  );
};
