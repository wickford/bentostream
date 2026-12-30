/**
 * BentoStream Route A — Decoupled In-Page Worker/Fetch Hook (Reference Module)
 *
 * Loaded dynamically from the SHA-256 verified rules manifest when running the
 * optional Route A WebView2 Feasibility Spike window. Never hardcoded inside
 * the compiled desktop binary so ad-filter signatures can hot-update safely.
 */
(function bentoRouteAHook() {
  if (window.__BENTOSTREAM_ROUTE_A_LOADED__) return;
  window.__BENTOSTREAM_ROUTE_A_LOADED__ = true;

  const AD_SIGNIFIERS = [
    "twitch-stitched-ad",
    "X-TV-TWITCH-AD-",
    "stitched-ad",
    "Amazon",
    "MIDROLL",
    "PREROLL",
  ];

  const stats = {
    interceptedPlaylists: 0,
    adBreaksDetected: 0,
    lastEventAt: null,
  };

  window.__BENTOSTREAM_ROUTE_A_STATS__ = stats;

  function hasAdMarkers(m3u8Text) {
    if (typeof m3u8Text !== "string") return false;
    return AD_SIGNIFIERS.some((marker) => m3u8Text.includes(marker));
  }

  function stripStitchedSegments(m3u8Text) {
    const lines = m3u8Text.split(/\r?\n/);
    const out = [];
    let skippingAd = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (
        line.startsWith("#EXT-X-DATERANGE:") &&
        (line.includes("twitch-stitched-ad") || line.includes("X-TV-TWITCH-AD-"))
      ) {
        skippingAd = true;
        continue;
      }
      if (
        line.startsWith("#EXT-X-DATERANGE:") &&
        line.includes('CLASS="twitch-stream-source"') &&
        line.includes('X-TV-TWITCH-STREAM-SOURCE="live"')
      ) {
        skippingAd = false;
      }
      if (line.startsWith("#EXTINF:") && (line.includes("Amazon") || line.includes("stitched"))) {
        // Skip this EXTINF and its paired segment URL
        if (i + 1 < lines.length && !lines[i + 1].startsWith("#")) {
          i++;
        }
        continue;
      }
      if (skippingAd && !line.startsWith("#") && line.trim().length > 0) {
        continue;
      }
      out.push(line);
    }
    return out.join("\n");
  }

  const origFetch = window.fetch.bind(window);
  window.fetch = async function patchedFetch(input, init) {
    const url = typeof input === "string" ? input : input?.url || "";
    const response = await origFetch(input, init);

    if (url.includes(".ttvnw.net") && url.includes(".m3u8")) {
      try {
        const cloned = response.clone();
        const text = await cloned.text();
        stats.interceptedPlaylists += 1;
        if (hasAdMarkers(text)) {
          stats.adBreaksDetected += 1;
          stats.lastEventAt = new Date().toISOString();
          const cleaned = stripStitchedSegments(text);
          return new Response(cleaned, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        }
      } catch (_err) {
        // Never break playback on parse failure
      }
    }

    return response;
  };

  console.info("[BentoStream] Route A hot-loaded HLS monitor active.");
})();
