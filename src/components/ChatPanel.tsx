import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  Coins,
  CornerUpLeft,
  ExternalLink,
  Flame,
  Gift,
  MessageSquare,
  PanelRightClose,
  Reply,
  Search,
  Send,
  Smile,
  Sparkles,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { tokenizeChatMessage } from "../api/emotes";
import {
  TwitchChatHub,
  emptyRoomState,
  type ChatMessage,
  type ChatReplyTarget,
  type RoomState,
} from "../api/twitchChat";
import type { ChannelPrediction, UserPredictionBet } from "../api/twitchPubSub";
import type {
  ChannelPointsInfo,
  EmoteBundle,
  EmoteItem,
  PublicAuthSession,
  PublicWebAuthSession,
  WatchSessionStatus,
} from "../types";
import { PredictionWidget } from "./PredictionWidget";

interface ChatPanelProps {
  visible: boolean;
  channel: string | null;
  channelId: string | null;
  activeChannels: string[];
  isOfflineChannel?: boolean;
  chatBackfillEnabled?: boolean;
  authSession: PublicAuthSession | null;
  webAuth?: PublicWebAuthSession | null;
  preferNativeChat: boolean;
  channelPoints?: ChannelPointsInfo | null;
  watchSession?: WatchSessionStatus | null;
  watchTrackingEnabled?: boolean;
  activePrediction?: ChannelPrediction | null;
  userPredictionBet?: UserPredictionBet | null;
  liveChannelBalance?: number | null;
  onToggleChatMode: () => void;
  onCloseChat: () => void;
  onOpenAuth: () => void;
  onOpenPointsDrawer?: () => void;
  onOpenFirstPartyRewards?: () => void;
  onSessionUpdate?: (session: PublicAuthSession | null) => void;
  onPredictionPlaced?: (bet: UserPredictionBet) => void;
  onDismissPrediction?: (eventId: string) => void;
  onBackgroundMention?: (event: { channel: string; message: ChatMessage }) => void;
}

interface SelectedUserCard {
  username: string;
  displayName: string;
  color: string;
  badges: string[];
}

type AutocompleteItem =
  | { kind: "mention"; key: string; label: string; insert: string; color: string }
  | { kind: "emote"; key: string; label: string; insert: string; url: string; provider: string };

const MAX_MESSAGES = 220;
const MAX_EMOTE_CACHE = 8;
const MAX_PICKER_VISIBLE = 80;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const ChatPanel: React.FC<ChatPanelProps> = ({
  visible,
  channel,
  channelId,
  activeChannels,
  isOfflineChannel = false,
  chatBackfillEnabled = true,
  authSession,
  webAuth = null,
  preferNativeChat,
  channelPoints,
  watchSession,
  watchTrackingEnabled = true,
  activePrediction = null,
  userPredictionBet = null,
  liveChannelBalance = null,
  onToggleChatMode,
  onCloseChat,
  onOpenAuth,
  onOpenPointsDrawer,
  onOpenFirstPartyRewards,
  onSessionUpdate,
  onPredictionPlaced,
  onDismissPrediction,
  onBackgroundMention,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [roomState, setRoomState] = useState<RoomState>(() => emptyRoomState());
  const [lastReadDividerId, setLastReadDividerId] = useState<string | null>(null);
  const [connState, setConnState] = useState<"connecting" | "connected" | "disconnected">(
    "disconnected"
  );
  const [chatAuthMode, setChatAuthMode] = useState<"auth" | "anon" | "expired">("anon");
  const [emoteBundle, setEmoteBundle] = useState<EmoteBundle | null>(null);
  const [inputText, setInputText] = useState("");
  const [pausedScroll, setPausedScroll] = useState(false);

  // Bundle B interactive chat states (all declared strictly above early returns)
  const [replyTarget, setReplyTarget] = useState<ChatReplyTarget | null>(null);
  const [selectedUser, setSelectedUser] = useState<SelectedUserCard | null>(null);
  const [emotePickerOpen, setEmotePickerOpen] = useState(false);
  const [emotePickerQuery, setEmotePickerQuery] = useState("");
  const [emotePickerTab, setEmotePickerTab] = useState<"all" | "7tv" | "bttv" | "ffz">("all");
  const [autocompleteIndex, setAutocompleteIndex] = useState(0);
  const [autocompleteDismissed, setAutocompleteDismissed] = useState(false);

  const hubRef = useRef<TwitchChatHub | null>(null);
  const emoteCacheRef = useRef<Map<string, EmoteBundle>>(new Map());
  const backfilledChannelsRef = useRef<Set<string>>(new Set());
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const onSessionUpdateRef = useRef(onSessionUpdate);
  onSessionUpdateRef.current = onSessionUpdate;
  const onBackgroundMentionRef = useRef(onBackgroundMention);
  onBackgroundMentionRef.current = onBackgroundMention;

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

  const selfMentionRegex = useMemo(() => {
    if (!authSession?.login) return null;
    const escaped = escapeRegex(authSession.login.toLowerCase());
    return new RegExp(`(^|[^a-z0-9_])@?${escaped}(?=$|[^a-z0-9_])`, "i");
  }, [authSession?.login]);

  const recentChatters = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ username: string; displayName: string; color: string }> = [];
    for (let i = messages.length - 1; i >= 0 && list.length < 60; i--) {
      const m = messages[i];
      if (m.isSystem || !m.username) continue;
      const key = m.username.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ username: m.username, displayName: m.displayName, color: m.color });
    }
    return list;
  }, [messages]);

  const pickerEmotes = useMemo(() => {
    if (!emotePickerOpen || !emoteBundle) return [];
    const q = emotePickerQuery.trim().toLowerCase();
    const out: EmoteItem[] = [];
    for (const e of emoteBundle.emotes) {
      if (emotePickerTab !== "all" && e.provider !== emotePickerTab) continue;
      if (q && !e.code.toLowerCase().includes(q)) continue;
      out.push(e);
      if (out.length >= MAX_PICKER_VISIBLE) break;
    }
    return out;
  }, [emotePickerOpen, emoteBundle, emotePickerQuery, emotePickerTab]);

  // Detect trailing `@username` or `:emote` trigger for Tab autocomplete
  const autocompleteState = useMemo((): {
    replaceStart: number;
    items: AutocompleteItem[];
  } | null => {
    if (autocompleteDismissed || !inputText) return null;

    const mentionMatch = inputText.match(/(?:^|\s)(@[a-zA-Z0-9_]{1,24})$/);
    if (mentionMatch) {
      const token = mentionMatch[1];
      const prefix = token.slice(1).toLowerCase();
      const replaceStart = inputText.length - token.length;
      const matched = recentChatters
        .filter(
          (u) =>
            u.username.toLowerCase().startsWith(prefix) ||
            u.displayName.toLowerCase().startsWith(prefix)
        )
        .slice(0, 7)
        .map<AutocompleteItem>((u) => ({
          kind: "mention",
          key: `u:${u.username}`,
          label: u.displayName,
          insert: `@${u.displayName} `,
          color: u.color,
        }));
      return matched.length > 0 ? { replaceStart, items: matched } : null;
    }

    const emoteMatch = inputText.match(/(?:^|\s)(:[a-zA-Z0-9_+-]{2,24})$/);
    if (emoteMatch && emoteBundle) {
      const token = emoteMatch[1];
      const query = token.slice(1).toLowerCase();
      const replaceStart = inputText.length - token.length;
      const prefixHits: EmoteItem[] = [];
      const containsHits: EmoteItem[] = [];
      for (const e of emoteBundle.emotes) {
        const lower = e.code.toLowerCase();
        if (lower.startsWith(query)) {
          prefixHits.push(e);
        } else if (lower.includes(query)) {
          containsHits.push(e);
        }
        if (prefixHits.length >= 7) break;
      }
      const combined = [...prefixHits, ...containsHits].slice(0, 7);
      const items = combined.map<AutocompleteItem>((e) => ({
        kind: "emote",
        key: `e:${e.provider}:${e.code}`,
        label: e.code,
        insert: `${e.code} `,
        url: e.url,
        provider: e.provider,
      }));
      return items.length > 0 ? { replaceStart, items } : null;
    }

    return null;
  }, [autocompleteDismissed, inputText, recentChatters, emoteBundle]);

  const selectedUserMessages = useMemo(() => {
    if (!selectedUser) return [];
    const target = selectedUser.username.toLowerCase();
    return messages
      .filter((m) => !m.isSystem && m.username.toLowerCase() === target && m.text)
      .slice(-6)
      .reverse();
  }, [selectedUser, messages]);

  // Reset per-channel transient popovers when switching channels
  useEffect(() => {
    setReplyTarget(null);
    setSelectedUser(null);
    setEmotePickerOpen(false);
    setAutocompleteIndex(0);
    setAutocompleteDismissed(false);
  }, [channel]);

  // Keep autocomplete cursor inside bounds
  useEffect(() => {
    setAutocompleteIndex(0);
  }, [autocompleteState?.items.length, inputText]);

  // Close popovers on Escape
  useEffect(() => {
    if (!emotePickerOpen && !selectedUser) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setEmotePickerOpen(false);
        setSelectedUser(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [emotePickerOpen, selectedUser]);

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
      backfilledChannelsRef.current.clear();
      setRoomState(emptyRoomState());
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
      onRoomStateChange: (_ch, nextRoom) => {
        if (cancelled) return;
        setRoomState(nextRoom);
      },
      onBackgroundMention: (ev) => {
        if (!cancelled) onBackgroundMentionRef.current?.(ev);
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
      backfilledChannelsRef.current.clear();
      if (hubRef.current === hub) {
        hubRef.current = null;
      }
    };
  }, [preferNativeChat]);

  // Keep mention login synced even if only OAuth or Web Session is signed in
  useEffect(() => {
    hubRef.current?.setMentionLogin(authSession?.login ?? webAuth?.login ?? null);
  }, [preferNativeChat, authSession?.login, webAuth?.login]);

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

  // Instant recent-message backfill on newly joined channels (zero blank-screen delay)
  useEffect(() => {
    if (!preferNativeChat || !chatBackfillEnabled || !hubRef.current) return;
    const activeSet = new Set(activeChannelsKey ? activeChannelsKey.split(",") : []);

    // Prune closed channels so reopening them later fetches fresh history
    for (const prev of Array.from(backfilledChannelsRef.current)) {
      if (!activeSet.has(prev)) {
        backfilledChannelsRef.current.delete(prev);
      }
    }

    let cancelled = false;
    for (const ch of activeSet) {
      if (backfilledChannelsRef.current.has(ch)) continue;
      backfilledChannelsRef.current.add(ch);
      api
        .getRecentMessages(ch, 50)
        .then((res) => {
          if (!cancelled && hubRef.current && res.messages.length > 0) {
            hubRef.current.prependHistoricalFrames(ch, res.messages);
          }
        })
        .catch(() => {
          // Graceful fallback — live IRC works identically without backfill
        });
    }

    return () => {
      cancelled = true;
    };
  }, [preferNativeChat, chatBackfillEnabled, activeChannelsKey]);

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

  const applyAutocompleteItem = (item: AutocompleteItem) => {
    if (!autocompleteState) return;
    const next = inputText.slice(0, autocompleteState.replaceStart) + item.insert;
    setInputText(next);
    setAutocompleteIndex(0);
    setAutocompleteDismissed(false);
    inputRef.current?.focus();
  };

  const insertIntoInput = (snippet: string) => {
    setInputText((prev) => {
      const needsSpace = prev.length > 0 && !prev.endsWith(" ");
      return `${prev}${needsSpace ? " " : ""}${snippet} `;
    });
    setAutocompleteDismissed(false);
    inputRef.current?.focus();
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!autocompleteState || autocompleteState.items.length === 0) return;
    const count = autocompleteState.items.length;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setAutocompleteIndex((idx) => (idx + 1) % count);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setAutocompleteIndex((idx) => (idx - 1 + count) % count);
    } else if (e.key === "Tab" || e.key === "Enter") {
      e.preventDefault();
      const chosen = autocompleteState.items[autocompleteIndex] ?? autocompleteState.items[0];
      if (chosen) applyAutocompleteItem(chosen);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setAutocompleteDismissed(true);
    }
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!channel || !inputText.trim() || !hubRef.current) return;
    if (hubRef.current.sendMessage(channel, inputText, replyTarget ?? undefined)) {
      setInputText("");
      setReplyTarget(null);
      setAutocompleteDismissed(false);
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
            Select a stream or offline channel
          </div>
          <div style={{ fontSize: 12 }}>
            Connects with instant recent history, reply threads, and 7TV / BTTV / FFZ emotes.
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
          {isOfflineChannel && (
            <span className="chat-offline-badge" title="Channel is offline — chat remains live">
              OFFLINE
            </span>
          )}
          {preferNativeChat && activeChannels.length > 1 && (
            <span
              className="chat-synced-badge"
              title={`1 shared IRC socket capturing all ${activeChannels.length} active Bento chats — switch freely without losing chat history`}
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

          {(roomState.subsOnly ||
            roomState.slowSeconds > 0 ||
            roomState.emoteOnly ||
            roomState.followersOnlyMinutes !== null ||
            roomState.r9k) && (
            <div className="chat-roomstate-bar" role="status" aria-label="Chat room modes">
              {roomState.subsOnly && (
                <span className="room-mode-chip subs" title="Subscribers-only chat is enabled">
                  SUB-ONLY
                </span>
              )}
              {roomState.slowSeconds > 0 && (
                <span
                  className="room-mode-chip slow"
                  title={`Slow mode: 1 message every ${roomState.slowSeconds} seconds`}
                >
                  SLOW {roomState.slowSeconds}s
                </span>
              )}
              {roomState.emoteOnly && (
                <span className="room-mode-chip emote" title="Emote-only chat is enabled">
                  EMOTE-ONLY
                </span>
              )}
              {roomState.followersOnlyMinutes !== null && (
                <span
                  className="room-mode-chip followers"
                  title={
                    roomState.followersOnlyMinutes > 0
                      ? `Followers-only (${roomState.followersOnlyMinutes}m follow time required)`
                      : "Followers-only chat is enabled"
                  }
                >
                  {roomState.followersOnlyMinutes > 0
                    ? `FOLLOWERS ${roomState.followersOnlyMinutes}m`
                    : "FOLLOWERS"}
                </span>
              )}
              {roomState.r9k && (
                <span className="room-mode-chip r9k" title="Unique-chat (R9K) mode is enabled">
                  UNIQUE
                </span>
              )}
            </div>
          )}

          {activePrediction && !isOfflineChannel && (
            <PredictionWidget
              prediction={activePrediction}
              userBet={userPredictionBet}
              pointsName={pointsName}
              liveBalance={liveChannelBalance}
              webAuth={webAuth}
              onPredictionPlaced={(bet) => onPredictionPlaced?.(bet)}
              onOpenAuth={onOpenAuth}
              onDismiss={(eventId) => onDismissPrediction?.(eventId)}
            />
          )}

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
              const isSelfMention = Boolean(
                selfMentionRegex &&
                  authSession?.login &&
                  msg.username.toLowerCase() !== authSession.login.toLowerCase() &&
                  msg.text &&
                  selfMentionRegex.test(msg.text)
              );

              return (
                <React.Fragment key={msg.id}>
                  <div
                    className={`chat-msg ${msg.isHistorical ? "historical" : ""} ${
                      msg.highlight ? `highlighted hl-${msg.highlight}` : ""
                    } ${isSelfMention ? "hl-mention" : ""}`}
                  >
                    {canSendChat && !msg.id.startsWith("self-") && msg.text && (
                      <button
                        type="button"
                        className="chat-reply-btn"
                        onClick={() => {
                          setReplyTarget({
                            id: msg.id,
                            displayName: msg.displayName,
                            text: msg.text,
                          });
                          inputRef.current?.focus();
                        }}
                        title={`Reply to ${msg.displayName}`}
                      >
                        <Reply size={11} />
                      </button>
                    )}

                    {msg.replyParentDisplayName && (
                      <div className="chat-reply-ref" title={msg.replyParentMsgBody}>
                        <CornerUpLeft size={10} />
                        <span>
                          Replying to <strong>@{msg.replyParentDisplayName}</strong>
                          {msg.replyParentMsgBody ? `: ${msg.replyParentMsgBody}` : ""}
                        </span>
                      </div>
                    )}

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
                        <button
                          type="button"
                          className="chat-author chat-author-btn"
                          style={{ color: msg.color }}
                          onClick={() =>
                            setSelectedUser({
                              username: msg.username,
                              displayName: msg.displayName,
                              color: msg.color,
                              badges: msg.badges,
                            })
                          }
                          title={`Inspect ${msg.displayName}'s messages`}
                        >
                          {msg.displayName}:
                        </button>
                        <span style={{ fontStyle: msg.isAction ? "italic" : "normal" }}>
                          {segments.map((seg, i) => {
                            if (seg.type === "text") {
                              return <React.Fragment key={i}>{seg.text}</React.Fragment>;
                            }
                            if (seg.overlays && seg.overlays.length > 0) {
                              const combinedTitle = [
                                `${seg.code} (${seg.provider})`,
                                ...seg.overlays.map((o) => `${o.code} (${o.provider})`),
                              ].join(" + ");
                              return (
                                <span
                                  key={i}
                                  className="chat-emote-stack"
                                  title={combinedTitle}
                                >
                                  <img
                                    className="chat-emote"
                                    src={seg.url}
                                    alt={seg.code}
                                    loading="lazy"
                                  />
                                  {seg.overlays.map((ov, j) => (
                                    <img
                                      key={j}
                                      className="chat-emote chat-emote-overlay"
                                      src={ov.url}
                                      alt={ov.code}
                                      loading="lazy"
                                    />
                                  ))}
                                </span>
                              );
                            }
                            return (
                              <img
                                key={i}
                                className="chat-emote"
                                src={seg.url}
                                alt={seg.code}
                                title={`${seg.code} (${seg.provider})`}
                                loading="lazy"
                              />
                            );
                          })}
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

          {!isOfflineChannel && (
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
                  {liveChannelBalance !== null
                    ? `${liveChannelBalance.toLocaleString()} ${pointsName}`
                    : `${pointsName}${activeRewardsCount > 0 ? ` (${activeRewardsCount})` : ""}`}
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
          )}

          {/* Clickable username User Card */}
          {selectedUser && (
            <div className="chat-user-card">
              <div className="chat-user-card-head">
                <div style={{ minWidth: 0 }}>
                  <div className="chat-user-card-name" style={{ color: selectedUser.color }}>
                    {selectedUser.displayName}
                  </div>
                  <div className="chat-user-card-handle">@{selectedUser.username}</div>
                </div>
                <button
                  className="icon-btn"
                  style={{ width: 22, height: 22 }}
                  onClick={() => setSelectedUser(null)}
                  title="Close user card"
                >
                  <X size={13} />
                </button>
              </div>
              {selectedUser.badges.length > 0 && (
                <div className="chat-user-card-badges">
                  {selectedUser.badges.slice(0, 5).map((b) => (
                    <span key={b} className={`chat-badge ${b}`}>
                      {b}
                    </span>
                  ))}
                </div>
              )}
              {canSendChat && (
                <div className="chat-user-card-actions">
                  <button
                    className="pill-btn"
                    style={{ height: 24, fontSize: 11, padding: "0 8px" }}
                    onClick={() => {
                      insertIntoInput(`@${selectedUser.displayName}`);
                      setSelectedUser(null);
                    }}
                  >
                    <AtSign size={11} />
                    Mention
                  </button>
                  {selectedUserMessages[0] && !selectedUserMessages[0].id.startsWith("self-") && (
                    <button
                      className="pill-btn"
                      style={{ height: 24, fontSize: 11, padding: "0 8px" }}
                      onClick={() => {
                        const latest = selectedUserMessages[0];
                        setReplyTarget({
                          id: latest.id,
                          displayName: latest.displayName,
                          text: latest.text,
                        });
                        setSelectedUser(null);
                        inputRef.current?.focus();
                      }}
                    >
                      <Reply size={11} />
                      Reply
                    </button>
                  )}
                </div>
              )}
              <div className="chat-user-card-history">
                <div className="chat-user-card-section-label">
                  Recent in #{channel} ({selectedUserMessages.length})
                </div>
                {selectedUserMessages.length === 0 ? (
                  <div className="chat-user-card-empty">No recent messages in session buffer.</div>
                ) : (
                  selectedUserMessages.map((m) => (
                    <div key={m.id} className="chat-user-card-msg">
                      {m.text}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          <div className="chat-composer">
            {/* Emote picker popover */}
            {emotePickerOpen && canSendChat && (
              <div className="chat-emote-picker">
                <div className="chat-emote-picker-head">
                  <div className="chat-emote-picker-search">
                    <Search size={12} color="var(--ink-muted)" />
                    <input
                      value={emotePickerQuery}
                      onChange={(e) => setEmotePickerQuery(e.target.value)}
                      placeholder="Search emotes..."
                      autoFocus
                    />
                  </div>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    onClick={() => setEmotePickerOpen(false)}
                    title="Close emote picker"
                  >
                    <X size={13} />
                  </button>
                </div>
                <div className="chat-emote-picker-tabs">
                  {(["all", "7tv", "bttv", "ffz"] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      className={`chat-emote-tab ${emotePickerTab === tab ? "active" : ""}`}
                      onClick={() => setEmotePickerTab(tab)}
                    >
                      {tab.toUpperCase()}
                    </button>
                  ))}
                </div>
                <div className="chat-emote-grid">
                  {pickerEmotes.length === 0 ? (
                    <div className="chat-emote-picker-empty">No matching emotes</div>
                  ) : (
                    pickerEmotes.map((e) => (
                      <button
                        key={`${e.provider}:${e.code}`}
                        type="button"
                        className="chat-emote-tile"
                        onClick={() => insertIntoInput(e.code)}
                        title={`${e.code} (${e.provider})`}
                      >
                        <img src={e.url} alt={e.code} loading="lazy" />
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* Tab autocomplete popup for :emote: and @username */}
            {autocompleteState && canSendChat && (
              <div className="chat-autocomplete-menu" role="listbox">
                {autocompleteState.items.map((item, idx) => (
                  <button
                    key={item.key}
                    type="button"
                    className={`chat-autocomplete-item ${idx === autocompleteIndex ? "active" : ""}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyAutocompleteItem(item);
                    }}
                  >
                    {item.kind === "emote" ? (
                      <>
                        <img className="chat-autocomplete-img" src={item.url} alt="" />
                        <span className="chat-autocomplete-label">{item.label}</span>
                        <span className="chat-autocomplete-meta">{item.provider}</span>
                      </>
                    ) : (
                      <>
                        <AtSign size={12} color={item.color} />
                        <span className="chat-autocomplete-label" style={{ color: item.color }}>
                          {item.label}
                        </span>
                        <span className="chat-autocomplete-meta">Tab</span>
                      </>
                    )}
                  </button>
                ))}
              </div>
            )}

            {/* Reply target banner */}
            {replyTarget && canSendChat && (
              <div className="chat-reply-bar">
                <div className="chat-reply-bar-text">
                  <CornerUpLeft size={11} />
                  <span>
                    Replying to <strong>@{replyTarget.displayName}</strong>: {replyTarget.text}
                  </span>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  onClick={() => setReplyTarget(null)}
                  title="Cancel reply"
                >
                  <X size={12} />
                </button>
              </div>
            )}

            {canSendChat && authSession ? (
              <form className="chat-composer-form" onSubmit={handleSend}>
                <button
                  type="button"
                  className={`icon-btn ${emotePickerOpen ? "active" : ""}`}
                  style={{ width: 32, height: 34, flexShrink: 0 }}
                  onClick={() => setEmotePickerOpen((v) => !v)}
                  title="Browse 7TV / BTTV / FFZ emotes (or type :emote: + Tab)"
                >
                  <Smile size={15} />
                </button>
                <input
                  ref={inputRef}
                  className="chat-input"
                  placeholder={
                    connState === "connected"
                      ? `Message #${channel} (:emote / @user)...`
                      : `Connecting to #${channel}...`
                  }
                  value={inputText}
                  onChange={(e) => {
                    setInputText(e.target.value);
                    setAutocompleteDismissed(false);
                  }}
                  onKeyDown={handleComposerKeyDown}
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
