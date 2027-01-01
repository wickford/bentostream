import React, { useCallback, useEffect, useRef, useState } from "react";
import type Hls from "hls.js";
import {
  ExternalLink,
  FastForward,
  Loader2,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  Repeat,
  Rewind,
  Subtitles,
  Tv2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { getVodMasterUrl, openExternalUrl } from "../api/client";
import { useMediaSurface } from "../hooks/useMediaSurface";
import type { ClipItem, VodItem } from "../types";
import { formatDuration } from "../utils/format";
import { loadHlsClass } from "../utils/hlsLoader";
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
  const hlsRef = useRef<Hls | null>(null);
  const pointerScrubbingRef = useRef(false);

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [isSeeking, setIsSeeking] = useState(false);
  const [scrubTime, setScrubTime] = useState(0);
  const [duration, setDuration] = useState(
    media.kind === "vod" ? media.item.length_seconds : media.item.duration_seconds
  );
  const [playbackRate, setPlaybackRate] = useState(1);
  const [loopClip, setLoopClip] = useState(media.kind === "clip");
  const [vodLevels, setVodLevels] = useState<QualityLevel[]>([]);
  const [currentVodLevel, setCurrentVodLevel] = useState(-1);
  const [clipQualityIdx, setClipQualityIdx] = useState(0);
  const [resumedFrom, setResumedFrom] = useState<number | null>(null);
  const [hasCaptions, setHasCaptions] = useState(false);
  const [captionsEnabled, setCaptionsEnabled] = useState(false);

  const {
    containerRef,
    videoRef,
    volume,
    muted,
    paused,
    isBuffering,
    isPiP,
    isFullscreen,
    hudText,
    setMuted,
    setIsBuffering,
    flashHud,
    togglePlay,
    toggleMute,
    adjustVolume,
    setVolumeLevel,
    togglePiP,
    toggleFullscreen,
    handleAuxClick,
    handleMiddleMouseDown,
  } = useMediaSurface({
    initialMuted: false,
    initialVolume: 0.8,
    playbackRate,
    loop: media.kind === "clip" && loopClip,
  });

  const durationRef = useRef(duration);
  durationRef.current = duration;

  const mediaKey = media.kind === "vod" ? `vod:${media.item.id}` : `clip:${media.item.slug}`;

  const seekTo = useCallback(
    (targetSeconds: number, hudLabel?: string) => {
      const v = videoRef.current;
      const total = v?.duration && Number.isFinite(v.duration) ? v.duration : durationRef.current;
      const clamped = Math.max(0, Math.min(total || targetSeconds, targetSeconds));
      if (v) v.currentTime = clamped;
      setCurrentTime(clamped);
      if (hudLabel) flashHud(hudLabel);
    },
    [flashHud, videoRef]
  );

  const seekBy = useCallback(
    (delta: number) => {
      const v = videoRef.current;
      if (!v) return;
      seekTo(v.currentTime + delta, delta > 0 ? `+${delta}s` : `${delta}s`);
    },
    [seekTo, videoRef]
  );

  // Full VOD/Clip keyboard shortcuts (Space/K, M, F, J/L/Arrows, 0-9 percentage jumps)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }

      if (e.key === " " || e.key === "k" || e.key === "K") {
        e.preventDefault();
        togglePlay();
        flashHud(videoRef.current?.paused ? "Paused" : "Playing");
      } else if (e.key === "m" || e.key === "M") {
        e.preventDefault();
        toggleMute(true);
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === "ArrowLeft" || e.key === "j" || e.key === "J") {
        e.preventDefault();
        seekBy(-10);
      } else if (e.key === "ArrowRight" || e.key === "l" || e.key === "L") {
        e.preventDefault();
        seekBy(10);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        adjustVolume(0.05, true);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        adjustVolume(-0.05, true);
      } else if (e.key >= "0" && e.key <= "9") {
        const total = videoRef.current?.duration || durationRef.current;
        if (total > 0) {
          e.preventDefault();
          const pct = Number(e.key) * 10;
          const next = (total * pct) / 100;
          seekTo(next, `${pct}% (${formatDuration(next)})`);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [togglePlay, toggleMute, toggleFullscreen, seekBy, seekTo, adjustVolume, flashHud, videoRef]);

  // Load VOD HLS (lazy-loaded hls.js) or direct signed Clip MP4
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
    setBufferedEnd(0);
    setIsSeeking(false);
    setResumedFrom(null);
    setHasCaptions(false);
    setCaptionsEnabled(false);
    setIsBuffering(false);
    setLoopClip(media.kind === "clip");
    setDuration(media.kind === "vod" ? media.item.length_seconds : media.item.duration_seconds);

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
      const [HlsCtor, masterUrl] = await Promise.all([loadHlsClass(), getVodMasterUrl(vodId)]);
      if (cancelled) return;

      if (HlsCtor.isSupported()) {
        const hls = new HlsCtor({
          enableWorker: true,
          maxBufferLength: 30,
          backBufferLength: 20,
        });
        hlsRef.current = hls;

        hls.on(HlsCtor.Events.MANIFEST_PARSED, (_evt, data) => {
          if (cancelled) return;
          const mapped: QualityLevel[] = data.levels.map((lvl, idx) => {
            const fps = lvl.frameRate ? Math.round(lvl.frameRate) : "";
            return {
              index: idx,
              label: lvl.name || (lvl.height ? `${lvl.height}p${fps}` : `Level ${idx}`),
            };
          });
          setVodLevels(mapped);
          setHasCaptions((hls.subtitleTracks?.length ?? 0) > 0);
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

        hls.on(HlsCtor.Events.SUBTITLE_TRACKS_UPDATED, () => {
          if (cancelled) return;
          setHasCaptions((hls.subtitleTracks?.length ?? 0) > 0);
        });

        hls.on(HlsCtor.Events.ERROR, (_evt, data) => {
          if (!data.fatal) return;
          if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            setStatus("error");
            setIsBuffering(false);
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
        setIsBuffering(false);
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
  }, [mediaKey, setMuted, setIsBuffering, videoRef]);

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

  const toggleCaptions = () => {
    const hls = hlsRef.current;
    if (!hls || !hls.subtitleTracks?.length) return;
    const next = !captionsEnabled;
    setCaptionsEnabled(next);
    hls.subtitleTrack = next ? 0 : -1;
    hls.subtitleDisplay = next;
    flashHud(next ? "Captions On" : "Captions Off");
  };

  const updateBuffered = (v: HTMLVideoElement) => {
    if (v.buffered && v.buffered.length > 0) {
      setBufferedEnd(v.buffered.end(v.buffered.length - 1));
    }
  };

  const displayedTime = isSeeking ? scrubTime : currentTime;
  const safeDuration = Math.max(1, duration);
  const playedPct = Math.min(100, Math.max(0, (displayedTime / safeDuration) * 100));
  const bufferedPct = Math.min(100, Math.max(0, (bufferedEnd / safeDuration) * 100));

  const externalTwitchUrl =
    media.kind === "vod"
      ? `https://www.twitch.tv/videos/${media.item.id}`
      : `https://clips.twitch.tv/${media.item.slug}`;

  return (
    <div className="archive-player-shell">
      <div
        ref={containerRef}
        className="hls-player-card archive-player-card controls-visible"
        onMouseDown={handleMiddleMouseDown}
        onAuxClick={handleAuxClick}
      >
        <video
          ref={videoRef}
          className="hls-video"
          playsInline
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          onProgress={(e) => updateBuffered(e.currentTarget)}
          onTimeUpdate={(e) => {
            if (!isSeeking) {
              setCurrentTime(e.currentTarget.currentTime);
            }
            updateBuffered(e.currentTarget);
          }}
          onLoadedMetadata={(e) => {
            if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) {
              setDuration(e.currentTarget.duration);
            }
            updateBuffered(e.currentTarget);
          }}
        />

        {hudText && <div className="player-volume-hud">{hudText}</div>}

        {status === "ready" && isBuffering && (
          <div className="player-buffering-pill" aria-live="polite">
            <Loader2 size={15} className="spin" />
            <span>Buffering…</span>
          </div>
        )}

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
            <span className="archive-time mono">{formatDuration(displayedTime)}</span>
            <div className="archive-seek-wrap">
              <div className="archive-seek-track">
                <div className="archive-seek-buffered" style={{ width: `${bufferedPct}%` }} />
                <div className="archive-seek-played" style={{ width: `${playedPct}%` }} />
              </div>
              <input
                type="range"
                className="archive-seek-bar"
                min={0}
                max={safeDuration}
                step={1}
                value={Math.min(displayedTime, safeDuration)}
                onPointerDown={() => {
                  pointerScrubbingRef.current = true;
                  setIsSeeking(true);
                  setScrubTime(currentTime);
                }}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  if (pointerScrubbingRef.current) {
                    setScrubTime(next);
                  } else {
                    // Keyboard or direct click without drag commits immediately
                    seekTo(next);
                  }
                }}
                onPointerUp={(e) => {
                  const next = Number((e.currentTarget as HTMLInputElement).value);
                  pointerScrubbingRef.current = false;
                  setIsSeeking(false);
                  seekTo(next);
                }}
                onPointerCancel={() => {
                  pointerScrubbingRef.current = false;
                  setIsSeeking(false);
                }}
                aria-label="Seek timeline"
              />
            </div>
            <span className="archive-time mono">{formatDuration(duration)}</span>
          </div>

          <div className="archive-ctrl-row">
            <div className="player-ctrl-group player-ctrl-group--left">
              <button className="player-btn" onClick={togglePlay} title={paused ? "Play (Space)" : "Pause (Space)"}>
                {paused ? <Play size={15} /> : <Pause size={15} />}
              </button>
              <button className="player-btn" onClick={() => seekBy(-10)} title="Back 10s (J or ←)">
                <Rewind size={14} />
              </button>
              <button className="player-btn" onClick={() => seekBy(10)} title="Forward 10s (L or →)">
                <FastForward size={14} />
              </button>
              <button
                className="player-btn"
                onClick={() => toggleMute(false)}
                title={muted ? "Unmute (M or middle-click)" : "Mute (M or middle-click)"}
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
                onChange={(e) => setVolumeLevel(parseFloat(e.target.value))}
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
              {hasCaptions && (
                <button
                  className={`player-btn ${captionsEnabled ? "active" : ""}`}
                  onClick={toggleCaptions}
                  title={captionsEnabled ? "Turn Closed Captions off" : "Turn Closed Captions on"}
                >
                  <Subtitles size={14} />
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
              <button
                className={`player-btn ${isPiP ? "active" : ""}`}
                onClick={togglePiP}
                title="Picture-in-Picture"
              >
                <PictureInPicture2 size={14} />
              </button>
              <button
                className={`player-btn ${isFullscreen ? "active" : ""}`}
                onClick={toggleFullscreen}
                title="Fullscreen (F)"
              >
                FS
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
