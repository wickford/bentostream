import { describe, expect, it } from "vitest";
import {
  computeGovernorPlaybackRate,
  GOVERNOR_PROFILES,
  LiveLatencyGovernor,
  measureForwardBufferSec,
  type TimeRangesLike,
} from "../src/utils/liveLatencyGovernor";

function makeRanges(pairs: Array<[number, number]>): TimeRangesLike {
  return {
    length: pairs.length,
    start: (i: number) => pairs[i][0],
    end: (i: number) => pairs[i][1],
  };
}

describe("measureForwardBufferSec", () => {
  it("measures contiguous buffer ahead of currentTime and ignores disjoint ranges", () => {
    const ranges = makeRanges([
      [10, 14.5],
      [20, 26],
    ]);
    expect(measureForwardBufferSec(ranges, 12.0)).toBeCloseTo(2.5, 4);
    expect(measureForwardBufferSec(ranges, 21.0)).toBeCloseTo(5.0, 4);
    expect(measureForwardBufferSec(ranges, 16.0)).toBe(0);
    expect(measureForwardBufferSec(null, 12.0)).toBe(0);
  });
});

describe("computeGovernorPlaybackRate", () => {
  it("stays steady within standard deadband (>= one 2s segment) to prevent oscillation", () => {
    const std = GOVERNOR_PROFILES.standard;
    expect(std.deadbandSec).toBeGreaterThanOrEqual(2.0);

    const decision = computeGovernorPlaybackRate({
      mode: "standard",
      forwardBufferSec: 4.2, // below 2.6 + 2.0 = 4.6
      liveEdgeLagSec: 4.8,
      currentRate: 1.0,
      lastCommandedRate: 1.0,
      paused: false,
      readyState: 4,
      isBuffering: false,
      adActive: false,
    });
    expect(decision.reason).toBe("steady");
    expect(decision.nextRate).toBeNull();
  });

  it("ramps smoothly toward maxRate (~1.06) when excess forward buffer builds up", () => {
    let rate = 1.0;
    const seen: number[] = [];
    for (let i = 0; i < 10; i++) {
      const res = computeGovernorPlaybackRate({
        mode: "ll",
        forwardBufferSec: 5.0, // well above 1.25 + 0.55 = 1.80
        liveEdgeLagSec: 5.2,
        currentRate: rate,
        lastCommandedRate: rate,
        paused: false,
        readyState: 4,
        isBuffering: false,
        adActive: false,
      });
      if (res.nextRate !== null) {
        expect(Math.abs(res.nextRate - rate)).toBeLessThanOrEqual(0.0101);
        rate = res.nextRate;
      }
      seen.push(rate);
    }
    expect(seen[0]).toBeCloseTo(1.01, 3);
    expect(rate).toBeCloseTo(GOVERNOR_PROFILES.ll.maxRate, 3);
    expect(rate).toBeLessThan(1.25);
  });

  it("gently eases below 1.0 when forward buffer approaches floor", () => {
    const res = computeGovernorPlaybackRate({
      mode: "ll",
      forwardBufferSec: 0.25, // below 0.45 floor
      liveEdgeLagSec: 1.4,
      currentRate: 1.0,
      lastCommandedRate: 1.0,
      paused: false,
      readyState: 4,
      isBuffering: false,
      adActive: false,
    });
    expect(res.reason).toBe("rebuild_floor");
    expect(res.nextRate).toBeCloseTo(0.99, 3);
  });

  it("stands down when user sets a manual playbackRate outside governor bounds", () => {
    const res = computeGovernorPlaybackRate({
      mode: "standard",
      forwardBufferSec: 7.5,
      liveEdgeLagSec: 8.0,
      currentRate: 1.5,
      lastCommandedRate: 1.0,
      paused: false,
      readyState: 4,
      isBuffering: false,
      adActive: false,
    });
    expect(res.userOverride).toBe(true);
    expect(res.reason).toBe("user_override");
    expect(res.nextRate).toBeNull();
  });

  it("stands down and returns to 1.0 during ad breaks, DVR scrub-back, or pausing", () => {
    const adDecision = computeGovernorPlaybackRate({
      mode: "ll",
      forwardBufferSec: 4.0,
      liveEdgeLagSec: 4.5,
      currentRate: 1.04,
      lastCommandedRate: 1.04,
      paused: false,
      readyState: 4,
      isBuffering: false,
      adActive: true,
    });
    expect(adDecision.reason).toBe("ad_active");
    expect(adDecision.nextRate).toBe(1.0);

    const dvrDecision = computeGovernorPlaybackRate({
      mode: "ll",
      forwardBufferSec: 6.0,
      liveEdgeLagSec: 25.0, // intentional DVR rewind
      currentRate: 1.03,
      lastCommandedRate: 1.03,
      paused: false,
      readyState: 4,
      isBuffering: false,
      adActive: false,
    });
    expect(dvrDecision.reason).toBe("dvr_scrubbed");
    expect(dvrDecision.nextRate).toBe(1.0);

    const pausedDecision = computeGovernorPlaybackRate({
      mode: "standard",
      forwardBufferSec: 8.0,
      liveEdgeLagSec: 9.0,
      currentRate: 1.02,
      lastCommandedRate: 1.02,
      paused: true,
      readyState: 4,
      isBuffering: false,
      adActive: false,
    });
    expect(pausedDecision.reason).toBe("paused_or_not_ready");
    expect(pausedDecision.nextRate).toBe(1.0);
  });
});

describe("LiveLatencyGovernor controller", () => {
  it("adjusts playbackRate cleanly without ever seeking and restores 1.0 on stop()", () => {
    let currentTimeWrites = 0;
    let currentTimeVal = 100;
    const mockVideo = {
      buffered: makeRanges([[95, 105]]), // 5s forward buffer
      playbackRate: 1.0,
      paused: false,
      readyState: 4,
      get currentTime() {
        return currentTimeVal;
      },
      set currentTime(v: number) {
        currentTimeWrites++;
        currentTimeVal = v;
      },
    } as unknown as HTMLVideoElement;

    const gov = new LiveLatencyGovernor(mockVideo, {
      mode: "ll",
      getLiveEdgeLagSec: () => 5.0,
    });

    gov.tick();
    expect(mockVideo.playbackRate).toBeCloseTo(1.01, 3);
    gov.tick();
    expect(mockVideo.playbackRate).toBeCloseTo(1.02, 3);
    expect(currentTimeWrites).toBe(0);

    gov.stop();
    expect(mockVideo.playbackRate).toBe(1.0);
    expect(currentTimeWrites).toBe(0);
  });
});
