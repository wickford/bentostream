import React, { useEffect, useRef, useState } from "react";
import type Hls from "hls.js";
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  GripVertical,
  Headphones,
  Loader2,
  Maximize,
  Minimize,
  Moon,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  ShieldCheck,
  Star,
  Subtitles,
  Tv2,
  Volume2,
  VolumeX,
  X,
  Zap,
} from "lucide-react";
import { getHlsMasterUrl, releaseLlOrigin } from "../api/client";
import { useMediaSurface } from "../hooks/useMediaSurface";
import { loadHlsClass } from "../utils/hlsLoader";
import { LiveLatencyGovernor } from "../utils/liveLatencyGovernor";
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
  previewImageUrl?: string | null;
  avatarUrl?: string | null;
  slotIndex: number;
  lowLatency: boolean;
  llPartsOrigin?: boolean;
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
  onStreamEnded?: (channel: string) => void;
  onIntegrityRequired?: () => Promise<boolean>;
  onTelemetry?: (info: { resolution: string; codec: string; latencySec: number | null }) => void;
}

function readXhrHeader(networkDetails: unknown, name: string): string | null {
  try {
    if (
      networkDetails &&
      typeof networkDetails === "object" &&
      "getResponseHeader" in networkDetails &&
      typeof (networkDetails as XMLHttpRequest).getResponseHeader === "function"
    ) {
      return (networkDetails as XMLHttpRequest).getResponseHeader(name);
    }
  } catch {
    // ignore
  }
  return null;
}

export const HlsPlayer: React.FC<HlsPlayerProps> = ({
  channel,
  displayName,
  previewImageUrl = null,
  avatarUrl = null,
  slotIndex,
  lowLatency,
  llPartsOrigin = true,
  isFocused,
  multiCount,
  theaterMode,
  autoDowngradeUnfocused = true,
  audioFollowsFocus = false,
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
  onStreamEnded,
  onIntegrityRequired,
  onTelemetry,
}) => {
  const hlsRef = useRef<Hls | null>(null);
  const governorRef = useRef<LiveLatencyGovernor | null>(null);
  const wasPlayingRef = useRef(false);
  const endedReportedRef = useRef(false);
  const integrityRetriedRef = useRef(false);
  const adActiveRef = useRef(false);
  const lastMediaRecoveryAtRef = useRef<number>(0);
  const swappedAudioCodecAtRef = useRef<number>(0);
  const onStreamEndedRef = useRef(onStreamEnded);
  onStreamEndedRef.current = onStreamEnded;
  const onIntegrityRequiredRef = useRef(onIntegrityRequired);
  onIntegrityRequiredRef.current = onIntegrityRequired;

  const [sleeping, setSleeping] = useState(false);
  const [status, setStatus] = useState<"loading" | "playing" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [levels, setLevels] = useState<QualityLevel[]>([]);
  const [currentLevel, setCurrentLevel] = useState<number>(-1);
  const [audioOnly, setAudioOnly] = useState(false);
  const [ecoCapped, setEcoCapped] = useState(false);
  const [latencySec, setLatencySec] = useState<number | null>(null);
  const [llOriginActive, setLlOriginActive] = useState(false);
  const [activeCodec, setActiveCodec] = useState<string>("");
  const [activeRes, setActiveRes] = useState<string>("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [hasCaptions, setHasCaptions] = useState(false);
  const [captionsEnabled, setCaptionsEnabled] = useState(false);
  const [adBanner, setAdBanner] = useState<{ action: string; secs: number | null } | null>(null);
  const [restrictedQualities, setRestrictedQualities] = useState<string[]>([]);
  const [turboActive, setTurboActive] = useState(false);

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
    // Never auto-mute tiles on mount unless Audio Focus is explicitly enabled
    initialMuted: Boolean(audioFollowsFocus && multiCount > 1 && !isFocused),
    initialVolume: 0.8,
    disabled: sleeping,
  });

  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const isBufferingRef = useRef(isBuffering);
  isBufferingRef.current = isBuffering;

  // Wake sleeping tile if channel changes or we drop back to single-stream view
  useEffect(() => {
    setSleeping(false);
  }, [channel]);

  useEffect(() => {
    if (multiCount <= 1 && sleeping) {
      setSleeping(false);
    }
  }, [multiCount, sleeping]);

  // Opt-in Audio-Follows-Focus in Bento multi-view (OFF by default; never alters audio when disabled)
  const prevAudioFocusRef = useRef({ isFocused, multiCount, audioFollowsFocus });
  useEffect(() => {
    const prev = prevAudioFocusRef.current;
    prevAudioFocusRef.current = { isFocused, multiCount, audioFollowsFocus };

    if (!audioFollowsFocus) return;

    const focusChanged = prev.isFocused !== isFocused;
    const enteredMulti = prev.multiCount <= 1 && multiCount > 1;
    const exitedMulti = prev.multiCount > 1 && multiCount === 1;
    const turnedOn = !prev.audioFollowsFocus && audioFollowsFocus;

    if (multiCount > 1 && (focusChanged || enteredMulti || turnedOn)) {
      setMuted(!isFocused);
    } else if (exitedMulti && isFocused) {
      setMuted(false);
    }
  }, [isFocused, multiCount, audioFollowsFocus, setMuted]);

  // Auto-480p resource saver for unfocused Bento tiles (respects manual user quality overrides)
  useEffect(() => {
    const hls = hlsRef.current;
    if (!hls || sleeping) return;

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
  }, [multiCount, autoDowngradeUnfocused, isFocused, currentLevel, audioOnly, levels, sleeping]);

  // Player keyboard shortcuts for the currently focused live stream tile
  useEffect(() => {
    if (!isFocused || sleeping) return;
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
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        adjustVolume(0.05, true);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        adjustVolume(-0.05, true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFocused, sleeping, togglePlay, toggleMute, toggleFullscreen, adjustVolume, flashHud, videoRef]);

  // Main lazy-loaded HLS playback lifecycle (tears down cleanly when tile enters Sleep mode)
  useEffect(() => {
    let cancelled = false;
    const video = videoRef.current;

    const destroyExisting = () => {
      if (governorRef.current) {
        governorRef.current.stop();
        governorRef.current = null;
      }
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };

    if (sleeping) {
      destroyExisting();
      releaseLlOrigin(channel);
      if (video) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
      setIsBuffering(false);
      setEcoCapped(false);
      setAdBanner(null);
      setLlOriginActive(false);
      adActiveRef.current = false;
      return;
    }

    if (!video) return;

    setStatus("loading");
    setErrorMsg(null);
    setLevels([]);
    setCurrentLevel(-1);
    setEcoCapped(false);
    setHasCaptions(false);
    setCaptionsEnabled(false);
    setAdBanner(null);
    setLlOriginActive(false);
    setRestrictedQualities([]);
    setTurboActive(false);
    setIsBuffering(false);
    adActiveRef.current = false;
    wasPlayingRef.current = false;
    endedReportedRef.current = false;
    lastMediaRecoveryAtRef.current = 0;
    swappedAudioCodecAtRef.current = 0;

    const reportEndedOnce = () => {
      if (endedReportedRef.current) return;
      endedReportedRef.current = true;
      onStreamEndedRef.current?.(channel);
    };

    const startPlayback = async () => {
      destroyExisting();
      const [HlsCtor, masterUrl] = await Promise.all([
        loadHlsClass(),
        getHlsMasterUrl(channel, Date.now()),
      ]);
      if (cancelled) return;

      if (HlsCtor.isSupported()) {
        const wantLlOrigin = lowLatency && llPartsOrigin;
        const hls = new HlsCtor({
          lowLatencyMode: wantLlOrigin,
          // Seconds-based targets immune to Twitch's inflated #EXT-X-TARGETDURATION:6
          liveSyncDuration: wantLlOrigin ? 2.0 : lowLatency ? 3.8 : 7.0,
          liveMaxLatencyDuration: wantLlOrigin ? 8.0 : lowLatency ? 9.0 : 15.0,
          // Delegate playbackRate nudging solely to LiveLatencyGovernor so hls.js never fights it
          maxLiveSyncPlaybackRate: 1,
          liveSyncOnStallIncrease: 0.5,
          maxBufferLength: wantLlOrigin ? 14 : 16,
          backBufferLength: 10,
          enableWorker: true,
          // Keep manually selected quality (e.g. 1080p) strictly locked across transient CDN errors
          preserveManualLevelOnError: true,
        });
        hlsRef.current = hls;

        const governor = new LiveLatencyGovernor(video, {
          mode: wantLlOrigin ? "ll" : lowLatency ? "standard" : "disabled",
          intervalMs: 500,
          getLiveEdgeLagSec: () => {
            const lat = hlsRef.current?.latency;
            return typeof lat === "number" && Number.isFinite(lat) ? lat : null;
          },
          isAdActive: () => adActiveRef.current,
          isBuffering: () => isBufferingRef.current,
        });
        governorRef.current = governor;
        if (lowLatency) {
          governor.start();
        }

        hls.on(HlsCtor.Events.MANIFEST_LOADED, (_evt, data) => {
          if (cancelled) return;
          const restricted = readXhrHeader(data.networkDetails, "x-bento-restricted-qualities");
          if (restricted) {
            setRestrictedQualities(
              restricted
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            );
          }
          setTurboActive(readXhrHeader(data.networkDetails, "x-bento-turbo") === "1");
        });

        hls.on(HlsCtor.Events.MANIFEST_PARSED, (_evt, data) => {
          if (cancelled) return;
          const mapped: QualityLevel[] = data.levels.map((lvl, idx) => {
            const fps = lvl.frameRate ? Math.round(lvl.frameRate) : "";
            const label =
              lvl.name ||
              (lvl.height
                ? `${lvl.height}p${fps}`
                : lvl.bitrate < 200000
                  ? "Audio Only"
                  : `Level ${idx}`);
            return {
              index: idx,
              label,
              height: lvl.height || 0,
              bitrate: lvl.bitrate || 0,
              codec: lvl.videoCodec || lvl.audioCodec || "",
            };
          });
          setLevels(mapped);
          setHasCaptions((hls.subtitleTracks?.length ?? 0) > 0);
          wasPlayingRef.current = true;
          integrityRetriedRef.current = false;
          setStatus("playing");
          video.muted = mutedRef.current;
          video.play().catch(() => {
            // Autoplay with audio may be blocked in browser preview — retry muted cleanly
            setMuted(true);
            video.muted = true;
            video.play().catch(() => {});
          });
        });

        hls.on(HlsCtor.Events.SUBTITLE_TRACKS_UPDATED, () => {
          if (cancelled) return;
          setHasCaptions((hls.subtitleTracks?.length ?? 0) > 0);
        });

        hls.on(HlsCtor.Events.LEVEL_LOADED, (_evt, data) => {
          if (cancelled) return;
          const adAction = readXhrHeader(data.networkDetails, "x-bento-ad-action");
          const adSecsRaw = readXhrHeader(data.networkDetails, "x-bento-ad-break-secs");
          const isLlOrigin = readXhrHeader(data.networkDetails, "x-bento-ll-origin") === "1";

          adActiveRef.current = Boolean(adAction);
          setLlOriginActive(isLlOrigin);

          if (adAction) {
            const parsedSecs = adSecsRaw ? Number(adSecsRaw) : NaN;
            setAdBanner({
              action: adAction,
              secs: Number.isFinite(parsedSecs) && parsedSecs > 0 ? parsedSecs : null,
            });
          } else {
            setAdBanner(null);
          }

          // Seamlessly align hls.js & LiveLatencyGovernor with whether this playlist came
          // from our local LL-HLS CMAF Parts Origin or fell back to standard 2s segments.
          if (lowLatency) {
            if (isLlOrigin) {
              if (!hls.lowLatencyMode) hls.lowLatencyMode = true;
              if (hls.config.liveSyncDuration !== 1.8) {
                hls.targetLatency = 1.8;
              }
              hls.config.liveMaxLatencyDuration = 6.0;
              governorRef.current?.setMode("ll");
            } else {
              if (hls.lowLatencyMode) hls.lowLatencyMode = false;
              if (hls.config.liveSyncDuration !== 3.8) {
                hls.targetLatency = 3.8;
              }
              hls.config.liveMaxLatencyDuration = 9.0;
              governorRef.current?.setMode("standard");
            }
          } else {
            if (hls.lowLatencyMode) hls.lowLatencyMode = false;
            governorRef.current?.setMode("disabled");
          }

          // Twitch appends #EXT-X-ENDLIST when a broadcast ends -> data.details.live becomes false
          if (wasPlayingRef.current && data.details && data.details.live === false) {
            reportEndedOnce();
          }
        });

        hls.on(HlsCtor.Events.LEVEL_SWITCHED, (_evt, data) => {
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

        hls.on(HlsCtor.Events.ERROR, (_evt, data) => {
          if (!data.fatal) return;
          if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
            const code = data.response?.code ?? 0;
            const integrityReq =
              readXhrHeader(data.networkDetails, "x-bento-integrity-required") === "1";

            if (
              integrityReq &&
              !integrityRetriedRef.current &&
              onIntegrityRequiredRef.current
            ) {
              integrityRetriedRef.current = true;
              hls.destroy();
              onIntegrityRequiredRef.current().then((minted) => {
                if (!cancelled && minted) {
                  setReloadNonce((n) => n + 1);
                } else if (!cancelled) {
                  setStatus("error");
                  setIsBuffering(false);
                  setErrorMsg(
                    "Twitch requested a Client-Integrity check. Mint a fresh token in Diagnostics."
                  );
                }
              });
              return;
            }

            if (code >= 400 || data.details === HlsCtor.ErrorDetails.MANIFEST_LOAD_ERROR) {
              setStatus("error");
              setIsBuffering(false);
              setErrorMsg(
                code === 502 || code === 404
                  ? `${channel} appears to be offline or the upstream playlist could not be fetched.`
                  : `Could not load proxied HLS stream for ${channel} (HTTP ${code || "network error"}).`
              );
              hls.destroy();
              if (wasPlayingRef.current && (code === 404 || code === 502)) {
                reportEndedOnce();
              }
            } else {
              hls.startLoad();
            }
          } else if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) {
            const now = Date.now();
            if (now - lastMediaRecoveryAtRef.current > 5_000) {
              lastMediaRecoveryAtRef.current = now;
              hls.recoverMediaError();
            } else if (now - swappedAudioCodecAtRef.current > 15_000) {
              swappedAudioCodecAtRef.current = now;
              hls.swapAudioCodec();
              hls.recoverMediaError();
            } else {
              setStatus("error");
              setIsBuffering(false);
              setErrorMsg(`Media decode error (${data.details}). Click Retry to reload stream.`);
              hls.destroy();
            }
          } else {
            setStatus("error");
            setIsBuffering(false);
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
        setIsBuffering(false);
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    });

    const latencyTimer = window.setInterval(() => {
      const hls = hlsRef.current;
      if (hls && typeof hls.latency === "number" && !Number.isNaN(hls.latency)) {
        const rounded = Math.max(0, Math.round(hls.latency * 10) / 10);
        setLatencySec(rounded);
      }
    }, 1000);

    return () => {
      cancelled = true;
      window.clearInterval(latencyTimer);
      destroyExisting();
      releaseLlOrigin(channel);
    };
  }, [channel, lowLatency, llPartsOrigin, reloadNonce, sleeping, setMuted, setIsBuffering, videoRef]);

  const handleQualityChange = (idx: number) => {
    setCurrentLevel(idx);
    if (idx >= 0) {
      setEcoCapped(false);
    }
    if (hlsRef.current) {
      if (idx >= 0) {
        hlsRef.current.autoLevelCapping = -1;
      }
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

  const toggleAudioOnly = () => {
    const next = !audioOnly;
    setAudioOnly(next);
    const hls = hlsRef.current;
    if (hls && levels.length > 0) {
      if (next) {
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

  const isSpotlightPrimary = isSpotlightMode && multiCount > 1 && slotIndex === 0;

  return (
    <div
      ref={containerRef}
      data-bento-slot-channel={channel}
      style={{ order: slotIndex }}
      className={`hls-player-card ${isFocused ? "focused" : ""} ${
        isSpotlightPrimary ? "spotlight-primary" : ""
      } ${paused || qualityMenuOpen || sleeping ? "controls-visible" : ""} ${
        isDragging ? "tile-dragging" : ""
      } ${isDropTarget ? "tile-drop-target" : ""}`}
      onClick={onFocus}
      onMouseDown={handleMiddleMouseDown}
      onAuxClick={handleAuxClick}
    >
      <video
        ref={videoRef}
        className="hls-video"
        playsInline
        onDoubleClick={toggleFullscreen}
      />

      {sleeping && (
        <div
          className="tile-sleep-facade"
          onClick={(e) => {
            e.stopPropagation();
            onFocus();
            setSleeping(false);
          }}
        >
          {previewImageUrl && (
            <img className="tile-sleep-bg" src={previewImageUrl} alt="" aria-hidden="true" />
          )}
          <div className="tile-sleep-content">
            {avatarUrl ? (
              <img className="tile-sleep-avatar" src={avatarUrl} alt="" />
            ) : (
              <Moon size={32} color="var(--accent-amber)" />
            )}
            <div className="tile-sleep-title">{displayName ?? channel} · Sleeping</div>
            <div className="tile-sleep-sub">
              Video decoder paused to save CPU &amp; GPU — background chat stays synced.
            </div>
            <button
              type="button"
              className="pill-btn primary"
              onClick={(e) => {
                e.stopPropagation();
                onFocus();
                setSleeping(false);
              }}
            >
              <Play size={13} />
              Wake Stream
            </button>
          </div>
        </div>
      )}

      {hudText && <div className="player-volume-hud">{hudText}</div>}

      {!sleeping && status === "playing" && isBuffering && !audioOnly && (
        <div className="player-buffering-pill" aria-live="polite">
          <Loader2 size={15} className="spin" />
          <span>Buffering…</span>
        </div>
      )}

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

      {!sleeping && audioOnly && status === "playing" && (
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

      {!sleeping && status === "loading" && (
        <div className="player-state-banner">
          <RefreshCw size={26} className="spin" color="var(--accent-vermilion)" />
          <h3>Connecting to {channel}…</h3>
          <p>Negotiating clean playback token and rewriting HLS playlist through local proxy.</p>
        </div>
      )}

      {!sleeping && status === "error" && (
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
            {!sleeping && latencySec !== null && (
              <span className="tile-latency-text" style={{ color: "var(--ink-secondary)" }}>
                {latencySec.toFixed(1)}s
              </span>
            )}
          </button>
          {!sleeping && llOriginActive && (
            <span
              className="meta-chip matcha mono tile-res-chip"
              style={{ background: "rgba(18,21,25,0.86)", display: "inline-flex", alignItems: "center", gap: 3 }}
              title="Ultra Low-Latency local CMAF Parts Origin active (~2s delay, automatic fallback on ad breaks or MPEG-TS)"
            >
              <Zap size={10} />
              LL
            </span>
          )}
          {!sleeping && activeRes && (
            <span
              className="meta-chip mono tile-res-chip"
              style={{ background: "rgba(18,21,25,0.82)" }}
              title={
                restrictedQualities.length > 0
                  ? `Sub-restricted qualities on this channel: ${restrictedQualities.join(", ")}`
                  : undefined
              }
            >
              {activeRes}
              {activeCodec ? ` · ${activeCodec}` : ""}
            </span>
          )}
          {!sleeping && turboActive && (
            <span
              className="meta-chip amber mono tile-res-chip"
              style={{ background: "rgba(18,21,25,0.86)" }}
              title="Playing via native Twitch Turbo first-party stream token"
            >
              Turbo
            </span>
          )}
          {!sleeping && ecoCapped && (
            <span
              className="meta-chip matcha mono tile-res-chip"
              style={{ background: "rgba(18,21,25,0.86)" }}
              title="Unfocused tile auto-capped ≤ 480p to save CPU & bandwidth. Click tile to restore full Auto."
            >
              Eco ≤480p
            </span>
          )}
          {!sleeping && adBanner && (
            <span
              className="meta-chip matcha mono tile-ad-chip"
              style={{ background: "rgba(18,21,25,0.9)" }}
              title={
                adBanner.action.startsWith("backup:")
                  ? `Swapped to clean backup stream (${adBanner.action.slice(7)}) during Twitch ad break`
                  : "Stripped stitched Twitch ad segments locally"
              }
            >
              <ShieldCheck size={11} />
              Ad blocked{adBanner.secs ? ` (~${adBanner.secs}s)` : ""}
            </span>
          )}
        </div>

        <div className="player-ctrl-group player-ctrl-group--right">
          {multiCount > 1 && (
            <button
              type="button"
              className={`player-btn ${sleeping ? "active" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                setSleeping((s) => !s);
              }}
              title={
                sleeping
                  ? "Wake stream video decoder"
                  : "Sleep video tile to save CPU/GPU while keeping chat connected"
              }
            >
              <Moon size={12} />
            </button>
          )}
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
          {!sleeping && (
            <button
              className="player-btn"
              onClick={() => setReloadNonce((n) => n + 1)}
              title="Rotate clean stream token & reload HLS"
            >
              <RefreshCw size={13} />
              <span className="tile-refresh-label">Refresh Token</span>
            </button>
          )}
          {onClose && multiCount > 1 && (
            <button className="player-btn" onClick={onClose} title="Remove from Bento grid">
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {!sleeping && (
        <div className="player-overlay-bottom" onClick={(e) => e.stopPropagation()}>
          <div className="player-ctrl-group player-ctrl-group--left">
            <button className="player-btn" onClick={togglePlay} title={paused ? "Play (Space)" : "Pause (Space)"}>
              {paused ? <Play size={15} /> : <Pause size={15} />}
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

            {hasCaptions && (
              <button
                className={`player-btn ${captionsEnabled ? "active" : ""}`}
                onClick={toggleCaptions}
                title={captionsEnabled ? "Turn Closed Captions off" : "Turn Closed Captions on"}
              >
                <Subtitles size={14} />
              </button>
            )}
            <button
              className={`player-btn ${audioOnly ? "active" : ""}`}
              onClick={toggleAudioOnly}
              title="Audio-Only mode"
            >
              <Headphones size={14} />
            </button>
            <button
              className={`player-btn ${isPiP ? "active" : ""}`}
              onClick={togglePiP}
              title="Picture-in-Picture"
            >
              <PictureInPicture2 size={14} />
            </button>
            <button
              className={`player-btn ${theaterMode ? "active" : ""}`}
              onClick={onToggleTheater}
              title="Theater mode (T)"
            >
              {theaterMode ? <Minimize size={14} /> : <Maximize size={14} />}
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
      )}
    </div>
  );
};
