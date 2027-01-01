import React, { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  GripVertical,
  Headphones,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  Star,
  Tv2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { getHlsMasterUrl } from "../api/client";
import { BentoSelect } from "./BentoSelect";

interface QualityLevel {
  index: number;
  label: string;
  height: number;
  bitrate: number;
  codec: string;
}

interface HlsPlayerProps {
  channel: string;
  displayName?: string;
  slotIndex: number;
  lowLatency: boolean;
  isFocused: boolean;
  multiCount: number;
  theaterMode: boolean;
  autoDowngradeUnfocused?: boolean;
  audioFollowsFocus?: boolean;
  isSpotlightMode?: boolean;
  isDragging?: boolean;
  isDropTarget?: boolean;
  dragSourceName?: string | null;
  onFocus: () => void;
  onClose?: () => void;
  onToggleTheater: () => void;
  onPromoteSpotlight?: () => void;
  onStartTileDrag?: (e: React.PointerEvent) => void;
  onMoveSlot?: (delta: -1 | 1) => void;
  onTelemetry?: (info: { resolution: string; codec: string; latencySec: number | null }) => void;
}

export const HlsPlayer: React.FC<HlsPlayerProps> = ({
  channel,
  displayName,
  slotIndex,
  lowLatency,
  isFocused,
  multiCount,
  theaterMode,
  autoDowngradeUnfocused = true,
  audioFollowsFocus = true,
  isSpotlightMode = false,
  isDragging = false,
  isDropTarget = false,
  dragSourceName = null,
  onFocus,
  onClose,
  onToggleTheater,
  onPromoteSpotlight,
  onStartTileDrag,
  onMoveSlot,
  onTelemetry,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hudTimerRef = useRef<number | null>(null);

  const [status, setStatus] = useState<"loading" | "playing" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(multiCount > 1 && !isFocused);
  const [volume, setVolume] = useState(0.8);
  const [levels, setLevels] = useState<QualityLevel[]>([]);
  const [currentLevel, setCurrentLevel] = useState<number>(-1);
  const [audioOnly, setAudioOnly] = useState(false);
  const [ecoCapped, setEcoCapped] = useState(false);
  const [latencySec, setLatencySec] = useState<number | null>(null);
  const [activeCodec, setActiveCodec] = useState<string>("");
  const [activeRes, setActiveRes] = useState<string>("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [hudText, setHudText] = useState<string | null>(null);

  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  volumeRef.current = volume;
  mutedRef.current = muted;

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

  // Sync mute & volume to underlying video element
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = muted;
      videoRef.current.volume = volume;
    }
  }, [muted, volume]);

  // Audio-follows-focus in Bento multi-view (without fighting manual clicks when focus doesn't change)
  const prevAudioFocusRef = useRef({ isFocused, multiCount, audioFollowsFocus });
  useEffect(() => {
    const prev = prevAudioFocusRef.current;
    prevAudioFocusRef.current = { isFocused, multiCount, audioFollowsFocus };

    const focusChanged = prev.isFocused !== isFocused;
    const enteredMulti = prev.multiCount <= 1 && multiCount > 1;
    const exitedMulti = prev.multiCount > 1 && multiCount === 1;
    const turnedOn = !prev.audioFollowsFocus && audioFollowsFocus;

    if (multiCount > 1 && audioFollowsFocus && (focusChanged || enteredMulti || turnedOn)) {
      setMuted(!isFocused);
    } else if (exitedMulti && isFocused) {
      setMuted(false);
    }
  }, [isFocused, multiCount, audioFollowsFocus]);

  // Auto-480p resource saver for unfocused Bento tiles (respects manual user quality overrides)
  useEffect(() => {
    const hls = hlsRef.current;
    if (!hls) return;

    const shouldCap =
      multiCount > 1 &&
      autoDowngradeUnfocused &&
      !isFocused &&
      currentLevel === -1 &&
      !audioOnly &&
      levels.length > 0;

    if (shouldCap) {
      const eligible = levels.filter((l) => l.height > 0 && l.height <= 480);
      const target = [...eligible].sort(
        (a, b) => b.height - a.height || b.bitrate - a.bitrate
      )[0];
      if (target) {
        const isAscending =
          levels.length < 2 || levels[levels.length - 1].bitrate >= levels[0].bitrate;
        if (isAscending) {
          hls.autoLevelCapping = target.index;
          hls.currentLevel = -1;
        } else {
          hls.autoLevelCapping = -1;
          hls.nextLevel = target.index;
        }
        setEcoCapped(true);
        return;
      }
    }

    hls.autoLevelCapping = -1;
    if (currentLevel === -1 && !audioOnly) {
      hls.currentLevel = -1;
    }
    setEcoCapped(false);
  }, [multiCount, autoDowngradeUnfocused, isFocused, currentLevel, audioOnly, levels]);

  // Non-passive scroll-wheel volume control directly on video tile
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".bento-select-menu")) return;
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
    let cancelled = false;
    const video = videoRef.current;
    if (!video) return;

    setStatus("loading");
    setErrorMsg(null);
    setLevels([]);
    setCurrentLevel(-1);
    setEcoCapped(false);

    const destroyExisting = () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };

    const startPlayback = async () => {
      destroyExisting();
      const masterUrl = await getHlsMasterUrl(channel, Date.now());
      if (cancelled) return;

      if (Hls.isSupported()) {
        const hls = new Hls({
          lowLatencyMode: lowLatency,
          liveSyncDurationCount: lowLatency ? 2 : 3,
          liveMaxLatencyDurationCount: lowLatency ? 5 : 8,
          maxBufferLength: 16,
          backBufferLength: 10,
          enableWorker: true,
        });
        hlsRef.current = hls;

        hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
          if (cancelled) return;
          const mapped: QualityLevel[] = data.levels.map((lvl, idx) => {
            const fps = lvl.frameRate ? Math.round(lvl.frameRate) : "";
            const label =
              lvl.name ||
              (lvl.height ? `${lvl.height}p${fps}` : lvl.bitrate < 200000 ? "Audio Only" : `Level ${idx}`);
            return {
              index: idx,
              label,
              height: lvl.height || 0,
              bitrate: lvl.bitrate || 0,
              codec: lvl.videoCodec || lvl.audioCodec || "",
            };
          });
          setLevels(mapped);
          setStatus("playing");
          video.muted = muted;
          video.play().catch(() => {
            // Autoplay with audio may be blocked in browser preview — retry muted cleanly
            setMuted(true);
            video.muted = true;
            video.play().catch(() => {});
          });
        });

        hls.on(Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
          const lvl = hls.levels[data.level];
          if (lvl) {
            const fps = lvl.frameRate ? Math.round(lvl.frameRate) : "";
            const res = lvl.height ? `${lvl.height}p${fps}` : "Audio";
            const codec = (lvl.videoCodec || lvl.audioCodec || "").split(".")[0];
            setActiveRes(res);
            setActiveCodec(codec);
            onTelemetry?.({ resolution: res, codec, latencySec: hls.latency ?? null });
          }
        });

        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            const code = data.response?.code ?? 0;
            if (code >= 400 || data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR) {
              setStatus("error");
              setErrorMsg(
                code === 502 || code === 404
                  ? `${channel} appears to be offline or the upstream playlist could not be fetched.`
                  : `Could not load proxied HLS stream for ${channel} (HTTP ${code || "network error"}).`
              );
              hls.destroy();
            } else {
              hls.startLoad();
            }
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            setStatus("error");
            setErrorMsg(`Playback error: ${data.details}`);
            hls.destroy();
          }
        });

        hls.loadSource(masterUrl);
        hls.attachMedia(video);
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = masterUrl;
        video.addEventListener("loadedmetadata", () => {
          setStatus("playing");
          video.play().catch(() => {});
        });
      } else {
        setStatus("error");
        setErrorMsg("HLS playback is not supported in this browser runtime.");
      }
    };

    startPlayback().catch((err) => {
      if (!cancelled) {
        setStatus("error");
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    });

    const latencyTimer = window.setInterval(() => {
      const hls = hlsRef.current;
      if (hls && typeof hls.latency === "number" && !Number.isNaN(hls.latency)) {
        const rounded = Math.max(0, Math.round(hls.latency * 10) / 10);
        setLatencySec(rounded);
      }
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(latencyTimer);
      destroyExisting();
    };
  }, [channel, lowLatency, reloadNonce]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
      setPaused(false);
    } else {
      v.pause();
      setPaused(true);
    }
  };

  const handleQualityChange = (idx: number) => {
    setCurrentLevel(idx);
    if (hlsRef.current) {
      hlsRef.current.currentLevel = idx;
    }
  };

  const jumpToLiveEdge = () => {
    const v = videoRef.current;
    const hls = hlsRef.current;
    if (!v) return;
    if (hls?.liveSyncPosition) {
      v.currentTime = hls.liveSyncPosition;
    } else if (v.seekable.length > 0) {
      v.currentTime = v.seekable.end(v.seekable.length - 1);
    }
    v.play().catch(() => {});
    setPaused(false);
  };

  const togglePiP = async () => {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled) {
        await v.requestPictureInPicture();
      }
    } catch {
      // ignore PiP rejection
    }
  };

  const toggleFullscreen = async () => {
    const el = containerRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch {
      // ignore
    }
  };

  const toggleAudioOnly = () => {
    const next = !audioOnly;
    setAudioOnly(next);
    const hls = hlsRef.current;
    if (hls && levels.length > 0) {
      if (next) {
        // Switch to lowest bitrate level (audio-only / 160p) to conserve bandwidth
        const lowest = [...levels].sort((a, b) => a.bitrate - b.bitrate)[0];
        if (lowest) {
          hls.currentLevel = lowest.index;
          setCurrentLevel(lowest.index);
        }
      } else {
        hls.currentLevel = -1;
        setCurrentLevel(-1);
      }
    }
  };

  const handleAuxClick = (e: React.MouseEvent) => {
    if (e.button === 1) {
      e.preventDefault();
      e.stopPropagation();
      const next = !mutedRef.current;
      setMuted(next);
      flashHud(next ? "Muted" : `Volume ${Math.round(volumeRef.current * 100)}%`);
    }
  };

  const isSpotlightPrimary = isSpotlightMode && multiCount > 1 && slotIndex === 0;

  return (
    <div
      ref={containerRef}
      data-bento-slot-channel={channel}
      style={{ order: slotIndex }}
      className={`hls-player-card ${isFocused ? "focused" : ""} ${
        isSpotlightPrimary ? "spotlight-primary" : ""
      } ${paused || qualityMenuOpen ? "controls-visible" : ""} ${
        isDragging ? "tile-dragging" : ""
      } ${isDropTarget ? "tile-drop-target" : ""}`}
      onClick={onFocus}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onAuxClick={handleAuxClick}
    >
      <video
        ref={videoRef}
        className="hls-video"
        playsInline
        onPlay={() => setPaused(false)}
        onPause={() => setPaused(true)}
        onDoubleClick={toggleFullscreen}
      />

      {hudText && <div className="player-volume-hud">{hudText}</div>}

      {isDropTarget && (
        <div className="tile-swap-overlay">
          <div className="tile-swap-badge">
            <ArrowLeftRight size={15} />
            <span>
              Swap {dragSourceName ?? "stream"} with #{slotIndex + 1} · {displayName ?? channel}
            </span>
          </div>
        </div>
      )}

      {audioOnly && status === "playing" && (
        <div className="audio-only-stage">
          <Headphones size={42} color="var(--accent-vermilion)" />
          <div style={{ fontWeight: 700, fontSize: 16 }}>{channel} · Audio-Only Mode</div>
          <div style={{ fontSize: 12.5, color: "var(--ink-secondary)" }}>
            Lowest bandwidth HLS track active via local ad-filtering proxy
          </div>
          <button className="pill-btn" onClick={toggleAudioOnly}>
            Restore Video
          </button>
        </div>
      )}

      {status === "loading" && (
        <div className="player-state-banner">
          <RefreshCw size={26} color="var(--accent-vermilion)" />
          <h3>Connecting to {channel}…</h3>
          <p>Negotiating clean playback token and rewriting HLS playlist through local proxy.</p>
        </div>
      )}

      {status === "error" && (
        <div className="player-state-banner">
          <Tv2 size={28} color="var(--accent-amber)" />
          <h3>Stream Unavailable</h3>
          <p>{errorMsg}</p>
          <button
            className="pill-btn primary"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCw size={13} />
            Retry Clean Stream
          </button>
        </div>
      )}

      <div
        className="player-overlay-top"
        onPointerDown={(e) => {
          if (multiCount > 1 && onStartTileDrag && !(e.target as HTMLElement).closest("button")) {
            onStartTileDrag(e);
          }
        }}
      >
        <div className="player-ctrl-group player-ctrl-group--left">
          {multiCount > 1 && onStartTileDrag && (
            <button
              type="button"
              className="player-btn tile-drag-handle"
              onPointerDown={(e) => {
                e.stopPropagation();
                onStartTileDrag(e);
              }}
              onClick={(e) => e.stopPropagation()}
              title="Drag onto another stream to swap positions"
            >
              <GripVertical size={13} />
              <span className="tile-slot-num">#{slotIndex + 1}</span>
            </button>
          )}
          <button className="live-edge-btn" onClick={jumpToLiveEdge} title="Jump to live edge">
            <span className="live-pulse-dot" />
            <span className="tile-channel-name">{displayName ?? channel}</span>
            {latencySec !== null && (
              <span className="tile-latency-text" style={{ color: "var(--ink-secondary)" }}>
                {latencySec.toFixed(1)}s
              </span>
            )}
          </button>
          {activeRes && (
            <span
              className="meta-chip mono tile-res-chip"
              style={{ background: "rgba(18,21,25,0.82)" }}
            >
              {activeRes}
              {activeCodec ? ` · ${activeCodec}` : ""}
            </span>
          )}
          {ecoCapped && (
            <span
              className="meta-chip matcha mono tile-res-chip"
              style={{ background: "rgba(18,21,25,0.86)" }}
              title="Unfocused tile auto-capped ≤ 480p to save CPU & bandwidth. Click tile to restore full Auto."
            >
              Eco ≤480p
            </span>
          )}
        </div>

        <div className="player-ctrl-group player-ctrl-group--right">
          {isSpotlightMode && multiCount > 1 && slotIndex > 0 && onPromoteSpotlight && (
            <button
              type="button"
              className="player-btn"
              onClick={(e) => {
                e.stopPropagation();
                onPromoteSpotlight();
              }}
              title="Make this the large Spotlight stream"
            >
              <Star size={12} color="var(--accent-amber)" />
              <span className="tile-refresh-label">Spotlight</span>
            </button>
          )}
          {multiCount > 1 && onMoveSlot && (
            <div className="tile-nudge-group" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="player-btn tile-nudge-btn"
                disabled={slotIndex === 0}
                onClick={() => onMoveSlot(-1)}
                title="Move stream earlier in Bento grid"
              >
                <ChevronLeft size={14} />
              </button>
              <button
                type="button"
                className="player-btn tile-nudge-btn"
                disabled={slotIndex >= multiCount - 1}
                onClick={() => onMoveSlot(1)}
                title="Move stream later in Bento grid"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          )}
          <button
            className="player-btn"
            onClick={() => setReloadNonce((n) => n + 1)}
            title="Rotate clean stream token & reload HLS"
          >
            <RefreshCw size={13} />
            <span className="tile-refresh-label">Refresh Token</span>
          </button>
          {onClose && multiCount > 1 && (
            <button className="player-btn" onClick={onClose} title="Remove from Bento grid">
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="player-overlay-bottom" onClick={(e) => e.stopPropagation()}>
        <div className="player-ctrl-group player-ctrl-group--left">
          <button className="player-btn" onClick={togglePlay} title={paused ? "Play" : "Pause"}>
            {paused ? <Play size={15} /> : <Pause size={15} />}
          </button>
          <button
            className="player-btn"
            onClick={() => setMuted((m) => !m)}
            title={muted ? "Unmute (or middle-click video)" : "Mute (or middle-click video)"}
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
          <BentoSelect
            variant="player"
            direction="up"
            align="left"
            ariaLabel="Stream quality"
            value={String(currentLevel)}
            onChange={(val) => handleQualityChange(Number(val))}
            onOpenChange={setQualityMenuOpen}
            options={[
              {
                value: "-1",
                label: ecoCapped ? `Eco (${activeRes || "≤480p"})` : `Auto (${activeRes || "HLS"})`,
              },
              ...levels.map((lvl) => ({
                value: String(lvl.index),
                label: lvl.label,
              })),
            ]}
          />

          <button
            className={`player-btn ${audioOnly ? "active" : ""}`}
            onClick={toggleAudioOnly}
            title="Audio-Only mode"
          >
            <Headphones size={14} />
          </button>
          <button className="player-btn" onClick={togglePiP} title="Picture-in-Picture">
            <PictureInPicture2 size={14} />
          </button>
          <button
            className={`player-btn ${theaterMode ? "active" : ""}`}
            onClick={onToggleTheater}
            title="Theater mode"
          >
            {theaterMode ? <Minimize size={14} /> : <Maximize size={14} />}
          </button>
          <button className="player-btn" onClick={toggleFullscreen} title="Fullscreen">
            FS
          </button>
        </div>
      </div>
    </div>
  );
};
