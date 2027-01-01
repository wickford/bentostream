import React, { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  Clock,
  Eye,
  Film,
  Play,
  Radio,
  RefreshCw,
  Scissors,
  Sparkles,
} from "lucide-react";
import { api } from "../api/client";
import type { ChannelArchiveResponse, ChannelStatus, ClipPeriod } from "../types";
import { formatDuration, formatRelativeDate, formatViewers } from "../utils/format";
import { BentoSelect } from "./BentoSelect";
import { readVodProgress, VodClipPlayer, type ArchiveMedia } from "./VodClipPlayer";

interface ChannelArchiveViewProps {
  channel: string;
  info: ChannelStatus | null;
  onWatchLive?: () => void;
  onBackToLive?: () => void;
}

export const ChannelArchiveView: React.FC<ChannelArchiveViewProps> = ({
  channel,
  info,
  onWatchLive,
  onBackToLive,
}) => {
  const [tab, setTab] = useState<"vods" | "clips">("vods");
  const [clipPeriod, setClipPeriod] = useState<ClipPeriod>("LAST_WEEK");
  const [archive, setArchive] = useState<ChannelArchiveResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [playingMedia, setPlayingMedia] = useState<ArchiveMedia | null>(null);

  const displayName = info?.display_name ?? channel;

  const loadArchive = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getChannelArchive(channel, clipPeriod);
      setArchive(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load VODs & Clips");
    } finally {
      setLoading(false);
    }
  }, [channel, clipPeriod]);

  useEffect(() => {
    setPlayingMedia(null);
  }, [channel]);

  useEffect(() => {
    loadArchive();
  }, [loadArchive]);

  return (
    <div className="archive-view">
      <div className="archive-header">
        <div className="archive-channel-id">
          {info?.profile_image_url ? (
            <img className="stream-info-avatar" src={info.profile_image_url} alt={displayName} />
          ) : (
            <span className="avatar-fallback" style={{ width: 46, height: 46, fontSize: 18 }}>
              {channel[0]}
            </span>
          )}
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <h1 className="archive-title">{displayName}</h1>
              {info?.is_live ? (
                <span className="meta-chip vermilion mono">
                  <Radio size={11} /> LIVE NOW
                </span>
              ) : (
                <span className="meta-chip mono">OFFLINE · CHAT ACTIVE</span>
              )}
            </div>
            <p className="archive-subtitle">
              {info?.is_live
                ? "Browse recent past broadcasts and top clips — or jump back to the live stream."
                : `${displayName} is currently offline. Offline chat is open on the right — catch up on recent VODs and Clips below.`}
            </p>
          </div>
        </div>

        <div className="archive-header-actions">
          {info?.is_live && onWatchLive && (
            <button className="pill-btn primary" onClick={onWatchLive}>
              <Play size={13} />
              Watch Live
            </button>
          )}
          {onBackToLive && (
            <button className="pill-btn" onClick={onBackToLive}>
              <ArrowLeft size={13} />
              Back to Streams
            </button>
          )}
          <button
            className="icon-btn"
            onClick={loadArchive}
            disabled={loading}
            title="Refresh VODs & Clips"
          >
            <RefreshCw size={14} className={loading ? "spin" : ""} />
          </button>
        </div>
      </div>

      {playingMedia && (
        <VodClipPlayer
          media={playingMedia}
          channelDisplayName={displayName}
          onClose={() => setPlayingMedia(null)}
        />
      )}

      <div className="archive-toolbar">
        <div className="archive-tabs">
          <button
            className={`pill-btn ${tab === "vods" ? "primary" : ""}`}
            onClick={() => setTab("vods")}
          >
            <Film size={13} />
            Past Broadcasts ({archive?.vods.length ?? 0})
          </button>
          <button
            className={`pill-btn ${tab === "clips" ? "primary" : ""}`}
            onClick={() => setTab("clips")}
          >
            <Scissors size={13} />
            Clips ({archive?.clips.length ?? 0})
          </button>
        </div>

        {tab === "clips" && (
          <BentoSelect
            ariaLabel="Clip time range"
            value={clipPeriod}
            onChange={(val) => setClipPeriod(val as ClipPeriod)}
            options={[
              { value: "LAST_DAY", label: "Clips: Last 24 Hours" },
              { value: "LAST_WEEK", label: "Clips: Last 7 Days" },
              { value: "LAST_MONTH", label: "Clips: Last 30 Days" },
              { value: "ALL_TIME", label: "Clips: All Time" },
            ]}
          />
        )}
      </div>

      {error && <div className="notice-banner error">{error}</div>}

      {loading && !archive ? (
        <div className="points-empty">Loading {displayName}&apos;s VODs and Clips…</div>
      ) : tab === "vods" ? (
        archive && archive.vods.length > 0 ? (
          <div className="stream-cards-grid">
            {archive.vods.map((vod) => {
              const saved = readVodProgress(vod.id);
              const pct =
                saved > 0 && vod.length_seconds > 0
                  ? Math.min(100, Math.round((saved / vod.length_seconds) * 100))
                  : 0;
              const isPlaying = playingMedia?.kind === "vod" && playingMedia.item.id === vod.id;
              return (
                <article
                  key={vod.id}
                  className={`stream-card archive-card ${isPlaying ? "archive-card-active" : ""}`}
                  onClick={() => setPlayingMedia({ kind: "vod", item: vod })}
                >
                  <div className="stream-thumb-wrap">
                    {vod.thumbnail_url ? (
                      <img
                        className="stream-thumb"
                        src={vod.thumbnail_url}
                        alt={vod.title}
                        loading="lazy"
                      />
                    ) : (
                      <div className="archive-thumb-fallback">
                        <Film size={24} />
                      </div>
                    )}
                    <span className="thumb-badge-duration">
                      <Clock size={10} />
                      {formatDuration(vod.length_seconds)}
                    </span>
                    <span className="thumb-badge-viewers">
                      <Eye size={10} style={{ marginRight: 4 }} />
                      {formatViewers(vod.view_count)}
                    </span>
                    {pct > 0 && (
                      <div className="vod-resume-track" title={`Resume at ${formatDuration(saved)}`}>
                        <div className="vod-resume-fill" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </div>
                  <div className="stream-card-body">
                    <h3 className="stream-card-title" title={vod.title}>
                      {vod.title}
                    </h3>
                    <div className="archive-card-meta">
                      <span>{vod.game_name}</span>
                      <span>·</span>
                      <span>{formatRelativeDate(vod.published_at)}</span>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="points-empty">
            No recent past broadcasts available for <strong>{displayName}</strong>.
          </div>
        )
      ) : archive && archive.clips.length > 0 ? (
        <div className="stream-cards-grid">
          {archive.clips.map((clip) => {
            const isPlaying = playingMedia?.kind === "clip" && playingMedia.item.slug === clip.slug;
            return (
              <article
                key={clip.slug}
                className={`stream-card archive-card ${isPlaying ? "archive-card-active" : ""}`}
                onClick={() => setPlayingMedia({ kind: "clip", item: clip })}
              >
                <div className="stream-thumb-wrap">
                  {clip.thumbnail_url ? (
                    <img
                      className="stream-thumb"
                      src={clip.thumbnail_url}
                      alt={clip.title}
                      loading="lazy"
                    />
                  ) : (
                    <div className="archive-thumb-fallback">
                      <Scissors size={24} />
                    </div>
                  )}
                  <span className="thumb-badge-duration">
                    {formatDuration(clip.duration_seconds)}
                  </span>
                  <span className="thumb-badge-viewers">
                    <Eye size={10} style={{ marginRight: 4 }} />
                    {formatViewers(clip.view_count)}
                  </span>
                </div>
                <div className="stream-card-body">
                  <h3 className="stream-card-title" title={clip.title}>
                    {clip.title}
                  </h3>
                  <div className="archive-card-meta">
                    <span>
                      <Sparkles size={10} style={{ marginRight: 3, verticalAlign: "middle" }} />
                      {clip.curator_name}
                    </span>
                    <span>·</span>
                    <span>{clip.game_name}</span>
                    <span>·</span>
                    <span>{formatRelativeDate(clip.created_at)}</span>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="points-empty">
          No clips found for <strong>{displayName}</strong> in this timeframe.
        </div>
      )}
    </div>
  );
};
