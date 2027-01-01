export type ChatHighlightKind =
  | "watch-streak"
  | "highlighted-message"
  | "reward"
  | "sub"
  | "raid";

export interface ChatMessage {
  id: string;
  channel?: string;
  username: string;
  displayName: string;
  color: string;
  badges: string[];
  emotesTag?: string;
  text: string;
  isAction: boolean;
  timestamp: number;
  isSystem?: boolean;
  isHistorical?: boolean;
  highlight?: ChatHighlightKind;
  highlightLabel?: string;
  systemSubtitle?: string;
  customRewardId?: string;
  replyParentMsgId?: string;
  replyParentDisplayName?: string;
  replyParentMsgBody?: string;
}

export interface ChatReplyTarget {
  id: string;
  displayName: string;
  text: string;
}

export interface ChatConnectionOptions {
  channel: string;
  login?: string | null;
  token?: string | null;
  onMessage: (msg: ChatMessage) => void;
  onStateChange: (state: "connecting" | "connected" | "disconnected") => void;
  onAuthFailed?: (reason: string) => void;
}

export interface RoomState {
  emoteOnly: boolean;
  subsOnly: boolean;
  r9k: boolean;
  slowSeconds: number;
  followersOnlyMinutes: number | null;
  roomId?: string;
}

export function emptyRoomState(): RoomState {
  return {
    emoteOnly: false,
    subsOnly: false,
    r9k: false,
    slowSeconds: 0,
    followersOnlyMinutes: null,
  };
}

export interface ChatHubOptions {
  maxMessagesPerChannel?: number;
  flushIntervalMs?: number;
  onFocusedMessages: (
    channel: string,
    messages: ChatMessage[],
    lastReadMessageId: string | null
  ) => void;
  onRoomStateChange?: (channel: string, state: RoomState) => void;
  onBackgroundMention?: (event: { channel: string; message: ChatMessage }) => void;
  onStateChange: (state: "connecting" | "connected" | "disconnected") => void;
  onAuthFailed?: (reason: string) => void;
}

export function messageMentionsUser(
  msg: ChatMessage,
  userLogin: string | null | undefined
): boolean {
  const cleanLogin = userLogin?.trim().toLowerCase();
  if (!cleanLogin || msg.isSystem || msg.isHistorical || !msg.text) return false;
  if (msg.username.toLowerCase() === cleanLogin) return false;
  const escaped = cleanLogin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^a-z0-9_])@?${escaped}(?=$|[^a-z0-9_])`, "i");
  return re.test(msg.text);
}

export interface ParsedNotice {
  msgId?: string;
  target: string;
  text: string;
  isAuthFailure: boolean;
}

const FALLBACK_COLORS = [
  "#e85d4a",
  "#3ecf8e",
  "#f0a738",
  "#4c96eb",
  "#e47996",
  "#5ac8d8",
  "#d99b52",
  "#89b4fa",
];

function deterministicColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  return FALLBACK_COLORS[Math.abs(hash) % FALLBACK_COLORS.length];
}

function splitTagsAndBody(rawLine: string): { tags: Record<string, string>; body: string } {
  const tags: Record<string, string> = {};
  if (!rawLine.startsWith("@")) {
    return { tags, body: rawLine };
  }
  const spaceIdx = rawLine.indexOf(" ");
  if (spaceIdx === -1) return { tags, body: "" };
  const rawTags = rawLine.slice(1, spaceIdx);
  for (const pair of rawTags.split(";")) {
    const eq = pair.indexOf("=");
    if (eq !== -1) {
      const k = pair.slice(0, eq);
      const v = pair
        .slice(eq + 1)
        .replace(/\\s/g, " ")
        .replace(/\\:/g, ";")
        .replace(/\\\\/g, "\\");
      tags[k] = v;
    }
  }
  return { tags, body: rawLine.slice(spaceIdx + 1) };
}

export function parseIrcNotice(rawLine: string): ParsedNotice | null {
  const { tags, body } = splitTagsAndBody(rawLine);
  const match = body.match(/^:tmi\.twitch\.tv NOTICE ([^\s]+) :(.*)$/);
  if (!match) return null;
  const target = match[1];
  const text = match[2].trim();
  const lower = text.toLowerCase();
  const isAuthFailure =
    target === "*" &&
    (lower.includes("login authentication failed") ||
      lower.includes("improperly formatted auth") ||
      lower.includes("invalid nick") ||
      lower.includes("login unsuccessful"));
  return {
    msgId: tags["msg-id"] || undefined,
    target,
    text,
    isAuthFailure,
  };
}

/**
 * Parses a Twitch IRC `ROOMSTATE` frame (both full tag dumps on JOIN and single-tag
 * live moderator deltas like `@slow=30 :tmi.twitch.tv ROOMSTATE #channel`).
 */
export function parseRoomStateLine(
  rawLine: string
): { channel: string; patch: Partial<RoomState> } | null {
  const { tags, body } = splitTagsAndBody(rawLine);
  const match = body.match(/^:tmi\.twitch\.tv ROOMSTATE #([^\s]+)/);
  if (!match) return null;
  const channel = match[1].toLowerCase();
  const patch: Partial<RoomState> = {};

  if ("emote-only" in tags) {
    patch.emoteOnly = tags["emote-only"] === "1";
  }
  if ("subs-only" in tags) {
    patch.subsOnly = tags["subs-only"] === "1";
  }
  if ("r9k" in tags) {
    patch.r9k = tags["r9k"] === "1";
  }
  if ("slow" in tags) {
    const secs = Number(tags["slow"]);
    patch.slowSeconds = Number.isFinite(secs) && secs > 0 ? Math.floor(secs) : 0;
  }
  if ("followers-only" in tags) {
    const mins = Number(tags["followers-only"]);
    patch.followersOnlyMinutes = Number.isFinite(mins) && mins >= 0 ? Math.floor(mins) : null;
  }
  if (tags["room-id"]) {
    patch.roomId = tags["room-id"];
  }

  return { channel, patch };
}

export function parseIrcLine(rawLine: string): ChatMessage | null {
  const { tags, body } = splitTagsAndBody(rawLine);
  if (!body) return null;

  const parsedTs = tags["tmi-sent-ts"] ? Number(tags["tmi-sent-ts"]) : NaN;
  const timestamp = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Date.now();
  const isHistorical = tags["historical"] === "1" || undefined;

  const privmsgMatch = body.match(/^:([^!\s]+)![^\s]+ PRIVMSG #([^\s]+) :(.*)$/);
  if (privmsgMatch) {
    const username = privmsgMatch[1];
    const channel = privmsgMatch[2].toLowerCase();
    let text = privmsgMatch[3];
    let isAction = false;
    if (text.startsWith("\x01ACTION ") && text.endsWith("\x01")) {
      isAction = true;
      text = text.slice(8, -1);
    }

    const displayName = tags["display-name"] || username;
    const color = tags["color"] || deterministicColor(username);
    const badges = (tags["badges"] || "")
      .split(",")
      .map((b) => b.split("/")[0])
      .filter(Boolean);

    let highlight: ChatHighlightKind | undefined;
    let highlightLabel: string | undefined;
    const customRewardId = tags["custom-reward-id"] || undefined;

    if (tags["msg-id"] === "highlighted-message") {
      highlight = "highlighted-message";
      highlightLabel = "Highlighted Message";
    } else if (customRewardId) {
      highlight = "reward";
      highlightLabel = "Channel Points Redemption";
    }

    const replyParentMsgId = tags["reply-parent-msg-id"] || undefined;
    const replyParentDisplayName =
      tags["reply-parent-display-name"] || tags["reply-parent-user-login"] || undefined;
    const replyParentMsgBody = tags["reply-parent-msg-body"] || undefined;

    return {
      id: tags["id"] || `${timestamp}-${Math.random().toString(36).slice(2, 8)}`,
      channel,
      username,
      displayName,
      color,
      badges,
      emotesTag: tags["emotes"] || undefined,
      text,
      isAction,
      timestamp,
      isHistorical,
      highlight,
      highlightLabel,
      customRewardId,
      replyParentMsgId,
      replyParentDisplayName,
      replyParentMsgBody,
    };
  }

  const userNoticeMatch = body.match(/^:tmi\.twitch\.tv USERNOTICE #([^\s]+)(?: :(.*))?$/);
  if (userNoticeMatch) {
    const msgId = tags["msg-id"] || "";
    const channel = userNoticeMatch[1].toLowerCase();
    const username = tags["login"] || "viewer";
    const displayName = tags["display-name"] || username;
    const color = tags["color"] || deterministicColor(username);
    const badges = (tags["badges"] || "")
      .split(",")
      .map((b) => b.split("/")[0])
      .filter(Boolean);
    const text = (userNoticeMatch[2] || "").trim();
    const systemMsg = (tags["system-msg"] || "").trim();

    let highlight: ChatHighlightKind | undefined;
    let highlightLabel: string | undefined;
    let systemSubtitle = systemMsg || undefined;

    if (msgId === "viewermilestone") {
      const category = tags["msg-param-category"] || "";
      const streakVal = tags["msg-param-value"] || "";
      const copoReward = tags["msg-param-copoReward"] || "";
      highlight = "watch-streak";
      if (category === "watch-streak") {
        highlightLabel = streakVal ? `${streakVal}-Stream Watch Streak` : "Watch Streak";
        if (!systemSubtitle) {
          systemSubtitle = streakVal
            ? `${displayName} watched ${streakVal} consecutive streams${copoReward ? ` (+${copoReward} pts)` : ""}!`
            : `${displayName} shared a Watch Streak!`;
        }
      } else {
        highlightLabel = "Viewer Milestone";
      }
    } else if (
      msgId === "sub" ||
      msgId === "resub" ||
      msgId === "subgift" ||
      msgId === "submysterygift" ||
      msgId === "primepaidupgrade" ||
      msgId === "giftpaidupgrade" ||
      msgId === "anongiftpaidupgrade"
    ) {
      highlight = "sub";
      highlightLabel =
        msgId === "resub" ? "Resubscribed" : msgId.includes("gift") ? "Gift Sub" : "Subscribed";
    } else if (msgId === "raid") {
      highlight = "raid";
      highlightLabel = "Raid";
    } else if (msgId === "announcement") {
      highlight = "highlighted-message";
      highlightLabel = "Announcement";
    }

    if (!text && !systemSubtitle) return null;

    return {
      id: tags["id"] || `un-${timestamp}-${Math.random().toString(36).slice(2, 8)}`,
      channel,
      username,
      displayName,
      color,
      badges,
      emotesTag: tags["emotes"] || undefined,
      text,
      isAction: false,
      timestamp,
      isHistorical,
      highlight,
      highlightLabel,
      systemSubtitle,
    };
  }

  return null;
}

const DEFAULT_MAX_MESSAGES = 220;
const BUFFER_TRIM_SLACK = 40;
const DEFAULT_FLUSH_INTERVAL_MS = 75;

/**
 * Lightweight single-WebSocket multi-channel Twitch IRC hub for Bento multi-view.
 *
 * - Keeps ONE WebSocket connection joined to ONLY the currently active Bento channels (1-4).
 * - Background channels buffer silently into bounded plain-JS arrays (<= 220 messages each)
 *   with ZERO React re-renders and ZERO emote tokenization until focused.
 * - Focused channel UI updates are coalesced (~75ms) so high-volume chats never stutter video.
 * - Automatically `PART`s and garbage-collects buffers as soon as a stream is closed.
 */
export class TwitchChatHub {
  private ws: WebSocket | null = null;
  private closed = false;
  private welcomed = false;
  private authRejected = false;
  private reconnectTimer: number | null = null;
  private flushTimer: number | null = null;

  private login: string | null = null;
  private token: string | null = null;
  private mentionLogin: string | null = null;
  private hasCredsInitialized = false;

  private desiredChannels = new Set<string>();
  private sentJoins = new Set<string>();
  private joinedChannels = new Set<string>();
  private buffers = new Map<string, ChatMessage[]>();
  private roomStates = new Map<string, RoomState>();
  private unreadCounts = new Map<string, number>();
  private lastReadMessageId = new Map<string, string>();
  private activeDividerId: string | null = null;
  private focusedChannel: string | null = null;
  private focusedDirty = false;

  private readonly maxMessages: number;
  private readonly flushIntervalMs: number;
  private readonly opts: ChatHubOptions;

  constructor(opts: ChatHubOptions) {
    this.opts = opts;
    this.maxMessages = opts.maxMessagesPerChannel ?? DEFAULT_MAX_MESSAGES;
    this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  }

  setMentionLogin(login: string | null): void {
    this.mentionLogin = login ? login.trim().toLowerCase() : null;
  }

  setCredentials(login: string | null, token: string | null): void {
    const nextLogin = login ? login.toLowerCase() : null;
    const nextToken = token || null;
    const changed =
      !this.hasCredsInitialized || this.login !== nextLogin || this.token !== nextToken;

    this.login = nextLogin;
    this.token = nextToken;
    this.hasCredsInitialized = true;
    this.authRejected = false;

    if (changed && this.desiredChannels.size > 0) {
      this.reconnectSocketPreserveBuffers();
    }
  }

  setChannels(channels: string[]): void {
    const nextSet = new Set(
      channels.map((c) => c.trim().toLowerCase()).filter(Boolean)
    );
    let focusedNewlyAdded = false;

    // PART & free buffers for streams closed from Bento view
    for (const existing of Array.from(this.desiredChannels)) {
      if (!nextSet.has(existing)) {
        this.desiredChannels.delete(existing);
        this.sentJoins.delete(existing);
        this.joinedChannels.delete(existing);
        this.buffers.delete(existing);
        this.roomStates.delete(existing);
        this.unreadCounts.delete(existing);
        this.lastReadMessageId.delete(existing);
        if (this.focusedChannel === existing) {
          this.focusedChannel = null;
          this.activeDividerId = null;
        }
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(`PART #${existing}`);
        }
      }
    }

    // JOIN newly opened Bento streams
    for (const ch of nextSet) {
      if (!this.desiredChannels.has(ch)) {
        this.desiredChannels.add(ch);
        this.roomStates.set(ch, emptyRoomState());
        this.buffers.set(ch, [
          {
            id: `sys-join-${ch}-${Date.now()}`,
            channel: ch,
            username: "system",
            displayName: "BentoStream",
            color: "#6e7582",
            badges: [],
            text: `Joined #${ch} live chat (7TV / BTTV / FFZ emotes enabled).`,
            isAction: false,
            timestamp: Date.now(),
            isSystem: true,
          },
        ]);
        this.unreadCounts.set(ch, 0);
        if (ch === this.focusedChannel) {
          focusedNewlyAdded = true;
        }
        if (
          this.ws &&
          this.ws.readyState === WebSocket.OPEN &&
          this.welcomed &&
          !this.sentJoins.has(ch)
        ) {
          this.sentJoins.add(ch);
          this.ws.send(`JOIN #${ch}`);
        }
      }
    }

    if (focusedNewlyAdded) {
      this.flushFocusedNow();
    }

    if (this.desiredChannels.size === 0) {
      this.closeSocketOnly();
      return;
    }

    if (
      this.hasCredsInitialized &&
      (!this.ws || this.ws.readyState === WebSocket.CLOSED) &&
      !this.authRejected
    ) {
      this.connectSocket();
    }
  }

  setFocusedChannel(channel: string | null): void {
    const next = channel ? channel.trim().toLowerCase() : null;

    if (this.focusedChannel && this.focusedChannel !== next) {
      const prev = this.focusedChannel;
      const prevBuf = this.buffers.get(prev);
      if (prevBuf && prevBuf.length > 0 && this.desiredChannels.has(prev)) {
        this.lastReadMessageId.set(prev, prevBuf[prevBuf.length - 1].id);
      }
    }

    this.focusedChannel = next;
    this.focusedDirty = false;
    this.clearFlushTimer();

    if (!next) {
      this.activeDividerId = null;
      return;
    }

    const unread = this.unreadCounts.get(next) ?? 0;
    const savedLastRead = this.lastReadMessageId.get(next) ?? null;
    this.unreadCounts.set(next, 0);

    const msgs = this.getMessages(next);
    // Show the catch-up divider only if new messages actually arrived while away
    // and the saved marker still exists within the rolling buffer.
    const dividerStillInBuffer =
      unread > 0 &&
      savedLastRead !== null &&
      msgs.some((m) => m.id === savedLastRead) &&
      msgs[msgs.length - 1]?.id !== savedLastRead;

    this.activeDividerId = dividerStillInBuffer ? savedLastRead : null;
    this.opts.onFocusedMessages(next, msgs, this.activeDividerId);
    this.opts.onRoomStateChange?.(next, this.getRoomState(next));
  }

  getRoomState(channel: string): RoomState {
    const existing = this.roomStates.get(channel.toLowerCase());
    return existing ? { ...existing } : emptyRoomState();
  }

  getMessages(channel: string): ChatMessage[] {
    const buf = this.buffers.get(channel.toLowerCase());
    if (!buf) return [];
    return buf.length > this.maxMessages ? buf.slice(buf.length - this.maxMessages) : buf.slice();
  }

  getUnreadCount(channel: string): number {
    return this.unreadCounts.get(channel.toLowerCase()) ?? 0;
  }

  getDesiredChannels(): string[] {
    return Array.from(this.desiredChannels);
  }

  appendSystem(text: string, targetChannel?: string): void {
    const targets = targetChannel
      ? [targetChannel.toLowerCase()]
      : this.focusedChannel
        ? [this.focusedChannel]
        : Array.from(this.desiredChannels);

    for (const ch of targets) {
      if (!this.desiredChannels.has(ch)) continue;
      this.pushToBuffer(ch, {
        id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        channel: ch,
        username: "system",
        displayName: "BentoStream",
        color: "#6e7582",
        badges: [],
        text,
        isAction: false,
        timestamp: Date.now(),
        isSystem: true,
      });
    }
    if (this.focusedChannel && targets.includes(this.focusedChannel)) {
      this.flushFocusedNow();
    }
  }

  /**
   * Prepends recent historical IRC frames (from recent-messages backfill) right after the
   * initial system join line, deduplicating against already-received live messages.
   */
  prependHistoricalFrames(channel: string, rawLines: string[]): number {
    const cleanChannel = channel.trim().toLowerCase();
    if (!this.desiredChannels.has(cleanChannel) || rawLines.length === 0) return 0;

    let buf = this.buffers.get(cleanChannel);
    if (!buf) {
      buf = [];
      this.buffers.set(cleanChannel, buf);
    }

    const seenIds = new Set<string>(buf.map((m) => m.id));
    const historical: ChatMessage[] = [];
    for (const raw of rawLines) {
      const parsed = parseIrcLine(raw);
      if (!parsed) continue;
      if (seenIds.has(parsed.id)) continue;
      seenIds.add(parsed.id);
      historical.push({
        ...parsed,
        channel: cleanChannel,
        isHistorical: true,
      });
    }

    if (historical.length === 0) return 0;

    const hasLeadingJoinBanner = buf.length > 0 && buf[0].isSystem && buf[0].id.startsWith("sys-join-");
    const nextBuf = hasLeadingJoinBanner
      ? [buf[0], ...historical, ...buf.slice(1)]
      : [...historical, ...buf];

    if (nextBuf.length > this.maxMessages) {
      nextBuf.splice(0, nextBuf.length - this.maxMessages);
    }
    this.buffers.set(cleanChannel, nextBuf);

    if (this.focusedChannel === cleanChannel) {
      this.flushFocusedNow();
    }
    return historical.length;
  }

  sendMessage(channel: string, text: string, replyTo?: ChatReplyTarget): boolean {
    const cleanChannel = channel.trim().toLowerCase();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (!this.token || !this.login || this.authRejected || !this.welcomed) return false;
    if (!this.desiredChannels.has(cleanChannel)) return false;

    const clean = text.replace(/[\r\n]+/g, " ").trim();
    if (!clean) return false;

    const safeReplyId = replyTo?.id ? replyTo.id.replace(/[\r\n;\s]+/g, "") : "";
    if (safeReplyId) {
      this.ws.send(`@reply-parent-msg-id=${safeReplyId} PRIVMSG #${cleanChannel} :${clean}`);
    } else {
      this.ws.send(`PRIVMSG #${cleanChannel} :${clean}`);
    }

    this.pushToBuffer(cleanChannel, {
      id: `self-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      channel: cleanChannel,
      username: this.login,
      displayName: this.login,
      color: deterministicColor(this.login),
      badges: [],
      text: clean,
      isAction: false,
      timestamp: Date.now(),
      replyParentMsgId: safeReplyId || undefined,
      replyParentDisplayName: safeReplyId ? replyTo?.displayName : undefined,
      replyParentMsgBody: safeReplyId ? replyTo?.text : undefined,
    });
    if (this.focusedChannel === cleanChannel) {
      this.flushFocusedNow();
    }
    return true;
  }

  /**
   * Processes a single raw IRC line (exposed for deterministic unit testing).
   */
  ingestRawFrame(raw: string): void {
    if (!raw) return;

    if (raw.startsWith("PING")) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(raw.replace("PING", "PONG"));
      }
      return;
    }

    const { body } = splitTagsAndBody(raw);

    if (body.startsWith(":tmi.twitch.tv RECONNECT")) {
      this.ws?.close();
      return;
    }

    // Welcome (001): authentication succeeded — JOIN any active Bento channels not yet joined
    if (body.includes(" 001 ")) {
      this.welcomed = true;
      this.opts.onStateChange("connected");
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        for (const ch of this.desiredChannels) {
          if (!this.sentJoins.has(ch)) {
            this.sentJoins.add(ch);
            this.ws.send(`JOIN #${ch}`);
          }
        }
      }
      return;
    }

    const joinMatch = body.match(/ JOIN #([^\s]+)/);
    if (joinMatch) {
      const ch = joinMatch[1].toLowerCase();
      if (this.desiredChannels.has(ch)) {
        this.joinedChannels.add(ch);
        if (!this.welcomed) {
          this.welcomed = true;
          this.opts.onStateChange("connected");
        }
      }
      return;
    }

    const roomStateUpdate = parseRoomStateLine(raw);
    if (roomStateUpdate && this.desiredChannels.has(roomStateUpdate.channel)) {
      const prev = this.roomStates.get(roomStateUpdate.channel) ?? emptyRoomState();
      const nextState: RoomState = {
        ...prev,
        ...roomStateUpdate.patch,
      };
      this.roomStates.set(roomStateUpdate.channel, nextState);
      if (roomStateUpdate.channel === this.focusedChannel) {
        this.opts.onRoomStateChange?.(roomStateUpdate.channel, { ...nextState });
      }
      return;
    }

    const notice = parseIrcNotice(raw);
    if (notice) {
      if (notice.isAuthFailure) {
        this.authRejected = true;
        this.welcomed = false;
        this.joinedChannels.clear();
        this.closeSocketOnly();
        this.opts.onAuthFailed?.(notice.text);
        return;
      }
      if (notice.text) {
        const targetCh = notice.target.startsWith("#")
          ? notice.target.slice(1).toLowerCase()
          : this.focusedChannel ?? undefined;
        if (targetCh && this.desiredChannels.has(targetCh)) {
          this.pushToBuffer(targetCh, {
            id: `notice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            channel: targetCh,
            username: "twitch",
            displayName: "Twitch",
            color: "#f0a738",
            badges: [],
            text: notice.text,
            isAction: false,
            timestamp: Date.now(),
            isSystem: true,
          });
          if (targetCh === this.focusedChannel) {
            this.scheduleFocusedFlush();
          }
        }
      }
      return;
    }

    const parsed = parseIrcLine(raw);
    if (parsed && parsed.channel && this.desiredChannels.has(parsed.channel)) {
      if (!this.welcomed) {
        this.welcomed = true;
        this.opts.onStateChange("connected");
      }
      this.pushToBuffer(parsed.channel, parsed);
      const isUnfocusedChannel = parsed.channel !== this.focusedChannel;
      const isWindowHidden =
        typeof document !== "undefined" && document.visibilityState === "hidden";

      if (isUnfocusedChannel) {
        this.unreadCounts.set(
          parsed.channel,
          (this.unreadCounts.get(parsed.channel) ?? 0) + 1
        );
      } else {
        this.scheduleFocusedFlush();
      }

      const targetMention = this.mentionLogin ?? this.login;
      if (
        (isUnfocusedChannel || isWindowHidden) &&
        targetMention &&
        messageMentionsUser(parsed, targetMention)
      ) {
        this.opts.onBackgroundMention?.({ channel: parsed.channel, message: parsed });
      }
    }
  }

  disconnect(): void {
    this.closed = true;
    this.closeSocketOnly();
    this.clearFlushTimer();
    this.desiredChannels.clear();
    this.sentJoins.clear();
    this.joinedChannels.clear();
    this.buffers.clear();
    this.roomStates.clear();
    this.unreadCounts.clear();
    this.lastReadMessageId.clear();
    this.focusedChannel = null;
    this.activeDividerId = null;
  }

  private pushToBuffer(channel: string, msg: ChatMessage): void {
    let buf = this.buffers.get(channel);
    if (!buf) {
      buf = [];
      this.buffers.set(channel, buf);
    }
    buf.push(msg);
    if (buf.length >= this.maxMessages + BUFFER_TRIM_SLACK) {
      buf.splice(0, buf.length - this.maxMessages);
    }
  }

  private scheduleFocusedFlush(): void {
    this.focusedDirty = true;
    if (this.flushTimer !== null) return;
    if (typeof window === "undefined") {
      this.flushFocusedNow();
      return;
    }
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      if (this.focusedDirty) {
        this.flushFocusedNow();
      }
    }, this.flushIntervalMs);
  }

  private flushFocusedNow(): void {
    this.clearFlushTimer();
    this.focusedDirty = false;
    if (!this.focusedChannel) return;
    const msgs = this.getMessages(this.focusedChannel);
    if (this.activeDividerId && !msgs.some((m) => m.id === this.activeDividerId)) {
      this.activeDividerId = null;
    }
    this.opts.onFocusedMessages(this.focusedChannel, msgs, this.activeDividerId);
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private reconnectSocketPreserveBuffers(): void {
    this.closeSocketOnly();
    this.closed = false;
    if (this.desiredChannels.size > 0) {
      this.connectSocket();
    }
  }

  private closeSocketOnly(): void {
    this.welcomed = false;
    this.sentJoins.clear();
    this.joinedChannels.clear();
    if (this.reconnectTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
    this.opts.onStateChange("disconnected");
  }

  private connectSocket(): void {
    if (this.desiredChannels.size === 0) return;
    this.closeSocketOnly();
    this.closed = false;
    this.authRejected = false;
    this.opts.onStateChange("connecting");

    const ws = new WebSocket("wss://irc-ws.chat.twitch.tv:443");
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed || this.ws !== ws) {
        ws.close();
        return;
      }
      ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
      if (this.token && this.login) {
        ws.send(`PASS oauth:${this.token}`);
        ws.send(`NICK ${this.login}`);
      } else {
        const anonId = Math.floor(10000 + Math.random() * 89999);
        ws.send("PASS SCHMOOPIIE");
        ws.send(`NICK justinfan${anonId}`);
      }
      for (const ch of this.desiredChannels) {
        this.sentJoins.add(ch);
        ws.send(`JOIN #${ch}`);
      }
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      const payload = typeof event.data === "string" ? event.data : "";
      for (const raw of payload.split("\r\n")) {
        if (!raw) continue;
        this.ingestRawFrame(raw);
      }
    };

    ws.onerror = () => {
      // Handled by onclose reconnect
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.welcomed = false;
      this.joinedChannels.clear();
      this.opts.onStateChange("disconnected");
      if (!this.closed && !this.authRejected && this.desiredChannels.size > 0) {
        this.reconnectTimer = window.setTimeout(() => this.connectSocket(), 3000);
      }
    };
  }
}

export class TwitchIrcClient {
  private ws: WebSocket | null = null;
  private closed = false;
  private authRejected = false;
  private joined = false;
  private reconnectTimer: number | null = null;
  private opts: ChatConnectionOptions;

  constructor(opts: ChatConnectionOptions) {
    this.opts = opts;
  }

  isAuthenticated(): boolean {
    return Boolean(this.opts.token && this.opts.login && !this.authRejected && this.joined);
  }

  connect(): void {
    this.closed = false;
    this.authRejected = false;
    this.joined = false;
    this.opts.onStateChange("connecting");

    const ws = new WebSocket("wss://irc-ws.chat.twitch.tv:443");
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed) {
        ws.close();
        return;
      }
      ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
      if (this.opts.token && this.opts.login) {
        ws.send(`PASS oauth:${this.opts.token}`);
        ws.send(`NICK ${this.opts.login.toLowerCase()}`);
      } else {
        const anonId = Math.floor(10000 + Math.random() * 89999);
        ws.send("PASS SCHMOOPIIE");
        ws.send(`NICK justinfan${anonId}`);
      }
      ws.send(`JOIN #${this.opts.channel.toLowerCase()}`);
    };

    ws.onmessage = (event) => {
      const payload = typeof event.data === "string" ? event.data : "";
      for (const raw of payload.split("\r\n")) {
        if (!raw) continue;

        if (raw.startsWith("PING")) {
          ws.send(raw.replace("PING", "PONG"));
          continue;
        }

        const { body } = splitTagsAndBody(raw);

        // Twitch server requested graceful reconnect
        if (body.startsWith(":tmi.twitch.tv RECONNECT")) {
          ws.close();
          continue;
        }

        // Welcome (001) or JOIN confirmation means auth & channel join actually succeeded
        if (
          body.includes(" 001 ") ||
          body.includes(` JOIN #${this.opts.channel.toLowerCase()}`)
        ) {
          if (!this.joined) {
            this.joined = true;
            this.opts.onStateChange("connected");
          }
          continue;
        }

        // Parse Twitch NOTICE (auth failures, followers-only, sub-only, AutoMod, etc.)
        const notice = parseIrcNotice(raw);
        if (notice) {
          if (notice.isAuthFailure) {
            this.authRejected = true;
            this.joined = false;
            this.closed = true;
            this.opts.onStateChange("disconnected");
            try {
              ws.close();
            } catch {
              // ignore
            }
            this.opts.onAuthFailed?.(notice.text);
            return;
          }
          if (notice.text) {
            this.opts.onMessage({
              id: `notice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              username: "twitch",
              displayName: "Twitch",
              color: "#f0a738",
              badges: [],
              text: notice.text,
              isAction: false,
              timestamp: Date.now(),
              isSystem: true,
            });
          }
          continue;
        }

        const parsed = parseIrcLine(raw);
        if (parsed) {
          if (!this.joined) {
            this.joined = true;
            this.opts.onStateChange("connected");
          }
          this.opts.onMessage(parsed);
        }
      }
    };

    ws.onerror = () => {
      // Handled by onclose reconnect
    };

    ws.onclose = () => {
      this.joined = false;
      this.opts.onStateChange("disconnected");
      if (!this.closed && !this.authRejected) {
        this.reconnectTimer = window.setTimeout(() => this.connect(), 3000);
      }
    };
  }

  sendMessage(text: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (!this.opts.token || !this.opts.login || this.authRejected || !this.joined) return false;
    const clean = text.replace(/[\r\n]+/g, " ").trim();
    if (!clean) return false;
    this.ws.send(`PRIVMSG #${this.opts.channel.toLowerCase()} :${clean}`);
    this.opts.onMessage({
      id: `self-${Date.now()}`,
      username: this.opts.login,
      displayName: this.opts.login,
      color: deterministicColor(this.opts.login),
      badges: [],
      text: clean,
      isAction: false,
      timestamp: Date.now(),
    });
    return true;
  }

  disconnect(): void {
    this.closed = true;
    this.joined = false;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
