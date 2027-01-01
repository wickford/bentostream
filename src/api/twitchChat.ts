export interface ChatMessage {
  id: string;
  username: string;
  displayName: string;
  color: string;
  badges: string[];
  emotesTag?: string;
  text: string;
  isAction: boolean;
  timestamp: number;
  isSystem?: boolean;
}

export interface ChatConnectionOptions {
  channel: string;
  login?: string | null;
  token?: string | null;
  onMessage: (msg: ChatMessage) => void;
  onStateChange: (state: "connecting" | "connected" | "disconnected") => void;
  onAuthFailed?: (reason: string) => void;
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

export function parseIrcLine(rawLine: string): ChatMessage | null {
  const { tags, body } = splitTagsAndBody(rawLine);
  if (!body) return null;

  const privmsgMatch = body.match(/^:([^!\s]+)![^\s]+ PRIVMSG #[^\s]+ :(.*)$/);
  if (!privmsgMatch) return null;

  const username = privmsgMatch[1];
  let text = privmsgMatch[2];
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

  return {
    id: tags["id"] || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    username,
    displayName,
    color,
    badges,
    emotesTag: tags["emotes"] || undefined,
    text,
    isAction,
    timestamp: Date.now(),
  };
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
