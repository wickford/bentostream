let cachedCodecs: string | null = null;

/**
 * Probes the host WebView / browser's real MSE decoder capabilities so BentoStream
 * only requests AV1 / HEVC Enhanced Broadcasting variants from Twitch Usher v2
 * when the current machine can actually decode them. Always includes `h264`.
 */
export function detectSupportedTwitchCodecs(): string {
  if (cachedCodecs !== null) return cachedCodecs;

  const supported: string[] = [];
  const canDecode = (mime: string): boolean => {
    try {
      if (typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function") {
        if (MediaSource.isTypeSupported(mime)) return true;
      }
      if (typeof document !== "undefined") {
        const video = document.createElement("video");
        if (video.canPlayType(mime) === "probably") return true;
      }
    } catch {
      // Ignore probe failures in headless / SSR environments
    }
    return false;
  };

  if (canDecode('video/mp4; codecs="av01.0.08M.08"')) {
    supported.push("av1");
  }
  if (
    canDecode('video/mp4; codecs="hvc1.1.6.L120.90"') ||
    canDecode('video/mp4; codecs="hev1.1.6.L120.90"')
  ) {
    supported.push("h265");
  }
  supported.push("h264");

  cachedCodecs = supported.join(",");
  return cachedCodecs;
}
