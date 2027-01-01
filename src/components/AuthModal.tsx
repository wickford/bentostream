import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, LogOut, RefreshCw, UserCheck, X } from "lucide-react";
import { api, openExternalUrl } from "../api/client";
import type { AppSettings, DeviceAuthStart, FolderStore, PublicAuthSession } from "../types";

interface AuthModalProps {
  settings: AppSettings;
  session: PublicAuthSession | null;
  onClose: () => void;
  onSessionChange: (session: PublicAuthSession | null) => void;
  onFoldersSynced: (store: FolderStore, syncedCount: number) => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({
  settings,
  session,
  onClose,
  onSessionChange,
  onFoldersSynced,
}) => {
  const [clientId, setClientId] = useState(settings.twitch_client_id ?? "");
  const [deviceFlow, setDeviceFlow] = useState<DeviceAuthStart | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
      }
    };
  }, []);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const handleStartDeviceFlow = async () => {
    setErrorMsg(null);
    setStatusMsg("Requesting device code from id.twitch.tv…");
    try {
      const started = await api.startDeviceAuth(clientId.trim());
      setDeviceFlow(started);
      setStatusMsg("Enter the code below at twitch.tv/activate in your default browser.");

      stopPolling();
      const intervalMs = Math.max(3, started.interval) * 1000;
      pollTimerRef.current = window.setInterval(async () => {
        try {
          const poll = await api.pollDeviceAuth(started.device_code, clientId.trim());
          if (poll.status === "authorized" && poll.session) {
            stopPolling();
            setDeviceFlow(null);
            setStatusMsg("Connected to Twitch! You can now sync follows and send chat.");
            onSessionChange(poll.session);
          } else if (poll.status === "expired" || poll.status === "error") {
            stopPolling();
            setDeviceFlow(null);
            setErrorMsg(poll.message ?? "Authorization did not complete.");
          }
        } catch (err) {
          stopPolling();
          setErrorMsg(err instanceof Error ? err.message : "Polling failed");
        }
      }, intervalMs);
    } catch (err) {
      setStatusMsg(null);
      setErrorMsg(err instanceof Error ? err.message : "Failed to start Device Code flow");
    }
  };

  const handleSyncFollows = async () => {
    setSyncing(true);
    setErrorMsg(null);
    try {
      const res = await api.syncFollows();
      onFoldersSynced(res.folders, res.synced);
      setStatusMsg(`Imported ${res.synced} followed channels into your Bento sidebar.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to sync followed channels");
    } finally {
      setSyncing(false);
    }
  };

  const handleLogout = async () => {
    stopPolling();
    await api.clearAuthSession();
    onSessionChange(null);
    setStatusMsg("Disconnected Twitch session.");
  };

  const copyCode = async () => {
    if (!deviceFlow) return;
    await navigator.clipboard.writeText(deviceFlow.user_code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card compact" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>
            <UserCheck size={18} color="var(--accent-vermilion)" />
            Twitch Account (OAuth Device Flow)
          </h2>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {statusMsg && <div className="notice-banner success">{statusMsg}</div>}
          {errorMsg && <div className="notice-banner error">{errorMsg}</div>}

          {session && !session.needs_reauth ? (
            <div className="panel-section">
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                {session.profile_image_url ? (
                  <img
                    className="stream-info-avatar"
                    style={{ width: 44, height: 44 }}
                    src={session.profile_image_url}
                    alt={session.display_name}
                  />
                ) : (
                  <span className="avatar-fallback" style={{ width: 44, height: 44 }}>
                    {session.login[0]}
                  </span>
                )}
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15 }}>{session.display_name}</div>
                  <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                    @{session.login} · Scopes: {session.scopes.join(", ")}
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                <button
                  className="pill-btn primary flex-1"
                  onClick={handleSyncFollows}
                  disabled={syncing}
                >
                  <RefreshCw size={13} />
                  {syncing ? "Syncing Follows..." : "Sync Followed Channels"}
                </button>
                <button className="pill-btn" onClick={handleLogout}>
                  <LogOut size={13} />
                  Disconnect
                </button>
              </div>
            </div>
          ) : (
            <>
              {session?.needs_reauth && (
                <div className="notice-banner">
                  Your previous Twitch login for <strong>@{session.login}</strong> expired. Sign in
                  once below — BentoStream now stores a refresh token and renews your session
                  automatically in the background.
                </div>
              )}
              <div style={{ fontSize: 12.5, color: "var(--ink-secondary)" }}>
                BentoStream uses <strong>OAuth 2.0 Device Code Flow (RFC 8628)</strong> so you log
                in via your real system browser — completely avoiding Twitch&apos;s embedded browser
                login integrity gate (&ldquo;Browser not supported&rdquo;).
              </div>

              <div className="panel-section">
                <div className="form-field">
                  <label className="form-label" htmlFor="twitch-client-id">
                    Twitch Public Application Client ID
                  </label>
                  <input
                    id="twitch-client-id"
                    className="text-input"
                    placeholder="Create a Public app at dev.twitch.tv/console (no secret needed)"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                  />
                </div>

                {!deviceFlow ? (
                  <button
                    className="pill-btn primary"
                    style={{ height: 34 }}
                    onClick={handleStartDeviceFlow}
                    disabled={!clientId.trim()}
                  >
                    Start Device Code Login
                  </button>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div className="device-code-box">
                      <span className="device-code-value">{deviceFlow.user_code}</span>
                      <button className="pill-btn" onClick={copyCode}>
                        {copied ? <Check size={13} /> : <Copy size={13} />}
                        {copied ? "Copied" : "Copy"}
                      </button>
                    </div>
                    <button
                      className="pill-btn primary"
                      style={{ height: 34 }}
                      onClick={() => openExternalUrl(deviceFlow.verification_uri)}
                    >
                      <ExternalLink size={13} />
                      Open {deviceFlow.verification_uri}
                    </button>
                    <div style={{ fontSize: 11.5, color: "var(--ink-muted)", textAlign: "center" }}>
                      Polling Twitch automatically every {deviceFlow.interval}s…
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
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
