import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ExternalLink,
  MessageSquare,
  PanelRightClose,
  Send,
  Sparkles,
} from "lucide-react";
import { api } from "../api/client";
import { tokenizeChatMessage } from "../api/emotes";
import { TwitchIrcClient, type ChatMessage } from "../api/twitchChat";
import type { EmoteBundle, EmoteItem, PublicAuthSession } from "../types";

interface ChatPanelProps {
  channel: string | null;
  channelId: string | null;
  authSession: PublicAuthSession | null;
  preferNativeChat: boolean;
  onToggleChatMode: () => void;
  onCloseChat: () => void;
  onOpenAuth: () => void;
}

const MAX_MESSAGES = 220;

export const ChatPanel: React.FC<ChatPanelProps> = ({
  channel,
  channelId,
  authSession,
  preferNativeChat,
  onToggleChatMode,
  onCloseChat,
  onOpenAuth,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [connState, setConnState] = useState<"connecting" | "connected" | "disconnected">(
    "disconnected"
  );
  const [emoteBundle, setEmoteBundle] = useState<EmoteBundle | null>(null);
  const [inputText, setInputText] = useState("");
  const [pausedScroll, setPausedScroll] = useState(false);

  const clientRef = useRef<TwitchIrcClient | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const emoteMap = useMemo(() => {
    const map = new Map<string, EmoteItem>();
    if (emoteBundle) {
      for (const e of emoteBundle.emotes) {
        map.set(e.code, e);
      }
    }
    return map;
  }, [emoteBundle]);

  // Load 7TV + BTTV + FFZ emotes whenever broadcaster changes
  useEffect(() => {
    if (!channel || !preferNativeChat) return;
    let active = true;
    const id = channelId || "";
    api
      .getChannelEmotes(id || "global")
      .then((bundle) => {
        if (active) setEmoteBundle(bundle);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [channel, channelId, preferNativeChat]);

  // Connect Twitch WebSocket IRC
  useEffect(() => {
    if (!channel || !preferNativeChat) {
      clientRef.current?.disconnect();
      clientRef.current = null;
      setConnState("disconnected");
      return;
    }

    let cancelled = false;
    setMessages([
      {
        id: `sys-join-${channel}-${Date.now()}`,
        username: "system",
        displayName: "BentoStream",
        color: "#6e7582",
        badges: [],
        text: `Joining #${channel} live chat (7TV / BTTV / FFZ emotes enabled)…`,
        isAction: false,
        timestamp: Date.now(),
        isSystem: true,
      },
    ]);

    const start = async () => {
      let login: string | null = null;
      let token: string | null = null;
      try {
        const creds = await api.getIrcCredentials();
        if (creds.authenticated) {
          login = creds.login;
          token = creds.token;
        }
      } catch {
        // Proceed anonymously
      }
      if (cancelled) return;

      const client = new TwitchIrcClient({
        channel,
        login,
        token,
        onStateChange: (s) => {
          if (!cancelled) setConnState(s);
        },
        onMessage: (msg) => {
          if (cancelled) return;
          setMessages((prev) => {
            const next = [...prev, msg];
            return next.length > MAX_MESSAGES ? next.slice(next.length - MAX_MESSAGES) : next;
          });
        },
      });
      clientRef.current = client;
      client.connect();
    };

    start();
    return () => {
      cancelled = true;
      clientRef.current?.disconnect();
      clientRef.current = null;
    };
  }, [channel, preferNativeChat, authSession?.login]);

  // Auto-scroll to bottom unless user scrolled up
  useEffect(() => {
    if (!pausedScroll && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, pausedScroll]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPausedScroll(distanceFromBottom > 48);
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputText.trim() || !clientRef.current) return;
    if (clientRef.current.sendMessage(inputText)) {
      setInputText("");
    }
  };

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

  const parentHost = typeof window !== "undefined" ? window.location.hostname || "localhost" : "localhost";

  return (
    <aside className="chat-rail" aria-label={`Chat for ${channel}`}>
      <div className="chat-header">
        <div className="chat-header-title">
          <span className={`status-dot ${preferNativeChat ? connState : "connected"}`} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            #{channel}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            id="btn-toggle-chat-mode"
            className="pill-btn"
            style={{ height: 24, fontSize: 11, padding: "0 7px" }}
            onClick={onToggleChatMode}
            title="Switch between Native IRC Chat and Twitch Pop-out iframe"
          >
            {preferNativeChat ? (
              <>
                <ExternalLink size={11} /> Pop-out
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
            <span>{authSession ? "AUTH" : "READ-ONLY"}</span>
          </div>

          <div ref={listRef} className="chat-messages" onScroll={handleScroll}>
            {messages.map((msg) => {
              if (msg.isSystem) {
                return (
                  <div key={msg.id} className="chat-msg system">
                    {msg.text}
                  </div>
                );
              }
              const segments = tokenizeChatMessage(msg.text, msg.emotesTag, emoteMap);
              return (
                <div key={msg.id} className="chat-msg">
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

          <div className="chat-composer">
            {authSession ? (
              <form className="chat-composer-form" onSubmit={handleSend}>
                <input
                  className="chat-input"
                  placeholder={`Message #${channel} as ${authSession.display_name}...`}
                  value={inputText}
                  onChange={(e) => setInputText(e.target.value)}
                />
                <button className="pill-btn primary" type="submit" title="Send message">
                  <Send size={13} />
                </button>
              </form>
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
        <iframe
          className="chat-iframe"
          title={`Twitch Popout Chat — ${channel}`}
          src={`https://www.twitch.tv/embed/${encodeURIComponent(channel)}/chat?darkpopout&parent=${encodeURIComponent(parentHost)}&parent=tauri.localhost&parent=localhost&parent=127.0.0.1`}
        />
      )}
    </aside>
  );
};
