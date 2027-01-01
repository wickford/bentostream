use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Result;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::RwLock;
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};
use uuid::Uuid;

use crate::adblock::manifest::ManifestManager;
use crate::adblock::AdblockEngine;
use crate::emotes::EmoteService;
use crate::models::{
    AppSettings, AuthSession, DeviceAuthPollResult, Folder, FolderStore, HealthResponse,
    PublicAuthSession, WatchHeartbeatChannelReq,
};
use crate::storage::{
    import_folders_json, move_channel, normalize_folder_store, normalize_login, remove_channel,
    AppStorage,
};
use crate::twitch_gql::TwitchGqlClient;
use crate::twitch_oauth::{PollOutcome, TwitchOAuthClient};
use crate::watch_tracker::WatchTracker;

#[derive(Clone)]
pub struct AppState {
    pub storage: AppStorage,
    pub folders: Arc<RwLock<FolderStore>>,
    pub settings: Arc<RwLock<AppSettings>>,
    pub auth: Arc<RwLock<Option<AuthSession>>>,
    pub gql: TwitchGqlClient,
    pub oauth: TwitchOAuthClient,
    pub adblock: AdblockEngine,
    pub emotes: EmoteService,
    pub watch_tracker: WatchTracker,
    pub proxy_port: Arc<RwLock<u16>>,
}

impl AppState {
    pub fn initialize(storage: AppStorage) -> Result<Self> {
        let folders = storage.load_folders()?;
        let settings = storage.load_settings()?;
        let auth = storage.load_auth()?;
        let gql = TwitchGqlClient::new()?;
        let oauth = TwitchOAuthClient::new(gql.http().clone());
        let emotes = EmoteService::new(gql.http().clone());
        let watch_tracker = WatchTracker::new(gql.http().clone());
        let manifest_mgr = ManifestManager::load(
            storage.manifest_cache_path(),
            settings.remote_manifest_url.clone(),
        )?;
        let adblock = AdblockEngine::new(manifest_mgr, settings.active_strategy);

        Ok(Self {
            storage,
            folders: Arc::new(RwLock::new(folders)),
            settings: Arc::new(RwLock::new(settings)),
            auth: Arc::new(RwLock::new(auth)),
            gql,
            oauth,
            adblock,
            emotes,
            watch_tracker,
            proxy_port: Arc::new(RwLock::new(0)),
        })
    }

    pub async fn proxy_base_url(&self) -> String {
        let port = *self.proxy_port.read().await;
        format!("http://127.0.0.1:{}", port)
    }

    /// Validates the stored Twitch OAuth token and transparently refreshes it if expired
    /// or expiring within 5 minutes. Never silently returns a dead token to IRC or Helix.
    pub async fn ensure_valid_auth(&self, force_validate: bool) -> AuthCheck {
        let current = match self.auth.read().await.clone() {
            Some(s) => s,
            None => return AuthCheck::None,
        };

        let now = chrono::Utc::now();
        let buffer = chrono::Duration::minutes(5);

        match current.expires_at {
            Some(exp) if !force_validate && exp > now + buffer => {
                return AuthCheck::Valid(current);
            }
            Some(_) => {}
            None => {
                // Legacy session without expires_at or explicit forced validation
                match self.oauth.validate_token(&current.access_token).await {
                    Ok(Some(rem_secs)) if rem_secs > 300 => {
                        let mut updated = current.clone();
                        updated.expires_at = Some(now + chrono::Duration::seconds(rem_secs));
                        let _ = self.storage.save_auth(&updated);
                        *self.auth.write().await = Some(updated.clone());
                        return AuthCheck::Valid(updated);
                    }
                    Ok(Some(_)) | Ok(None) => {}
                    Err(e) => {
                        tracing::warn!("Twitch OAuth validate error (keeping session): {}", e);
                        if !force_validate {
                            return AuthCheck::Valid(current);
                        }
                    }
                }
            }
        }

        let client_id = self.resolve_twitch_client_id(None).await;

        if current.refresh_token.is_some() && !client_id.trim().is_empty() {
            match self.oauth.refresh_session(&client_id, &current).await {
                Ok(refreshed) => {
                    let _ = self.storage.save_auth(&refreshed);
                    *self.auth.write().await = Some(refreshed.clone());
                    tracing::info!(
                        "Automatically refreshed Twitch OAuth token for @{}",
                        refreshed.login
                    );
                    return AuthCheck::Valid(refreshed);
                }
                Err(e) => {
                    tracing::warn!("Twitch OAuth token refresh failed: {}", e);
                    return AuthCheck::Expired(current);
                }
            }
        }

        AuthCheck::Expired(current)
    }

    /// Resolves the effective Twitch Public Client ID in priority order:
    /// 1. Explicit per-request custom override
    /// 2. User-saved `settings.twitch_client_id`
    /// 3. Build-time or runtime `BENTOSTREAM_TWITCH_CLIENT_ID` bundled with BentoStream
    pub async fn resolve_twitch_client_id(&self, explicit_override: Option<&str>) -> String {
        if let Some(cid) = explicit_override.map(str::trim).filter(|s| !s.is_empty()) {
            return cid.to_string();
        }
        if let Some(saved) = self
            .settings
            .read()
            .await
            .twitch_client_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return saved.to_string();
        }
        crate::twitch_oauth::bundled_client_id().unwrap_or_default()
    }
}

pub enum AuthCheck {
    None,
    Valid(AuthSession),
    Expired(AuthSession),
}

pub struct RunningProxy {
    pub addr: SocketAddr,
    pub handle: tokio::task::JoinHandle<()>,
}

pub fn build_api_router(state: AppState, static_dist_dir: Option<PathBuf>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any)
        .expose_headers(Any);

    let mut router = Router::new()
        .route("/api/health", get(health_handler))
        // Folders
        .route("/api/folders", get(get_folders).put(replace_folders).post(create_folder))
        .route("/api/folders/{id}", patch(update_folder).delete(delete_folder))
        .route("/api/folders/channel", post(add_channel_handler))
        .route("/api/folders/channel/{login}", delete(remove_channel_handler))
        .route("/api/folders/move-channel", post(move_channel_handler))
        .route("/api/folders/pin", post(toggle_pin_handler))
        .route("/api/folders/import", post(import_folders_handler))
        .route("/api/folders/export", get(export_folders_handler))
        // Settings
        .route("/api/settings", get(get_settings).put(update_settings))
        // Twitch Discovery & Live Status
        .route("/api/twitch/live-top", get(live_top_handler))
        .route("/api/twitch/channels", get(channels_status_handler))
        .route("/api/twitch/search", get(search_channels_handler))
        .route("/api/twitch/emotes/{channel_id}", get(channel_emotes_handler))
        .route("/api/twitch/channel-points/{login}", get(channel_points_handler))
        .route("/api/twitch/archive/{login}", get(channel_archive_handler))
        .route("/api/twitch/recent-messages/{channel}", get(recent_messages_handler))
        // Watch Streak & Channel Points Watch-Time Tracking
        .route("/api/watch/heartbeat", post(watch_heartbeat_handler))
        .route("/api/watch/status", get(watch_status_handler))
        .route("/api/watch/orb-ack", post(watch_orb_ack_handler))
        // Twitch OAuth Device Code Flow
        .route("/api/auth/config", get(get_auth_config))
        .route("/api/auth/session", get(get_auth_session).delete(clear_auth_session))
        .route("/api/auth/irc-credentials", get(get_irc_credentials))
        .route("/api/auth/refresh", post(refresh_auth_handler))
        .route("/api/auth/device/start", post(start_device_auth))
        .route("/api/auth/device/poll", post(poll_device_auth))
        .route("/api/auth/sync-follows", post(sync_follows_handler))
        // Decoupled Ad-Block Engine & Manifest Hot-Updater
        .route("/api/adblock/status", get(adblock_status_handler))
        .route("/api/adblock/check-update", post(adblock_check_update))
        .route("/api/adblock/reset-stats", post(adblock_reset_stats))
        .route("/api/adblock/route-a-script", get(route_a_script_handler))
        // Phase 0 Feasibility Diagnostics
        .route("/api/diagnostics/probe/{channel}", get(diagnostics_probe_handler))
        // Local Ad-Filtering HLS Proxy (Live + VOD)
        .route("/api/hls/vod/{vod_id}/master.m3u8", get(hls_vod_master_handler))
        .route("/api/hls/{channel}/master.m3u8", get(hls_master_handler))
        .route("/api/hls/media", get(hls_media_handler))
        .with_state(state)
        .layer(cors);

    if let Some(dist_dir) = static_dist_dir {
        if dist_dir.exists() {
            let index_file = dist_dir.join("index.html");
            let serve = ServeDir::new(dist_dir).not_found_service(ServeFile::new(index_file));
            router = router.fallback_service(serve);
        }
    }

    router
}

pub async fn start_local_server(
    state: AppState,
    port: u16,
    static_dist_dir: Option<PathBuf>,
) -> Result<RunningProxy> {
    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    {
        let mut p = state.proxy_port.write().await;
        *p = local_addr.port();
    }

    // Spawn non-blocking background rules update check if auto_update_rules is enabled
    let bg_state = state.clone();
    tokio::spawn(async move {
        let (auto_update, remote_url) = {
            let s = bg_state.settings.read().await;
            (s.auto_update_rules, s.remote_manifest_url.clone())
        };
        if auto_update && !remote_url.is_empty() {
            let _ = bg_state
                .adblock
                .check_manifest_update(&bg_state.gql, &remote_url)
                .await;
        }
    });

    let app = build_api_router(state, static_dist_dir);
    let handle = tokio::spawn(async move {
        if let Err(err) = axum::serve(listener, app).await {
            tracing::error!("local proxy server error: {}", err);
        }
    });

    Ok(RunningProxy {
        addr: local_addr,
        handle,
    })
}

fn json_error(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

// --- Health ---

async fn health_handler(State(state): State<AppState>) -> Json<HealthResponse> {
    let port = *state.proxy_port.read().await;
    let settings = state.settings.read().await;
    let manifest = state.adblock.active_manifest().await;
    Json(HealthResponse {
        status: "ok".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        proxy_port: port,
        data_dir: state.storage.data_dir().to_string_lossy().to_string(),
        active_strategy: settings.active_strategy,
        manifest_version: manifest.version,
    })
}

// --- Folders ---

async fn get_folders(State(state): State<AppState>) -> Json<FolderStore> {
    Json(state.folders.read().await.clone())
}

async fn replace_folders(
    State(state): State<AppState>,
    Json(mut store): Json<FolderStore>,
) -> Response {
    normalize_folder_store(&mut store);
    if let Err(e) = state.storage.save_folders(&store) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    *state.folders.write().await = store.clone();
    Json(store).into_response()
}

#[derive(Deserialize)]
struct CreateFolderReq {
    name: String,
    color: Option<String>,
}

async fn create_folder(
    State(state): State<AppState>,
    Json(req): Json<CreateFolderReq>,
) -> Response {
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Folder name cannot be empty");
    }

    let mut store = state.folders.write().await;
    let folder = Folder {
        id: Uuid::new_v4().to_string(),
        name,
        color: req.color.unwrap_or_else(|| "vermilion".to_string()),
        collapsed: false,
        order: store.folders.len() as i32,
        channels: vec![],
    };
    store.folders.push(folder);
    normalize_folder_store(&mut store);
    if let Err(e) = state.storage.save_folders(&store) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(store.clone()).into_response()
}

#[derive(Deserialize)]
struct UpdateFolderReq {
    name: Option<String>,
    color: Option<String>,
    collapsed: Option<bool>,
    order: Option<i32>,
    channels: Option<Vec<String>>,
}

async fn update_folder(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateFolderReq>,
) -> Response {
    let mut store = state.folders.write().await;
    let Some(folder) = store.folders.iter_mut().find(|f| f.id == id) else {
        return json_error(StatusCode::NOT_FOUND, "Folder not found");
    };

    if let Some(name) = req.name {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            folder.name = trimmed.to_string();
        }
    }
    if let Some(color) = req.color {
        folder.color = color;
    }
    if let Some(collapsed) = req.collapsed {
        folder.collapsed = collapsed;
    }
    if let Some(order) = req.order {
        folder.order = order;
    }
    if let Some(channels) = req.channels {
        folder.channels = channels;
    }

    normalize_folder_store(&mut store);
    if let Err(e) = state.storage.save_folders(&store) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(store.clone()).into_response()
}

async fn delete_folder(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let mut store = state.folders.write().await;
    let Some(pos) = store.folders.iter().position(|f| f.id == id) else {
        return json_error(StatusCode::NOT_FOUND, "Folder not found");
    };
    let removed = store.folders.remove(pos);
    // Preserve channels by moving them to unfiled instead of silently losing streamers
    store.unfiled_channels.extend(removed.channels);
    normalize_folder_store(&mut store);
    if let Err(e) = state.storage.save_folders(&store) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(store.clone()).into_response()
}

#[derive(Deserialize)]
struct AddChannelReq {
    login: String,
    folder_id: Option<String>,
}

async fn add_channel_handler(
    State(state): State<AppState>,
    Json(req): Json<AddChannelReq>,
) -> Response {
    let norm = normalize_login(&req.login);
    if norm.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Channel login cannot be empty");
    }
    let mut store = state.folders.write().await;
    move_channel(&mut store, &norm, req.folder_id.as_deref());
    if let Err(e) = state.storage.save_folders(&store) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(store.clone()).into_response()
}

async fn remove_channel_handler(
    State(state): State<AppState>,
    Path(login): Path<String>,
) -> Response {
    let mut store = state.folders.write().await;
    remove_channel(&mut store, &login);
    if let Err(e) = state.storage.save_folders(&store) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(store.clone()).into_response()
}

#[derive(Deserialize)]
struct MoveChannelReq {
    login: String,
    target_folder_id: Option<String>,
}

async fn move_channel_handler(
    State(state): State<AppState>,
    Json(req): Json<MoveChannelReq>,
) -> Response {
    let mut store = state.folders.write().await;
    move_channel(&mut store, &req.login, req.target_folder_id.as_deref());
    if let Err(e) = state.storage.save_folders(&store) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(store.clone()).into_response()
}

#[derive(Deserialize)]
struct TogglePinReq {
    login: String,
}

async fn toggle_pin_handler(
    State(state): State<AppState>,
    Json(req): Json<TogglePinReq>,
) -> Response {
    let norm = normalize_login(&req.login);
    let mut store = state.folders.write().await;
    if let Some(pos) = store.pinned_channels.iter().position(|c| c == &norm) {
        store.pinned_channels.remove(pos);
    } else if !norm.is_empty() {
        store.pinned_channels.push(norm);
    }
    if let Err(e) = state.storage.save_folders(&store) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(store.clone()).into_response()
}

#[derive(Deserialize)]
struct ImportFoldersReq {
    json: String,
    merge: Option<bool>,
}

async fn import_folders_handler(
    State(state): State<AppState>,
    Json(req): Json<ImportFoldersReq>,
) -> Response {
    let mut store = state.folders.write().await;
    match import_folders_json(&store, &req.json, req.merge.unwrap_or(true)) {
        Ok(imported) => {
            if let Err(e) = state.storage.save_folders(&imported) {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
            }
            *store = imported.clone();
            Json(imported).into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn export_folders_handler(State(state): State<AppState>) -> Response {
    let store = state.folders.read().await.clone();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"bentostream-folders.json\""),
    );
    (headers, Json(store)).into_response()
}

// --- Settings ---

async fn get_settings(State(state): State<AppState>) -> Json<AppSettings> {
    Json(state.settings.read().await.clone())
}

async fn update_settings(
    State(state): State<AppState>,
    Json(settings): Json<AppSettings>,
) -> Response {
    if let Err(e) = state.storage.save_settings(&settings) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    *state.settings.write().await = settings.clone();
    Json(settings).into_response()
}

// --- Twitch Live Data ---

#[derive(Deserialize)]
struct TopQuery {
    limit: Option<usize>,
}

async fn live_top_handler(
    State(state): State<AppState>,
    Query(q): Query<TopQuery>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    match state
        .gql
        .fetch_top_streams(&manifest, q.limit.unwrap_or(24))
        .await
    {
        Ok(streams) => Json(streams).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct ChannelsQuery {
    logins: Option<String>,
}

async fn channels_status_handler(
    State(state): State<AppState>,
    Query(q): Query<ChannelsQuery>,
) -> Response {
    let logins: Vec<String> = match q.logins {
        Some(raw) if !raw.trim().is_empty() => raw
            .split(',')
            .map(normalize_login)
            .filter(|s| !s.is_empty())
            .collect(),
        _ => {
            let store = state.folders.read().await;
            let mut all = Vec::new();
            for f in &store.folders {
                all.extend(f.channels.clone());
            }
            all.extend(store.unfiled_channels.clone());
            all
        }
    };

    if logins.is_empty() {
        return Json(Vec::<crate::models::ChannelStatus>::new()).into_response();
    }

    let manifest = state.adblock.active_manifest().await;
    match state.gql.fetch_channels_status(&manifest, &logins).await {
        Ok(statuses) => Json(statuses).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
}

async fn search_channels_handler(
    State(state): State<AppState>,
    Query(q): Query<SearchQuery>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    match state.gql.search_channels(&manifest, &q.q).await {
        Ok(results) => Json(results).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

async fn channel_emotes_handler(
    State(state): State<AppState>,
    Path(channel_id): Path<String>,
) -> Json<crate::models::EmoteBundle> {
    Json(state.emotes.fetch_channel_emotes(&channel_id).await)
}

async fn channel_points_handler(
    State(state): State<AppState>,
    Path(login): Path<String>,
) -> Response {
    let clean = normalize_login(&login);
    if clean.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Channel login cannot be empty");
    }
    let manifest = state.adblock.active_manifest().await;
    match state.gql.fetch_channel_points_info(&manifest, &clean).await {
        Ok(info) => Json(info).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct ArchiveQuery {
    period: Option<String>,
}

async fn channel_archive_handler(
    State(state): State<AppState>,
    Path(login): Path<String>,
    Query(q): Query<ArchiveQuery>,
) -> Response {
    let clean = normalize_login(&login);
    if clean.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Channel login cannot be empty");
    }
    let manifest = state.adblock.active_manifest().await;
    let period = q.period.as_deref().unwrap_or("LAST_WEEK");
    match state.gql.fetch_channel_archive(&manifest, &clean, period).await {
        Ok(archive) => Json(archive).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct RecentMessagesQuery {
    limit: Option<usize>,
}

async fn recent_messages_handler(
    State(state): State<AppState>,
    Path(channel): Path<String>,
    Query(q): Query<RecentMessagesQuery>,
) -> Json<crate::models::RecentMessagesResponse> {
    let clean = normalize_login(&channel);
    let messages = state
        .gql
        .fetch_recent_messages(&clean, q.limit.unwrap_or(50))
        .await;
    Json(crate::models::RecentMessagesResponse {
        channel: clean,
        messages,
    })
}

#[derive(Deserialize)]
struct HlsMasterQuery {
    codecs: Option<String>,
}

async fn hls_vod_master_handler(
    State(state): State<AppState>,
    Path(vod_id): Path<String>,
    Query(q): Query<HlsMasterQuery>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    match state
        .gql
        .fetch_vod_master_playlist(&manifest, &vod_id, q.codecs.as_deref())
        .await
    {
        Ok(m3u8) => m3u8_response(m3u8, &[]),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

// --- Watch Streak & Channel Points Watch-Time Tracking ---

#[derive(Deserialize)]
struct WatchHeartbeatReq {
    channels: Vec<WatchHeartbeatChannelReq>,
}

async fn watch_heartbeat_handler(
    State(state): State<AppState>,
    Json(req): Json<WatchHeartbeatReq>,
) -> Json<crate::models::WatchTrackerSnapshot> {
    let enabled = state.settings.read().await.watch_streak_tracking;
    let user_id = match state.ensure_valid_auth(false).await {
        AuthCheck::Valid(s) => s.user_id,
        AuthCheck::Expired(_) | AuthCheck::None => String::new(),
    };
    let snapshot = state
        .watch_tracker
        .record_heartbeat(&user_id, &req.channels, enabled)
        .await;
    Json(snapshot)
}

async fn watch_status_handler(
    State(state): State<AppState>,
) -> Json<crate::models::WatchTrackerSnapshot> {
    let enabled = state.settings.read().await.watch_streak_tracking;
    let authenticated = matches!(state.ensure_valid_auth(false).await, AuthCheck::Valid(_));
    Json(state.watch_tracker.snapshot(enabled, authenticated).await)
}

#[derive(Deserialize)]
struct OrbAckReq {
    channel: String,
}

async fn watch_orb_ack_handler(
    State(state): State<AppState>,
    Json(req): Json<OrbAckReq>,
) -> Json<crate::models::WatchTrackerSnapshot> {
    state
        .watch_tracker
        .acknowledge_orb_claimed(&normalize_login(&req.channel))
        .await;
    let enabled = state.settings.read().await.watch_streak_tracking;
    let authenticated = matches!(state.ensure_valid_auth(false).await, AuthCheck::Valid(_));
    Json(state.watch_tracker.snapshot(enabled, authenticated).await)
}

// --- Twitch OAuth Device Code Flow ---

async fn get_auth_session(State(state): State<AppState>) -> Json<Option<PublicAuthSession>> {
    match state.ensure_valid_auth(false).await {
        AuthCheck::None => Json(None),
        AuthCheck::Valid(s) => Json(Some(PublicAuthSession::from(&s))),
        AuthCheck::Expired(s) => {
            let mut pub_s = PublicAuthSession::from(&s);
            pub_s.needs_reauth = true;
            Json(Some(pub_s))
        }
    }
}

#[derive(Serialize)]
struct IrcCreds {
    authenticated: bool,
    expired: bool,
    login: Option<String>,
    token: Option<String>,
}

async fn get_irc_credentials(State(state): State<AppState>) -> Json<IrcCreds> {
    match state.ensure_valid_auth(false).await {
        AuthCheck::Valid(s) => Json(IrcCreds {
            authenticated: true,
            expired: false,
            login: Some(s.login),
            token: Some(s.access_token),
        }),
        AuthCheck::Expired(s) => Json(IrcCreds {
            authenticated: false,
            expired: true,
            login: Some(s.login),
            token: None,
        }),
        AuthCheck::None => Json(IrcCreds {
            authenticated: false,
            expired: false,
            login: None,
            token: None,
        }),
    }
}

#[derive(Serialize)]
struct RefreshAuthResp {
    refreshed: bool,
    expired: bool,
    session: Option<PublicAuthSession>,
}

async fn refresh_auth_handler(State(state): State<AppState>) -> Json<RefreshAuthResp> {
    match state.ensure_valid_auth(true).await {
        AuthCheck::Valid(s) => Json(RefreshAuthResp {
            refreshed: true,
            expired: false,
            session: Some(PublicAuthSession::from(&s)),
        }),
        AuthCheck::Expired(s) => {
            let mut pub_s = PublicAuthSession::from(&s);
            pub_s.needs_reauth = true;
            Json(RefreshAuthResp {
                refreshed: false,
                expired: true,
                session: Some(pub_s),
            })
        }
        AuthCheck::None => Json(RefreshAuthResp {
            refreshed: false,
            expired: false,
            session: None,
        }),
    }
}

#[derive(Serialize)]
struct AuthConfigResp {
    has_bundled_client_id: bool,
    has_custom_client_id: bool,
    one_click_ready: bool,
}

async fn get_auth_config(State(state): State<AppState>) -> Json<AuthConfigResp> {
    let has_bundled = crate::twitch_oauth::bundled_client_id().is_some();
    let has_custom = state
        .settings
        .read()
        .await
        .twitch_client_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    Json(AuthConfigResp {
        has_bundled_client_id: has_bundled,
        has_custom_client_id: has_custom,
        one_click_ready: has_bundled || has_custom,
    })
}

async fn clear_auth_session(State(state): State<AppState>) -> Response {
    if let Err(e) = state.storage.clear_auth() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    *state.auth.write().await = None;
    Json(json!({ "ok": true })).into_response()
}

#[derive(Deserialize)]
struct DeviceStartReq {
    client_id: Option<String>,
    #[serde(default)]
    use_bundled: bool,
}

async fn start_device_auth(
    State(state): State<AppState>,
    Json(req): Json<DeviceStartReq>,
) -> Response {
    if req.use_bundled {
        let mut settings = state.settings.write().await;
        if settings.twitch_client_id.is_some() {
            settings.twitch_client_id = None;
            let _ = state.storage.save_settings(&settings);
        }
    } else if let Some(cid) = req
        .client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let mut settings = state.settings.write().await;
        settings.twitch_client_id = Some(cid.to_string());
        let _ = state.storage.save_settings(&settings);
    }

    let client_id = state
        .resolve_twitch_client_id(if req.use_bundled {
            None
        } else {
            req.client_id.as_deref()
        })
        .await;

    match state.oauth.start_device_flow(&client_id).await {
        Ok(started) => Json(started).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Deserialize)]
struct DevicePollReq {
    client_id: Option<String>,
    device_code: String,
}

async fn poll_device_auth(
    State(state): State<AppState>,
    Json(req): Json<DevicePollReq>,
) -> Response {
    let effective_id = state
        .resolve_twitch_client_id(req.client_id.as_deref())
        .await;

    match state
        .oauth
        .poll_device_flow(&effective_id, &req.device_code)
        .await
    {
        Ok(PollOutcome::Pending) => Json(DeviceAuthPollResult {
            status: "pending".to_string(),
            session: None,
            message: Some("Waiting for authorization on twitch.tv/activate".to_string()),
        })
        .into_response(),
        Ok(PollOutcome::Expired) => Json(DeviceAuthPollResult {
            status: "expired".to_string(),
            session: None,
            message: Some("Device code expired. Please start login again.".to_string()),
        })
        .into_response(),
        Ok(PollOutcome::Authorized(session)) => {
            if let Err(e) = state.storage.save_auth(&session) {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
            }
            let public = PublicAuthSession::from(&session);
            *state.auth.write().await = Some(session);
            Json(DeviceAuthPollResult {
                status: "authorized".to_string(),
                session: Some(public),
                message: Some("Connected to Twitch!".to_string()),
            })
            .into_response()
        }
        Ok(PollOutcome::Error(msg)) => Json(DeviceAuthPollResult {
            status: "error".to_string(),
            session: None,
            message: Some(msg),
        })
        .into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

async fn sync_follows_handler(State(state): State<AppState>) -> Response {
    let client_id = state.resolve_twitch_client_id(None).await;
    let session = match state.ensure_valid_auth(false).await {
        AuthCheck::Valid(s) => s,
        AuthCheck::Expired(_) => {
            return json_error(
                StatusCode::UNAUTHORIZED,
                "Your Twitch session expired. Please reconnect your Twitch account.",
            );
        }
        AuthCheck::None => {
            return json_error(StatusCode::UNAUTHORIZED, "Connect your Twitch account first.");
        }
    };

    match state
        .oauth
        .fetch_followed_logins(&client_id, &session)
        .await
    {
        Ok(followed) => {
            let mut store = state.folders.write().await;
            let count = followed.len();
            store.unfiled_channels.extend(followed);
            normalize_folder_store(&mut store);
            if let Err(e) = state.storage.save_folders(&store) {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
            }
            Json(json!({ "synced": count, "folders": store.clone() })).into_response()
        }
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

// --- Ad-Block Engine ---

async fn adblock_status_handler(State(state): State<AppState>) -> Response {
    let strategy = state.settings.read().await.active_strategy;
    Json(state.adblock.status_snapshot(strategy).await).into_response()
}

#[derive(Deserialize)]
struct CheckUpdateReq {
    remote_url: Option<String>,
}

async fn adblock_check_update(
    State(state): State<AppState>,
    Json(req): Json<CheckUpdateReq>,
) -> Response {
    let url = {
        let mut settings = state.settings.write().await;
        if let Some(custom) = req.remote_url.filter(|u| !u.trim().is_empty()) {
            settings.remote_manifest_url = custom.trim().to_string();
            let _ = state.storage.save_settings(&settings);
        }
        settings.remote_manifest_url.clone()
    };

    match state.adblock.check_manifest_update(&state.gql, &url).await {
        Ok(status) => Json(status).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

async fn adblock_reset_stats(State(state): State<AppState>) -> Response {
    let strategy = state.settings.read().await.active_strategy;
    state.adblock.reset_stats(strategy).await;
    Json(state.adblock.status_snapshot(strategy).await).into_response()
}

async fn route_a_script_handler(State(state): State<AppState>) -> Response {
    match state.adblock.load_verified_route_a_script(&state.gql).await {
        Ok((script, sha256, verified)) => {
            Json(json!({ "script": script, "sha256": sha256, "verified": verified }))
                .into_response()
        }
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

// --- Phase 0 Diagnostics ---

async fn diagnostics_probe_handler(
    State(state): State<AppState>,
    Path(channel): Path<String>,
) -> Response {
    let settings = state.settings.read().await.clone();
    let result = state
        .adblock
        .run_pipeline_probe(&state.gql, &settings, &channel)
        .await;
    Json(result).into_response()
}

// --- Local HLS Ad-Filtering Proxy ---

async fn hls_master_handler(
    State(state): State<AppState>,
    Path(channel): Path<String>,
    Query(q): Query<HlsMasterQuery>,
) -> Response {
    let clean_channel = normalize_login(&channel);
    if clean_channel.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "invalid channel name");
    }

    let settings = state.settings.read().await.clone();
    let base_url = state.proxy_base_url().await;

    match state
        .adblock
        .fetch_proxied_master_playlist(
            &state.gql,
            &settings,
            &clean_channel,
            &base_url,
            q.codecs.as_deref(),
        )
        .await
    {
        Ok(outcome) => {
            let mut extra: Vec<(&'static str, String)> = Vec::new();
            if !outcome.restricted_bitrates.is_empty() {
                extra.push((
                    "x-bento-restricted-qualities",
                    outcome.restricted_bitrates.join(","),
                ));
            }
            m3u8_response(outcome.playlist, &extra)
        }
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct HlsMediaQuery {
    channel: String,
    quality: Option<String>,
    u: String,
}

async fn hls_media_handler(
    State(state): State<AppState>,
    Query(q): Query<HlsMediaQuery>,
) -> Response {
    let Ok(bytes) = URL_SAFE_NO_PAD.decode(&q.u) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid upstream playlist encoding");
    };
    let Ok(upstream_url) = String::from_utf8(bytes) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid upstream URL utf8");
    };

    if !is_allowed_hls_upstream(&upstream_url) {
        return json_error(
            StatusCode::FORBIDDEN,
            "upstream playlist host is not an allowed Twitch HLS host",
        );
    }

    let settings = state.settings.read().await.clone();
    let quality = q.quality.unwrap_or_else(|| "source".to_string());

    match state
        .adblock
        .fetch_clean_media_playlist(&state.gql, &settings, &q.channel, &upstream_url, &quality)
        .await
    {
        Ok(outcome) => {
            let mut extra: Vec<(&'static str, String)> = Vec::new();
            if let Some(action) = outcome.ad_action {
                extra.push(("x-bento-ad-action", action));
            }
            if let Some(secs) = outcome.ad_break_duration_secs {
                extra.push(("x-bento-ad-break-secs", secs.to_string()));
            }
            m3u8_response(outcome.playlist, &extra)
        }
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

fn is_allowed_hls_upstream(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let h = host.to_lowercase();
    h.ends_with(".ttvnw.net")
        || h.ends_with(".twitch.tv")
        || h.ends_with(".cloudfront.net")
        || h == "127.0.0.1"
        || h == "localhost"
}

fn m3u8_response(body: String, extra_headers: &[(&'static str, String)]) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/vnd.apple.mpegurl; charset=utf-8"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-store, must-revalidate"),
    );
    for (k, v) in extra_headers {
        if let (Ok(name), Ok(val)) = (
            axum::http::header::HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.insert(name, val);
        }
    }
    (StatusCode::OK, headers, body).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tempfile::tempdir;
    use tower::ServiceExt;

    #[tokio::test]
    async fn api_health_and_folder_crud_work_end_to_end() {
        let dir = tempdir().unwrap();
        let storage = AppStorage::new(dir.path().to_path_buf()).unwrap();
        let state = AppState::initialize(storage).unwrap();
        let app = build_api_router(state, None);

        // 1. Health check
        let resp = app
            .clone()
            .oneshot(Request::builder().uri("/api/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 2. Create folder
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/folders")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"name":"Speedruns","color":"cobalt"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 3. Reject forbidden SSRF host on HLS media proxy
        let bad = URL_SAFE_NO_PAD.encode(b"http://169.254.169.254/latest/meta-data");
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/hls/media?channel=test&u={}", bad))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        // 4. Watch tracker status & unauthenticated heartbeat return 200 cleanly
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/watch/status")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/watch/heartbeat")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"channels":[{"login":"caedrel","channel_id":"1","broadcast_id":"99"}]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 5. Auth config endpoint reports one-click readiness cleanly
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/api/auth/config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }
}
