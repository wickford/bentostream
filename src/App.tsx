import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Compass,
  GripVertical,
  LayoutGrid,
  MessageSquare,
  PanelRightOpen,
  ShieldCheck,
  Users,
  X,
} from "lucide-react";
import { api } from "./api/client";
import { AdblockModal } from "./components/AdblockModal";
import { AuthModal } from "./components/AuthModal";
import { BentoSelect } from "./components/BentoSelect";
import { ChatPanel } from "./components/ChatPanel";
import { DiagnosticsModal } from "./components/DiagnosticsModal";
import { DiscoverView } from "./components/DiscoverView";
import { AddChannelModal, BackupModal, FolderEditModal } from "./components/FolderModals";
import { HlsPlayer } from "./components/HlsPlayer";
import { Sidebar } from "./components/Sidebar";
import type {
  AdblockStatusResponse,
  AppSettings,
  ChannelStatus,
  Folder,
  FolderStore,
  HealthResponse,
  PublicAuthSession,
} from "./types";
import { moveStreamByOffset, swapStreams } from "./utils/bentoOrder";
import { folderColorHex, formatUptime, formatViewers, strategyLabel } from "./utils/format";

const EMPTY_FOLDERS: FolderStore = {
  version: 1,
  folders: [],
  unfiled_channels: [],
  pinned_channels: [],
  show_offline: true,
  updated_at: "",
};

const DEFAULT_SETTINGS: AppSettings = {
  active_strategy: "auto_failover",
  remote_manifest_url:
    "https://raw.githubusercontent.com/wickford/bentostream/main/rules/adblock-manifest.json",
  auto_update_rules: true,
  twitch_client_id: null,
  low_latency: true,
  prefer_native_chat: true,
  route_a_inject_script: true,
  custom_proxies: [],
};

export const App: React.FC = () => {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [folderStore, setFolderStore] = useState<FolderStore>(EMPTY_FOLDERS);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [authSession, setAuthSession] = useState<PublicAuthSession | null>(null);
  const [adblockStatus, setAdblockStatus] = useState<AdblockStatusResponse | null>(null);

  const [channelMap, setChannelMap] = useState<Record<string, ChannelStatus>>({});
  const [topStreams, setTopStreams] = useState<ChannelStatus[]>([]);
  const [loadingTop, setLoadingTop] = useState(true);
  const [refreshingLive, setRefreshingLive] = useState(false);

  // Playback & Workspace state
  const [activeChannels, setActiveChannels] = useState<string[]>([]);
  const [focusedChannel, setFocusedChannel] = useState<string | null>(null);
  const [showingDiscover, setShowingDiscover] = useState(true);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [chatVisible, setChatVisible] = useState(true);
  const [theaterMode, setTheaterMode] = useState(false);
  const [playerTelemetry, setPlayerTelemetry] = useState<{
    resolution: string;
    codec: string;
    latencySec: number | null;
  } | null>(null);

  // Modals & Toast
  const [editingFolder, setEditingFolder] = useState<{ open: boolean; folder: Folder | null }>({
    open: false,
    folder: null,
  });
  const [addChannelModal, setAddChannelModal] = useState<{
    open: boolean;
    defaultFolderId: string | null;
  }>({ open: false, defaultFolderId: null });
  const [backupOpen, setBackupOpen] = useState(false);
  const [adblockOpen, setAdblockOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3200);
  }, []);

  const trackedLogins = useMemo(() => {
    const s = new Set<string>();
    for (const f of folderStore.folders) {
      for (const ch of f.channels) s.add(ch);
    }
    for (const ch of folderStore.unfiled_channels) s.add(ch);
    return s;
  }, [folderStore]);

  const refreshTrackedChannels = useCallback(async (logins?: string[]) => {
    setRefreshingLive(true);
    try {
      const statuses = await api.getChannelsStatus(logins);
      setChannelMap((prev) => {
        const next = { ...prev };
        for (const ch of statuses) {
          next[ch.login] = ch;
        }
        return next;
      });
    } catch {
      // Ignore transient GQL errors
    } finally {
      setRefreshingLive(false);
    }
  }, []);

  const refreshTopStreams = useCallback(async () => {
    setLoadingTop(true);
    try {
      const list = await api.getTopStreams(24);
      setTopStreams(list);
      setChannelMap((prev) => {
        const next = { ...prev };
        for (const ch of list) next[ch.login] = ch;
        return next;
      });
    } catch {
      // Offline / GQL unreachable
    } finally {
      setLoadingTop(false);
    }
  }, []);

  const refreshAdblockStatus = useCallback(async () => {
    try {
      const st = await api.getAdblockStatus();
      setAdblockStatus(st);
    } catch {
      // ignore
    }
  }, []);

  // Bootstrap initial app state
  useEffect(() => {
    const init = async () => {
      try {
        const [h, f, s, a, ab] = await Promise.all([
          api.health(),
          api.getFolders(),
          api.getSettings(),
          api.getAuthSession(),
          api.getAdblockStatus(),
        ]);
        setHealth(h);
        setFolderStore(f);
        setSettings(s);
        setAuthSession(a);
        setAdblockStatus(ab);
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : "Unable to connect to BentoStream local backend"
        );
      }
      refreshTrackedChannels();
      refreshTopStreams();
    };
    init();
  }, [refreshTrackedChannels, refreshTopStreams, showToast]);

  // Periodic live status & ad-block stats refresh (every 45s)
  useEffect(() => {
    const timer = window.setInterval(() => {
      refreshTrackedChannels();
      refreshAdblockStatus();
    }, 45_000);
    return () => window.clearInterval(timer);
  }, [refreshTrackedChannels, refreshAdblockStatus]);

  // Keyboard shortcuts: T for theater, C for chat, B for sidebar
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "t" || e.key === "T") setTheaterMode((v) => !v);
      if (e.key === "c" || e.key === "C") setChatVisible((v) => !v);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleWatchChannel = (login: string, info?: ChannelStatus) => {
    const norm = login.toLowerCase();
    if (info) {
      setChannelMap((prev) => ({ ...prev, [norm]: info }));
    }
    setActiveChannels((prev) => (prev.includes(norm) ? prev : [norm]));
    setFocusedChannel(norm);
    setShowingDiscover(false);
    // Refresh stats after stream connects
    window.setTimeout(() => refreshAdblockStatus(), 3500);
  };

  const handleAddToMultiView = (login: string, info?: ChannelStatus) => {
    const norm = login.toLowerCase();
    if (info) {
      setChannelMap((prev) => ({ ...prev, [norm]: info }));
    }
    setActiveChannels((prev) => {
      if (prev.includes(norm)) return prev;
      if (prev.length >= 4) {
        showToast("Bento multi-view supports up to 4 simultaneous streams.");
        return prev;
      }
      return [...prev, norm];
    });
    setFocusedChannel(norm);
    setShowingDiscover(false);
    showToast(`Added ${info?.display_name ?? norm} to Bento view`);
  };

  const [streamDrag, setStreamDrag] = useState<{
    channel: string;
    startX: number;
    startY: number;
    x: number;
    y: number;
    active: boolean;
  } | null>(null);
  const [streamDropTarget, setStreamDropTarget] = useState<string | null>(null);
  const streamDragRef = useRef(streamDrag);
  const streamDropTargetRef = useRef(streamDropTarget);
  const suppressTabClickUntilRef = useRef<number>(0);

  streamDragRef.current = streamDrag;
  streamDropTargetRef.current = streamDropTarget;

  // Keep DOM order of <HlsPlayer> nodes stable so CSS Grid `order` reorders tiles
  // visually without reparenting or interrupting active HLS <video> elements.
  const stableDomChannels = useMemo(() => [...activeChannels].sort(), [activeChannels]);

  const handleSwapStreams = useCallback((fromChannel: string, toChannel: string) => {
    setActiveChannels((prev) => swapStreams(prev, fromChannel, toChannel));
  }, []);

  const handleMoveStreamSlot = useCallback((channel: string, delta: -1 | 1) => {
    setActiveChannels((prev) => moveStreamByOffset(prev, channel, delta));
  }, []);

  const startStreamPointerDrag = useCallback((e: React.PointerEvent, channel: string) => {
    if (e.button !== 0) return;
    setStreamDrag({
      channel,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      active: false,
    });
  }, []);

  useEffect(() => {
    if (!streamDrag) return;

    const findTargetChannel = (clientX: number, clientY: number): string | null => {
      const el = document.elementFromPoint(clientX, clientY);
      const slotEl = el?.closest?.("[data-bento-slot-channel]") as HTMLElement | null;
      return slotEl?.dataset.bentoSlotChannel ?? null;
    };

    const handlePointerMove = (e: PointerEvent) => {
      const cur = streamDragRef.current;
      if (!cur) return;
      const isNowActive = cur.active || Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY) >= 6;
      if (isNowActive && !cur.active) {
        document.body.classList.add("bento-dragging");
      }
      const next = { ...cur, x: e.clientX, y: e.clientY, active: isNowActive };
      streamDragRef.current = next;
      setStreamDrag(next);

      if (isNowActive) {
        const hovered = findTargetChannel(e.clientX, e.clientY);
        const validTarget = hovered && hovered !== cur.channel ? hovered : null;
        if (validTarget !== streamDropTargetRef.current) {
          streamDropTargetRef.current = validTarget;
          setStreamDropTarget(validTarget);
        }
      }
    };

    const finishDrag = (commit: boolean, clientX: number, clientY: number) => {
      document.body.classList.remove("bento-dragging");
      const cur = streamDragRef.current;
      if (cur?.active) {
        suppressTabClickUntilRef.current = Date.now() + 250;
        if (commit) {
          const target = findTargetChannel(clientX, clientY) ?? streamDropTargetRef.current;
          if (target && target !== cur.channel) {
            handleSwapStreams(cur.channel, target);
          }
        }
      }
      streamDragRef.current = null;
      streamDropTargetRef.current = null;
      setStreamDrag(null);
      setStreamDropTarget(null);
    };

    const onUp = (e: PointerEvent) => finishDrag(true, e.clientX, e.clientY);
    const onCancel = (e: PointerEvent) => finishDrag(false, e.clientX, e.clientY);

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      document.body.classList.remove("bento-dragging");
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, [Boolean(streamDrag), handleSwapStreams]);

  const handleCloseStream = (login: string) => {
    setActiveChannels((prev) => {
      const next = prev.filter((c) => c !== login);
      if (focusedChannel === login) {
        setFocusedChannel(next[0] ?? null);
      }
      if (next.length === 0) {
        setShowingDiscover(true);
      }
      return next;
    });
  };

  const handleToggleFolderCollapse = async (folder: Folder) => {
    try {
      const updated = await api.updateFolder(folder.id, { collapsed: !folder.collapsed });
      setFolderStore(updated);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to update folder");
    }
  };

  const handleSaveFolder = async (name: string, color: string) => {
    try {
      if (editingFolder.folder) {
        const updated = await api.updateFolder(editingFolder.folder.id, { name, color });
        setFolderStore(updated);
        showToast(`Updated folder "${name}"`);
      } else {
        const updated = await api.createFolder(name, color);
        setFolderStore(updated);
        showToast(`Created folder "${name}"`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to save folder");
      throw err;
    }
  };

  const handleDeleteFolder = async (folder: Folder) => {
    try {
      const updated = await api.deleteFolder(folder.id);
      setFolderStore(updated);
      showToast(`Deleted "${folder.name}" (channels moved to Unfiled)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to delete folder");
    }
  };

  const handleAddChannel = async (login: string, folderId: string | null) => {
    try {
      const updated = await api.addChannel(login, folderId);
      setFolderStore(updated);
      refreshTrackedChannels();
      showToast(`Added ${login} to your Bento sidebar`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to add channel");
      throw err;
    }
  };

  const handleMoveChannel = async (login: string, targetFolderId: string | null) => {
    try {
      const updated = await api.moveChannel(login, targetFolderId);
      setFolderStore(updated);
      const folderName =
        folderStore.folders.find((f) => f.id === targetFolderId)?.name ?? "Unfiled";
      showToast(`Moved ${login} → ${folderName}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to move channel");
    }
  };

  const handleRemoveChannel = async (login: string) => {
    try {
      const updated = await api.removeChannel(login);
      setFolderStore(updated);
      showToast(`Removed ${login}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to remove channel");
    }
  };

  const handleToggleShowOffline = async () => {
    try {
      const nextStore = { ...folderStore, show_offline: !folderStore.show_offline };
      setFolderStore(nextStore);
      const saved = await api.replaceFolders(nextStore);
      setFolderStore(saved);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to toggle offline filter");
    }
  };

  const handleImportFolders = async (rawJson: string, merge: boolean) => {
    const updated = await api.importFolders(rawJson, merge);
    setFolderStore(updated);
    refreshTrackedChannels();
    showToast("Folders imported and saved locally");
  };

  const handleSaveSettings = async (next: AppSettings) => {
    const saved = await api.updateSettings(next);
    setSettings(saved);
    refreshAdblockStatus();
  };

  const handleToggleChatMode = async () => {
    const next = { ...settings, prefer_native_chat: !settings.prefer_native_chat };
    await handleSaveSettings(next);
  };

  const focusedInfo = focusedChannel ? channelMap[focusedChannel] : null;
  const focusedFolderId = useMemo(() => {
    if (!focusedChannel) return "";
    const match = folderStore.folders.find((f) => f.channels.includes(focusedChannel));
    return match?.id ?? "";
  }, [focusedChannel, folderStore]);

  const shellClasses = [
    "app-shell",
    sidebarCollapsed ? "sidebar-collapsed" : "",
    !chatVisible ? "chat-hidden" : "",
    theaterMode ? "theater-mode" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={shellClasses}>
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        folderStore={folderStore}
        channelMap={channelMap}
        activeChannels={activeChannels}
        focusedChannel={focusedChannel}
        showingDiscover={showingDiscover}
        refreshing={refreshingLive}
        authSession={authSession}
        adblockStatus={adblockStatus}
        onSelectChannel={(login) => handleWatchChannel(login)}
        onAddToMultiView={(login) => handleAddToMultiView(login)}
        onOpenDiscover={() => setShowingDiscover(true)}
        onRefreshLive={() => {
          refreshTrackedChannels();
          refreshTopStreams();
        }}
        onToggleFolderCollapse={handleToggleFolderCollapse}
        onMoveChannel={handleMoveChannel}
        onRemoveChannel={handleRemoveChannel}
        onToggleShowOffline={handleToggleShowOffline}
        onOpenCreateFolder={() => setEditingFolder({ open: true, folder: null })}
        onOpenEditFolder={(folder) => setEditingFolder({ open: true, folder })}
        onDeleteFolder={handleDeleteFolder}
        onOpenAddChannel={(fid) =>
          setAddChannelModal({ open: true, defaultFolderId: fid ?? null })
        }
        onOpenBackupModal={() => setBackupOpen(true)}
        onOpenAdblockModal={() => setAdblockOpen(true)}
        onOpenAuthModal={() => setAuthOpen(true)}
        onOpenDiagnosticsModal={() => setDiagnosticsOpen(true)}
      />

      <main className="main-stage">
        <header className="stage-topbar">
          <div className="stage-tabs">
            <button
              className={`stream-tab ${showingDiscover ? "active" : ""}`}
              onClick={() => setShowingDiscover(true)}
            >
              <Compass size={13} />
              Discover Live
            </button>

            {activeChannels.map((ch, idx) => {
              const info = channelMap[ch];
              const isCurrent = !showingDiscover && focusedChannel === ch;
              const isTabDragging = Boolean(streamDrag?.active && streamDrag.channel === ch);
              const isTabTarget = Boolean(streamDrag?.active && streamDropTarget === ch);
              return (
                <div
                  key={ch}
                  data-bento-slot-channel={ch}
                  className={`stream-tab ${isCurrent ? "active" : ""} ${
                    isTabDragging ? "dragging-source" : ""
                  } ${isTabTarget ? "tab-drop-target" : ""}`}
                  onPointerDown={(e) => {
                    if (activeChannels.length > 1 && !(e.target as HTMLElement).closest("button")) {
                      startStreamPointerDrag(e, ch);
                    }
                  }}
                  onClick={() => {
                    if (Date.now() < suppressTabClickUntilRef.current) return;
                    setFocusedChannel(ch);
                    setShowingDiscover(false);
                  }}
                  role="button"
                  tabIndex={0}
                  title={
                    activeChannels.length > 1
                      ? `Slot #${idx + 1} · ${info?.display_name ?? ch} (drag to reorder)`
                      : info?.display_name ?? ch
                  }
                >
                  {activeChannels.length > 1 && (
                    <span className="stream-tab-slot">{idx + 1}</span>
                  )}
                  <span className="live-pulse-dot" />
                  <span>{info?.display_name ?? ch}</span>
                  <button
                    className="stream-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCloseStream(ch);
                    }}
                    title={`Close ${ch}`}
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
          </div>

          <div className="stage-topbar-right">
            {activeChannels.length > 1 && (
              <span className="meta-chip vermilion mono" title="Drag stream handles or tabs to reorder">
                <LayoutGrid size={11} />
                Bento {activeChannels.length}x
              </span>
            )}
            <button
              className="meta-chip matcha mono"
              onClick={() => setAdblockOpen(true)}
              title="Open Ad-Block Engine & Telemetry"
            >
              <ShieldCheck size={12} />
              {strategyLabel(settings.active_strategy)}
            </button>
            {!chatVisible && (
              <button
                id="btn-show-chat"
                className="pill-btn"
                onClick={() => setChatVisible(true)}
                title="Show chat (C)"
              >
                <PanelRightOpen size={13} />
                Chat
              </button>
            )}
          </div>
        </header>

        <div className="stage-body">
          {showingDiscover || activeChannels.length === 0 ? (
            <DiscoverView
              streams={topStreams}
              loading={loadingTop}
              folders={folderStore.folders}
              trackedLogins={trackedLogins}
              onSearch={api.searchChannels}
              onRefreshTop={refreshTopStreams}
              onWatchChannel={handleWatchChannel}
              onAddToMultiView={handleAddToMultiView}
              onAddToFolder={handleAddChannel}
            />
          ) : (
            <div className="player-workspace">
              <div className={`bento-grid count-${Math.min(4, activeChannels.length)}`}>
                {stableDomChannels.map((ch) => {
                  const slotIndex = activeChannels.indexOf(ch);
                  const dragSourceInfo = streamDrag?.channel
                    ? channelMap[streamDrag.channel]
                    : null;
                  return (
                    <HlsPlayer
                      key={ch}
                      channel={ch}
                      displayName={channelMap[ch]?.display_name ?? ch}
                      slotIndex={slotIndex}
                      lowLatency={settings.low_latency}
                      isFocused={focusedChannel === ch}
                      multiCount={activeChannels.length}
                      theaterMode={theaterMode}
                      isDragging={Boolean(streamDrag?.active && streamDrag.channel === ch)}
                      isDropTarget={Boolean(streamDrag?.active && streamDropTarget === ch)}
                      dragSourceName={
                        streamDrag?.channel
                          ? dragSourceInfo?.display_name ?? streamDrag.channel
                          : null
                      }
                      onFocus={() => setFocusedChannel(ch)}
                      onClose={() => handleCloseStream(ch)}
                      onToggleTheater={() => setTheaterMode((v) => !v)}
                      onStartTileDrag={(e) => startStreamPointerDrag(e, ch)}
                      onMoveSlot={(delta) => handleMoveStreamSlot(ch, delta)}
                      onTelemetry={(t) => {
                        if (focusedChannel === ch) setPlayerTelemetry(t);
                      }}
                    />
                  );
                })}
              </div>

              {focusedChannel && (
                <section className="stream-info-bar" aria-label="Active stream details">
                  <div className="stream-info-left">
                    {focusedInfo?.profile_image_url ? (
                      <img
                        className="stream-info-avatar"
                        src={focusedInfo.profile_image_url}
                        alt={focusedInfo.display_name}
                      />
                    ) : (
                      <span
                        className="avatar-fallback"
                        style={{ width: 46, height: 46, fontSize: 18 }}
                      >
                        {focusedChannel[0]}
                      </span>
                    )}
                    <div className="stream-info-text">
                      <div className="stream-broadcaster-row">
                        <h1 className="stream-broadcaster-name">
                          {focusedInfo?.display_name ?? focusedChannel}
                        </h1>
                        {focusedInfo?.stream && (
                          <span className="meta-chip vermilion mono">
                            <Users size={11} />
                            {formatViewers(focusedInfo.stream.viewers_count)}
                          </span>
                        )}
                        {focusedInfo?.stream?.started_at && (
                          <span className="meta-chip mono">
                            {formatUptime(focusedInfo.stream.started_at)}
                          </span>
                        )}
                        {playerTelemetry?.resolution && (
                          <span className="meta-chip mono">
                            {playerTelemetry.resolution}
                            {playerTelemetry.codec ? ` · ${playerTelemetry.codec}` : ""}
                          </span>
                        )}
                      </div>
                      <p className="stream-title">
                        {focusedInfo?.stream?.title ?? "Live broadcast via BentoStream HLS Proxy"}
                      </p>
                      <div className="stream-tags-row">
                        {focusedInfo?.stream?.game_name && (
                          <span className="meta-chip">{focusedInfo.stream.game_name}</span>
                        )}
                        <span className="meta-chip matcha">
                          Local Proxy · {strategyLabel(settings.active_strategy)}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="stream-info-right">
                    <BentoSelect
                      direction="up"
                      align="right"
                      ariaLabel="Assign streamer to Bento folder"
                      value={focusedFolderId}
                      onChange={(val) => handleMoveChannel(focusedChannel, val || null)}
                      options={[
                        {
                          value: "",
                          label: "Folder: Unfiled",
                          dotColor: "var(--accent-slate)",
                        },
                        ...folderStore.folders.map((f) => ({
                          value: f.id,
                          label: `Folder: ${f.name}`,
                          dotColor: folderColorHex(f.color),
                        })),
                      ]}
                    />
                    <button
                      className="pill-btn"
                      onClick={() => setChatVisible((v) => !v)}
                    >
                      <MessageSquare size={13} />
                      {chatVisible ? "Hide Chat" : "Show Chat"}
                    </button>
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </main>

      {chatVisible && (
        <ChatPanel
          channel={showingDiscover ? null : focusedChannel}
          channelId={focusedInfo?.id ?? null}
          authSession={authSession}
          preferNativeChat={settings.prefer_native_chat}
          onToggleChatMode={handleToggleChatMode}
          onCloseChat={() => setChatVisible(false)}
          onOpenAuth={() => setAuthOpen(true)}
          onSessionUpdate={(s) => setAuthSession(s)}
        />
      )}

      {/* Modals */}
      {editingFolder.open && (
        <FolderEditModal
          folder={editingFolder.folder}
          onClose={() => setEditingFolder({ open: false, folder: null })}
          onSave={handleSaveFolder}
        />
      )}

      {addChannelModal.open && (
        <AddChannelModal
          folders={folderStore.folders}
          defaultFolderId={addChannelModal.defaultFolderId}
          onClose={() => setAddChannelModal({ open: false, defaultFolderId: null })}
          onAdd={handleAddChannel}
        />
      )}

      {backupOpen && (
        <BackupModal
          folderStore={folderStore}
          dataDir={health?.data_dir ?? "%APPDATA%/BentoStream"}
          onClose={() => setBackupOpen(false)}
          onImport={handleImportFolders}
        />
      )}

      {adblockOpen && (
        <AdblockModal
          settings={settings}
          status={adblockStatus}
          onClose={() => setAdblockOpen(false)}
          onSaveSettings={handleSaveSettings}
          onRefreshStatus={refreshAdblockStatus}
        />
      )}

      {authOpen && (
        <AuthModal
          settings={settings}
          session={authSession}
          onClose={() => setAuthOpen(false)}
          onSessionChange={(s) => setAuthSession(s)}
          onFoldersSynced={(store, count) => {
            setFolderStore(store);
            refreshTrackedChannels();
            showToast(`Synced ${count} followed channels`);
          }}
        />
      )}

      {diagnosticsOpen && (
        <DiagnosticsModal
          health={health}
          defaultChannel={focusedChannel ?? topStreams[0]?.login ?? "jynxzi"}
          onClose={() => setDiagnosticsOpen(false)}
        />
      )}

      {streamDrag?.active && (
        <div
          className="drag-ghost-pill"
          style={{ left: streamDrag.x + 14, top: streamDrag.y + 12 }}
        >
          <GripVertical size={13} color="var(--ink-muted)" />
          {channelMap[streamDrag.channel]?.profile_image_url ? (
            <img
              className="drag-ghost-avatar"
              src={channelMap[streamDrag.channel].profile_image_url!}
              alt=""
            />
          ) : (
            <span className="drag-ghost-avatar-fallback">{streamDrag.channel[0]}</span>
          )}
          <span className="drag-ghost-name">
            {channelMap[streamDrag.channel]?.display_name ?? streamDrag.channel}
          </span>
          {streamDropTarget && (
            <span className="drag-ghost-target">
              ⇄ {channelMap[streamDropTarget]?.display_name ?? streamDropTarget}
            </span>
          )}
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};

export default App;
