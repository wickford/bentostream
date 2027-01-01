import type { ChannelStatus, FolderStore } from "../types";
import { sendNativeDesktopNotification } from "../api/client";

/**
 * Plays a gentle, non-intrusive two-tone chime using the browser Web Audio API.
 * Safe to invoke even if audio autoplay is restricted (silently catches errors).
 */
export function playLiveChime(): void {
  if (typeof window === "undefined") return;
  try {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const notes = [523.25, 659.25]; // C5 -> E5 soft chime
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.11);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.075, now + idx * 0.11 + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.11);
      osc.stop(now + idx * 0.11 + 0.26);
    });

    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 650);
  } catch {
    // ignore audio restrictions
  }
}

export async function requestDesktopNotificationPermission(): Promise<NotificationPermission | "unsupported"> {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }
  if (Notification.permission === "granted" || Notification.permission === "denied") {
    return Notification.permission;
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/**
 * Fires an OS-level desktop notification (via native Tauri bridge on Linux or Web Notification API
 * on Windows WebView2 / browsers), gracefully skipping if permission wasn't granted.
 */
export async function fireDesktopNotification(opts: {
  title: string;
  body: string;
  icon?: string | null;
  onClick?: () => void;
}): Promise<boolean> {
  // Prefer native Linux notify-send in Tauri desktop if available
  const nativeSent = await sendNativeDesktopNotification(opts.title, opts.body);
  if (nativeSent) return true;

  if (typeof window === "undefined" || !("Notification" in window)) {
    return false;
  }
  if (Notification.permission !== "granted") {
    return false;
  }
  try {
    const n = new Notification(opts.title, {
      body: opts.body,
      icon: opts.icon ?? undefined,
      silent: true,
    });
    if (opts.onClick) {
      n.onclick = () => {
        try {
          window.focus();
        } catch {
          // ignore
        }
        opts.onClick?.();
        n.close();
      };
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the folder ID containing `login` (or `"__unfiled__"` if in unfiled_channels, or `null`).
 */
export function findChannelFolderId(store: FolderStore | null, login: string): string | null {
  if (!store) return null;
  const clean = login.trim().toLowerCase();
  for (const folder of store.folders) {
    if (folder.channels.some((c) => c.toLowerCase() === clean)) {
      return folder.id;
    }
  }
  if (store.unfiled_channels.some((c) => c.toLowerCase() === clean)) {
    return "__unfiled__";
  }
  return null;
}

/**
 * Checks whether `login` is eligible for live-now notifications given the user's folder filter
 * (`live_notifications_folders`: empty array means all tracked folders + unfiled).
 */
export function shouldNotifyForChannel(
  store: FolderStore | null,
  allowedFolderIds: string[],
  login: string
): boolean {
  if (!allowedFolderIds || allowedFolderIds.length === 0) {
    return true;
  }
  const folderId = findChannelFolderId(store, login);
  if (!folderId) return false;
  return allowedFolderIds.includes(folderId);
}

/**
 * Picks the best fallback live streamer when `endedLogin` goes offline:
 * 1. Highest-viewer live streamer in the SAME Bento folder (not already open)
 * 2. Highest-viewer live tracked streamer in ANY folder / unfiled (not already open)
 */
export function pickAutoSwitchCandidate(
  endedLogin: string,
  folders: FolderStore | null,
  channelMap: Record<string, ChannelStatus>,
  currentlyOpenLogins: string[]
): ChannelStatus | null {
  const ended = endedLogin.trim().toLowerCase();
  const excluded = new Set(currentlyOpenLogins.map((c) => c.trim().toLowerCase()));
  excluded.add(ended);

  const byViewersDesc = (a: ChannelStatus, b: ChannelStatus) =>
    (b.stream?.viewers_count ?? 0) - (a.stream?.viewers_count ?? 0);

  if (folders) {
    const sameFolder = folders.folders.find((f) =>
      f.channels.some((c) => c.toLowerCase() === ended)
    );
    if (sameFolder) {
      const sameFolderLive = sameFolder.channels
        .map((c) => channelMap[c.toLowerCase()])
        .filter((s): s is ChannelStatus => Boolean(s && s.is_live && !excluded.has(s.login.toLowerCase())))
        .sort(byViewersDesc);
      if (sameFolderLive.length > 0) {
        return sameFolderLive[0];
      }
    }
  }

  const anyLive = Object.values(channelMap)
    .filter((s) => s.is_live && !excluded.has(s.login.toLowerCase()))
    .sort(byViewersDesc);

  return anyLive[0] ?? null;
}
