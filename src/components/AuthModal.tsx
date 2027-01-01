import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Crown,
  ExternalLink,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  UserCheck,
  X,
} from "lucide-react";
import {
  api,
  captureTwitchWebCookie,
  isTauriDesktop,
  openExternalUrl,
  openTwitchRewardsPanel,
} from "../api/client";
import type {
  AppSettings,
  AuthConfig,
  DeviceAuthStart,
  FolderStore,
  PublicAuthSession,
  PublicWebAuthSession,
} from "../types";

interface AuthModalProps {
  settings: AppSettings;
  session: PublicAuthSession | null;
  webAuth: PublicWebAuthSession | null;
  onClose: () => void;
  onSessionChange: (session: PublicAuthSession | null) => void;
  onWebAuthChange: (webAuth: PublicWebAuthSession) => void;
  onFoldersSynced: (store: FolderStore, syncedCount: number) => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({
  settings,
  session,
  webAuth,
  onClose,
  onSessionChange,
  onWebAuthChange,
  onFoldersSynced,
}) => {
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [customClientId, setCustomClientId] = useState(settings.twitch_client_id ?? "");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [autoSyncFollows, setAutoSyncFollows] = useState(true);
  const [starting, setStarting] = useState(false);
  const [deviceFlow, setDeviceFlow] = useState<DeviceAuthStart | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [webTokenInput, setWebTokenInput] = useState("");
  const [showManualToken, setShowManualToken] = useState(!isTauriDesktop());
  const [savingWebToken, setSavingWebToken] = useState(false);
  const [capturingCookie, setCapturingCookie] = useState(false);

  const pollTimerRef = useRef<number | null>(null);
  const autoSyncRef = useRef(autoSyncFollows);
  autoSyncRef.current = autoSyncFollows;

  useEffect(() => {
    let mounted = true;
    api
      .getAuthConfig()
      .then((cfg) => {
        if (!mounted) return;
        setAuthConfig(cfg);
        // Only reveal custom Client ID input automatically if no built-in or saved ID exists
        if (!cfg.one_click_ready) {
          setShowAdvanced(true);
        }
      })
      .catch(() => {
        if (mounted && !settings.twitch_client_id) {
          setShowAdvanced(true);
        }
      });
    return () => {
      mounted = false;
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
      }
    };
  }, [settings.twitch_client_id]);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const usingBundled = Boolean(
    authConfig?.has_bundled_client_id && !customClientId.trim()
  );
  const canStartLogin = Boolean(usingBundled || customClientId.trim());

  const handleStartDeviceFlow = async (forceBundled = false) => {
    setErrorMsg(null);
    setStarting(true);
    setStatusMsg("Starting Twitch sign-in…");
    const useBundled = forceBundled || usingBundled;
    const effectiveCustom = useBundled ? undefined : customClientId.trim() || undefined;

    try {
      const started = await api.startDeviceAuth(effectiveCustom, useBundled);
      if (useBundled) {
        setCustomClientId("");
      }
      setDeviceFlow(started);
      setStatusMsg(
        "Opened Twitch in your browser with the code pre-filled — click Activate & Authorize to finish."
      );
      // Immediately launch the user's real browser to the pre-filled activation URL
      openExternalUrl(started.verification_uri).catch(() => {});

      stopPolling();
      const intervalMs = Math.max(3, started.interval) * 1000;
      pollTimerRef.current = window.setInterval(async () => {
        try {
          const poll = await api.pollDeviceAuth(started.device_code, effectiveCustom);
          if (poll.status === "authorized" && poll.session) {
            stopPolling();
            setDeviceFlow(null);
            onSessionChange(poll.session);

            if (autoSyncRef.current) {
              setSyncing(true);
              setStatusMsg(
                `Connected as ${poll.session.display_name}! Importing followed channels…`
              );
              try {
                const res = await api.syncFollows();
                onFoldersSynced(res.folders, res.synced);
                setStatusMsg(
                  `Connected as ${poll.session.display_name} and imported ${res.synced} followed channels!`
                );
              } catch {
                setStatusMsg(
                  `Connected as ${poll.session.display_name}! You can sync followed channels anytime below.`
                );
              } finally {
                setSyncing(false);
              }
            } else {
              setStatusMsg("Connected to Twitch! You can now sync follows and send chat.");
            }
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
      setErrorMsg(err instanceof Error ? err.message : "Failed to start Twitch sign-in");
    } finally {
      setStarting(false);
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

  const handleSaveWebToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!webTokenInput.trim()) return;
    setSavingWebToken(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.saveWebAuthToken(webTokenInput.trim());
      onWebAuthChange(res);
      setWebTokenInput("");
      setStatusMsg(
        `Verified first-party session for @${res.login}${res.has_turbo ? " (Twitch Turbo detected!)" : ""}.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to verify auth-token");
    } finally {
      setSavingWebToken(false);
    }
  };

  const handleCaptureWebCookie = async () => {
    setCapturingCookie(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await captureTwitchWebCookie();
      onWebAuthChange(res);
      setStatusMsg(
        `Captured Twitch web session for @${res.login}${res.has_turbo ? " (Twitch Turbo detected!)" : ""}.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to capture Twitch cookie");
    } finally {
      setCapturingCookie(false);
    }
  };

  const handleClearWebAuth = async () => {
    setErrorMsg(null);
    try {
      const res = await api.clearWebAuthToken();
      onWebAuthChange(res);
      setStatusMsg("Cleared first-party Twitch web auth-token.");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to clear auth-token");
    }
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
            Twitch Account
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
                    @{session.login} · Auto-refreshing session
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                <button
                  className="pill-btn primary flex-1"
                  onClick={handleSyncFollows}
                  disabled={syncing}
                >
                  <RefreshCw size={13} className={syncing ? "spin" : ""} />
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
                  Your previous Twitch login for <strong>@{session.login}</strong> expired. Click
                  below to reconnect — your session will refresh automatically in the background.
                </div>
              )}

              <div style={{ fontSize: 12.5, color: "var(--ink-secondary)", lineHeight: 1.5 }}>
                Sign in through your real browser via official Twitch OAuth — unlocking followed
                channel sync, live chat messaging, and Watch Streak credit with zero embedded
                browser blocks.
              </div>

              <div className="panel-section">
                {!deviceFlow ? (
                  <>
                    <button
                      id="btn-connect-twitch-oneclick"
                      className="pill-btn primary"
                      style={{ height: 38, fontSize: 13.5, justifyContent: "center" }}
                      onClick={() => handleStartDeviceFlow(false)}
                      disabled={starting || !canStartLogin}
                    >
                      <ExternalLink size={14} />
                      {starting
                        ? "Connecting to Twitch…"
                        : session?.needs_reauth
                          ? "Reconnect with Twitch"
                          : "Connect with Twitch"}
                    </button>

                    <label className="points-toggle-row" style={{ marginTop: 2 }}>
                      <input
                        type="checkbox"
                        checked={autoSyncFollows}
                        onChange={(e) => setAutoSyncFollows(e.target.checked)}
                      />
                      <span>Automatically import followed channels after signing in</span>
                    </label>
                  </>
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
                      style={{ height: 34, justifyContent: "center" }}
                      onClick={() => openExternalUrl(deviceFlow.verification_uri)}
                    >
                      <ExternalLink size={13} />
                      Re-open Twitch Activation Page
                    </button>
                    <div style={{ fontSize: 11.5, color: "var(--ink-muted)", textAlign: "center" }}>
                      Waiting for Twitch authorization (checking every {deviceFlow.interval}s)…
                    </div>
                  </div>
                )}

                <div
                  style={{
                    borderTop: "1px solid var(--border-subtle)",
                    paddingTop: 8,
                    marginTop: 2,
                  }}
                >
                  <button
                    type="button"
                    className="auth-advanced-toggle"
                    onClick={() => setShowAdvanced((v) => !v)}
                  >
                    {showAdvanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>Advanced: Twitch Client ID</span>
                    {authConfig?.has_bundled_client_id && !customClientId.trim() && (
                      <span className="meta-chip matcha" style={{ marginLeft: "auto" }}>
                        <ShieldCheck size={11} />
                        Built-in ready
                      </span>
                    )}
                  </button>

                  {showAdvanced && (
                    <div className="form-field" style={{ marginTop: 10 }}>
                      {authConfig?.has_bundled_client_id ? (
                        <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                          This build already includes a pre-configured BentoStream Public Client ID.
                          Leave blank to use it, or paste your own below to override.
                        </div>
                      ) : (
                        <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                          Running a custom local build without{" "}
                          <code className="mono">BENTOSTREAM_TWITCH_CLIENT_ID</code>. Paste a Public
                          Client ID from{" "}
                          <a
                            href="https://dev.twitch.tv/console/apps"
                            target="_blank"
                            rel="noreferrer"
                            style={{ color: "var(--accent-vermilion)" }}
                          >
                            dev.twitch.tv/console/apps
                          </a>{" "}
                          (no client secret needed).
                        </div>
                      )}
                      <label className="form-label" htmlFor="twitch-client-id">
                        Custom Public Client ID {authConfig?.has_bundled_client_id ? "(optional)" : ""}
                      </label>
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          id="twitch-client-id"
                          className="text-input"
                          placeholder={
                            authConfig?.has_bundled_client_id
                              ? "Using built-in BentoStream Client ID"
                              : "Paste your Twitch Public Client ID"
                          }
                          value={customClientId}
                          onChange={(e) => setCustomClientId(e.target.value)}
                        />
                        {authConfig?.has_bundled_client_id && customClientId.trim() && (
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={() => setCustomClientId("")}
                            title="Revert to built-in Client ID"
                          >
                            Reset
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {/* Optional First-Party Web auth-token (Turbo, Sub-Only VODs, Auto-Claim Orbs, Drops) */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <KeyRound size={14} color="var(--accent-amber)" />
                Optional First-Party Web Session (auth-token)
              </span>
              {webAuth?.connected ? (
                <span className="meta-chip matcha">Connected</span>
              ) : (
                <span className="meta-chip">Optional</span>
              )}
            </div>

            {webAuth?.connected ? (
              <>
                <div style={{ fontSize: 12.5, color: "var(--ink-primary)", fontWeight: 600 }}>
                  Signed in as @{webAuth.login}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {webAuth.has_turbo && (
                    <span className="meta-chip amber">
                      <Crown size={11} /> Twitch Turbo Ad-Free
                    </span>
                  )}
                  {webAuth.has_prime && <span className="meta-chip matcha">Prime</span>}
                  <span className="meta-chip matcha">Sub-Only VODs ✓</span>
                  <span className="meta-chip matcha">Auto-Claim +50 Orbs ✓</span>
                  <span className="meta-chip matcha">Drops Inventory ✓</span>
                </div>
                <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                  <button className="pill-btn" onClick={handleClearWebAuth}>
                    <LogOut size={12} />
                    Remove Web Session
                  </button>
                </div>
              </>
            ) : (
              <>
                <div style={{ fontSize: 12, color: "var(--ink-secondary)", lineHeight: 1.5 }}>
                  Unlocks native <strong>Twitch Turbo</strong> ad-free streams,{" "}
                  <strong>subscriber-only VODs</strong>, background{" "}
                  <strong>+50 Channel Points auto-claim</strong> &amp; balances leaderboard, and{" "}
                  <strong>Drops Inventory / Auto-Claim</strong>. Stored locally on your machine with
                  owner-only permissions (<code>0600</code>) and never sent to third parties.
                </div>

                {isTauriDesktop() && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="pill-btn primary"
                      onClick={handleCaptureWebCookie}
                      disabled={capturingCookie}
                    >
                      <Sparkles size={13} />
                      {capturingCookie
                        ? "Reading Twitch Session…"
                        : "Capture from Docked Twitch Panel"}
                    </button>
                    <button
                      type="button"
                      className="pill-btn"
                      onClick={() => openTwitchRewardsPanel("twitch").catch(() => {})}
                      title="Open Twitch web window so you can sign in once, then click Capture"
                    >
                      <ExternalLink size={12} />
                      Open Twitch Sign-In
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  className="auth-advanced-toggle"
                  onClick={() => setShowManualToken((v) => !v)}
                >
                  {showManualToken ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>Paste Twitch auth-token cookie manually</span>
                </button>

                {showManualToken && (
                  <form
                    onSubmit={handleSaveWebToken}
                    style={{ display: "flex", flexDirection: "column", gap: 8 }}
                  >
                    <div style={{ fontSize: 11.5, color: "var(--ink-muted)", lineHeight: 1.45 }}>
                      In your browser on <code>twitch.tv</code>, open DevTools → Application →
                      Cookies → copy the <code>auth-token</code> value (30 chars) and paste below.
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        id="input-web-auth-token"
                        type="password"
                        autoComplete="off"
                        className="text-input"
                        placeholder="Paste Twitch auth-token cookie…"
                        value={webTokenInput}
                        onChange={(e) => setWebTokenInput(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="pill-btn primary"
                        disabled={savingWebToken || !webTokenInput.trim()}
                      >
                        {savingWebToken ? "Verifying…" : "Verify & Save"}
                      </button>
                    </div>
                  </form>
                )}
              </>
            )}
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
