import React, { useState } from "react";
import {
  Bell,
  BellRing,
  Check,
  Radio,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import type { AppSettings, FolderStore } from "../types";
import { folderColorHex } from "../utils/format";
import {
  fireDesktopNotification,
  playLiveChime,
  requestDesktopNotificationPermission,
} from "../utils/notifications";

interface AlertsSettingsModalProps {
  settings: AppSettings;
  folderStore: FolderStore;
  onClose: () => void;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onTestInAppBanner: () => void;
}

export const AlertsSettingsModal: React.FC<AlertsSettingsModalProps> = ({
  settings,
  folderStore,
  onClose,
  onSaveSettings,
  onTestInAppBanner,
}) => {
  const [saving, setSaving] = useState(false);
  const [permState, setPermState] = useState<string>(() =>
    typeof window !== "undefined" && "Notification" in window
      ? Notification.permission
      : "unsupported"
  );
  const [feedback, setFeedback] = useState<string | null>(null);

  const patch = async (partial: Partial<AppSettings>) => {
    setSaving(true);
    try {
      await onSaveSettings({ ...settings, ...partial });
    } finally {
      setSaving(false);
    }
  };

  const toggleFolderFilter = async (folderId: string) => {
    const cur = settings.live_notifications_folders ?? [];
    const next = cur.includes(folderId)
      ? cur.filter((id) => id !== folderId)
      : [...cur, folderId];
    await patch({ live_notifications_folders: next });
  };

  const handleRequestPermission = async () => {
    const res = await requestDesktopNotificationPermission();
    setPermState(res);
    if (res === "granted") {
      setFeedback("Desktop notification permission granted!");
    } else if (res === "denied") {
      setFeedback("Desktop notifications are blocked by your OS/browser — in-app banners will still appear.");
    }
  };

  const handleTestNotification = async () => {
    if (settings.live_notifications_sound) {
      playLiveChime();
    }
    if (permState === "default") {
      const res = await requestDesktopNotificationPermission();
      setPermState(res);
    }
    await fireDesktopNotification({
      title: "BentoStream · Test Live Alert",
      body: "Live-now desktop notifications & chimes are ready!",
    });
    onTestInAppBanner();
    setFeedback("Triggered a test live-now notification!");
  };

  const allFoldersSelected = (settings.live_notifications_folders?.length ?? 0) === 0;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card compact"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Live Alerts, Auto-Switch & Low Latency Settings"
      >
        <div className="modal-header">
          <h2>
            <BellRing size={18} color="var(--accent-vermilion)" />
            Live Alerts, Auto-Switch &amp; Latency
          </h2>
          <button className="icon-btn" onClick={onClose} title="Close">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {feedback && <div className="notice-banner success">{feedback}</div>}

          {/* Section 1: Live-Now Desktop Notifications */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Bell size={14} color="var(--accent-vermilion)" />
                Live-Now Desktop Notifications
              </span>
              <span
                className={`meta-chip mono ${
                  permState === "granted"
                    ? "matcha"
                    : permState === "denied"
                      ? "vermilion"
                      : "amber"
                }`}
              >
                OS: {permState}
              </span>
            </div>

            <label className="points-toggle-row">
              <input
                type="checkbox"
                checked={settings.live_notifications_enabled}
                disabled={saving}
                onChange={() =>
                  patch({ live_notifications_enabled: !settings.live_notifications_enabled })
                }
              />
              <span>
                Notify instantly when tracked streamers go live via real-time PubSub (skips
                already-live channels on startup)
              </span>
            </label>

            <label className="points-toggle-row">
              <input
                type="checkbox"
                checked={settings.mention_notifications_enabled}
                disabled={saving}
                onChange={() =>
                  patch({
                    mention_notifications_enabled: !settings.mention_notifications_enabled,
                  })
                }
              />
              <span>
                Alert when someone <code>@mentions</code> you in an unfocused Bento stream chat or
                while BentoStream is in the background
              </span>
            </label>

            <label className="points-toggle-row">
              <input
                type="checkbox"
                checked={settings.live_notifications_sound}
                disabled={
                  saving ||
                  (!settings.live_notifications_enabled && !settings.mention_notifications_enabled)
                }
                onChange={() =>
                  patch({ live_notifications_sound: !settings.live_notifications_sound })
                }
              />
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <Volume2 size={12} color="var(--ink-muted)" />
                Play a gentle two-tone chime on live &amp; mention alerts
              </span>
            </label>

            <div className="form-field" style={{ marginTop: 4 }}>
              <span className="form-label">Notify for folders</span>
              <div className="folder-filter-pills">
                <button
                  type="button"
                  className={`folder-filter-pill ${allFoldersSelected ? "active" : ""}`}
                  onClick={() => patch({ live_notifications_folders: [] })}
                  disabled={saving}
                >
                  {allFoldersSelected && <Check size={11} />}
                  All Tracked
                </button>
                {folderStore.folders.map((folder) => {
                  const selected = settings.live_notifications_folders?.includes(folder.id);
                  return (
                    <button
                      key={folder.id}
                      type="button"
                      className={`folder-filter-pill ${selected ? "active" : ""}`}
                      onClick={() => toggleFolderFilter(folder.id)}
                      disabled={saving}
                    >
                      <span
                        className="folder-dot"
                        style={{ backgroundColor: folderColorHex(folder.color) }}
                      />
                      {folder.name}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className={`folder-filter-pill ${
                    settings.live_notifications_folders?.includes("__unfiled__") ? "active" : ""
                  }`}
                  onClick={() => toggleFolderFilter("__unfiled__")}
                  disabled={saving}
                >
                  <span className="folder-dot" style={{ backgroundColor: "var(--accent-slate)" }} />
                  Unfiled
                </button>
              </div>
            </div>

            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              {permState === "default" && (
                <button className="pill-btn primary" onClick={handleRequestPermission}>
                  Enable OS Notifications
                </button>
              )}
              <button className="pill-btn" onClick={handleTestNotification}>
                <BellRing size={12} />
                Send Test Alert
              </button>
            </div>
          </div>

          {/* Section 2: Auto-Switch & Raid Follow */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Radio size={14} color="var(--accent-amber)" />
                Auto-Switch &amp; Outgoing Raid Follow
              </span>
              <span className="meta-chip mono">Real-Time PubSub · 8s</span>
            </div>

            <label className="points-toggle-row">
              <input
                type="checkbox"
                checked={settings.auto_follow_raids}
                disabled={saving}
                onChange={() => patch({ auto_follow_raids: !settings.auto_follow_raids })}
              />
              <span>
                Follow outgoing Twitch raids automatically &amp; send <code>JoinRaid</code> for the{" "}
                <strong>+250</strong> Raid Channel Points bonus (when Web Session is connected)
              </span>
            </label>

            <label className="points-toggle-row">
              <input
                type="checkbox"
                checked={settings.auto_switch_on_offline}
                disabled={saving}
                onChange={() =>
                  patch({ auto_switch_on_offline: !settings.auto_switch_on_offline })
                }
              />
              <span>
                Auto-switch instantly on <code>stream-down</code> to the top live streamer in the
                same folder (or tracked list) when the current stream ends
              </span>
            </label>
          </div>

          {/* Section 3: Low-Latency HLS Streaming */}
          <div className="panel-section">
            <div className="panel-section-title">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Zap size={14} color="var(--accent-matcha)" />
                Low-Latency HLS Streaming
              </span>
              <span
                className={`meta-chip mono ${
                  settings.low_latency ? "matcha" : ""
                }`}
              >
                {settings.low_latency
                  ? settings.ll_parts_origin
                    ? "~2s · CMAF Parts"
                    : "~4s · Stable"
                  : "Standard"}
              </span>
            </div>

            <label className="points-toggle-row">
              <input
                type="checkbox"
                checked={settings.low_latency}
                disabled={saving}
                onChange={() =>
                  patch({ low_latency: !settings.low_latency, prefetch_low_latency: false })
                }
              />
              <span>
                Enable low-latency Twitch streams (<code>fast_bread=true</code>) with smooth
                playback-rate sync (~3.8–5s baseline on all channels, no mid-stream seeks)
              </span>
            </label>

            <label
              className="points-toggle-row"
              style={{
                paddingLeft: 18,
                opacity: settings.low_latency ? 1 : 0.55,
              }}
            >
              <input
                type="checkbox"
                checked={settings.ll_parts_origin}
                disabled={saving || !settings.low_latency}
                onChange={() =>
                  patch({
                    ll_parts_origin: !settings.ll_parts_origin,
                    prefetch_low_latency: false,
                  })
                }
              />
              <span>
                <strong>Ultra Low-Latency Parts Origin (~1.8–2.5s)</strong> — splits live CMAF
                streams locally into ~105ms parts in a bounded RAM ring buffer (~4–6 MB/stream, 0 MB
                when sleeping/closed), with automatic fallback for MPEG-TS channels &amp; ad breaks
              </span>
            </label>
          </div>
        </div>
      </div>
    </div>
  );
};
