export interface OutgoingRaidEvent {
  raidId: string;
  sourceChannelId: string;
  targetChannelId: string;
  targetLogin: string;
  targetDisplayName: string;
  targetAvatarUrl: string | null;
  targetTitle: string | null;
  viewerCount: number;
}

const PUBSUB_URL = "wss://pubsub-edge.twitch.tv";
const PING_INTERVAL_MS = 55_000;
const RECONNECT_DELAY_MS = 4_000;

/**
 * Pure parser for Twitch PubSub `raid.<channel_id>` JSON payloads.
 * Only acts on `raid_go_v2` (ignoring `raid_update_v2` countdowns that can still be cancelled).
 */
export function parsePubSubRaidMessage(rawFrame: string): OutgoingRaidEvent | null {
  try {
    const outer = JSON.parse(rawFrame);
    if (outer?.type !== "MESSAGE" || typeof outer?.data?.message !== "string") {
      return null;
    }
    const inner = JSON.parse(outer.data.message);
    if (inner?.type !== "raid_go_v2" || !inner?.raid) {
      return null;
    }
    const r = inner.raid;
    const targetLogin = String(r.target_login || "").trim().toLowerCase();
    const sourceChannelId = String(r.source_id || "").trim();
    if (!targetLogin || !sourceChannelId) {
      return null;
    }
    const rawImg = typeof r.target_profile_image === "string" ? r.target_profile_image.trim() : "";
    return {
      raidId: String(r.id || `${sourceChannelId}-${targetLogin}`),
      sourceChannelId,
      targetChannelId: String(r.target_id || ""),
      targetLogin,
      targetDisplayName: String(r.target_display_name || targetLogin).trim() || targetLogin,
      targetAvatarUrl: rawImg ? rawImg.replace("-70x70.", "-300x300.") : null,
      targetTitle: typeof r.target_stream_name === "string" && r.target_stream_name.trim()
        ? r.target_stream_name.trim()
        : null,
      viewerCount: Number(r.viewer_count || 0) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * Lightweight anonymous Twitch PubSub listener for outgoing raids (`raid.<channel_id>`).
 * Requires zero authentication tokens and closes its WebSocket whenever no live streams are open.
 */
export class TwitchRaidListener {
  private ws: WebSocket | null = null;
  private closed = false;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private desiredIds = new Set<string>();
  private listenedIds = new Set<string>();
  private seenRaidIds = new Set<string>();
  private readonly onRaid: (event: OutgoingRaidEvent) => void;

  constructor(onRaid: (event: OutgoingRaidEvent) => void) {
    this.onRaid = onRaid;
  }

  setChannelIds(channelIds: string[]): void {
    const next = new Set(channelIds.map((id) => id.trim()).filter(Boolean).slice(0, 40));
    const toRemove = Array.from(this.desiredIds).filter((id) => !next.has(id));
    const toAdd = Array.from(next).filter((id) => !this.desiredIds.has(id));

    this.desiredIds = next;

    if (this.desiredIds.size === 0) {
      this.closeSocketOnly();
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (toRemove.length > 0) {
        this.sendTopics("UNLISTEN", toRemove);
        for (const id of toRemove) this.listenedIds.delete(id);
      }
      if (toAdd.length > 0) {
        this.sendTopics("LISTEN", toAdd);
        for (const id of toAdd) this.listenedIds.add(id);
      }
      return;
    }

    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.connect();
    }
  }

  disconnect(): void {
    this.closed = true;
    this.desiredIds.clear();
    this.closeSocketOnly();
  }

  private sendTopics(type: "LISTEN" | "UNLISTEN", ids: string[]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || ids.length === 0) return;
    const topics = ids.map((id) => `raid.${id}`);
    try {
      this.ws.send(
        JSON.stringify({
          type,
          nonce: `bento-${Date.now().toString(36)}`,
          data: { topics },
        })
      );
    } catch {
      // ignore send errors on closing socket
    }
  }

  private connect(): void {
    this.closeSocketOnly();
    if (this.desiredIds.size === 0) return;
    this.closed = false;

    const ws = new WebSocket(PUBSUB_URL);
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed || this.ws !== ws) {
        ws.close();
        return;
      }
      const allIds = Array.from(this.desiredIds);
      this.sendTopics("LISTEN", allIds);
      for (const id of allIds) this.listenedIds.add(id);
      if (typeof window !== "undefined") {
        this.pingTimer = window.setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
              this.ws.send(JSON.stringify({ type: "PING" }));
            } catch {
              // ignore
            }
          }
        }, PING_INTERVAL_MS);
      }
    };

    ws.onmessage = (ev) => {
      if (this.closed || this.ws !== ws || typeof ev.data !== "string") return;
      if (ev.data.includes('"RECONNECT"')) {
        ws.close();
        return;
      }
      const raid = parsePubSubRaidMessage(ev.data);
      if (raid && !this.seenRaidIds.has(raid.raidId)) {
        this.seenRaidIds.add(raid.raidId);
        if (this.seenRaidIds.size > 64) {
          const oldest = this.seenRaidIds.values().next().value;
          if (oldest) this.seenRaidIds.delete(oldest);
        }
        this.onRaid(raid);
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) {
        this.clearTimers();
        this.ws = null;
        this.listenedIds.clear();
        if (!this.closed && this.desiredIds.size > 0 && typeof window !== "undefined") {
          this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.closed && this.desiredIds.size > 0) {
              this.connect();
            }
          }, RECONNECT_DELAY_MS);
        }
      }
    };

    ws.onerror = () => {
      // handled cleanly in onclose reconnect
    };
  }

  private clearTimers(): void {
    if (this.pingTimer !== null && typeof window !== "undefined") {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocketOnly(): void {
    this.clearTimers();
    this.listenedIds.clear();
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
  }
}
