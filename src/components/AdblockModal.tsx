import React, { useEffect, useState } from "react";
import { CheckCircle2, RefreshCw, RotateCcw, ShieldCheck, X } from "lucide-react";
import { api } from "../api/client";
import type { AdblockStatusResponse, AppSettings, StrategyKind } from "../types";

interface AdblockModalProps {
  settings: AppSettings;
  status: AdblockStatusResponse | null;
  onClose: () => void;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onRefreshStatus: () => Promise<void>;
}

const STRATEGIES: Array<{ id: StrategyKind; name: string; desc: string }> = [
  {
    id: "auto_failover",
    name: "Auto Failover (Recommended)",
    desc: "Requests clean GQL playback tokens (embed/popout/ios), swaps to a clean backup feed on stitched ad detection, and strips remaining ad segments locally.",
  },
  {
    id: "local_hls_strip",
    name: "Local HLS Playlist Strip",
    desc: "Routes all media .m3u8 playlists through BentoStream's 127.0.0.1 proxy and strips twitch-stitched-ad / Amazon segments in place.",
  },
  {
    id: "gql_client_spoof",
    name: "GQL Client Token Spoof",
    desc: "Prioritizes manifest-defined embed/mobile client profiles and rotates to backup token profiles whenever ad markers appear.",
  },
  {
    id: "external_ttv_proxy",
    name: "External Playlist Proxy",
    desc: "Routes master playlist requests through user-configured external ad-free proxy relays (ttv.lol-style), falling back to local GQL if unreachable.",
  },
  {
    id: "passthrough",
    name: "Passthrough (Disabled)",
    desc: "Forwards standard web site playlists unmodified for debugging or subscribed channels.",
  },
];

export const AdblockModal: React.FC<AdblockModalProps> = ({
  settings,
  status,
  onClose,
  onSaveSettings,
  onRefreshStatus,
}) => {
  const [strategy, setStrategy] = useState<StrategyKind>(settings.active_strategy);
  const [remoteUrl, setRemoteUrl] = useState(settings.remote_manifest_url);
  const [autoUpdate, setAutoUpdate] = useState(settings.auto_update_rules);
  const [lowLatency, setLowLatency] = useState(settings.low_latency);
  const [prefetchLowLatency, setPrefetchLowLatency] = useState(
    settings.prefetch_low_latency ?? true
  );
  const [customProxyUrl, setCustomProxyUrl] = useState(
    settings.custom_proxies[0]?.url_template ?? ""
  );
  const [customProxyEnabled, setCustomProxyEnabled] = useState(
    settings.custom_proxies[0]?.enabled ?? false
  );
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(
    null
  );

  useEffect(() => {
    onRefreshStatus().catch(() => {});
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const custom_proxies = customProxyUrl.trim()
        ? [
            {
              name: "Custom External Proxy",
              url_template: customProxyUrl.trim(),
              enabled: customProxyEnabled,
              priority: 10,
            },
          ]
        : [];
      await onSaveSettings({
        ...settings,
        active_strategy: strategy,
        remote_manifest_url: remoteUrl.trim(),
        auto_update_rules: autoUpdate,
        low_latency: lowLatency,
        prefetch_low_latency: prefetchLowLatency,
        custom_proxies,
      });
      await onRefreshStatus();
      setFeedback({ kind: "success", text: "Ad-block strategy & rules configuration saved." });
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to save settings",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleCheckUpdate = async () => {
    setChecking(true);
    setFeedback(null);
    try {
      const res = await api.checkAdblockUpdate(remoteUrl.trim());
      await onRefreshStatus();
      setFeedback({
        kind: "success",
        text: `Updated rules manifest v${res.version} (${res.verified ? "SHA-256 verified" : "unverified source"}).`,
      });
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Update check failed",
      });
    } finally {
      setChecking(false);
    }
  };

  const handleResetStats = async () => {
    await api.resetAdblockStats();
    await onRefreshStatus();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>
            <ShieldCheck size={18} color="var(--accent-matcha)" />
            Decoupled Ad-Block Engine &amp; Hot-Update Rules
          </h2>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {feedback && (
            <div className={`notice-banner ${feedback.kind}`}>{feedback.text}</div>
          )}

          {/* Telemetry Counters */}
          <div className="stats-grid">
            <div className="stat-tile">
              <div className="stat-value">{status?.stats.playlists_intercepted ?? 0}</div>
              <div className="stat-label">Masters Proxied</div>
            </div>
            <div className="stat-tile">
              <div className="stat-value">{status?.stats.media_playlists_rewritten ?? 0}</div>
              <div className="stat-label">Media Inspected</div>
            </div>
            <div className="stat-tile">
              <div className="stat-value" style={{ color: "var(--accent-matcha)" }}>
                {status?.stats.ad_segments_stripped ?? 0}
              </div>
              <div className="stat-label">Ad Segs Stripped</div>
            </div>
            <div className="stat-tile">
              <div className="stat-value" style={{ color: "var(--accent-amber)" }}>
                {status?.stats.backup_swaps ?? 0}
              </div>
              <div className="stat-label">Clean Swaps</div>
            </div>
          </div>

          {/* Hot-Update Manifest Status */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span>Remote Rules Manifest (Decoupled from .exe)</span>
              <span className="meta-chip matcha mono">
                <CheckCircle2 size={12} />
                v{status?.status.version ?? "local"} ·{" "}
                {status?.status.verified ? "SHA-256 Verified" : "Cached"}
              </span>
            </div>

            <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
              Source: <strong>{status?.status.source ?? "bundled_default"}</strong> · Digest:{" "}
              <code style={{ fontFamily: "var(--font-mono)" }}>
                {status?.status.sha256.slice(0, 20) ?? "—"}…
              </code>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="remote-manifest-url">
                Manifest JSON URL
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  id="remote-manifest-url"
                  className="text-input"
                  value={remoteUrl}
                  onChange={(e) => setRemoteUrl(e.target.value)}
                />
                <button
                  className="pill-btn"
                  style={{ height: 36, padding: "0 12px" }}
                  onClick={handleCheckUpdate}
                  disabled={checking}
                >
                  <RefreshCw size={13} />
                  {checking ? "Checking..." : "Check Now"}
                </button>
              </div>
            </div>

            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={autoUpdate}
                onChange={(e) => setAutoUpdate(e.target.checked)}
              />
              Check remote manifest automatically on startup (with SHA-256 verification &amp; safe
              offline fallback)
            </label>
          </div>

          {/* Strategy Selector */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span>Active Filtering Strategy</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {STRATEGIES.map((s) => (
                <label
                  key={s.id}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 10,
                    padding: "9px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: strategy === s.id ? "var(--bg-elevated)" : "var(--bg-input)",
                    border:
                      strategy === s.id
                        ? "1px solid var(--accent-vermilion)"
                        : "1px solid var(--border-subtle)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="radio"
                    name="adblock-strategy"
                    checked={strategy === s.id}
                    onChange={() => setStrategy(s.id)}
                    style={{ marginTop: 3 }}
                  />
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{s.name}</div>
                    <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>{s.desc}</div>
                  </div>
                </label>
              ))}
            </div>

            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={lowLatency}
                onChange={(e) => setLowLatency(e.target.checked)}
              />
              Enable Low-Latency HLS (<code>fast_bread=true</code>)
            </label>

            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={prefetchLowLatency}
                disabled={!lowLatency}
                onChange={(e) => setPrefetchLowLatency(e.target.checked)}
              />
              True Low-Latency Prefetch Streaming (~1.5–2.5s via{" "}
              <code>#EXT-X-TWITCH-PREFETCH</code> ·{" "}
              {(status?.stats.prefetch_segments_promoted ?? 0).toLocaleString()} segments promoted)
            </label>
          </div>

          {/* Custom External Proxy */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span>Custom External Proxy Endpoint (Optional)</span>
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="custom-proxy-template">
                URL Template (use <code>{"{channel}"}</code> placeholder)
              </label>
              <input
                id="custom-proxy-template"
                className="text-input"
                placeholder="https://your-proxy.example/playlist/{channel}.m3u8"
                value={customProxyUrl}
                onChange={(e) => setCustomProxyUrl(e.target.value)}
              />
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={customProxyEnabled}
                onChange={(e) => setCustomProxyEnabled(e.target.checked)}
              />
              Enable this proxy endpoint for External Proxy / Auto Failover modes
            </label>
          </div>

          {/* Recent Proxy Activity */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span>Live HLS Proxy Event Log</span>
              <button className="pill-btn" onClick={handleResetStats}>
                <RotateCcw size={11} />
                Reset Counters
              </button>
            </div>
            <div className="event-list">
              {(status?.stats.recent_events ?? []).length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                  Open any live stream to inspect real-time HLS token &amp; playlist rewrites.
                </div>
              ) : (
                status!.stats.recent_events.map((ev, i) => (
                  <div key={i} className="event-row">
                    <span className="event-kind">{ev.kind}</span>
                    <strong style={{ color: "var(--ink-primary)" }}>#{ev.channel}</strong>
                    <span style={{ color: "var(--ink-secondary)", flex: 1 }}>{ev.detail}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button className="pill-btn" onClick={onClose}>
            Cancel
          </button>
          <button className="pill-btn primary" onClick={handleSave} disabled={saving}>
            {saving ? "Saving..." : "Save Strategy"}
          </button>
        </div>
      </div>
    </div>
  );
};
