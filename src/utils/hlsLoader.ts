import type Hls from "hls.js";

let hlsModulePromise: Promise<typeof Hls> | null = null;

/**
 * Lazily loads `hls.js` on demand in its own code-split chunk (inspired by ReactPlayer v3)
 * so Discover, Chat, and Clip MP4 playback never pay the ~500 kB HLS parser cost upfront.
 */
export function loadHlsClass(): Promise<typeof Hls> {
  if (!hlsModulePromise) {
    hlsModulePromise = import("hls.js").then((mod) => mod.default);
  }
  return hlsModulePromise;
}
