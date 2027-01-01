import { useCallback, useEffect, useRef, useState } from "react";

export interface UseMediaSurfaceOptions {
  initialMuted?: boolean;
  initialVolume?: number;
  playbackRate?: number;
  loop?: boolean;
  /** Disable scroll-wheel / middle-click controls (e.g. while a Bento tile is sleeping). */
  disabled?: boolean;
}

export interface MediaSurfaceControls {
  containerRef: React.RefObject<HTMLDivElement>;
  videoRef: React.RefObject<HTMLVideoElement>;
  volume: number;
  muted: boolean;
  paused: boolean;
  isBuffering: boolean;
  isPiP: boolean;
  isFullscreen: boolean;
  hudText: string | null;
  setMuted: React.Dispatch<React.SetStateAction<boolean>>;
  setPaused: React.Dispatch<React.SetStateAction<boolean>>;
  setIsBuffering: React.Dispatch<React.SetStateAction<boolean>>;
  flashHud: (label: string) => void;
  togglePlay: () => void;
  toggleMute: (showHud?: boolean) => void;
  adjustVolume: (delta: number, showHud?: boolean) => void;
  setVolumeLevel: (nextVol: number) => void;
  togglePiP: () => Promise<void>;
  toggleFullscreen: () => Promise<void>;
  handleAuxClick: (e: React.MouseEvent) => void;
  handleMiddleMouseDown: (e: React.MouseEvent) => void;
}

/**
 * Shared HTMLMediaElement controller hook unifying volume/mute, scroll-wheel &
 * middle-click HUD, mid-stream buffering detection, PiP state sync, and fullscreen
 * across live HLS tiles (`HlsPlayer`) and VOD/Clip playback (`VodClipPlayer`).
 */
export function useMediaSurface({
  initialMuted = false,
  initialVolume = 0.8,
  playbackRate = 1,
  loop = false,
  disabled = false,
}: UseMediaSurfaceOptions = {}): MediaSurfaceControls {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hudTimerRef = useRef<number | null>(null);

  const [volume, setVolume] = useState(initialVolume);
  const [muted, setMuted] = useState(initialMuted);
  const [paused, setPaused] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isPiP, setIsPiP] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [hudText, setHudText] = useState<string | null>(null);

  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  volumeRef.current = volume;
  mutedRef.current = muted;

  const flashHud = useCallback((label: string) => {
    setHudText(label);
    if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => setHudText(null), 900);
  }, []);

  useEffect(() => {
    return () => {
      if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current);
    };
  }, []);

  // Sync reactive media props to underlying <video> element
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = muted;
    v.volume = volume;
    v.playbackRate = playbackRate;
    v.loop = loop;
  }, [muted, volume, playbackRate, loop]);

  // Subscribe to native HTMLMediaElement lifecycle events (buffering, PiP, play/pause)
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;

    const onPlay = () => setPaused(false);
    const onPause = () => {
      setPaused(true);
      setIsBuffering(false);
    };
    const onWaiting = () => setIsBuffering(true);
    const onStalled = () => setIsBuffering(true);
    const onPlaying = () => {
      setPaused(false);
      setIsBuffering(false);
    };
    const onCanPlay = () => setIsBuffering(false);
    const onEnterPiP = () => setIsPiP(true);
    const onLeavePiP = () => setIsPiP(false);

    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    v.addEventListener("waiting", onWaiting);
    v.addEventListener("stalled", onStalled);
    v.addEventListener("playing", onPlaying);
    v.addEventListener("canplay", onCanPlay);
    v.addEventListener("enterpictureinpicture", onEnterPiP);
    v.addEventListener("leavepictureinpicture", onLeavePiP);

    return () => {
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("waiting", onWaiting);
      v.removeEventListener("stalled", onStalled);
      v.removeEventListener("playing", onPlaying);
      v.removeEventListener("canplay", onCanPlay);
      v.removeEventListener("enterpictureinpicture", onEnterPiP);
      v.removeEventListener("leavepictureinpicture", onLeavePiP);
    };
  }, [disabled]);

  // Track document fullscreen state for this player container
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(containerRef.current && document.fullscreenElement === containerRef.current));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const adjustVolume = useCallback(
    (delta: number, showHud = true) => {
      const baseVol = mutedRef.current ? 0 : volumeRef.current;
      const nextVol = Math.max(0, Math.min(1, Math.round((baseVol + delta) * 100) / 100));
      setVolume(nextVol);
      setMuted(nextVol === 0);
      if (showHud) {
        flashHud(nextVol === 0 ? "Muted" : `Volume ${Math.round(nextVol * 100)}%`);
      }
    },
    [flashHud]
  );

  const setVolumeLevel = useCallback((nextVol: number) => {
    const clamped = Math.max(0, Math.min(1, nextVol));
    setVolume(clamped);
    if (clamped > 0 && mutedRef.current) {
      setMuted(false);
    } else if (clamped === 0) {
      setMuted(true);
    }
  }, []);

  const toggleMute = useCallback(
    (showHud = false) => {
      const next = !mutedRef.current;
      setMuted(next);
      if (showHud) {
        flashHud(next ? "Muted" : `Volume ${Math.round(volumeRef.current * 100)}%`);
      }
    },
    [flashHud]
  );

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
      setPaused(false);
    } else {
      v.pause();
      setPaused(true);
    }
  }, []);

  const togglePiP = useCallback(async () => {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement === v) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled) {
        await v.requestPictureInPicture();
      }
    } catch {
      // ignore PiP rejection
    }
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch {
      // ignore fullscreen rejection
    }
  }, []);

  // Non-passive scroll-wheel volume adjustment on video surface
  useEffect(() => {
    const el = containerRef.current;
    if (!el || disabled) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".bento-select-menu")) return;
      e.preventDefault();
      adjustVolume(e.deltaY < 0 ? 0.05 : -0.05, true);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [adjustVolume, disabled]);

  const handleMiddleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (!disabled && e.button === 1) e.preventDefault();
    },
    [disabled]
  );

  const handleAuxClick = useCallback(
    (e: React.MouseEvent) => {
      if (!disabled && e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        toggleMute(true);
      }
    },
    [disabled, toggleMute]
  );

  return {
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
    setPaused,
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
  };
}
