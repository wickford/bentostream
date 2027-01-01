import React, { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import {
  ExternalLink,
  FastForward,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  Repeat,
  Rewind,
  Tv2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { getVodMasterUrl, openExternalUrl } from "../api/client";
import type { ClipItem, VodItem } from "../types";
import { formatDuration } from "../utils/format";
import { BentoSelect } from "./BentoSelect";

export type ArchiveMedia =
  | { kind: "vod"; item: VodItem }
  | { kind: "clip"; item: ClipItem };

interface VodClipPlayerProps {
  media: ArchiveMedia;
  channelDisplayName: string;
  onClose: () => void;
}

const VOD_PROGRESS_PREFIX = "bentostream:vod-progress:";

export function readVodProgress(vodId: string): number {
  try {
    const raw = window.localStorage.getItem(`${VOD_PROGRESS_PREFIX}${vodId}`);
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function saveVodProgress(vodId: string, seconds: number, duration: number): void {
  try {
    if (!Number.isFinite(seconds) || seconds < 5) return;
    if (duration > 0 && seconds >= duration - 15) {
      window.localStorage.removeItem(`${VOD_PROGRESS_PREFIX}${vodId}`);
      return;
    }
    window.localStorage.setItem(`${VOD_PROGRESS_PREFIX}${vodId}`, String(Math.floor(seconds)));
  } catch {
    // ignore storage quota errors
  }
}

interface QualityLevel {
  index: number;
  label: string;
}

export const VodClipPlayer: React.FC<VodClipPlayerProps> = ({
  media,
  channelDisplayName,
  onClose,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hudTimerRef = useRef<number | null>(null);

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.8);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(
    media.kind === "vod" ? media.item.length_seconds : media.item.duration_seconds
  );
  const [playbackRate, setPlaybackRate] = useState(1);
  const [loopClip, setLoopClip] = useState(media.kind === "clip");
  const [vodLevels, setVodLevels] = useState<QualityLevel[]>([]);
  const [currentVodLevel, setCurrentVodLevel] = useState(-1);
  const [clipQualityIdx, setClipQualityIdx] = useState(0);
  const [hudText, setHudText] = useState<string | null>(null);
  const [resumedFrom, setResumedFrom] = useState<number | null>(null);

  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  volumeRef.current = volume;
  mutedRef.current = muted;

  const mediaKey = media.kind === "vod" ? `vod:${media.item.id}` : `clip:${media.item.slug}`;

  const flashHud = (label: string) => {
    setHudText(label);
    if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => setHudText(null), 900);
  };

  useEffect(() => {
    return () => {
      if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".bento-select-menu")) return;
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.05 : -0.05;
      const baseVol = mutedRef.current ? 0 : volumeRef.current;
      const nextVol = Math.max(0, Math.min(1, Math.round((baseVol + step) * 100) / 100));
      setVolume(nextVol);
      setMuted(nextVol === 0);
      flashHud(nextVol === 0 ? "Muted" : `Volume ${Math.round(nextVol * 100)}%`);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = muted;
      videoRef.current.volume = volume;
      videoRef.current.playbackRate = playbackRate;
      videoRef.current.loop = media.kind === "clip" && loopClip;
    }
  }, [muted, volume, playbackRate, loopClip, media.kind]);

  // Load VOD HLS or Clip MP4 source
  useEffect(() => {
    let cancelled = false;
    const video = videoRef.current;
    if (!video) return;

    setStatus("loading");
    setErrorMsg(null);
    setVodLevels([]);
    setCurrentVodLevel(-1);
    setClipQualityIdx(0);
    setCurrentTime(0);
    setResumedFrom(null);
    setLoopClip(media.kind === "clip");

    const destroyHls = () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };

    if (media.kind === "clip") {
      destroyHls();
      const firstQuality = media.item.qualities[0];
      if (!firstQuality) {
        setStatus("error");
        setErrorMsg("No playable clip video streams found.");
        return;
      }
      video.src = firstQuality.playback_url;
      video.load();
      video.play().catch(() => {
        setMuted(true);
        video.muted = true;
        video.play().catch(() => {});
      });
      setStatus("ready");
      return () => {
        video.pause();
        video.removeAttribute("src");
      };
    }

    const vodId = media.item.id;
    const savedSec = readVodProgress(vodId);

    const startVod = async () => {
      destroyHls();
      const masterUrl = await getVodMasterUrl(vodId);
      if (cancelled) return;

      if (Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          maxBufferLength: 30,
          backBufferLength: 20,
        });
        hlsRef.current = hls;

        hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
          if (cancelled) return;
          const mapped: QualityLevel[] = data.levels.map((lvl, idx) => {
            const fps = lvl.frameRate ? Math.round(lvl.frameRate) : "";
            return {
              index: idx,
              label: lvl.name || (lvl.height ? `${lvl.height}p${fps}` : `Level ${idx}`),
            };
          });
          setVodLevels(mapped);
          setStatus("ready");
          if (savedSec > 10 && savedSec < media.item.length_seconds - 15) {
            video.currentTime = savedSec;
            setCurrentTime(savedSec);
            setResumedFrom(savedSec);
          }
          video.play().catch(() => {
            setMuted(true);
            video.muted = true;
            video.play().catch(() => {});
          });
        });

        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            setStatus("error");
            setErrorMsg(
              "Unable to load VOD playback (some broadcasters restrict past broadcasts to subscribers)."
            );
            hls.destroy();
          }
        });

        hls.loadSource(masterUrl);
        hls.attachMedia(video);
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = masterUrl;
        if (savedSec > 10) {
          video.currentTime = savedSec;
          setResumedFrom(savedSec);
        }
        setStatus("ready");
        video.play().catch(() => {});
      } else {
        setStatus("error");
        setErrorMsg("HLS VOD playback is not supported in this runtime.");
      }
    };

    startVod().catch((err) => {
      if (!cancelled) {
        setStatus("error");
        setErrorMsg(err instanceof Error ? err.message : "Failed to load VOD");
      }
    });

    const saveTimer = window.setInterval(() => {
      if (videoRef.current && !videoRef.current.paused) {
        saveVodProgress(
          vodId,
          videoRef.current.currentTime,
          videoRef.current.duration || media.item.length_seconds
        );
      }
    }, 5000);

    return () => {
      cancelled = true;
      window.clearInterval(saveTimer);
      if (videoRef.current) {
        saveVodProgress(
          vodId,
          videoRef.current.currentTime,
          videoRef.current.duration || media.item.length_seconds
        );
      }
      destroyHls();
    };
  }, [mediaKey]);

  const handleClipQualitySwitch = (idx: number) => {
    if (media.kind !== "clip") return;
    const target = media.item.qualities[idx];
    const video = videoRef.current;
    if (!target || !video) return;
    const prevTime = video.currentTime;
    const wasPaused = video.paused;
    setClipQualityIdx(idx);
    video.src = target.playback_url;
    video.currentTime = prevTime;
    if (!wasPaused) {
      video.play().catch(() => {});
    }
  };

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  };

  const seekBy = (delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    const next = Math.max(0, Math.min(v.duration || duration, v.currentTime + delta));
    v.currentTime = next;
    setCurrentTime(next);
    flashHud(delta > 0 ? `+${delta}s` : `${delta}s`);
  };

  const handleAuxClick = (e: React.MouseEvent) => {
    if (e.button === 1) {
      e.preventDefault();
      const next = !mutedRef.current;
      setMuted(next);
      flashHud(next ? "Muted" : `Volume ${Math.round(volumeRef.current * 100)}%`);
    }
  };

  const togglePiP = async () => {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (document.pictureInPictureEnabled) await v.requestPictureInPicture();
    } catch {
      // ignore
    }
  };

  const toggleFullscreen = async () => {
    const el = containerRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await el.requestFullscreen();
    } catch {
      // ignore
    }
  };

  const externalTwitchUrl =
    media.kind === "vod"
      ? `https://www.twitch.tv/videos/${media.item.id}`
      : `https://clips.twitch.tv/${media.item.slug}`;

  return (
    <div className="archive-player-shell">
      <div
        ref={containerRef}
        className="hls-player-card archive-player-card controls-visible"
        onMouseDown={(e) => {
          if (e.button === 1) e.preventDefault();
        }}
        onAuxClick={handleAuxClick}
      >
        <video
          ref={videoRef}
          className="hls-video"
          playsInline
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          onPlay={() => setPaused(false)}
          onPause={() => setPaused(true)}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => {
            if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) {
              setDuration(e.currentTarget.duration);
            }
          }}
        />

        {hudText && <div className="player-volume-hud">{hudText}</div>}

        {status === "loading" && (
          <div className="player-state-banner">
            <RefreshCw size={24} className="spin" color="var(--accent-vermilion)" />
            <h3>Loading {media.kind === "vod" ? "VOD" : "Clip"}…</h3>
          </div>
        )}

        {status === "error" && (
          <div className="player-state-banner">
            <Tv2 size={26} color="var(--accent-amber)" />
            <h3>Playback Unavailable</h3>
            <p>{errorMsg}</p>
            <button className="pill-btn" onClick={() => openExternalUrl(externalTwitchUrl)}>
              <ExternalLink size={13} />
              Open on Twitch
            </button>
          </div>
        )}

        <div className="player-overlay-top" style={{ opacity: 1, pointerEvents: "auto" }}>
          <div className="player-ctrl-group player-ctrl-group--left">
            <span className={`meta-chip ${media.kind === "vod" ? "vermilion" : "amber"} mono`}>
              {media.kind === "vod" ? "VOD" : "CLIP"}
            </span>
            <span className="archive-player-title" title={media.item.title}>
              {channelDisplayName} — {media.item.title}
            </span>
            {resumedFrom !== null && (
              <span className="meta-chip matcha mono">
                Resumed {formatDuration(resumedFrom)}
              </span>
            )}
          </div>
          <div className="player-ctrl-group player-ctrl-group--right">
            <button
              className="player-btn"
              onClick={() => openExternalUrl(externalTwitchUrl)}
              title="Open on twitch.tv"
            >
              <ExternalLink size={13} />
            </button>
            <button className="player-btn" onClick={onClose} title="Close player">
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="archive-bottom-controls" onClick={(e) => e.stopPropagation()}>
          <div className="archive-seek-row">
            <span className="archive-time mono">{formatDuration(currentTime)}</span>
            <input
              type="range"
              className="archive-seek-bar"
              min={0}
              max={Math.max(1, duration)}
              step={1}
              value={Math.min(currentTime, duration)}
              onChange={(e) => {
                const next = Number(e.target.value);
                setCurrentTime(next);
                if (videoRef.current) videoRef.current.currentTime = next;
              }}
              aria-label="Seek timeline"
            />
            <span className="archive-time mono">{formatDuration(duration)}</span>
          </div>

          <div className="archive-ctrl-row">
            <div className="player-ctrl-group player-ctrl-group--left">
              <button className="player-btn" onClick={togglePlay} title={paused ? "Play" : "Pause"}>
                {paused ? <Play size={15} /> : <Pause size={15} />}
              </button>
              <button className="player-btn" onClick={() => seekBy(-10)} title="Back 10s">
                <Rewind size={14} />
              </button>
              <button className="player-btn" onClick={() => seekBy(10)} title="Forward 10s">
                <FastForward size={14} />
              </button>
              <button
                className="player-btn"
                onClick={() => setMuted((m) => !m)}
                title={muted ? "Unmute" : "Mute"}
              >
                {muted || volume === 0 ? <VolumeX size={15} /> : <Volume2 size={15} />}
              </button>
              <input
                type="range"
                className="volume-slider"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  setVolume(v);
                  if (v > 0 && muted) setMuted(false);
                }}
                aria-label="Volume"
              />
            </div>

            <div className="player-ctrl-group player-ctrl-group--right">
              {media.kind === "clip" && (
                <button
                  className={`player-btn ${loopClip ? "active" : ""}`}
                  onClick={() => setLoopClip((v) => !v)}
                  title="Loop clip"
                >
                  <Repeat size={13} />
                </button>
              )}
              <BentoSelect
                variant="player"
                direction="up"
                align="left"
                ariaLabel="Playback speed"
                value={String(playbackRate)}
                onChange={(v) => setPlaybackRate(Number(v))}
                options={[
                  { value: "0.5", label: "0.5x" },
                  { value: "1", label: "1x" },
                  { value: "1.25", label: "1.25x" },
                  { value: "1.5", label: "1.5x" },
                  { value: "2", label: "2x" },
                ]}
              />
              {media.kind === "vod" ? (
                <BentoSelect
                  variant="player"
                  direction="up"
                  align="left"
                  ariaLabel="VOD quality"
                  value={String(currentVodLevel)}
                  onChange={(val) => {
                    const idx = Number(val);
                    setCurrentVodLevel(idx);
                    if (hlsRef.current) hlsRef.current.currentLevel = idx;
                  }}
                  options={[
                    { value: "-1", label: "Auto" },
                    ...vodLevels.map((lvl) => ({ value: String(lvl.index), label: lvl.label })),
                  ]}
                />
              ) : (
                <BentoSelect
                  variant="player"
                  direction="up"
                  align="left"
                  ariaLabel="Clip quality"
                  value={String(clipQualityIdx)}
                  onChange={(val) => handleClipQualitySwitch(Number(val))}
                  options={media.item.qualities.map((q, idx) => ({
                    value: String(idx),
                    label: `${q.quality}p${q.frame_rate >= 50 ? Math.round(q.frame_rate) : ""}`,
                  }))}
                />
              )}
              <button className="player-btn" onClick={togglePiP} title="Picture-in-Picture">
                <PictureInPicture2 size={14} />
              </button>
              <button className="player-btn" onClick={toggleFullscreen} title="Fullscreen">
                FS
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
