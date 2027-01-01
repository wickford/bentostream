import type { StrategyKind } from "../types";

export const FOLDER_COLORS: Record<string, string> = {
  vermilion: "#e85d4a",
  amber: "#f0a738",
  matcha: "#3ecf8e",
  cobalt: "#4c96eb",
  coral: "#e47996",
  slate: "#828e9f",
};

export function folderColorHex(color: string): string {
  return FOLDER_COLORS[color] ?? FOLDER_COLORS.vermilion;
}

export function formatViewers(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 10_000) return `${(count / 1_000).toFixed(1)}K`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

export function formatUptime(startedAt: string): string {
  if (!startedAt) return "";
  const diffMs = Date.now() - new Date(startedAt).getTime();
  if (Number.isNaN(diffMs) || diffMs < 0) return "";
  const mins = Math.floor(diffMs / 60_000);
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs > 0) return `${hrs}h ${remMins}m`;
  return `${remMins}m`;
}

export function strategyLabel(strategy: StrategyKind): string {
  switch (strategy) {
    case "auto_failover":
      return "Auto Failover";
    case "local_hls_strip":
      return "Local HLS Strip";
    case "gql_client_spoof":
      return "GQL Clean Token";
    case "external_ttv_proxy":
      return "External Proxy";
    case "passthrough":
      return "Passthrough";
  }
}

export function formatDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

export function formatRelativeDate(iso: string): string {
  if (!iso) return "";
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(months / 12)}y ago`;
}
