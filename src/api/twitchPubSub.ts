import type { CommunityGoalItem } from "../types";
import type { OutgoingRaidEvent } from "./twitchRaids";

export interface PredictionOutcome {
  id: string;
  title: string;
  color: string;
  totalPoints: number;
  totalUsers: number;
  percentage: number;
  odds: number;
}

export interface ChannelPrediction {
  eventId: string;
  channelId: string;
  title: string;
  status: "ACTIVE" | "LOCKED" | "RESOLVED" | "CANCELED" | string;
  createdAtMs: number;
  predictionWindowSeconds: number;
  closesAtMs: number;
  winningOutcomeId: string | null;
  totalPoints: number;
  totalUsers: number;
  outcomes: PredictionOutcome[];
  updatedAtMs: number;
}

export interface UserPredictionBet {
  eventId: string;
  channelId: string;
  outcomeId: string;
  points: number;
  resultType?: "WIN" | "LOSE" | "REFUND";
  pointsWon?: number;
}

export type PubSubEvent =
  | { kind: "raid-update"; raid: OutgoingRaidEvent }
  | { kind: "raid-go"; raid: OutgoingRaidEvent }
  | { kind: "stream-up"; channelId: string; serverTime: number }
  | { kind: "stream-down"; channelId: string; serverTime: number }
  | { kind: "viewcount"; channelId: string; viewers: number }
  | { kind: "claim-available"; channelId: string; claimId: string; points: number }
  | {
      kind: "points-earned";
      channelId: string;
      pointsEarned: number;
      reasonCode: string;
      newBalance: number;
      timestamp: string;
    }
  | { kind: "points-spent"; channelId: string; newBalance: number; timestamp: string }
  | {
      kind: "prediction-event";
      updateType: "created" | "updated";
      prediction: ChannelPrediction;
    }
  | {
      kind: "prediction-made";
      eventId: string;
      channelId: string;
      outcomeId: string;
      points: number;
    }
  | {
      kind: "prediction-result";
      eventId: string;
      channelId: string;
      outcomeId: string;
      resultType: "WIN" | "LOSE" | "REFUND";
      pointsWon: number;
      pointsPlaced: number;
    }
  | { kind: "moment-active"; channelId: string; momentId: string }
  | {
      kind: "community-goal";
      action: "created" | "updated" | "deleted";
      channelId: string;
      goal: CommunityGoalItem;
    };

const PUBSUB_URL = "wss://pubsub-edge.twitch.tv";
const MAX_TOPICS_PER_SOCKET = 45;
const PING_INTERVAL_MS = 55_000;
const RECONNECT_DELAY_MS = 4_000;

function parseRaidPayload(raw: Record<string, unknown>): OutgoingRaidEvent | null {
  const targetLogin = String(raw.target_login || "").trim().toLowerCase();
  const sourceChannelId = String(raw.source_id || "").trim();
  if (!targetLogin || !sourceChannelId) return null;
  const rawImg =
    typeof raw.target_profile_image === "string" ? raw.target_profile_image.trim() : "";
  return {
    raidId: String(raw.id || `${sourceChannelId}-${targetLogin}`),
    sourceChannelId,
    targetChannelId: String(raw.target_id || ""),
    targetLogin,
    targetDisplayName: String(raw.target_display_name || targetLogin).trim() || targetLogin,
    targetAvatarUrl: rawImg ? rawImg.replace("-70x70.", "-300x300.") : null,
    targetTitle:
      typeof raw.target_stream_name === "string" && raw.target_stream_name.trim()
        ? raw.target_stream_name.trim()
        : null,
    viewerCount: Number(raw.viewer_count || 0) || 0,
  };
}

export function normalizePredictionEvent(
  rawEvent: Record<string, unknown>,
  fallbackChannelId: string
): ChannelPrediction | null {
  const eventId = String(rawEvent.id || "").trim();
  if (!eventId) return null;

  const channelId = String(rawEvent.channel_id || fallbackChannelId || "").trim();
  const title = String(rawEvent.title || "Channel Prediction").trim();
  const status = String(rawEvent.status || "ACTIVE").toUpperCase();
  const createdAtRaw = typeof rawEvent.created_at === "string" ? rawEvent.created_at : "";
  const createdAtMs = createdAtRaw ? Date.parse(createdAtRaw) || Date.now() : Date.now();
  const predictionWindowSeconds = Math.max(
    0,
    Number(rawEvent.prediction_window_seconds || 0) || 0
  );
  const winningOutcomeId =
    typeof rawEvent.winning_outcome_id === "string" && rawEvent.winning_outcome_id.trim()
      ? rawEvent.winning_outcome_id.trim()
      : null;

  const rawOutcomes = Array.isArray(rawEvent.outcomes)
    ? (rawEvent.outcomes as Array<Record<string, unknown>>)
    : [];

  let totalPoints = 0;
  let totalUsers = 0;
  for (const o of rawOutcomes) {
    totalPoints += Math.max(0, Number(o.total_points || 0) || 0);
    totalUsers += Math.max(0, Number(o.total_users || 0) || 0);
  }

  const outcomes: PredictionOutcome[] = rawOutcomes.map((o, idx) => {
    const pts = Math.max(0, Number(o.total_points || 0) || 0);
    const users = Math.max(0, Number(o.total_users || 0) || 0);
    const pct = totalPoints > 0 ? Math.round((pts / totalPoints) * 100) : 0;
    const odds = pts > 0 && totalPoints > 0 ? Number((totalPoints / pts).toFixed(2)) : 1;
    const fallbackColor = idx === 0 ? "BLUE" : idx === 1 ? "PINK" : "BLUE";
    return {
      id: String(o.id || `outcome-${idx}`),
      title: String(o.title || `Option ${idx + 1}`).trim(),
      color: String(o.color || fallbackColor).toUpperCase(),
      totalPoints: pts,
      totalUsers: users,
      percentage: pct,
      odds,
    };
  });

  return {
    eventId,
    channelId,
    title,
    status,
    createdAtMs,
    predictionWindowSeconds,
    closesAtMs: createdAtMs + predictionWindowSeconds * 1000,
    winningOutcomeId,
    totalPoints,
    totalUsers,
    outcomes,
    updatedAtMs: Date.now(),
  };
}

function normalizePubSubCommunityGoal(raw: Record<string, unknown>): CommunityGoalItem | null {
  const id = String(raw.id || "").trim();
  const title = String(raw.title || "").trim();
  if (!id || !title) return null;
  return {
    id,
    title,
    description:
      typeof raw.description === "string" && raw.description.trim()
        ? raw.description.trim()
        : null,
    is_in_stock: typeof raw.is_in_stock === "boolean" ? raw.is_in_stock : true,
    points_contributed: Math.max(0, Number(raw.points_contributed || 0) || 0),
    amount_needed: Math.max(0, Number(raw.goal_amount ?? raw.amount_needed ?? 0) || 0),
    per_stream_user_maximum_contribution: Math.max(
      0,
      Number(
        raw.per_stream_maximum_user_contribution ??
          raw.per_stream_user_maximum_contribution ??
          0
      ) || 0
    ),
    status: String(raw.status || "STARTED").toUpperCase(),
    background_color:
      typeof raw.background_color === "string" && raw.background_color.trim()
        ? raw.background_color.trim()
        : null,
  };
}

/**
 * Pure parser for Twitch PubSub `MESSAGE` frames across all supported topics:
 * - `raid.<channel_id>`
 * - `video-playback-by-id.<channel_id>`
 * - `community-points-user-v1.<user_id>`
 * - `community-points-channel-v1.<channel_id>`
 * - `predictions-channel-v1.<channel_id>`
 * - `predictions-user-v1.<user_id>`
 * - `community-moments-channel-v1.<channel_id>`
 */
export function parsePubSubFrame(rawFrame: string): PubSubEvent | null {
  try {
    const outer = JSON.parse(rawFrame);
    if (
      outer?.type !== "MESSAGE" ||
      typeof outer?.data?.topic !== "string" ||
      typeof outer?.data?.message !== "string"
    ) {
      return null;
    }

    const fullTopic: string = outer.data.topic;
    const dotIdx = fullTopic.indexOf(".");
    if (dotIdx <= 0) return null;
    const topicPrefix = fullTopic.slice(0, dotIdx);
    const topicTargetId = fullTopic.slice(dotIdx + 1).trim();

    const inner = JSON.parse(outer.data.message);
    if (!inner || typeof inner !== "object") return null;
    const msgType = String(inner.type || "");

    if (topicPrefix === "raid") {
      if ((msgType === "raid_update_v2" || msgType === "raid_go_v2") && inner.raid) {
        const raid = parseRaidPayload(inner.raid);
        if (!raid) return null;
        return { kind: msgType === "raid_go_v2" ? "raid-go" : "raid-update", raid };
      }
      return null;
    }

    if (topicPrefix === "video-playback-by-id") {
      if (!topicTargetId) return null;
      if (msgType === "stream-up") {
        return {
          kind: "stream-up",
          channelId: topicTargetId,
          serverTime: Number(inner.server_time || 0) || Math.floor(Date.now() / 1000),
        };
      }
      if (msgType === "stream-down") {
        return {
          kind: "stream-down",
          channelId: topicTargetId,
          serverTime: Number(inner.server_time || 0) || Math.floor(Date.now() / 1000),
        };
      }
      if (msgType === "viewcount") {
        const viewers = Number(inner.viewers);
        if (!Number.isFinite(viewers) || viewers < 0) return null;
        return { kind: "viewcount", channelId: topicTargetId, viewers: Math.floor(viewers) };
      }
      return null;
    }

    if (topicPrefix === "community-points-user-v1") {
      const data = inner.data;
      if (!data || typeof data !== "object") return null;

      if (msgType === "claim-available" && data.claim) {
        const claimId = String(data.claim.id || "").trim();
        const channelId = String(data.claim.channel_id || "").trim();
        if (!claimId || !channelId) return null;
        const points =
          Number(
            data.claim.point_gain?.total_points ?? data.claim.point_gain?.baseline_points ?? 50
          ) || 50;
        return { kind: "claim-available", channelId, claimId, points };
      }

      if (msgType === "points-earned") {
        const channelId = String(data.channel_id || data.balance?.channel_id || "").trim();
        if (!channelId) return null;
        const pointsEarned = Number(data.point_gain?.total_points || 0) || 0;
        const reasonCode = String(data.point_gain?.reason_code || "WATCH").toUpperCase();
        const newBalance = Number(data.balance?.balance || 0) || 0;
        const timestamp = String(data.timestamp || new Date().toISOString());
        return {
          kind: "points-earned",
          channelId,
          pointsEarned,
          reasonCode,
          newBalance,
          timestamp,
        };
      }

      if (msgType === "points-spent") {
        const channelId = String(data.balance?.channel_id || data.channel_id || "").trim();
        if (!channelId) return null;
        const newBalance = Number(data.balance?.balance || 0) || 0;
        const timestamp = String(data.timestamp || new Date().toISOString());
        return { kind: "points-spent", channelId, newBalance, timestamp };
      }

      return null;
    }

    if (topicPrefix === "predictions-channel-v1") {
      if ((msgType === "event-created" || msgType === "event-updated") && inner.data?.event) {
        const prediction = normalizePredictionEvent(inner.data.event, topicTargetId);
        if (!prediction) return null;
        return {
          kind: "prediction-event",
          updateType: msgType === "event-created" ? "created" : "updated",
          prediction,
        };
      }
      return null;
    }

    if (topicPrefix === "predictions-user-v1") {
      const pred = inner.data?.prediction;
      if (!pred || typeof pred !== "object") return null;
      const eventId = String(pred.event_id || "").trim();
      const channelId = String(pred.channel_id || "").trim();
      const outcomeId = String(pred.outcome_id || "").trim();
      if (!eventId) return null;

      if (msgType === "prediction-made") {
        return {
          kind: "prediction-made",
          eventId,
          channelId,
          outcomeId,
          points: Math.max(0, Number(pred.points || 0) || 0),
        };
      }

      if (msgType === "prediction-result" && pred.result) {
        const rawType = String(pred.result.type || "").toUpperCase();
        const resultType: "WIN" | "LOSE" | "REFUND" =
          rawType === "WIN" ? "WIN" : rawType === "REFUND" ? "REFUND" : "LOSE";
        return {
          kind: "prediction-result",
          eventId,
          channelId,
          outcomeId,
          resultType,
          pointsWon: Math.max(0, Number(pred.result.points_won || 0) || 0),
          pointsPlaced: Math.max(0, Number(pred.points || 0) || 0),
        };
      }

      return null;
    }

    if (topicPrefix === "community-moments-channel-v1") {
      if (msgType === "active" && inner.data?.moment_id) {
        const momentId = String(inner.data.moment_id || "").trim();
        if (!momentId || !topicTargetId) return null;
        return { kind: "moment-active", channelId: topicTargetId, momentId };
      }
      return null;
    }

    if (topicPrefix === "community-points-channel-v1") {
      if (
        (msgType === "community-goal-created" ||
          msgType === "community-goal-updated" ||
          msgType === "community-goal-deleted") &&
        inner.data?.community_goal
      ) {
        const goal = normalizePubSubCommunityGoal(inner.data.community_goal);
        if (!goal || !topicTargetId) return null;
        const action =
          msgType === "community-goal-created"
            ? "created"
            : msgType === "community-goal-deleted"
              ? "deleted"
              : "updated";
        return { kind: "community-goal", action, channelId: topicTargetId, goal };
      }
      return null;
    }

    return null;
  } catch {
    return null;
  }
}

class PubSubSocket {
  private ws: WebSocket | null = null;
  private closed = false;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private desiredTopics = new Set<string>();
  private authToken: string | null = null;
  private badAuthRejected = false;
  private readonly onFrame: (raw: string) => void;
  private readonly onStateChange?: (connected: boolean) => void;
  private readonly onAuthError?: () => void;

  constructor(opts: {
    onFrame: (raw: string) => void;
    onStateChange?: (connected: boolean) => void;
    onAuthError?: () => void;
  }) {
    this.onFrame = opts.onFrame;
    this.onStateChange = opts.onStateChange;
    this.onAuthError = opts.onAuthError;
  }

  setTopics(topics: string[], authToken: string | null = null): void {
    const next = new Set(topics.map((t) => t.trim()).filter(Boolean));
    const tokenChanged = this.authToken !== authToken;
    const toRemove = Array.from(this.desiredTopics).filter((t) => !next.has(t));
    const toAdd = Array.from(next).filter((t) => !this.desiredTopics.has(t));

    this.desiredTopics = next;
    this.authToken = authToken;
    if (tokenChanged) {
      this.badAuthRejected = false;
    }

    if (this.desiredTopics.size === 0) {
      this.closeSocketOnly();
      return;
    }

    if (tokenChanged && this.ws) {
      this.connect();
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (toRemove.length > 0) this.sendListen("UNLISTEN", toRemove);
      if (toAdd.length > 0) this.sendListen("LISTEN", toAdd);
      return;
    }

    if (!this.badAuthRejected && (!this.ws || this.ws.readyState === WebSocket.CLOSED)) {
      this.connect();
    }
  }

  disconnect(): void {
    this.closed = true;
    this.desiredTopics.clear();
    this.closeSocketOnly();
  }

  private sendListen(type: "LISTEN" | "UNLISTEN", topics: string[]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || topics.length === 0) return;
    const data: Record<string, unknown> = { topics };
    if (type === "LISTEN" && this.authToken) {
      data.auth_token = this.authToken;
    }
    try {
      this.ws.send(
        JSON.stringify({
          type,
          nonce: `bento-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          data,
        })
      );
    } catch {
      // ignore send errors on closing socket
    }
  }

  private connect(): void {
    this.closeSocketOnly();
    if (this.desiredTopics.size === 0 || this.badAuthRejected) return;
    this.closed = false;

    const ws = new WebSocket(PUBSUB_URL);
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed || this.ws !== ws) {
        ws.close();
        return;
      }
      this.onStateChange?.(true);
      this.sendListen("LISTEN", Array.from(this.desiredTopics));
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
      if (ev.data.includes('"RESPONSE"') && ev.data.includes("ERR_BADAUTH")) {
        this.badAuthRejected = true;
        this.onAuthError?.();
        this.closeSocketOnly();
        return;
      }
      this.onFrame(ev.data);
    };

    ws.onclose = () => {
      if (this.ws === ws) {
        this.clearTimers();
        this.ws = null;
        this.onStateChange?.(false);
        if (
          !this.closed &&
          !this.badAuthRejected &&
          this.desiredTopics.size > 0 &&
          typeof window !== "undefined"
        ) {
          this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.closed && !this.badAuthRejected && this.desiredTopics.size > 0) {
              this.connect();
            }
          }, RECONNECT_DELAY_MS);
        }
      }
    };

    ws.onerror = () => {
      // handled cleanly by onclose reconnect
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
      this.onStateChange?.(false);
    }
  }
}

export interface TwitchPubSubOptions {
  onEvent: (event: PubSubEvent) => void;
  onUserPubSubStateChange?: (connected: boolean) => void;
  onUserAuthError?: () => void;
}

/**
 * Unified Twitch PubSub client managing:
 * - Sharded anonymous sockets (<= 45 topics/socket) for `video-playback-by-id`, `raid`,
 *   `predictions-channel-v1`, `community-moments-channel-v1`, and `community-points-channel-v1`.
 * - One authenticated user socket (only when a first-party Web Session `auth-token` is connected)
 *   for instant `community-points-user-v1` and `predictions-user-v1` push events.
 */
export class TwitchPubSubClient {
  private anonPool: PubSubSocket[] = [];
  private userSocket: PubSubSocket | null = null;
  private seenKeys = new Set<string>();
  private readonly opts: TwitchPubSubOptions;

  constructor(opts: TwitchPubSubOptions) {
    this.opts = opts;
  }

  setSubscriptions(params: {
    watchedChannelIds: string[];
    trackedChannelIds: string[];
    enableRaids: boolean;
    enableMoments: boolean;
  }): void {
    const watched = Array.from(
      new Set(params.watchedChannelIds.map((id) => id.trim()).filter(Boolean))
    );
    const tracked = Array.from(
      new Set(params.trackedChannelIds.map((id) => id.trim()).filter(Boolean))
    );

    const topics: string[] = [];
    const seen = new Set<string>();
    const add = (t: string) => {
      if (!seen.has(t)) {
        seen.add(t);
        topics.push(t);
      }
    };

    // Highest priority: actively watched Bento channels (all real-time features)
    for (const id of watched) {
      add(`video-playback-by-id.${id}`);
      if (params.enableRaids) add(`raid.${id}`);
      add(`predictions-channel-v1.${id}`);
      add(`community-points-channel-v1.${id}`);
      if (params.enableMoments) add(`community-moments-channel-v1.${id}`);
    }

    // Next priority: tracked sidebar channels for instant Live-Now / Offline / viewer pushes
    // Cap at 90 total anonymous topics (2 lightweight sockets max) to keep footprint minimal
    for (const id of tracked) {
      if (topics.length >= MAX_TOPICS_PER_SOCKET * 2) break;
      add(`video-playback-by-id.${id}`);
    }

    const chunks: string[][] = [];
    for (let i = 0; i < topics.length; i += MAX_TOPICS_PER_SOCKET) {
      chunks.push(topics.slice(i, i + MAX_TOPICS_PER_SOCKET));
    }

    while (this.anonPool.length > chunks.length) {
      const extra = this.anonPool.pop();
      extra?.disconnect();
    }
    while (this.anonPool.length < chunks.length) {
      this.anonPool.push(new PubSubSocket({ onFrame: (raw) => this.handleRawFrame(raw) }));
    }
    for (let i = 0; i < chunks.length; i++) {
      this.anonPool[i].setTopics(chunks[i], null);
    }
  }

  setUserCredentials(userId: string | null, authToken: string | null): void {
    const uid = userId?.trim() || "";
    const tok = authToken?.trim() || "";
    if (!uid || !tok) {
      this.userSocket?.disconnect();
      this.userSocket = null;
      this.opts.onUserPubSubStateChange?.(false);
      return;
    }

    if (!this.userSocket) {
      this.userSocket = new PubSubSocket({
        onFrame: (raw) => this.handleRawFrame(raw),
        onStateChange: (connected) => this.opts.onUserPubSubStateChange?.(connected),
        onAuthError: () => this.opts.onUserAuthError?.(),
      });
    }

    this.userSocket.setTopics(
      [`community-points-user-v1.${uid}`, `predictions-user-v1.${uid}`],
      tok
    );
  }

  disconnect(): void {
    for (const s of this.anonPool) s.disconnect();
    this.anonPool = [];
    this.userSocket?.disconnect();
    this.userSocket = null;
    this.seenKeys.clear();
  }

  private handleRawFrame(raw: string): void {
    const event = parsePubSubFrame(raw);
    if (!event) return;

    const dedupeKey = this.eventDedupeKey(event);
    if (dedupeKey) {
      if (this.seenKeys.has(dedupeKey)) return;
      this.seenKeys.add(dedupeKey);
      if (this.seenKeys.size > 256) {
        const oldest = this.seenKeys.values().next().value;
        if (oldest) this.seenKeys.delete(oldest);
      }
    }

    this.opts.onEvent(event);
  }

  private eventDedupeKey(ev: PubSubEvent): string | null {
    switch (ev.kind) {
      case "claim-available":
        return `claim:${ev.claimId}`;
      case "raid-update":
        return `raid-upd:${ev.raid.raidId}`;
      case "raid-go":
        return `raid-go:${ev.raid.raidId}`;
      case "moment-active":
        return `moment:${ev.momentId}`;
      case "points-earned":
        return `pts-earn:${ev.channelId}:${ev.timestamp}:${ev.reasonCode}:${ev.pointsEarned}`;
      case "points-spent":
        return `pts-spent:${ev.channelId}:${ev.timestamp}:${ev.newBalance}`;
      case "prediction-result":
        return `pred-res:${ev.eventId}:${ev.resultType}`;
      default:
        return null;
    }
  }
}
