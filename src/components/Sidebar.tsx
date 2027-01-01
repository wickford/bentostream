import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  Eye,
  EyeOff,
  FolderInput,
  FolderPlus,
  Gift,
  GripVertical,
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
  Users,
  X,
} from "lucide-react";
import type {
  AdblockStatusResponse,
  ChannelStatus,
  Folder,
  FolderStore,
  PublicAuthSession,
} from "../types";
import { folderColorHex, formatUptime, formatViewers, strategyLabel } from "../utils/format";

interface SidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  folderStore: FolderStore;
  channelMap: Record<string, ChannelStatus>;
  activeChannels: string[];
  focusedChannel: string | null;
  archiveChannel?: string | null;
  showingDiscover: boolean;
  refreshing: boolean;
  authSession: PublicAuthSession | null;
  adblockStatus: AdblockStatusResponse | null;
  claimableDropsCount?: number;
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
  onOpenDropsModal: () => void;
  onOpenAlertsModal: () => void;
}

interface PointerDragState {
  login: string;
  displayName: string;
  avatarUrl: string | null;
  sourceFolderId: string | null;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
}

interface MoveMenuState {
  login: string;
  sourceFolderId: string | null;
  x: number;
  y: number;
}

interface HoverPreviewState {
  login: string;
  top: number;
  left: number;
}

const DRAG_THRESHOLD_PX = 6;

export const Sidebar: React.FC<SidebarProps> = ({
  collapsed,
  onToggleCollapse,
  folderStore,
  channelMap,
  activeChannels,
  focusedChannel,
  archiveChannel = null,
  showingDiscover,
  refreshing,
  authSession,
  adblockStatus,
  claimableDropsCount = 0,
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
  onOpenDropsModal,
  onOpenAlertsModal,
}) => {
  const [filterText, setFilterText] = useState("");
  const [dragState, setDragState] = useState<PointerDragState | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null);
  const [moveMenu, setMoveMenu] = useState<MoveMenuState | null>(null);
  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState | null>(null);

  const folderScrollRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<PointerDragState | null>(null);
  const dragOverRef = useRef<string | null>(null);
  const suppressClickUntilRef = useRef<number>(0);
  const hoverTimerRef = useRef<number | null>(null);

  dragStateRef.current = dragState;
  dragOverRef.current = dragOverTarget;

  const clearHoverPreview = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setHoverPreview(null);
  };

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (collapsed || dragState?.active || moveMenu) {
      clearHoverPreview();
    }
  }, [collapsed, dragState?.active, moveMenu]);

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

  const dragTargetName = useMemo(() => {
    if (!dragOverTarget) return null;
    if (dragOverTarget === "__unfiled") return "Unfiled";
    return folderStore.folders.find((f) => f.id === dragOverTarget)?.name ?? null;
  }, [dragOverTarget, folderStore.folders]);

  // Close quick-move menu on outside click or Escape
  useEffect(() => {
    if (!moveMenu) return;
    const handleOutside = () => setMoveMenu(null);
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoveMenu(null);
    };
    window.addEventListener("pointerdown", handleOutside);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", handleOutside);
      window.removeEventListener("keydown", handleKey);
    };
  }, [moveMenu]);

  // Pointer-event drag-and-drop (immune to Windows WebView2 native DnD interception)
  useEffect(() => {
    if (!dragState) return;

    const findDropTarget = (clientX: number, clientY: number): string | null => {
      const el = document.elementFromPoint(clientX, clientY);
      const dropZone = el?.closest?.("[data-drop-folder-id]") as HTMLElement | null;
      return dropZone?.dataset.dropFolderId ?? null;
    };

    let autoScrollRaf: number | null = null;
    const tickAutoScroll = () => {
      const cur = dragStateRef.current;
      const scroller = folderScrollRef.current;
      if (cur?.active && scroller) {
        const rect = scroller.getBoundingClientRect();
        const edge = 44;
        if (cur.y < rect.top + edge) {
          scroller.scrollTop -= 9;
        } else if (cur.y > rect.bottom - edge) {
          scroller.scrollTop += 9;
        }
        autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      const cur = dragStateRef.current;
      if (!cur) return;

      const dx = e.clientX - cur.startX;
      const dy = e.clientY - cur.startY;
      const isNowActive = cur.active || Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX;

      if (isNowActive && !cur.active) {
        document.body.classList.add("bento-dragging");
        autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);
      }

      const next: PointerDragState = {
        ...cur,
        x: e.clientX,
        y: e.clientY,
        active: isNowActive,
      };
      dragStateRef.current = next;
      setDragState(next);

      if (isNowActive) {
        const target = findDropTarget(e.clientX, e.clientY);
        if (target !== dragOverRef.current) {
          dragOverRef.current = target;
          setDragOverTarget(target);
        }
      }
    };

    const finishDrag = (commitDrop: boolean, clientX: number, clientY: number) => {
      if (autoScrollRaf !== null) {
        window.cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
      }
      document.body.classList.remove("bento-dragging");

      const cur = dragStateRef.current;
      if (cur?.active) {
        suppressClickUntilRef.current = Date.now() + 250;
        if (commitDrop) {
          const rawTarget = findDropTarget(clientX, clientY) ?? dragOverRef.current;
          if (rawTarget) {
            const targetFolderId = rawTarget === "__unfiled" ? null : rawTarget;
            if (targetFolderId !== cur.sourceFolderId) {
              onMoveChannel(cur.login, targetFolderId);
            }
          }
        }
      }

      dragStateRef.current = null;
      dragOverRef.current = null;
      setDragState(null);
      setDragOverTarget(null);
    };

    const handlePointerUp = (e: PointerEvent) => finishDrag(true, e.clientX, e.clientY);
    const handlePointerCancel = (e: PointerEvent) => finishDrag(false, e.clientX, e.clientY);

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    return () => {
      if (autoScrollRaf !== null) window.cancelAnimationFrame(autoScrollRaf);
      document.body.classList.remove("bento-dragging");
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
    };
  }, [Boolean(dragState), onMoveChannel]);

  const startChannelPointerDrag = (
    e: React.PointerEvent,
    login: string,
    sourceFolderId: string | null
  ) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    const info = channelMap[login];
    setMoveMenu(null);
    setDragState({
      login,
      displayName: info?.display_name ?? login,
      avatarUrl: info?.profile_image_url ?? null,
      sourceFolderId,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      active: false,
    });
  };

  const openMoveMenuAt = (
    login: string,
    sourceFolderId: string | null,
    clientX: number,
    clientY: number
  ) => {
    const menuWidth = 200;
    const menuHeight = Math.min(280, (folderStore.folders.length + 2) * 34 + 28);
    const clampedX = Math.min(clientX, window.innerWidth - menuWidth - 10);
    const clampedY = Math.min(clientY, window.innerHeight - menuHeight - 10);
    setMoveMenu({
      login,
      sourceFolderId,
      x: Math.max(8, clampedX),
      y: Math.max(8, clampedY),
    });
  };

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
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    onAddToMultiView(login);
                  }
                }}
                onClick={() => onSelectChannel(login)}
                title={`${info?.display_name ?? login} — ${info?.stream?.game_name ?? "Live"} (Middle-click for Bento)`}
              >
                {info?.profile_image_url ? (
                  <img
                    className="avatar-img live"
                    src={info.profile_image_url}
                    alt={info.display_name}
                    draggable={false}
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
          <button
            className="icon-btn"
            onClick={onOpenDropsModal}
            title={
              claimableDropsCount > 0
                ? `Twitch Drops (${claimableDropsCount} ready to claim)`
                : "Twitch Drops Tracker"
            }
          >
            <Gift
              size={17}
              color={claimableDropsCount > 0 ? "var(--accent-matcha)" : undefined}
            />
          </button>
          <button
            className="icon-btn"
            onClick={onOpenAlertsModal}
            title="Live Alerts, Auto-Switch & Low Latency"
          >
            <Bell size={16} />
          </button>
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

  const scheduleHoverPreview = (e: React.MouseEvent<HTMLDivElement>, login: string) => {
    if (dragStateRef.current?.active || moveMenu) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const cardW = 296;
    const cardH = 248;
    const left = Math.min(rect.right + 10, window.innerWidth - cardW - 12);
    const top = Math.max(12, Math.min(rect.top - 12, window.innerHeight - cardH - 12));
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => {
      if (!dragStateRef.current?.active) {
        setHoverPreview({ login, top, left });
      }
    }, 260);
  };

  const renderChannelRow = (login: string, sourceFolderId: string | null) => {
    const info = channelMap[login];
    const isLive = Boolean(info?.is_live);
    const isFocused =
      (!showingDiscover && archiveChannel === login) ||
      (!showingDiscover && !archiveChannel && focusedChannel === login);
    const inMulti = activeChannels.includes(login);
    const isDraggingThis = Boolean(dragState?.active && dragState.login === login);

    return (
      <div
        key={login}
        className={`channel-row ${isFocused ? "active" : ""} ${!isLive ? "offline" : ""} ${
          isDraggingThis ? "dragging-source" : ""
        }`}
        onPointerDown={(e) => {
          clearHoverPreview();
          startChannelPointerDrag(e, login, sourceFolderId);
        }}
        onMouseDown={(e) => {
          if (e.button === 1) e.preventDefault();
        }}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            e.stopPropagation();
            clearHoverPreview();
            if (isLive) {
              onAddToMultiView(login);
            } else {
              onSelectChannel(login);
            }
          }
        }}
        onMouseEnter={(e) => {
          if (isLive && info?.stream) {
            scheduleHoverPreview(e, login);
          } else {
            clearHoverPreview();
          }
        }}
        onMouseLeave={clearHoverPreview}
        onContextMenu={(e) => {
          e.preventDefault();
          clearHoverPreview();
          openMoveMenuAt(login, sourceFolderId, e.clientX, e.clientY);
        }}
        onClick={() => {
          if (Date.now() < suppressClickUntilRef.current) return;
          clearHoverPreview();
          onSelectChannel(login);
        }}
        title={
          isLive
            ? undefined
            : `${info?.display_name ?? login} (Offline) — click for VODs, Clips & offline chat · drag or right-click to move`
        }
      >
        <div className="avatar-wrap">
          {info?.profile_image_url ? (
            <img
              className={`avatar-img ${isLive ? "live" : ""}`}
              src={info.profile_image_url}
              alt={info.display_name}
              draggable={false}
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
            {isLive ? info?.stream?.game_name ?? "Live" : "Offline · VODs & Chat"}
          </span>
        </div>

        <div className="channel-hover-actions" onClick={(e) => e.stopPropagation()}>
          <button
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            onClick={(e) => {
              clearHoverPreview();
              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
              openMoveMenuAt(login, sourceFolderId, rect.right + 4, rect.top);
            }}
            title="Move to folder"
          >
            <FolderInput size={12} />
          </button>
          {isLive && (
            <button
              className={`icon-btn ${inMulti ? "active" : ""}`}
              style={{ width: 22, height: 22 }}
              onClick={() => {
                clearHoverPreview();
                onAddToMultiView(login);
              }}
              title={inMulti ? "In Bento grid" : "Add to Bento multi-view (or middle-click)"}
            >
              <LayoutGrid size={12} />
            </button>
          )}
          <button
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            onClick={() => {
              clearHoverPreview();
              onRemoveChannel(login);
            }}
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
          <img className="brand-mark" src="/favicon.png" alt="BentoStream" draggable={false} />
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

      <div ref={folderScrollRef} className="folder-scroll" onScroll={clearHoverPreview}>
        {folderStore.folders.map((folder) => {
          const visible = sortChannels(folder.channels);
          const liveInFolder = folder.channels.filter((l) => channelMap[l]?.is_live).length;
          return (
            <div
              key={folder.id}
              data-drop-folder-id={folder.id}
              className={`folder-group ${dragOverTarget === folder.id ? "drag-over" : ""}`}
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
                    visible.map((login) => renderChannelRow(login, folder.id))
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* Unfiled drop zone */}
        <div
          data-drop-folder-id="__unfiled"
          className={`folder-group ${dragOverTarget === "__unfiled" ? "drag-over" : ""}`}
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
              unfiledVisible.map((login) => renderChannelRow(login, null))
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
            id="btn-drops-tracker"
            className="pill-btn flex-1"
            onClick={onOpenDropsModal}
            title="Track Twitch Drops campaigns, live Drops streams & auto-claim inventory"
          >
            <Gift
              size={13}
              color={claimableDropsCount > 0 ? "var(--accent-matcha)" : "var(--accent-amber)"}
            />
            <span>Drops</span>
            {claimableDropsCount > 0 && (
              <span className="drops-footer-badge">{claimableDropsCount}</span>
            )}
          </button>
          <button
            id="btn-alerts-settings"
            className="pill-btn flex-1"
            onClick={onOpenAlertsModal}
            title="Live-now notifications, auto-switch/raid follow & low-latency prefetch"
          >
            <Bell size={13} color="var(--accent-vermilion)" />
            <span>Alerts</span>
          </button>
        </div>

        <div className="footer-row">
          <button
            id="btn-auth-account"
            className="pill-btn flex-1"
            onClick={onOpenAuthModal}
          >
            {authSession ? (
              <>
                <UserCheck
                  size={13}
                  color={authSession.needs_reauth ? "var(--accent-amber)" : "var(--accent-matcha)"}
                />
                {authSession.needs_reauth ? "Reconnect" : authSession.display_name}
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
            title="Phase 0 Diagnostics, Client-Integrity & Codec Lab"
          >
            <Activity size={15} />
          </button>
        </div>
      </div>

      {/* Floating drag pill following pointer */}
      {dragState?.active && (
        <div
          className="drag-ghost-pill"
          style={{ left: dragState.x + 14, top: dragState.y + 12 }}
        >
          <GripVertical size={13} color="var(--ink-muted)" />
          {dragState.avatarUrl ? (
            <img className="drag-ghost-avatar" src={dragState.avatarUrl} alt="" />
          ) : (
            <span className="drag-ghost-avatar-fallback">{dragState.login[0]}</span>
          )}
          <span className="drag-ghost-name">{dragState.displayName}</span>
          {dragTargetName && (
            <span className="drag-ghost-target">→ {dragTargetName}</span>
          )}
        </div>
      )}

      {/* Quick Move-to-Folder popover (hover button or right-click) */}
      {moveMenu && (
        <div
          className="folder-context-menu"
          style={{ left: moveMenu.x, top: moveMenu.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="folder-context-title">
            Move {channelMap[moveMenu.login]?.display_name ?? moveMenu.login}
          </div>
          {folderStore.folders.map((folder) => {
            const isCurrent = moveMenu.sourceFolderId === folder.id;
            return (
              <button
                key={folder.id}
                className={`folder-context-item ${isCurrent ? "current" : ""}`}
                onClick={() => {
                  if (!isCurrent) onMoveChannel(moveMenu.login, folder.id);
                  setMoveMenu(null);
                }}
              >
                <span
                  className="folder-dot"
                  style={{ backgroundColor: folderColorHex(folder.color) }}
                />
                <span style={{ flex: 1, textAlign: "left" }}>{folder.name}</span>
                {isCurrent && <Check size={13} color="var(--accent-matcha)" />}
              </button>
            );
          })}
          <button
            className={`folder-context-item ${moveMenu.sourceFolderId === null ? "current" : ""}`}
            onClick={() => {
              if (moveMenu.sourceFolderId !== null) onMoveChannel(moveMenu.login, null);
              setMoveMenu(null);
            }}
          >
            <span className="folder-dot" style={{ backgroundColor: "var(--accent-slate)" }} />
            <span style={{ flex: 1, textAlign: "left" }}>Unfiled</span>
            {moveMenu.sourceFolderId === null && (
              <Check size={13} color="var(--accent-matcha)" />
            )}
          </button>
        </div>
      )}

      {/* Live stream hover preview card */}
      {hoverPreview &&
        !dragState?.active &&
        !moveMenu &&
        (() => {
          const info = channelMap[hoverPreview.login];
          if (!info?.is_live || !info.stream) return null;
          return (
            <div
              className="sidebar-hover-preview"
              style={{ left: hoverPreview.left, top: hoverPreview.top }}
              aria-hidden="true"
            >
              <div className="hover-preview-thumb-wrap">
                {info.stream.preview_image_url ? (
                  <img
                    className="hover-preview-thumb"
                    src={info.stream.preview_image_url}
                    alt=""
                  />
                ) : (
                  <div className="hover-preview-thumb-fallback" />
                )}
                <span className="thumb-badge-live">LIVE</span>
                <span className="thumb-badge-viewers">
                  <Users size={10} style={{ marginRight: 3, verticalAlign: "middle" }} />
                  {formatViewers(info.stream.viewers_count)}
                </span>
                {info.stream.started_at && (
                  <span className="hover-preview-uptime mono">
                    {formatUptime(info.stream.started_at)}
                  </span>
                )}
              </div>
              <div className="hover-preview-body">
                <div className="hover-preview-head">
                  {info.profile_image_url ? (
                    <img className="hover-preview-avatar" src={info.profile_image_url} alt="" />
                  ) : (
                    <span className="drag-ghost-avatar-fallback">{info.login[0]}</span>
                  )}
                  <div className="hover-preview-id">
                    <div className="hover-preview-name">{info.display_name}</div>
                    <div className="hover-preview-game">{info.stream.game_name}</div>
                  </div>
                </div>
                <div className="hover-preview-title">{info.stream.title}</div>
                <div className="hover-preview-hint">
                  Click to watch · Middle-click for Bento · Drag to folder
                </div>
              </div>
            </div>
          );
        })()}
    </aside>
  );
};
