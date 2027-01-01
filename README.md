# BentoStream

**A dedicated desktop app for Twitch with a built-in ad blocker and streamer organization tools.**

BentoStream replaces cluttered browser tabs and flaky extensions with a single, lightweight desktop application for **Windows** and **Linux**. Open the app, organize your favorite streamers into folders, and watch streams ad-free with built-in **7TV, BetterTTV, and FrankerFaceZ** emotes—no extensions or complex setup required.

---

## What It Does

- **Dedicated Twitch Desktop App** — Lightweight native app (no heavy browser overhead) with a clean dark interface, live directory, instant channel search, live sidebar hover preview cards, scroll-wheel volume & middle-click mute, quality picker, **True Low-Latency Prefetch Streaming (~1.5–2.5s)**, Theater mode, Picture-in-Picture, Closed Captions (`CC`), and Audio-Only mode.
- **Live-Now Desktop Notifications & Auto-Switch / Raid Follow** — Receive per-folder OS desktop notifications, gentle chime alerts, and clickable in-app live cards the moment tracked streamers go live. Automatically follow outgoing Twitch raids (`raid.<channel>`) or switch to the top live streamer in your folder when a stream ends via an 8-second cancellable countdown banner.
- **VODs, Clips & Offline-Channel Chat** — Click any offline streamer (or **VODs & Clips** on a live stream) to hang out in their offline chat while browsing and playing ad-free past broadcasts (with saved resume progress and playback speed) and top Clips filtered by timeframe.
- **Built-In Ad Blocker & Client-Integrity Resilience** — Blocks and bypasses Twitch video ads automatically out of the box, with hot-updating external filter rules and an automatic hidden-WebView **Client-Integrity (`KPSDK`)** fallback to stay resilient against Twitch bot-mitigation checks.
- **Streamer Folders & Organization** — Sort followed channels into collapsible, color-coded folders. Organize streamers via drag-and-drop, right-click **Move to folder**, or the quick-assign menu, and middle-click any live streamer to add them straight to Bento view. Folders are saved locally on your computer so clearing browser cookies will never wipe them.
- **Multi-Stream Bento View (Grid & Spotlight)** — Watch up to **4 live streams side-by-side** in equal Grid or **Spotlight** (1 large primary + side stack) layouts, drag to reorder tiles, auto-cap unfocused tiles to **Eco ≤480p** (or **Sleep** any tile's video decoder while keeping its chat connected), and optionally toggle **Audio Focus** (off by default) if you want audio to follow clicks.
- **Built-In Chat & Third-Party Emotes** — Single-socket multi-channel native chat with instant recent-message backfill on join, live **Room-Mode Badges** (`SUB-ONLY`, `SLOW`, `EMOTE-ONLY`, `FOLLOWERS`, `UNIQUE`), **7TV, BetterTTV, and FrankerFaceZ** emotes (with zero-width emote stacking), searchable emote picker, `:emote:` / `@user` Tab autocomplete, reply threads, self-mention highlights, clickable user history cards, Watch Streak milestone callouts, and Channel Points redemption cards.
- **Channel Points Auto-Claim, Leaderboard & Drops Tracker** — Sends official Twitch watch-time heartbeats (up to Twitch's 2-channel concurrency limit) for Watch Streaks and passive points, shows live Drops-enabled streams right out of the box, and—when paired with your optional local First-Party Twitch Web session (`auth-token`, stored `0600`)—unlocks native **Twitch Turbo** ad-free streams, **subscriber-only VODs**, background **+50 bonus orb auto-claim**, a **Cross-Channel Points Leaderboard**, and full **Drops Inventory & Auto-Claim**.
- **Zero Login Required (Optional Twitch Sync)** — Watch live streams, VODs, and clips, discover channels, organize folders, and read chat immediately without signing in. Connect your Twitch account with one click whenever you want to import your followed channels, track Watch Streaks, and send chat messages.

---

## Download & Install

### Windows (`.exe`) & Linux (`.deb`)

1. Go to the [**Releases**](https://github.com/wickford/bentostream/releases) page (or open the latest completed run in [**Actions → Build & Release**](https://github.com/wickford/bentostream/actions) and scroll to **Artifacts**).
2. Download the package for your OS:
   - **Windows:** Download `bentostream-windows-x64` and run **`BentoStream_x.x.x_x64-setup.exe`** (installs for your user with no admin prompt required) or run **`bentostream.exe`** directly.
     > *Note: Because this is an open-source unsigned executable, Windows SmartScreen may show a one-time prompt on first launch—click **More info → Run anyway**.*
   - **Linux (Debian / Ubuntu):** Download `bentostream-linux-x64` and install the `.deb` package:
     ```bash
     sudo apt install ./BentoStream_*.deb
     ```

---

## Getting Started

### 1. Organize Your Streamers into Folders
- Click **Folder** in the left sidebar to create a new color-coded folder (e.g., *Favorites*, *FPS*, *Cozy*).
- Click **+** to add any Twitch username or channel URL, or browse **Discover** to add live streamers with one click.
- **Move streamers between folders** by dragging and dropping them onto any folder, clicking the folder icon on hover, or right-clicking any streamer row.
- Toggle the eye icon in the sidebar to hide or show offline streamers.
- Click **Backup** in the bottom-left to export your folders to JSON or import an existing list (also compatible with exports from the `twitch-folders` browser extension).

### 2. Watch & Multi-Stream
- Click any streamer to start watching immediately (clicking an offline streamer opens their VODs, Clips, and live offline chat).
- Hover a live streamer in the sidebar (or in **Discover**) and click the **grid icon**—or **middle-click** any live streamer—to add them to a **2–4 stream Bento Multi-View**.
- **Shortcuts:** `Space`/`K` play-pause, `M` mute (or middle-click video), `↑`/`↓` or scroll-wheel volume, `F` fullscreen, `T` Theater Mode, `C` toggle Chat; on VODs/Clips, `←`/`→` or `J`/`L` skip ±10s and `0`–`9` jump 0%–90%.

### 3. Connect Your Twitch Account *(Optional — for Syncing Follows, Watch Streaks & Chatting)*
BentoStream uses official **Twitch OAuth 2.0 Device Code Flow** through your real system browser so you never hit Twitch's *"Your browser is not currently supported"* login block:

1. Click **Connect Twitch** (bottom-left of the sidebar), then click **Connect with Twitch**.
2. Your browser opens directly to Twitch's activation page with the code pre-filled—click **Activate** and **Authorize**.
3. BentoStream automatically imports your followed channels, unlocks sending chat messages, enables Watch Streak tracking, and keeps your session refreshed in the background.

> **Building from source or hosting your own release?** Set `BENTOSTREAM_TWITCH_CLIENT_ID` (from a free **Public** app at [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps) — no client secret required) as a GitHub Actions Repository Variable (`Settings → Secrets and variables → Actions → Variables`) or in your shell before running `npm run tauri build`. You can also override it anytime inside the app under **Connect Twitch → Advanced: Twitch Client ID**.

### 4. Built-In Ad Blocker Settings
- Click **Ad Shield** in the bottom-left of the sidebar to view live ad-blocking stats, switch filtering modes (*Auto Failover*, *Local HLS Strip*, *GQL Clean Token*, *External Proxy*, or *Passthrough*), configure a custom proxy relay, or manually check for updated filter rules.
- Your saved folders, settings, and login session are stored locally in:
  - **Windows:** `%APPDATA%\BentoStream\`
  - **Linux:** `~/.local/share/BentoStream/`

---

## Building from Source (Developers)

**Prerequisites:** [Node.js 22+](https://nodejs.org/) and [Rust (stable)](https://rustup.rs/). On Linux, also install Tauri's WebKitGTK development libraries (`libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf libssl-dev`).

```bash
# 1. Clone and install frontend dependencies
git clone https://github.com/wickford/bentostream.git
cd bentostream
npm install

# 2. Run the desktop app in development mode
npm run tauri dev

# 3. Build a native installer (.exe on Windows, .deb on Linux)
npm run tauri build
```

You can also run the standalone local server without Tauri for browser-based development:

```bash
npm run build
cargo run -p bentostream-server
# Open http://127.0.0.1:14280
```

### Project Layout

| Path | Description |
| --- | --- |
| [`src/`](src/) | React + TypeScript desktop UI, HLS video player, folder sidebar, and live chat |
| [`src-tauri/`](src-tauri/) | Tauri 2 desktop wrapper and Windows NSIS / Linux `.deb` installer config |
| [`crates/bentostream-core/`](crates/bentostream-core/) | Shared Rust backend: local ad-filtering HLS proxy, Twitch GQL/OAuth client, emote aggregator, and local folder storage |
| [`crates/bentostream-server/`](crates/bentostream-server/) | Standalone HTTP server binary for local browser development |
| [`rules/`](rules/) | Hot-updatable ad-block manifest ([`adblock-manifest.json`](rules/adblock-manifest.json)) and SHA-256 checksum |

### Running Tests

```bash
cargo test --workspace
npm test
npm run typecheck
```

### Updating Ad-Block Rules
Filter rules can be updated without shipping a new executable: edit [`rules/adblock-manifest.json`](rules/adblock-manifest.json), regenerate [`rules/adblock-manifest.sha256`](rules/adblock-manifest.sha256) (`sha256sum rules/adblock-manifest.json | awk '{print $1}' > rules/adblock-manifest.sha256`), and push to `main`.

---

## License

MIT — see [`LICENSE`](LICENSE).
