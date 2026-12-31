import React, { useState } from "react";
import { Download, FolderPlus, Plus, Upload, X } from "lucide-react";
import type { Folder, FolderStore } from "../types";
import { FOLDER_COLORS, folderColorHex } from "../utils/format";
import { BentoSelect } from "./BentoSelect";

interface FolderEditModalProps {
  folder: Folder | null; // null = create mode
  onClose: () => void;
  onSave: (name: string, color: string) => Promise<void>;
}

export const FolderEditModal: React.FC<FolderEditModalProps> = ({
  folder,
  onClose,
  onSave,
}) => {
  const [name, setName] = useState(folder?.name ?? "");
  const [color, setColor] = useState(folder?.color ?? "vermilion");
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      await onSave(name.trim(), color);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card compact"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-header">
          <h2>
            <FolderPlus size={17} color="var(--accent-vermilion)" />
            {folder ? "Edit Bento Folder" : "New Bento Folder"}
          </h2>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="form-field">
            <label className="form-label" htmlFor="folder-name-input">
              Folder Name
            </label>
            <input
              id="folder-name-input"
              className="text-input"
              placeholder="e.g. Speedruns, Cozy, Esports"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </div>

          <div className="form-field">
            <span className="form-label">Accent Tag</span>
            <div className="color-swatches">
              {Object.entries(FOLDER_COLORS).map(([key, hex]) => (
                <button
                  key={key}
                  type="button"
                  className={`color-swatch ${color === key ? "selected" : ""}`}
                  style={{ backgroundColor: hex }}
                  onClick={() => setColor(key)}
                  title={key}
                />
              ))}
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="pill-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            id="btn-save-folder"
            type="submit"
            className="pill-btn primary"
            disabled={!name.trim() || saving}
          >
            {saving ? "Saving..." : folder ? "Save Changes" : "Create Folder"}
          </button>
        </div>
      </form>
    </div>
  );
};

interface AddChannelModalProps {
  folders: Folder[];
  defaultFolderId: string | null;
  onClose: () => void;
  onAdd: (login: string, folderId: string | null) => Promise<void>;
}

export const AddChannelModal: React.FC<AddChannelModalProps> = ({
  folders,
  defaultFolderId,
  onClose,
  onAdd,
}) => {
  const [login, setLogin] = useState("");
  const [folderId, setFolderId] = useState<string>(defaultFolderId ?? "");
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!login.trim()) return;
    setSaving(true);
    try {
      await onAdd(login.trim(), folderId || null);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card compact"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-header">
          <h2>
            <Plus size={17} color="var(--accent-vermilion)" />
            Add Twitch Streamer
          </h2>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="form-field">
            <label className="form-label" htmlFor="add-channel-input">
              Twitch Username or Channel URL
            </label>
            <input
              id="add-channel-input"
              className="text-input"
              placeholder="e.g. shroud or https://twitch.tv/shroud"
              value={login}
              onChange={(e) => setLogin(e.target.value)}
              autoFocus
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="add-channel-folder">
              Bento Folder
            </label>
            <BentoSelect
              id="add-channel-folder"
              variant="field"
              direction="up"
              ariaLabel="Bento Folder"
              value={folderId}
              onChange={setFolderId}
              options={[
                {
                  value: "",
                  label: "Unfiled",
                  dotColor: "var(--accent-slate)",
                },
                ...folders.map((f) => ({
                  value: f.id,
                  label: f.name,
                  dotColor: folderColorHex(f.color),
                })),
              ]}
            />
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="pill-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            id="btn-confirm-add-channel"
            type="submit"
            className="pill-btn primary"
            disabled={!login.trim() || saving}
          >
            {saving ? "Adding..." : "Add Streamer"}
          </button>
        </div>
      </form>
    </div>
  );
};

interface BackupModalProps {
  folderStore: FolderStore;
  dataDir: string;
  onClose: () => void;
  onImport: (rawJson: string, merge: boolean) => Promise<void>;
}

export const BackupModal: React.FC<BackupModalProps> = ({
  folderStore,
  dataDir,
  onClose,
  onImport,
}) => {
  const [rawJson, setRawJson] = useState("");
  const [merge, setMerge] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const handleDownload = () => {
    const blob = new Blob([JSON.stringify(folderStore, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "bentostream-folders.json";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImport = async () => {
    if (!rawJson.trim()) return;
    setError(null);
    setImporting(true);
    try {
      await onImport(rawJson, merge);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid JSON");
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Folder Persistence &amp; Backup</h2>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="panel-section">
            <div className="panel-section-title">
              <span>Native Local Storage (Immune to Cookie Clears)</span>
              <button className="pill-btn" onClick={handleDownload}>
                <Download size={13} />
                Export JSON
              </button>
            </div>
            <div style={{ fontSize: 12, fontFamily: "var(--font-mono)", color: "var(--ink-muted)" }}>
              {dataDir}/folders.json
            </div>
          </div>

          <div className="panel-section">
            <div className="panel-section-title">
              <span>Import BentoStream or twitch-folders JSON</span>
            </div>
            <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
              Paste a BentoStream export OR a <code>twitch-folders</code> extension map such as{" "}
              <code>{'{"FPS": ["shroud", "tarik"]}'}</code>.
            </div>
            {error && <div className="notice-banner error">{error}</div>}
            <textarea
              className="text-area"
              placeholder='{"FPS": ["shroud", "tarik"], "Variety": ["lirik"]}'
              value={rawJson}
              onChange={(e) => setRawJson(e.target.value)}
            />
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={merge}
                onChange={(e) => setMerge(e.target.checked)}
              />
              Merge with existing folders (uncheck to replace completely)
            </label>
          </div>
        </div>

        <div className="modal-footer">
          <button className="pill-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="pill-btn primary"
            onClick={handleImport}
            disabled={!rawJson.trim() || importing}
          >
            <Upload size={13} />
            {importing ? "Importing..." : "Import Folders"}
          </button>
        </div>
      </div>
    </div>
  );
};
