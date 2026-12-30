import React, { useMemo, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Compass,
  Eye,
  EyeOff,
  FolderPlus,
  LayoutGrid,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserCircle,
  X,
} from "lucide-react";
import type {
  AdblockStatusResponse,
  ChannelStatus,
  Folder,
  FolderStore,
  PublicAuthSession,
} from "../types";
import { folderColorHex, formatViewers, strategyLabel } from "../utils/format";

interface SidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  folderStore: FolderStore;
  channelMap: Record<string, ChannelStatus>;
  activeChannels: string[];
  focusedChannel: string | null;
  showingDiscover: boolean;
  refreshing: boolean;
  authSession: PublicAuthSession | null;
  adblockStatus: AdblockStatusResponse | null;
  onSelectChannel: (login: string) => void;
  onAddToMultiView: (login: string) => void;
  onOpenDiscover: () => void;
  onRefreshLive: () => void;
  onToggleFolderCollapse: (folder: Folder) => void;
  onMoveChannel: (login: string, targetFolderId: string | null) => void;
  onRemoveChannel: (login: string) => void;
  onToggleShowOffline: () => void;
  onOpenCreateFolder: () => void;
  onOpenEditFolder: (folder: Folder) => void;
  onDeleteFolder: (folder: Folder) => void;
  onOpenAddChannel: (defaultFolderId?: string | null) => void;
  onOpenBackupModal: () => void;
  onOpenAdblockModal: () => void;
  onOpenAuthModal: () => void;
  onOpenDiagnosticsModal: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  collapsed,
  onToggleCollapse,
  folderStore,
  channelMap,
  activeChannels,
  focusedChannel,
  showingDiscover,
  refreshing,
  authSession,
  adblockStatus,
  onSelectChannel,
  onAddToMultiView,
  onOpenDiscover,
  onRefreshLive,
  onToggleFolderCollapse,
  onMoveChannel,
  onRemoveChannel,
  onToggleShowOffline,
  onOpenCreateFolder,
  onOpenEditFolder,
  onDeleteFolder,
  onOpenAddChannel,
  onOpenBackupModal,
  onOpenAdblockModal,
  onOpenAuthModal,
  onOpenDiagnosticsModal,
}) => {
  const [filterText, setFilterText] = useState("");
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null);

  const allTrackedLogins = useMemo(() => {
    const set = new Set<string>();
    for (const f of folderStore.folders) {
      for (const ch of f.channels) set.add(ch);
    }
    for (const ch of folderStore.unfiled_channels) set.add(ch);
    return Array.from(set);
  }, [folderStore]);

  const totalLive = useMemo(() => {
    return allTrackedLogins.filter((l) => channelMap[l]?.is_live).length;
  }, [allTrackedLogins, channelMap]);

  const sortChannels = (logins: string[]) => {
    const q = filterText.trim().toLowerCase();
    return logins
      .filter((login) => {
        const info = channelMap[login];
        if (!folderStore.show_offline && info && !info.is_live) return false;
        if (!q) return true;
        return (
          login.includes(q) ||
          (info?.display_name.toLowerCase().includes(q) ?? false) ||
          (info?.stream?.game_name.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => {
        const ia = channelMap[a];
        const ib = channelMap[b];
        const liveDiff = Number(Boolean(ib?.is_live)) - Number(Boolean(ia?.is_live));
        if (liveDiff !== 0) return liveDiff;
        return (ib?.stream?.viewers_count ?? 0) - (ia?.stream?.viewers_count ?? 0);
      });
  };

  const handleDragStart = (e: React.DragEvent, login: string) => {
    e.dataTransfer.setData("text/plain", login);
    e.dataTransfer.effectAllowed = "move";
  };

  const handleDropOnTarget = (e: React.DragEvent, targetFolderId: string | null) => {
    e.preventDefault();
    setDragOverTarget(null);
    const login = e.dataTransfer.getData("text/plain");
    if (login) {
      onMoveChannel(login, targetFolderId);
    }
  };

  if (collapsed) {
    const liveLogins = sortChannels(allTrackedLogins).filter((l) => channelMap[l]?.is_live);
    return (
      <aside className="sidebar" aria-label="Collapsed Bento sidebar">
        <div className="sidebar-header" style={{ justifyContent: "center" }}>
          <button
            id="btn-expand-sidebar"
            className="icon-btn"
            onClick={onToggleCollapse}
            title="Expand sidebar"
          >
            <PanelLeftOpen size={17} />
          </button>
        </div>
        <div className="sidebar-collapsed-rail">
          <button
            className={`icon-btn ${showingDiscover ? "active" : ""}`}
            onClick={onOpenDiscover}
            title="Discover Live"
          >
            <Compass size={17} />
          </button>
          {liveLogins.map((login) => {
            const info = channelMap[login];
            return (
              <button
                key={login}
                className="avatar-wrap"
                onClick={() => onSelectChannel(login)}
                title={`${info?.display_name ?? login} — ${info?.stream?.game_name ?? "Live"}`}
              >
                {info?.profile_image_url ? (
                  <img
                    className="avatar-img live"
                    src={info.profile_image_url}
                    alt={info.display_name}
                  />
                ) : (
                  <span className="avatar-fallback">{login[0]}</span>
                )}
                <span className="live-indicator-dot" />
              </button>
            );
          })}
        </div>
        <div className="sidebar-footer" style={{ alignItems: "center" }}>
          <button className="icon-btn" onClick={onOpenAdblockModal} title="Ad-Block Shield">
            <ShieldCheck size={17} color="var(--accent-matcha)" />
          </button>
          <button className="icon-btn" onClick={onOpenDiagnosticsModal} title="Diagnostics">
            <Activity size={17} />
          </button>
        </div>
      </aside>
    );
  }

  const renderChannelRow = (login: string) => {
    const info = channelMap[login];
    const isLive = Boolean(info?.is_live);
    const isFocused = focusedChannel === login && !showingDiscover;
    const inMulti = activeChannels.includes(login);

    return (
      <div
        key={login}
        className={`channel-row ${isFocused ? "active" : ""} ${!isLive ? "offline" : ""}`}
        draggable
        onDragStart={(e) => handleDragStart(e, login)}
        onClick={() => onSelectChannel(login)}
        title={
          isLive && info?.stream
            ? `${info.display_name} • ${info.stream.game_name}\n${info.stream.title}`
            : `${info?.display_name ?? login} (Offline) — drag to organize`
        }
      >
        <div className="avatar-wrap">
          {info?.profile_image_url ? (
            <img
              className={`avatar-img ${isLive ? "live" : ""}`}
              src={info.profile_image_url}
              alt={info.display_name}
            />
          ) : (
            <span className="avatar-fallback">{login[0]}</span>
          )}
          {isLive && <span className="live-indicator-dot" />}
        </div>

        <div className="channel-meta">
          <div className="channel-top">
            <span className="channel-name">{info?.display_name ?? login}</span>
            {isLive && info?.stream && (
              <span className="channel-viewers">{formatViewers(info.stream.viewers_count)}</span>
            )}
          </div>
          <span className="channel-game">
            {isLive ? info?.stream?.game_name ?? "Live" : "Offline"}
          </span>
        </div>

        <div className="channel-hover-actions" onClick={(e) => e.stopPropagation()}>
          {isLive && (
            <button
              className={`icon-btn ${inMulti ? "active" : ""}`}
              style={{ width: 22, height: 22 }}
              onClick={() => onAddToMultiView(login)}
              title={inMulti ? "In Bento grid" : "Add to Bento multi-view"}
            >
              <LayoutGrid size={12} />
            </button>
          )}
          <button
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            onClick={() => onRemoveChannel(login)}
            title="Remove channel"
          >
            <X size={12} />
          </button>
        </div>
      </div>
    );
  };

  const unfiledVisible = sortChannels(folderStore.unfiled_channels);
  const blockedTotal =
    (adblockStatus?.stats.ad_segments_stripped ?? 0) +
    (adblockStatus?.stats.backup_swaps ?? 0);

  return (
    <aside className="sidebar" aria-label="BentoStream folder sidebar">
      <div className="sidebar-header">
        <div className="brand-lockup">
          <img className="brand-mark" src="/favicon.png" alt="BentoStream" />
          <span className="brand-title">BentoStream</span>
          <span className="brand-badge">{totalLive} live</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          <button
            id="btn-refresh-live"
            className="icon-btn"
            onClick={onRefreshLive}
            title="Refresh live channels"
          >
            <RefreshCw size={14} className={refreshing ? "spin" : ""} />
          </button>
          <button
            id="btn-collapse-sidebar"
            className="icon-btn"
            onClick={onToggleCollapse}
            title="Collapse sidebar"
          >
            <PanelLeftClose size={15} />
          </button>
        </div>
      </div>

      <div className="sidebar-controls">
        <div className="search-box">
          <Search size={13} />
          <input
            id="sidebar-filter-input"
            className="search-input"
            placeholder="Filter folders & streamers..."
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </div>
        <div className="sidebar-quick-actions">
          <button
            id="btn-discover-nav"
            className={`pill-btn flex-1 ${showingDiscover ? "active" : ""}`}
            onClick={onOpenDiscover}
          >
            <Compass size={13} />
            Discover
          </button>
          <button
            id="btn-new-folder"
            className="pill-btn"
            onClick={onOpenCreateFolder}
            title="Create new Bento folder"
          >
            <FolderPlus size={13} />
            Folder
          </button>
          <button
            id="btn-add-channel"
            className="pill-btn"
            onClick={() => onOpenAddChannel(null)}
            title="Add streamer"
          >
            <Plus size={13} />
          </button>
          <button
            id="btn-toggle-offline"
            className={`icon-btn ${folderStore.show_offline ? "" : "active"}`}
            onClick={onToggleShowOffline}
            title={folderStore.show_offline ? "Hide offline channels" : "Show offline channels"}
          >
            {folderStore.show_offline ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
        </div>
      </div>

      <div className="folder-scroll">
        {folderStore.folders.map((folder) => {
          const visible = sortChannels(folder.channels);
          const liveInFolder = folder.channels.filter((l) => channelMap[l]?.is_live).length;
          return (
            <div
              key={folder.id}
              className={`folder-group ${dragOverTarget === folder.id ? "drag-over" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOverTarget(folder.id);
              }}
              onDragLeave={() => setDragOverTarget(null)}
              onDrop={(e) => handleDropOnTarget(e, folder.id)}
            >
              <div
                className="folder-header"
                onClick={() => onToggleFolderCollapse(folder)}
              >
                <span className="folder-chevron">
                  {folder.collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                </span>
                <span
                  className="folder-dot"
                  style={{ backgroundColor: folderColorHex(folder.color) }}
                />
                <span className="folder-name">{folder.name}</span>
                <span className={`folder-count ${liveInFolder > 0 ? "has-live" : ""}`}>
                  {liveInFolder}/{folder.channels.length}
                </span>
                <div className="folder-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    className="icon-btn"
                    style={{ width: 20, height: 20 }}
                    onClick={() => onOpenAddChannel(folder.id)}
                    title="Add streamer to folder"
                  >
                    <Plus size={12} />
                  </button>
                  <button
                    className="icon-btn"
                    style={{ width: 20, height: 20 }}
                    onClick={() => onOpenEditFolder(folder)}
                    title="Edit folder"
                  >
                    <Pencil size={11} />
                  </button>
                  <button
                    className="icon-btn"
                    style={{ width: 20, height: 20 }}
                    onClick={() => onDeleteFolder(folder)}
                    title="Delete folder (channels move to Unfiled)"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>

              {!folder.collapsed && (
                <div className="folder-channels">
                  {visible.length === 0 ? (
                    <div className="folder-empty">
                      {folder.channels.length === 0
                        ? "Drag streamers here"
                        : "No matching live channels"}
                    </div>
                  ) : (
                    visible.map(renderChannelRow)
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* Unfiled drop zone */}
        <div
          className={`folder-group ${dragOverTarget === "__unfiled" ? "drag-over" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOverTarget("__unfiled");
          }}
          onDragLeave={() => setDragOverTarget(null)}
          onDrop={(e) => handleDropOnTarget(e, null)}
        >
          <div className="folder-header" style={{ cursor: "default" }}>
            <span className="folder-dot" style={{ backgroundColor: "var(--accent-slate)" }} />
            <span className="folder-name" style={{ color: "var(--ink-secondary)" }}>
              Unfiled
            </span>
            <span className="folder-count">{folderStore.unfiled_channels.length}</span>
          </div>
          <div className="folder-channels">
            {unfiledVisible.length === 0 ? (
              <div className="folder-empty">Drop here to unfile</div>
            ) : (
              unfiledVisible.map(renderChannelRow)
            )}
          </div>
        </div>
      </div>

      <div className="sidebar-footer">
        <button
          id="btn-adblock-shield"
          className="shield-strip"
          onClick={onOpenAdblockModal}
        >
          <div className="shield-strip-left">
            <ShieldCheck size={17} color="var(--accent-matcha)" />
            <div style={{ minWidth: 0 }}>
              <span className="shield-title">
                Ad Shield ·{" "}
                {adblockStatus ? strategyLabel(adblockStatus.stats.active_strategy) : "Active"}
              </span>
              <span className="shield-sub">
                v{adblockStatus?.status.version ?? "local"} · {blockedTotal} blocked
              </span>
            </div>
          </div>
        </button>

        <div className="footer-row">
          <button
            id="btn-auth-account"
            className="pill-btn flex-1"
            onClick={onOpenAuthModal}
          >
            {authSession ? (
              <>
                <UserCheck size={13} color="var(--accent-matcha)" />
                {authSession.display_name}
              </>
            ) : (
              <>
                <UserCircle size={13} />
                Connect Twitch
              </>
            )}
          </button>
          <button
            id="btn-backup-folders"
            className="pill-btn"
            onClick={onOpenBackupModal}
            title="Import / Export folders JSON"
          >
            Backup
          </button>
          <button
            id="btn-diagnostics-lab"
            className="icon-btn"
            onClick={onOpenDiagnosticsModal}
            title="Phase 0 Diagnostics & Codec Lab"
          >
            <Activity size={15} />
          </button>
        </div>
      </div>
    </aside>
  );
};
