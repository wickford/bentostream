# BentoStream

**BentoStream** is a lightweight, zero-setup desktop Twitch client built with **Tauri 2 (Rust + WebView2)** and **React + HLS.js**, designed around three core goals:

1. **Rock-solid Bento Streamer Folders** — Organize streamers into collapsible, color-tagged folders with drag-and-drop, live viewer counts, offline toggles, and atomic local JSON storage in `%APPDATA%\BentoStream\folders.json` (never wiped by browser cookie clears, with direct import support for `twitch-folders` JSON exports).
2. **Decoupled, Hot-Updatable Ad-Free HLS Layer** — Instead of hardcoding ad-blocking rules inside a compiled `.exe` or bundling a heavy Python/Streamlink runtime, BentoStream ships a native Rust Twitch GQL + Usher HLS fetcher and a local `127.0.0.1` `.m3u8` rewriting proxy driven by a SHA-256-verified remote rules manifest ([`rules/adblock-manifest.json`](rules/adblock-manifest.json)).
3. **Zero-Friction Viewing & Native Chat** — Watch any live stream immediately (single view or up to **4-stream Bento multi-view**) with **zero login required**, plus native WebSocket IRC chat featuring built-in **7TV, BetterTTV, and FrankerFaceZ** emotes and optional **Twitch OAuth 2.0 Device Code Flow (RFC 8628)** to sync your followed channels and send chat without hitting Twitch's embedded-browser login integrity wall.

---

## Architecture Overview (Route B Core + Route A Spike Lab)

BentoStream follows the **Route B Native/Hybrid Client** architecture while keeping a built-in **Phase 0 Feasibility Lab** (including an optional **Route A WebView2 login-integrity spike launcher**):

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Tauri 2 Desktop Shell (Windows WebView2 / Linux WebKitGTK)              │
│  ├── React + TypeScript UI (Sidebar Folders · Bento Grid · Chat · Lab)  │
│  ├── Custom HLS.js Video Player (1080p60 / HEVC / AV1 · Low Latency)    │
│  └── Native Twitch WebSocket IRC Chat (Anonymous + OAuth · 7TV/BTTV/FFZ)│
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ localhost HTTP + IPC
┌───────────────────────────────▼─────────────────────────────────────────┐
│ bentostream-core (Shared Rust Crate — Zero Python / Zero Streamlink)    │
│  ├── Local 127.0.0.1 Axum HLS Proxy & API                               │
│  ├── Native Twitch GQL + Usher HLS Fetcher                              │
│  ├── Decoupled Ad-Block Strategy Engine                                 │
│  │    ├── Auto Failover (Clean Token Profiles + Backup Swap + Strip)    │
│  │    ├── Local HLS Stitched-Ad Stripper (EXT-X-DATERANGE / EXTINF)     │
│  │    ├── External Proxy Relay Support (ttv.lol-style URL templates)    │
│  │    └── Remote Manifest Hot-Updater + SHA-256 Verification & Cache    │
│  ├── Atomic Local Persistence (folders.json · settings.json · auth.json)│
│  ├── RFC 8628 Twitch OAuth Device Code Flow & Helix Follows Sync        │
│  └── Cached 7TV / BetterTTV / FrankerFaceZ Emote Aggregator             │
└─────────────────────────────────────────────────────────────────────────┘
```

### Workspace Layout

- [`crates/bentostream-core/`](crates/bentostream-core/) — Pure Rust core crate (storage, Twitch GQL/OAuth, decoupled ad-block engine, HLS M3U8 rewriter, emote aggregator, local `127.0.0.1` proxy).
- [`crates/bentostream-server/`](crates/bentostream-server/) — Standalone local HTTP server binary for browser-based development, testing, or headless operation.
- [`src-tauri/`](src-tauri/) — Tauri 2 desktop shell configured for a one-click `currentUser` Windows NSIS installer (`BentoStream_x.x.x_x64-setup.exe`, installs into `%LOCALAPPDATA%` with no admin rights required) plus a portable `bentostream.exe`.
- [`rules/adblock-manifest.json`](rules/adblock-manifest.json) & [`rules/adblock-manifest.sha256`](rules/adblock-manifest.sha256) — Hot-updatable rules manifest & cryptographic digest decoupled from the compiled binary.
- [`rules/scripts/vaft-route-a.js`](rules/scripts/vaft-route-a.js) — SHA-256-verified reference Route A hook script used by the optional WebView2 spike window.
- [`src/`](src/) — React + TypeScript + Vanilla CSS frontend.

---

## Building & Running

### Option 1: Automated Windows `.exe` via GitHub Actions (Recommended)

Push a version tag (e.g. `git tag v0.1.0 && git push --tags`) or trigger **Actions → Build & Release Windows .exe → Run workflow** to automatically build:
- `BentoStream_0.1.0_x64-setup.exe` (zero-setup NSIS installer)
- `bentostream.exe` (standalone Windows binary)

### Option 2: Run Locally in Browser / Server Mode (Linux, macOS, Windows)

```bash
npm install
npm run build
cargo run -p bentostream-server
# Open http://127.0.0.1:14280
```

### Option 3: Build Native Desktop App Locally (Tauri 2)

```bash
npm install
npm run tauri dev      # Hot-reloading desktop dev window
npm run tauri build    # Builds native installer (.exe on Windows, .deb/.AppImage on Linux)
```

---

## Updating Ad-Block Rules Without Releasing a New `.exe`

1. Edit [`rules/adblock-manifest.json`](rules/adblock-manifest.json) (GQL client IDs, `primary_profiles` / `backup_profiles`, ad-detection markers, external proxy lists, or Route A script hash).
2. Recompute the checksum:
   ```bash
   sha256sum rules/adblock-manifest.json | awk '{print $1}' > rules/adblock-manifest.sha256
   ```
3. Push to `main`. Running BentoStream clients fetch the updated manifest on startup (or via **Ad Shield → Check Now**), verify the SHA-256 digest, cache it atomically, and apply the new rules immediately.

---

## Twitch OAuth Device Code Flow & Folder Migration

- **Watch & Read Chat Instantly:** No login or API key is required to browse live Twitch streams, organize Bento folders, watch clean HLS streams, or read live chat with 7TV/BTTV/FFZ emotes.
- **Sync Follows & Send Chat:** Register a free **Public** app at [dev.twitch.tv/console](https://dev.twitch.tv/console) (no client secret needed), paste the Client ID into **Connect Twitch**, and authorize via `twitch.tv/activate` in your system browser.
- **Import from `twitch-folders`:** Open **Backup → Import Folders** and paste either a BentoStream backup JSON or a legacy `twitch-folders` map (`{ "FPS": ["shroud", "tarik"] }`).

---

## Tests

```bash
cargo test --workspace
npm test
npm run typecheck
```
