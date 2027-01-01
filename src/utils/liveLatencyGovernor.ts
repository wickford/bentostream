/**
 * Forward-buffer playbackRate governor for smooth live-edge catch-up without mid-stream seeks.
 *
 * Instead of seeking (which causes visible stalls and decoder resets), the governor nudges
 * `video.playbackRate` within a subtle, pitch-preserved window (`0.97x`–`1.06x`) whenever
 * forward buffered media exceeds the target window + deadband (always >= one segment in
 * standard mode so regular segment arrivals never cause oscillation).
 */

export type LatencyGovernorMode = "ll" | "standard" | "disabled";

export interface GovernorProfile {
  /** Desired steady-state forward buffer ahead of the playhead (seconds). */
  targetBufferSec: number;
  /** Hysteresis deadband above `targetBufferSec` before speeding up (seconds). */
  deadbandSec: number;
  /** Low-water buffer below which playback gently slows to rebuild headroom (seconds). */
  floorBufferSec: number;
  /** Maximum catch-up playbackRate (imperceptible pitch-preserved speed-up). */
  maxRate: number;
  /** Gentle slowdown floor when forward buffer runs thin. */
  minRate: number;
  /** Maximum playbackRate delta applied per tick. */
  rampStep: number;
  /** Live-edge lag beyond which we treat playback as intentional DVR scrub-back. */
  dvrThresholdSec: number;
}

export const GOVERNOR_PROFILES: Record<"ll" | "standard", GovernorProfile> = {
  // Local LL-HLS CMAF Parts Origin (~105ms parts -> ~1.8-2.4s total edge latency)
  ll: {
    targetBufferSec: 1.25,
    deadbandSec: 0.55,
    floorBufferSec: 0.45,
    maxRate: 1.06,
    minRate: 0.97,
    rampStep: 0.01,
    dvrThresholdSec: 14.0,
  },
  // Standard finalized 2s Twitch HLS (`fast_bread=true` -> ~3.8-5.0s latency)
  // Deadband >= 2.0s (one full segment) so 2s segment arrivals never trigger rate sawtooth.
  standard: {
    targetBufferSec: 2.6,
    deadbandSec: 2.0,
    floorBufferSec: 0.85,
    maxRate: 1.06,
    minRate: 0.97,
    rampStep: 0.01,
    dvrThresholdSec: 20.0,
  },
};

export interface TimeRangesLike {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

export interface GovernorTickInput {
  mode: LatencyGovernorMode;
  forwardBufferSec: number;
  liveEdgeLagSec: number | null;
  currentRate: number;
  lastCommandedRate: number;
  paused: boolean;
  readyState: number;
  isBuffering: boolean;
  adActive: boolean;
}

export interface GovernorDecision {
  /** Target playbackRate to write, or `null` to leave `video.playbackRate` untouched. */
  nextRate: number | null;
  /** Whether the governor detected a manual user speed override and stood down. */
  userOverride: boolean;
  /** Diagnostic label for debugging/testing. */
  reason:
    | "disabled"
    | "user_override"
    | "paused_or_not_ready"
    | "ad_active"
    | "dvr_scrubbed"
    | "catchup"
    | "rebuild_floor"
    | "steady";
}

function roundRate(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/**
 * Returns the contiguous forward buffered duration (seconds) ahead of `currentTime`.
 */
export function measureForwardBufferSec(
  buffered: TimeRangesLike | null | undefined,
  currentTime: number
): number {
  if (!buffered || buffered.length === 0 || !Number.isFinite(currentTime)) {
    return 0;
  }
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (currentTime >= start - 0.1 && currentTime <= end + 0.05) {
      return Math.max(0, end - currentTime);
    }
  }
  return 0;
}

/**
 * Pure step computation for the live latency governor.
 */
export function computeGovernorPlaybackRate(input: GovernorTickInput): GovernorDecision {
  const {
    mode,
    forwardBufferSec,
    liveEdgeLagSec,
    currentRate,
    lastCommandedRate,
    paused,
    readyState,
    isBuffering,
    adActive,
  } = input;

  if (mode === "disabled") {
    return { nextRate: null, userOverride: false, reason: "disabled" };
  }

  const profile = GOVERNOR_PROFILES[mode];

  // Respect explicit user playbackRate changes (anything outside our operating envelope
  // that doesn't match what we last commanded).
  const deviatedFromCommand = Math.abs(currentRate - lastCommandedRate) > 0.015;
  const outsideGovernorBand =
    currentRate < profile.minRate - 0.005 || currentRate > profile.maxRate + 0.005;
  if (deviatedFromCommand && outsideGovernorBand) {
    return { nextRate: null, userOverride: true, reason: "user_override" };
  }

  // Stand down cleanly while paused, buffering, or waiting on initial frames
  if (paused || isBuffering || readyState < 3) {
    return {
      nextRate: currentRate !== 1 ? 1.0 : null,
      userOverride: false,
      reason: "paused_or_not_ready",
    };
  }

  // Never accelerate across an active ad-block transition
  if (adActive) {
    return {
      nextRate: currentRate !== 1 ? 1.0 : null,
      userOverride: false,
      reason: "ad_active",
    };
  }

  // Ignore intentional DVR rewind / pause-and-resume far behind live edge
  if (
    liveEdgeLagSec !== null &&
    Number.isFinite(liveEdgeLagSec) &&
    liveEdgeLagSec > profile.dvrThresholdSec
  ) {
    return {
      nextRate: currentRate !== 1 ? 1.0 : null,
      userOverride: false,
      reason: "dvr_scrubbed",
    };
  }

  const catchupThreshold = profile.targetBufferSec + profile.deadbandSec;
  let desiredRate = 1.0;
  let reason: GovernorDecision["reason"] = "steady";

  if (forwardBufferSec > catchupThreshold) {
    const excess = forwardBufferSec - catchupThreshold;
    const boost = Math.max(0.01, Math.min(excess * 0.025, profile.maxRate - 1.0));
    desiredRate = Math.min(profile.maxRate, 1.0 + boost);
    reason = "catchup";
  } else if (forwardBufferSec > 0 && forwardBufferSec < profile.floorBufferSec) {
    desiredRate = profile.minRate;
    reason = "rebuild_floor";
  }

  // Smoothly ramp towards `desiredRate` by at most `rampStep` per tick
  const delta = desiredRate - currentRate;
  let stepped: number;
  if (Math.abs(delta) <= profile.rampStep) {
    stepped = desiredRate;
  } else {
    stepped = currentRate + Math.sign(delta) * profile.rampStep;
  }

  const nextRate = roundRate(Math.max(profile.minRate, Math.min(profile.maxRate, stepped)));
  if (Math.abs(nextRate - currentRate) < 0.001) {
    return { nextRate: null, userOverride: false, reason };
  }
  return { nextRate, userOverride: false, reason };
}

export interface LiveLatencyGovernorOptions {
  mode?: LatencyGovernorMode;
  intervalMs?: number;
  getLiveEdgeLagSec?: () => number | null;
  isAdActive?: () => boolean;
  isBuffering?: () => boolean;
}

export class LiveLatencyGovernor {
  private video: HTMLVideoElement;
  private mode: LatencyGovernorMode;
  private intervalMs: number;
  private getLiveEdgeLagSec: () => number | null;
  private isAdActive: () => boolean;
  private isBuffering: () => boolean;
  private timerId: number | null = null;
  private lastCommandedRate = 1.0;
  private hasControlledRate = false;

  constructor(video: HTMLVideoElement, options: LiveLatencyGovernorOptions = {}) {
    this.video = video;
    this.mode = options.mode ?? "standard";
    this.intervalMs = options.intervalMs ?? 500;
    this.getLiveEdgeLagSec = options.getLiveEdgeLagSec ?? (() => null);
    this.isAdActive = options.isAdActive ?? (() => false);
    this.isBuffering = options.isBuffering ?? (() => false);
  }

  public setMode(mode: LatencyGovernorMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    if (mode === "disabled") {
      this.restoreNeutralRate();
    }
  }

  public start(): void {
    if (this.timerId !== null) return;
    this.timerId = window.setInterval(() => this.tick(), this.intervalMs);
  }

  public stop(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.restoreNeutralRate();
  }

  public tick(): GovernorDecision {
    const forwardBufferSec = measureForwardBufferSec(this.video.buffered, this.video.currentTime);
    const decision = computeGovernorPlaybackRate({
      mode: this.mode,
      forwardBufferSec,
      liveEdgeLagSec: this.getLiveEdgeLagSec(),
      currentRate: this.video.playbackRate,
      lastCommandedRate: this.lastCommandedRate,
      paused: this.video.paused,
      readyState: this.video.readyState,
      isBuffering: this.isBuffering(),
      adActive: this.isAdActive(),
    });

    if (decision.userOverride) {
      this.hasControlledRate = false;
      return decision;
    }

    if (decision.nextRate !== null && Number.isFinite(decision.nextRate)) {
      try {
        this.video.playbackRate = decision.nextRate;
        this.lastCommandedRate = decision.nextRate;
        this.hasControlledRate = decision.nextRate !== 1.0;
      } catch {
        // Ignore if media element rejects rate updates in transient error states
      }
    }
    return decision;
  }

  private restoreNeutralRate(): void {
    if (!this.hasControlledRate) return;
    const closeToLast = Math.abs(this.video.playbackRate - this.lastCommandedRate) <= 0.02;
    if (closeToLast && this.video.playbackRate !== 1.0) {
      try {
        this.video.playbackRate = 1.0;
      } catch {
        // ignore
      }
    }
    this.lastCommandedRate = 1.0;
    this.hasControlledRate = false;
  }
}
