import React, { useState } from "react";
import { LayoutGrid, Play, Plus, RefreshCw, Search } from "lucide-react";
import type { ChannelStatus, Folder } from "../types";
import { folderColorHex, formatViewers } from "../utils/format";
import { BentoSelect } from "./BentoSelect";

interface DiscoverViewProps {
  streams: ChannelStatus[];
  loading: boolean;
  folders: Folder[];
  trackedLogins: Set<string>;
  onSearch: (query: string) => Promise<ChannelStatus[]>;
  onRefreshTop: () => void;
  onWatchChannel: (login: string, info?: ChannelStatus) => void;
  onAddToMultiView: (login: string, info?: ChannelStatus) => void;
  onAddToFolder: (login: string, folderId: string | null) => void;
}

export const DiscoverView: React.FC<DiscoverViewProps> = ({
  streams,
  loading,
  folders,
  trackedLogins,
  onSearch,
  onRefreshTop,
  onWatchChannel,
  onAddToMultiView,
  onAddToFolder,
}) => {
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<ChannelStatus[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [targetFolder, setTargetFolder] = useState<string>(folders[0]?.id ?? "");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchResults(null);
      return;
    }
    setSearching(true);
    try {
      const res = await onSearch(trimmed);
      setSearchResults(res);
    } finally {
      setSearching(false);
    }
  };

  const displayed = searchResults ?? streams;

  return (
    <div className="discover-view">
      <div className="discover-header">
        <div>
          <h1 className="discover-title">
            {searchResults ? `Search results for "${query}"` : "Live on Twitch"}
          </h1>
          <p className="discover-subtitle">
            Watch directly through BentoStream&apos;s local ad-filtering HLS proxy or drop streamers
            straight into your Bento folders — zero login required.
          </p>
        </div>

        <form className="discover-search-form" onSubmit={handleSubmit}>
          <input
            id="discover-search-input"
            className="discover-search-input"
            placeholder="Search any Twitch streamer or channel..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!e.target.value.trim()) setSearchResults(null);
            }}
          />
          <button
            id="btn-discover-search"
            className="pill-btn primary"
            style={{ height: 36, padding: "0 14px" }}
            type="submit"
            disabled={searching}
          >
            <Search size={14} />
            {searching ? "Searching..." : "Find"}
          </button>
          <button
            className="icon-btn"
            style={{ width: 36, height: 36, border: "1px solid var(--border-subtle)" }}
            type="button"
            onClick={() => {
              setQuery("");
              setSearchResults(null);
              onRefreshTop();
            }}
            title="Refresh top live streams"
          >
            <RefreshCw size={15} />
          </button>
        </form>
      </div>

      {folders.length > 0 && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            marginBottom: 16,
            fontSize: 12,
            color: "var(--ink-secondary)",
          }}
        >
          <span>Quick-add target folder:</span>
          <BentoSelect
            ariaLabel="Target folder for quick add"
            value={targetFolder}
            onChange={setTargetFolder}
            options={[
              ...folders.map((f) => ({
                value: f.id,
                label: f.name,
                dotColor: folderColorHex(f.color),
              })),
              {
                value: "",
                label: "Unfiled",
                dotColor: "var(--accent-slate)",
              },
            ]}
          />
        </div>
      )}

      {loading && displayed.length === 0 ? (
        <div style={{ padding: 48, textAlign: "center", color: "var(--ink-muted)" }}>
          Loading live Twitch directory via native GQL…
        </div>
      ) : displayed.length === 0 ? (
        <div style={{ padding: 48, textAlign: "center", color: "var(--ink-muted)" }}>
          No matching channels found. Try searching a specific Twitch username.
        </div>
      ) : (
        <div className="stream-cards-grid">
          {displayed.map((ch) => {
            const tracked = trackedLogins.has(ch.login);
            return (
              <article key={ch.login} className="stream-card">
                <div
                  className="stream-thumb-wrap"
                  onClick={() => onWatchChannel(ch.login, ch)}
                >
                  {ch.stream?.preview_image_url ? (
                    <img
                      className="stream-thumb"
                      src={ch.stream.preview_image_url}
                      alt={ch.stream.title}
                      loading="lazy"
                    />
                  ) : (
                    <div
                      style={{
                        width: "100%",
                        height: "100%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "var(--ink-muted)",
                        fontSize: 12,
                      }}
                    >
                      {ch.is_live ? "Live Stream" : "Offline"}
                    </div>
                  )}
                  {ch.is_live && <span className="thumb-badge-live">LIVE</span>}
                  {ch.stream && (
                    <span className="thumb-badge-viewers">
                      {formatViewers(ch.stream.viewers_count)} viewers
                    </span>
                  )}
                </div>

                <div className="stream-card-body">
                  <div className="stream-card-top">
                    <div className="avatar-wrap">
                      {ch.profile_image_url ? (
                        <img
                          className={`avatar-img ${ch.is_live ? "live" : ""}`}
                          src={ch.profile_image_url}
                          alt={ch.display_name}
                        />
                      ) : (
                        <span className="avatar-fallback">{ch.login[0]}</span>
                      )}
                    </div>
                    <div className="stream-card-info">
                      <h3
                        className="stream-card-title"
                        onClick={() => onWatchChannel(ch.login, ch)}
                        title={ch.stream?.title || ch.display_name}
                      >
                        {ch.stream?.title || ch.display_name}
                      </h3>
                      <div className="stream-card-author">{ch.display_name}</div>
                      <div className="stream-card-game">
                        {ch.stream?.game_name ?? (ch.is_live ? "Live" : "Offline")}
                      </div>
                    </div>
                  </div>

                  <div className="stream-card-actions">
                    <button
                      className="pill-btn primary flex-1"
                      onClick={() => onWatchChannel(ch.login, ch)}
                    >
                      <Play size={12} />
                      Watch
                    </button>
                    {ch.is_live && (
                      <button
                        className="pill-btn"
                        onClick={() => onAddToMultiView(ch.login, ch)}
                        title="Add to Bento multi-stream view"
                      >
                        <LayoutGrid size={12} />
                      </button>
                    )}
                    <button
                      className="pill-btn"
                      onClick={() => onAddToFolder(ch.login, targetFolder || null)}
                      disabled={tracked}
                      title={tracked ? "Already in your sidebar" : "Add to selected folder"}
                    >
                      <Plus size={12} />
                      {tracked ? "Saved" : "Folder"}
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
