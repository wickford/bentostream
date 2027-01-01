import React, { useEffect, useState } from "react";
import { Activity, Cpu, ExternalLink, Play, ShieldAlert, ShieldCheck, Trash2, X } from "lucide-react";
import {
  api,
  isTauriDesktop,
  launchRouteASpike,
  mintClientIntegrityToken,
} from "../api/client";
import type {
  HealthResponse,
  PipelineProbeResult,
  PublicClientIntegrityStatus,
} from "../types";

interface DiagnosticsModalProps {
  health: HealthResponse | null;
  defaultChannel: string;
  onClose: () => void;
}

interface CodecProbeRow {
  label: string;
  mime: string;
  mseSupported: boolean;
  smooth: boolean | null;
  powerEfficient: boolean | null;
}

const CODEC_CHECKS = [
  {
    label: "1080p60 H.264 High (Standard Twitch)",
    mime: 'video/mp4; codecs="avc1.64002a"',
    width: 1920,
    height: 1080,
    framerate: 60,
    bitrate: 6_500_000,
  },
  {
    label: "1440p60 HEVC / H.265 Main (Enhanced Broadcast)",
    mime: 'video/mp4; codecs="hvc1.1.6.L150.90"',
    width: 2560,
    height: 1440,
    framerate: 60,
    bitrate: 10_000_000,
  },
  {
    label: "1440p60 HEVC Alt (hev1)",
    mime: 'video/mp4; codecs="hev1.1.6.L150.90"',
    width: 2560,
    height: 1440,
    framerate: 60,
    bitrate: 10_000_000,
  },
  {
    label: "1440p60 AV1 (Next-Gen Broadcast)",
    mime: 'video/mp4; codecs="av01.0.09M.08"',
    width: 2560,
    height: 1440,
    framerate: 60,
    bitrate: 8_000_000,
  },
];

export const DiagnosticsModal: React.FC<DiagnosticsModalProps> = ({
  health,
  defaultChannel,
  onClose,
}) => {
  const [codecRows, setCodecRows] = useState<CodecProbeRow[]>([]);
  const [probeChannel, setProbeChannel] = useState(defaultChannel || "jynxzi");
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<PipelineProbeResult | null>(null);
  const [routeAInject, setRouteAInject] = useState(true);
  const [routeAMsg, setRouteAMsg] = useState<string | null>(null);
  const [routeAErr, setRouteAErr] = useState<string | null>(null);
  const [integrityStatus, setIntegrityStatus] = useState<PublicClientIntegrityStatus | null>(null);
  const [mintingIntegrity, setMintingIntegrity] = useState(false);
  const [integrityMsg, setIntegrityMsg] = useState<string | null>(null);
  const [integrityErr, setIntegrityErr] = useState<string | null>(null);

  useEffect(() => {
    api
      .getClientIntegrity()
      .then(setIntegrityStatus)
      .catch(() => {});
  }, []);

  useEffect(() => {
    const runCodecCheck = async () => {
      const rows: CodecProbeRow[] = [];
      for (const c of CODEC_CHECKS) {
        const mseSupported =
          typeof MediaSource !== "undefined" && MediaSource.isTypeSupported(c.mime);
        let smooth: boolean | null = null;
        let powerEfficient: boolean | null = null;
        try {
          if (navigator.mediaCapabilities?.decodingInfo) {
            const info = await navigator.mediaCapabilities.decodingInfo({
              type: "media-source",
              video: {
                contentType: c.mime,
                width: c.width,
                height: c.height,
                bitrate: c.bitrate,
                framerate: c.framerate,
              },
            });
            smooth = info.smooth;
            powerEfficient = info.powerEfficient;
          }
        } catch {
          // ignore unsupported mediaCapabilities query
        }
        rows.push({ label: c.label, mime: c.mime, mseSupported, smooth, powerEfficient });
      }
      setCodecRows(rows);
    };
    runCodecCheck();
  }, []);

  const runPipelineProbe = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!probeChannel.trim()) return;
    setProbing(true);
    try {
      const res = await api.probePipeline(probeChannel.trim());
      setProbeResult(res);
    } finally {
      setProbing(false);
    }
  };

  const handleLaunchRouteASpike = async () => {
    setRouteAMsg(null);
    setRouteAErr(null);
    try {
      const msg = await launchRouteASpike(routeAInject, "https://www.twitch.tv/login");
      setRouteAMsg(msg);
    } catch (err) {
      setRouteAErr(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMintIntegrity = async () => {
    setMintingIntegrity(true);
    setIntegrityMsg(null);
    setIntegrityErr(null);
    try {
      const res = await mintClientIntegrityToken();
      setIntegrityStatus(res);
      setIntegrityMsg(
        `Minted fresh KPSDK Client-Integrity token (valid for ~${Math.round(
          res.remaining_seconds / 60
        )} min).`
      );
    } catch (err) {
      setIntegrityErr(err instanceof Error ? err.message : String(err));
    } finally {
      setMintingIntegrity(false);
    }
  };

  const handleClearIntegrity = async () => {
    setIntegrityMsg(null);
    setIntegrityErr(null);
    try {
      const res = await api.clearClientIntegrity();
      setIntegrityStatus(res);
      setIntegrityMsg("Cleared cached Client-Integrity token.");
    } catch (err) {
      setIntegrityErr(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>
            <Activity size={18} color="var(--accent-cobalt)" />
            Phase 0 Feasibility Lab &amp; Diagnostics
          </h2>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {/* Runtime Summary */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span>Local Runtime &amp; Persistence</span>
              <span className="meta-chip mono">
                {isTauriDesktop() ? "Tauri 2 Desktop" : "Local Server Mode"}
              </span>
            </div>
            <div style={{ fontSize: 12, color: "var(--ink-secondary)", fontFamily: "var(--font-mono)" }}>
              Proxy: http://127.0.0.1:{health?.proxy_port ?? "—"} · Data Dir:{" "}
              {health?.data_dir ?? "—"}
            </div>
          </div>

          {/* Spike #2: Video Codec Probe */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span>
                <Cpu size={14} style={{ verticalAlign: "middle", marginRight: 6 }} />
                Spike #2 · Hardware Video Codec Support (1080p H.264 / 1440p HEVC / AV1)
              </span>
            </div>
            <table className="codec-table">
              <thead>
                <tr>
                  <th>Profile</th>
                  <th>MSE</th>
                  <th>Smooth</th>
                  <th>HW / Power</th>
                </tr>
              </thead>
              <tbody>
                {codecRows.map((row) => (
                  <tr key={row.mime}>
                    <td>{row.label}</td>
                    <td>
                      <span
                        className={`meta-chip mono ${row.mseSupported ? "matcha" : "vermilion"}`}
                      >
                        {row.mseSupported ? "YES" : "NO"}
                      </span>
                    </td>
                    <td style={{ fontFamily: "var(--font-mono)" }}>
                      {row.smooth === null ? "—" : row.smooth ? "Yes" : "No"}
                    </td>
                    <td style={{ fontFamily: "var(--font-mono)" }}>
                      {row.powerEfficient === null ? "—" : row.powerEfficient ? "HW" : "SW"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Spike #3: Live GQL + Usher + Media M3U8 Interception Probe */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span>Spike #3 · Live Twitch GQL + Usher + HLS Ad-Marker Probe</span>
            </div>
            <form
              onSubmit={runPipelineProbe}
              style={{ display: "flex", gap: 8, alignItems: "center" }}
            >
              <input
                id="probe-channel-input"
                className="text-input"
                value={probeChannel}
                onChange={(e) => setProbeChannel(e.target.value)}
                placeholder="Enter a live Twitch channel (e.g. jynxzi)"
              />
              <button
                id="btn-run-pipeline-probe"
                className="pill-btn primary"
                style={{ height: 36, padding: "0 14px" }}
                type="submit"
                disabled={probing}
              >
                <Play size={13} />
                {probing ? "Probing..." : "Run Probe"}
              </button>
            </form>

            {probeResult && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {probeResult.error && (
                  <div className="notice-banner error">{probeResult.error}</div>
                )}
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <span className="meta-chip mono">GQL {probeResult.gql_latency_ms}ms</span>
                  <span className="meta-chip mono">
                    Profile: {probeResult.token_profile_used ?? "—"}
                  </span>
                  <span className={`meta-chip mono ${probeResult.master_playlist_ok ? "matcha" : "vermilion"}`}>
                    Master M3U8: {probeResult.master_playlist_ok ? "OK" : "FAIL"}
                  </span>
                  <span className={`meta-chip mono ${probeResult.media_playlist_ok ? "matcha" : "vermilion"}`}>
                    Media Segs: {probeResult.total_segments}
                  </span>
                  <span
                    className={`meta-chip mono ${
                      probeResult.ad_markers_found.length === 0 ? "matcha" : "vermilion"
                    }`}
                  >
                    Ad Markers:{" "}
                    {probeResult.ad_markers_found.length === 0
                      ? "Clean (0)"
                      : probeResult.ad_markers_found.join(", ")}
                  </span>
                </div>

                {probeResult.qualities.length > 0 && (
                  <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                    Qualities:{" "}
                    {probeResult.qualities
                      .map((q) => `${q.name}${q.resolution ? ` (${q.resolution})` : ""}`)
                      .join(" · ")}
                  </div>
                )}

                {probeResult.sample_lines.length > 0 && (
                  <pre className="code-block">{probeResult.sample_lines.join("\n")}</pre>
                )}
              </div>
            )}
          </div>

          {/* Resilience: Client-Integrity (KPSDK) Hidden WebView Fallback */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span>
                <ShieldCheck size={14} style={{ verticalAlign: "middle", marginRight: 6 }} />
                Resilience · Client-Integrity (KPSDK) WebView Fallback
              </span>
              <span
                className={`meta-chip mono ${
                  integrityStatus?.valid ? "matcha" : "amber"
                }`}
              >
                {integrityStatus?.valid
                  ? `Cached · ${Math.max(1, Math.round(integrityStatus.remaining_seconds / 60))}m left`
                  : "Standby (Auto on demand)"}
              </span>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--ink-secondary)", lineHeight: 1.5 }}>
              Future-proofs playback &amp; GQL against Twitch Kasada/KPSDK bot gates. If Twitch
              requests a <code>Client-Integrity</code> header, BentoStream automatically mints one
              inside an invisible native WebView (<code>twitch.tv/robots.txt</code>) and caches it
              locally with matching <code>Device-Id</code> &amp; <code>User-Agent</code>.
            </div>
            {integrityStatus?.has_token && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  flexWrap: "wrap",
                  fontSize: 11.5,
                  color: "var(--ink-muted)",
                  fontFamily: "var(--font-mono)",
                }}
              >
                <span>
                  Device-Id: {integrityStatus.device_id_prefix ?? "—"} · Valid:{" "}
                  {integrityStatus.valid ? "YES" : "EXPIRED"}
                </span>
                <span
                  className={`meta-chip mono ${
                    integrityStatus.is_bad_bot === false
                      ? "matcha"
                      : integrityStatus.is_bad_bot === true
                        ? "vermilion"
                        : ""
                  }`}
                  title={integrityStatus.bot_check_detail ?? "Decoded Client-Integrity bot claim"}
                >
                  {integrityStatus.is_bad_bot === false
                    ? "Bot Check: Clean"
                    : integrityStatus.is_bad_bot === true
                      ? "Flagged: is_bad_bot=true"
                      : "Bot Check: Unparsed"}
                </span>
              </div>
            )}
            {integrityStatus?.has_token && integrityStatus.is_bad_bot === true && (
              <div className="notice-banner error">
                Twitch flagged this Client-Integrity token with <code>is_bad_bot=true</code>. Click{" "}
                <strong>Mint Integrity Token Now</strong> to refresh via hidden WebView.
              </div>
            )}
            {integrityMsg && <div className="notice-banner success">{integrityMsg}</div>}
            {integrityErr && <div className="notice-banner error">{integrityErr}</div>}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                id="btn-mint-client-integrity"
                className="pill-btn primary"
                onClick={handleMintIntegrity}
                disabled={mintingIntegrity}
              >
                <ShieldCheck size={13} />
                {mintingIntegrity ? "Minting via Hidden WebView…" : "Mint Integrity Token Now"}
              </button>
              {integrityStatus?.has_token && (
                <button className="pill-btn" onClick={handleClearIntegrity}>
                  <Trash2 size={12} />
                  Purge Cached Token
                </button>
              )}
            </div>
          </div>

          {/* Spike #1: Optional Route A WebView2 Login Integrity Tester */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span>
                <ShieldAlert size={14} style={{ verticalAlign: "middle", marginRight: 6 }} />
                Spike #1 · Route A WebView2 Login Integrity Test (Desktop Only)
              </span>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--ink-secondary)" }}>
              Launches a clean secondary native WebView2 window directly to{" "}
              <code>twitch.tv/login</code> so you can verify whether Twitch&apos;s bot-integrity
              gate accepts Edge WebView2 on your machine.
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={routeAInject}
                onChange={(e) => setRouteAInject(e.target.checked)}
              />
              Inject SHA-256-verified Route A hook script at <code>document_start</code>
            </label>
            {routeAMsg && <div className="notice-banner success">{routeAMsg}</div>}
            {routeAErr && <div className="notice-banner error">{routeAErr}</div>}
            <div>
              <button className="pill-btn" onClick={handleLaunchRouteASpike}>
                <ExternalLink size={13} />
                Launch Route A WebView2 Window
              </button>
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button className="pill-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
