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

use crate::adblock::hls_rewriter::analyze_and_strip_media_playlist;
use crate::adblock::manifest::ManifestManager;
use crate::adblock::AdblockEngine;
use crate::drops_points::{verify_web_auth_token, DropsPointsService};
use crate::emotes::EmoteService;
use crate::ll_origin::{
    is_ll_origin_eligible, parse_upstream_media, LlOriginManager, ServePlaylistResult,
};
use crate::models::{
    AppSettings, AuthSession, ClientIntegrityRecord, DeviceAuthPollResult, Folder, FolderStore,
    HealthResponse, PublicAuthSession, PublicClientIntegrityStatus, PublicWebAuthSession,
    StrategyKind, WatchHeartbeatChannelReq, WebAuthSession,
};
use crate::storage::{
    import_folders_json, move_channel, normalize_folder_store, normalize_login, remove_channel,
    AppStorage,
};
use crate::twitch_gql::{is_integrity_error, TwitchGqlClient};
use crate::twitch_oauth::{PollOutcome, TwitchOAuthClient};
use crate::watch_tracker::WatchTracker;

#[derive(Clone)]
pub struct AppState {
    pub storage: AppStorage,
    pub folders: Arc<RwLock<FolderStore>>,
    pub settings: Arc<RwLock<AppSettings>>,
    pub auth: Arc<RwLock<Option<AuthSession>>>,
    pub web_auth: Arc<RwLock<Option<WebAuthSession>>>,
    pub client_integrity: Arc<RwLock<Option<ClientIntegrityRecord>>>,
    pub gql: TwitchGqlClient,
    pub oauth: TwitchOAuthClient,
    pub adblock: AdblockEngine,
    pub ll_origins: LlOriginManager,
    pub emotes: EmoteService,
    pub watch_tracker: WatchTracker,
    pub drops_points: DropsPointsService,
    pub proxy_port: Arc<RwLock<u16>>,
}

impl AppState {
    pub fn initialize(storage: AppStorage) -> Result<Self> {
        let folders = storage.load_folders()?;
        let settings = storage.load_settings()?;
        let auth = storage.load_auth()?;
        let web_auth = storage.load_web_auth().unwrap_or(None);
        let client_integrity = storage.load_client_integrity().unwrap_or(None);
        let gql = TwitchGqlClient::new()?;
        let oauth = TwitchOAuthClient::new(gql.http().clone());
        let emotes = EmoteService::new(gql.http().clone());
        let watch_tracker = WatchTracker::new(gql.http().clone());
        let drops_points = DropsPointsService::new();
        let ll_origins = LlOriginManager::new()?;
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
            web_auth: Arc::new(RwLock::new(web_auth)),
            client_integrity: Arc::new(RwLock::new(client_integrity)),
            gql,
            oauth,
            adblock,
            ll_origins,
            emotes,
            watch_tracker,
            drops_points,
            proxy_port: Arc::new(RwLock::new(0)),
        })
    }

    pub async fn proxy_base_url(&self) -> String {
        let port = *self.proxy_port.read().await;
        format!("http://127.0.0.1:{}", port)
    }

    pub async fn active_integrity(&self) -> Option<ClientIntegrityRecord> {
        let guard = self.client_integrity.read().await;
        guard.as_ref().filter(|r| r.is_fresh()).cloned()
    }

    pub async fn save_client_integrity(
        &self,
        record: ClientIntegrityRecord,
    ) -> Result<PublicClientIntegrityStatus> {
        self.storage.save_client_integrity(&record)?;
        let status = PublicClientIntegrityStatus::from(&record);
        *self.client_integrity.write().await = Some(record);
        Ok(status)
    }

    pub async fn clear_client_integrity(&self) -> Result<()> {
        self.storage.clear_client_integrity()?;
        *self.client_integrity.write().await = None;
        Ok(())
    }

    pub async fn save_verified_web_auth(&self, raw_token: &str) -> Result<PublicWebAuthSession> {
        let manifest = self.adblock.active_manifest().await;
        let integrity = self.active_integrity().await;
        let session =
            verify_web_auth_token(&self.gql, &manifest, raw_token, integrity.as_ref()).await?;
        self.storage.save_web_auth(&session)?;
        let public = PublicWebAuthSession::from(&session);
        *self.web_auth.write().await = Some(session);
        self.drops_points.clear_cache().await;
        Ok(public)
    }

    pub async fn clear_web_auth(&self) -> Result<()> {
        self.storage.clear_web_auth()?;
        *self.web_auth.write().await = None;
        self.drops_points.clear_cache().await;
        Ok(())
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
        // Channel Points Leaderboard, Auto-Claim, Predictions, Goals, Moments, Raids & Drops
        .route("/api/twitch/points/leaderboard", get(points_leaderboard_handler))
        .route("/api/twitch/points/auto-claim", post(points_auto_claim_handler))
        .route("/api/twitch/points/claim-orb", post(points_claim_orb_handler))
        .route("/api/twitch/raids/join", post(raids_join_handler))
        .route("/api/twitch/predictions/bet", post(predictions_bet_handler))
        .route("/api/twitch/moments/claim", post(moments_claim_handler))
        .route("/api/twitch/goals/contribute", post(goals_contribute_handler))
        .route("/api/twitch/drops", get(drops_overview_handler))
        .route("/api/twitch/drops/claim", post(drops_claim_handler))
        .route(
            "/api/twitch/drops/channel/{channel_id}",
            get(drops_channel_available_handler),
        )
        // Client-Integrity (KPSDK) Token Cache
        .route(
            "/api/twitch/client-integrity",
            get(get_client_integrity_handler)
                .post(save_client_integrity_handler)
                .delete(clear_client_integrity_handler),
        )
        // Watch Streak & Channel Points Watch-Time Tracking
        .route("/api/watch/heartbeat", post(watch_heartbeat_handler))
        .route("/api/watch/status", get(watch_status_handler))
        .route("/api/watch/orb-ack", post(watch_orb_ack_handler))
        // Twitch OAuth Device Code Flow & Optional First-Party Web auth-token
        .route("/api/auth/config", get(get_auth_config))
        .route("/api/auth/session", get(get_auth_session).delete(clear_auth_session))
        .route(
            "/api/auth/web-token",
            get(get_web_auth_handler)
                .post(save_web_auth_handler)
                .delete(clear_web_auth_handler),
        )
        .route("/api/auth/irc-credentials", get(get_irc_credentials))
        .route("/api/auth/pubsub-credentials", get(get_pubsub_credentials))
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
        // Local Ad-Filtering HLS Proxy (Live + VOD + Local LL-HLS CMAF Parts Origin)
        .route("/api/hls/vod/{vod_id}/master.m3u8", get(hls_vod_master_handler))
        .route("/api/hls/ll/{stream_key}/playlist.m3u8", get(hls_ll_playlist_handler))
        .route("/api/hls/ll/{stream_key}/part/{msn}/{idx}", get(hls_ll_part_handler))
        .route("/api/hls/ll/{stream_key}/seg/{msn}", get(hls_ll_segment_handler))
        .route(
            "/api/hls/ll/channel/{channel}",
            delete(hls_ll_release_channel_handler),
        )
        .route("/api/hls/{channel}/master.m3u8", get(hls_master_handler))
        .route("/api/hls/media", get(hls_media_handler))
        .route("/api/hls/segment", get(hls_segment_handler))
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
    let web_token = state
        .web_auth
        .read()
        .await
        .as_ref()
        .map(|w| w.auth_token.clone());
    let integrity = state.active_integrity().await;
    match state
        .gql
        .fetch_vod_master_playlist(
            &manifest,
            &vod_id,
            q.codecs.as_deref(),
            web_token.as_deref(),
            integrity.as_ref(),
        )
        .await
    {
        Ok(m3u8) => m3u8_response(m3u8, &[]),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

// --- Optional First-Party Web auth-token (Turbo, Sub-Only VODs, Auto-Claim, Drops) ---

async fn get_web_auth_handler(State(state): State<AppState>) -> Json<PublicWebAuthSession> {
    let guard = state.web_auth.read().await;
    match guard.as_ref() {
        Some(s) => Json(PublicWebAuthSession::from(s)),
        None => Json(PublicWebAuthSession::disconnected()),
    }
}

#[derive(Deserialize)]
struct SaveWebAuthReq {
    auth_token: String,
}

async fn save_web_auth_handler(
    State(state): State<AppState>,
    Json(req): Json<SaveWebAuthReq>,
) -> Response {
    match state.save_verified_web_auth(&req.auth_token).await {
        Ok(pub_session) => Json(pub_session).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn clear_web_auth_handler(State(state): State<AppState>) -> Response {
    if let Err(e) = state.clear_web_auth().await {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(PublicWebAuthSession::disconnected()).into_response()
}

// --- Client-Integrity (KPSDK) Token Cache ---

async fn get_client_integrity_handler(
    State(state): State<AppState>,
) -> Json<PublicClientIntegrityStatus> {
    let guard = state.client_integrity.read().await;
    match guard.as_ref() {
        Some(r) => Json(PublicClientIntegrityStatus::from(r)),
        None => Json(PublicClientIntegrityStatus::empty()),
    }
}

#[derive(Deserialize)]
struct SaveClientIntegrityReq {
    token: String,
    device_id: String,
    #[serde(default)]
    user_agent: String,
    expires_at_ms: i64,
}

async fn save_client_integrity_handler(
    State(state): State<AppState>,
    Json(req): Json<SaveClientIntegrityReq>,
) -> Response {
    if req.token.trim().is_empty() || req.device_id.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "token and device_id are required");
    }
    let rec = ClientIntegrityRecord {
        token: req.token.trim().to_string(),
        device_id: req.device_id.trim().to_string(),
        user_agent: req.user_agent.trim().to_string(),
        expires_at_ms: req.expires_at_ms,
        obtained_at: chrono::Utc::now(),
    };
    match state.save_client_integrity(rec).await {
        Ok(status) => Json(status).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn clear_client_integrity_handler(State(state): State<AppState>) -> Response {
    if let Err(e) = state.clear_client_integrity().await {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(PublicClientIntegrityStatus::empty()).into_response()
}

// --- Channel Points Leaderboard, Bonus Orb Auto-Claim & Drops Tracker ---

async fn points_leaderboard_handler(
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

    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .fetch_points_leaderboard(
            &state.gql,
            &manifest,
            web_auth.as_ref(),
            &logins,
            integrity.as_ref(),
        )
        .await
    {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct AutoClaimPointsReq {
    channels: Vec<String>,
}

async fn points_auto_claim_handler(
    State(state): State<AppState>,
    Json(req): Json<AutoClaimPointsReq>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .auto_claim_bonus_orbs(
            &state.gql,
            &manifest,
            web_auth.as_ref(),
            &req.channels,
            integrity.as_ref(),
        )
        .await
    {
        Ok(resp) => {
            // Reset watch tracker orb timers for any channels whose bonus orb was just claimed
            for ev in &resp.claimed {
                state.watch_tracker.acknowledge_orb_claimed(&ev.login).await;
            }
            Json(resp).into_response()
        }
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

async fn drops_overview_handler(State(state): State<AppState>) -> Response {
    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .fetch_drops_overview(&state.gql, &manifest, web_auth.as_ref(), integrity.as_ref())
        .await
    {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct ClaimDropReq {
    drop_instance_id: String,
}

async fn drops_claim_handler(
    State(state): State<AppState>,
    Json(req): Json<ClaimDropReq>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .claim_drop_reward(
            &state.gql,
            &manifest,
            web_auth.as_ref(),
            &req.drop_instance_id,
            integrity.as_ref(),
        )
        .await
    {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct ClaimOrbReq {
    channel_id: String,
    #[serde(default)]
    login: String,
    claim_id: String,
}

async fn points_claim_orb_handler(
    State(state): State<AppState>,
    Json(req): Json<ClaimOrbReq>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .claim_orb_by_id(
            &state.gql,
            &manifest,
            web_auth.as_ref(),
            &req.channel_id,
            &req.login,
            &req.claim_id,
            integrity.as_ref(),
        )
        .await
    {
        Ok(Some(ev)) => {
            if !req.login.trim().is_empty() {
                state.watch_tracker.acknowledge_orb_claimed(&req.login).await;
            }
            Json(json!({
                "claimed": true,
                "event": ev,
                "session_orbs_claimed": state.drops_points.session_orbs_claimed(),
                "session_bonus_points": state.drops_points.session_bonus_points(),
            }))
            .into_response()
        }
        Ok(None) => Json(json!({
            "claimed": false,
            "event": null,
            "session_orbs_claimed": state.drops_points.session_orbs_claimed(),
            "session_bonus_points": state.drops_points.session_bonus_points(),
        }))
        .into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct JoinRaidReq {
    raid_id: String,
}

async fn raids_join_handler(
    State(state): State<AppState>,
    Json(req): Json<JoinRaidReq>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .join_raid(
            &state.gql,
            &manifest,
            web_auth.as_ref(),
            &req.raid_id,
            integrity.as_ref(),
        )
        .await
    {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct MakePredictionReq {
    event_id: String,
    outcome_id: String,
    points: u64,
}

async fn predictions_bet_handler(
    State(state): State<AppState>,
    Json(req): Json<MakePredictionReq>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .make_prediction(
            &state.gql,
            &manifest,
            web_auth.as_ref(),
            &req.event_id,
            &req.outcome_id,
            req.points,
            integrity.as_ref(),
        )
        .await
    {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Deserialize)]
struct ClaimMomentReq {
    moment_id: String,
}

async fn moments_claim_handler(
    State(state): State<AppState>,
    Json(req): Json<ClaimMomentReq>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .claim_moment(
            &state.gql,
            &manifest,
            web_auth.as_ref(),
            &req.moment_id,
            integrity.as_ref(),
        )
        .await
    {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct ContributeGoalReq {
    channel_id: String,
    goal_id: String,
    amount: u64,
}

async fn goals_contribute_handler(
    State(state): State<AppState>,
    Json(req): Json<ContributeGoalReq>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .contribute_community_goal(
            &state.gql,
            &manifest,
            web_auth.as_ref(),
            &req.channel_id,
            &req.goal_id,
            req.amount,
            integrity.as_ref(),
        )
        .await
    {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn drops_channel_available_handler(
    State(state): State<AppState>,
    Path(channel_id): Path<String>,
) -> Response {
    let manifest = state.adblock.active_manifest().await;
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .drops_points
        .fetch_channel_available_drops(
            &state.gql,
            &manifest,
            web_auth.as_ref(),
            &channel_id,
            integrity.as_ref(),
        )
        .await
    {
        Ok(resp) => Json(resp).into_response(),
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
struct PubSubCreds {
    authenticated: bool,
    user_id: Option<String>,
    auth_token: Option<String>,
}

async fn get_pubsub_credentials(State(state): State<AppState>) -> Json<PubSubCreds> {
    let guard = state.web_auth.read().await;
    match guard.as_ref().filter(|w| !w.auth_token.is_empty()) {
        Some(w) => Json(PubSubCreds {
            authenticated: true,
            user_id: Some(w.user_id.clone()),
            auth_token: Some(w.auth_token.clone()),
        }),
        None => Json(PubSubCreds {
            authenticated: false,
            user_id: None,
            auth_token: None,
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
    let integrity = state.active_integrity().await;
    let result = state
        .adblock
        .run_pipeline_probe(&state.gql, &settings, &channel, integrity.as_ref())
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
    let web_auth = state.web_auth.read().await.clone();
    let integrity = state.active_integrity().await;

    match state
        .adblock
        .fetch_proxied_master_playlist(
            &state.gql,
            &settings,
            &clean_channel,
            &base_url,
            q.codecs.as_deref(),
            web_auth.as_ref(),
            integrity.as_ref(),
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
            if outcome.used_turbo {
                extra.push(("x-bento-turbo", "1".to_string()));
            }
            m3u8_response(outcome.playlist, &extra)
        }
        Err(e) => {
            let msg = e.to_string();
            if is_integrity_error(&msg) {
                let _ = state.clear_client_integrity().await;
                let mut headers = HeaderMap::new();
                headers.insert(
                    axum::http::header::HeaderName::from_static("x-bento-integrity-required"),
                    HeaderValue::from_static("1"),
                );
                return (
                    StatusCode::BAD_GATEWAY,
                    headers,
                    Json(json!({ "error": msg, "integrity_required": true })),
                )
                    .into_response();
            }
            json_error(StatusCode::BAD_GATEWAY, msg)
        }
    }
}

#[derive(Deserialize)]
struct HlsMediaQuery {
    channel: String,
    quality: Option<String>,
    u: String,
    #[serde(rename = "_HLS_msn")]
    hls_msn: Option<u64>,
    #[serde(rename = "_HLS_part")]
    hls_part: Option<usize>,
}

#[derive(Deserialize)]
struct HlsLlPlaylistQuery {
    #[serde(rename = "_HLS_msn")]
    hls_msn: Option<u64>,
    #[serde(rename = "_HLS_part")]
    hls_part: Option<usize>,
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
    let base_url = state.proxy_base_url().await;
    let integrity = state.active_integrity().await;
    let ll_enabled = settings.low_latency && settings.ll_parts_origin;

    // Hot path: if a healthy local LL-HLS CMAF Parts Origin is already running for this
    // channel+variant, serve directly with RFC 8216bis blocking reload (zero extra upstream poll).
    if ll_enabled {
        if let Some(origin) = state.ll_origins.get_active(&q.channel, &upstream_url).await {
            if let ServePlaylistResult::Ready(ll_m3u8) =
                origin.serve_playlist(q.hls_msn, q.hls_part, &base_url).await
            {
                return m3u8_response(ll_m3u8, &[("x-bento-ll-origin", "1".to_string())]);
            }
        }
    }

    match state
        .adblock
        .fetch_clean_media_playlist(
            &state.gql,
            &settings,
            &q.channel,
            &upstream_url,
            &quality,
            &base_url,
            integrity.as_ref(),
        )
        .await
    {
        Ok(outcome) => {
            // Cold start / post-ad recovery: if enabled and this is a clean, live CMAF playlist
            // with Twitch prefetch hints, spawn our bounded local LL-HLS Parts Origin.
            if ll_enabled && outcome.ad_action.is_none() {
                let manifest = state.adblock.active_manifest().await;
                let passthrough_ad = if matches!(settings.active_strategy, StrategyKind::Passthrough)
                {
                    analyze_and_strip_media_playlist(
                        &outcome.playlist,
                        &manifest.ad_detection,
                        false,
                    )
                    .ad_detected
                } else {
                    false
                };

                let parsed = parse_upstream_media(&outcome.playlist, &upstream_url);
                if is_ll_origin_eligible(&parsed, passthrough_ad) {
                    if let Some(origin) = state
                        .ll_origins
                        .spawn_from_seed(
                            &q.channel,
                            &upstream_url,
                            parsed,
                            manifest.ad_detection,
                        )
                        .await
                    {
                        if origin.wait_ready(std::time::Duration::from_millis(1200)).await {
                            if let ServePlaylistResult::Ready(ll_m3u8) =
                                origin.serve_playlist(None, None, &base_url).await
                            {
                                return m3u8_response(
                                    ll_m3u8,
                                    &[("x-bento-ll-origin", "1".to_string())],
                                );
                            }
                        }
                    }
                }
            }

            let mut extra: Vec<(&'static str, String)> = Vec::new();
            if let Some(action) = outcome.ad_action {
                extra.push(("x-bento-ad-action", action));
            }
            if let Some(secs) = outcome.ad_break_duration_secs {
                extra.push(("x-bento-ad-break-secs", secs.to_string()));
            }
            if outcome.prefetch_promoted > 0 {
                extra.push((
                    "x-bento-prefetch-promoted",
                    outcome.prefetch_promoted.to_string(),
                ));
            }
            m3u8_response(outcome.playlist, &extra)
        }
        Err(e) => json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

async fn hls_ll_playlist_handler(
    State(state): State<AppState>,
    Path(stream_key): Path<String>,
    Query(q): Query<HlsLlPlaylistQuery>,
) -> Response {
    let Some(origin) = state.ll_origins.get_by_key(&stream_key).await else {
        return json_error(StatusCode::NOT_FOUND, "LL-HLS origin not found");
    };
    let base_url = state.proxy_base_url().await;
    match origin
        .serve_playlist(q.hls_msn, q.hls_part, &base_url)
        .await
    {
        ServePlaylistResult::Ready(m3u8) => {
            m3u8_response(m3u8, &[("x-bento-ll-origin", "1".to_string())])
        }
        ServePlaylistResult::Fallback => {
            json_error(StatusCode::SERVICE_UNAVAILABLE, "LL-HLS origin fell back")
        }
    }
}

async fn hls_ll_part_handler(
    State(state): State<AppState>,
    Path((stream_key, msn, idx)): Path<(String, u64, usize)>,
) -> Response {
    let Some(origin) = state.ll_origins.get_by_key(&stream_key).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(bytes) = origin.get_part_bytes(msn, idx).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("video/mp4"));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=10"),
    );
    (StatusCode::OK, headers, bytes).into_response()
}

async fn hls_ll_segment_handler(
    State(state): State<AppState>,
    Path((stream_key, msn)): Path<(String, u64)>,
) -> Response {
    let Some(origin) = state.ll_origins.get_by_key(&stream_key).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(bytes) = origin.get_segment_bytes(msn).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("video/mp4"));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=10"),
    );
    (StatusCode::OK, headers, bytes).into_response()
}

async fn hls_ll_release_channel_handler(
    State(state): State<AppState>,
    Path(channel): Path<String>,
) -> Response {
    let released = state.ll_origins.release_channel(&channel).await;
    Json(json!({ "released": released })).into_response()
}

#[derive(Deserialize)]
struct HlsSegmentQuery {
    u: String,
}

/// Streams a promoted `#EXT-X-TWITCH-PREFETCH` live-edge video segment directly from
/// Twitch's CDN to `hls.js` without waiting for full segment completion.
async fn hls_segment_handler(
    State(state): State<AppState>,
    Query(q): Query<HlsSegmentQuery>,
) -> Response {
    let Ok(bytes) = URL_SAFE_NO_PAD.decode(&q.u) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid upstream segment encoding");
    };
    let Ok(upstream_url) = String::from_utf8(bytes) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid upstream URL utf8");
    };

    if !is_allowed_hls_upstream(&upstream_url) {
        return json_error(
            StatusCode::FORBIDDEN,
            "upstream segment host is not an allowed Twitch CDN host",
        );
    }

    let resp = match state
        .gql
        .http()
        .get(&upstream_url)
        .header("Accept", "*/*")
        .header("Referer", "https://player.twitch.tv")
        .header("Origin", "https://player.twitch.tv")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return json_error(StatusCode::BAD_GATEWAY, e.to_string()),
    };

    let status = resp.status();
    if !status.is_success() {
        return json_error(
            StatusCode::BAD_GATEWAY,
            format!("upstream prefetch segment returned HTTP {}", status),
        );
    }

    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("video/mp2t")
        .to_string();

    let mut headers = HeaderMap::new();
    if let Ok(ct) = HeaderValue::from_str(&content_type) {
        headers.insert(header::CONTENT_TYPE, ct);
    }
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-store"),
    );

    let stream = resp.bytes_stream();
    let body = axum::body::Body::from_stream(stream);
    (StatusCode::OK, headers, body).into_response()
}

pub(crate) fn is_allowed_hls_upstream(raw: &str) -> bool {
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

    #[tokio::test]
    async fn web_auth_integrity_segment_ssrf_and_points_routes_work() {
        let dir = tempdir().unwrap();
        let storage = AppStorage::new(dir.path().to_path_buf()).unwrap();
        let state = AppState::initialize(storage).unwrap();
        let app = build_api_router(state, None);

        // 1. Reject forbidden SSRF host on streaming prefetch segment endpoint
        let bad_seg = URL_SAFE_NO_PAD.encode(b"http://169.254.169.254/latest/meta-data");
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/hls/segment?u={}", bad_seg))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        // 2. Web auth starts disconnected
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/auth/web-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 3. Client-Integrity save -> read -> delete lifecycle (decodes is_bad_bot, never leaks raw token)
        let exp = chrono::Utc::now().timestamp_millis() + 3_600_000;
        let paseto_payload = URL_SAFE_NO_PAD.encode(br#"{"is_bad_bot":"false","v":1}SIGBYTES"#);
        let paseto_tok = format!("v4.public.{}", paseto_payload);
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/twitch/client-integrity")
                    .header("content-type", "application/json")
                    .body(Body::from(format!(
                        r#"{{"token":"{}","device_id":"1234567890abcdef","user_agent":"TestUA","expires_at_ms":{}}}"#,
                        paseto_tok, exp
                    )))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024)
            .await
            .unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(text.contains(r#""valid":true"#));
        assert!(text.contains(r#""is_bad_bot":false"#));
        assert!(!text.contains(&paseto_tok));

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri("/api/twitch/client-integrity")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 4. Points leaderboard, PubSub creds, JoinRaid, Moments, Predictions & Goals respond cleanly when web auth is disconnected
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/twitch/points/leaderboard")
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
                    .uri("/api/auth/pubsub-credentials")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let ps_body = axum::body::to_bytes(resp.into_body(), 8 * 1024).await.unwrap();
        assert!(String::from_utf8(ps_body.to_vec())
            .unwrap()
            .contains(r#""authenticated":false"#));

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/twitch/raids/join")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"raid_id":"raid-test-1"}"#))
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
                    .uri("/api/twitch/moments/claim")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"moment_id":"moment-test-1"}"#))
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
                    .uri("/api/twitch/predictions/bet")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"event_id":"ev1","outcome_id":"o1","points":100}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/twitch/goals/contribute")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"channel_id":"123","goal_id":"g1","amount":100}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/twitch/points/auto-claim")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"channels":["shroud"]}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn ll_hls_origin_end_to_end_parts_fallback_and_release_work() {
        fn make_box(fourcc: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let size = (8 + payload.len()) as u32;
            let mut out = Vec::with_capacity(size as usize);
            out.extend_from_slice(&size.to_be_bytes());
            out.extend_from_slice(fourcc);
            out.extend_from_slice(payload);
            out
        }
        fn make_full_box(fourcc: &[u8; 4], version: u8, flags: u32, payload: &[u8]) -> Vec<u8> {
            let mut body = Vec::with_capacity(4 + payload.len());
            body.push(version);
            body.push(((flags >> 16) & 0xff) as u8);
            body.push(((flags >> 8) & 0xff) as u8);
            body.push((flags & 0xff) as u8);
            body.extend_from_slice(payload);
            make_box(fourcc, &body)
        }

        // Build synthetic init.mp4 (track 1 video @ 90kHz)
        let mut tkhd = vec![0u8; 20];
        tkhd[8..12].copy_from_slice(&1u32.to_be_bytes());
        let mut mdhd = vec![0u8; 16];
        mdhd[8..12].copy_from_slice(&90_000u32.to_be_bytes());
        let mut hdlr = vec![0u8; 12];
        hdlr[4..8].copy_from_slice(b"vide");
        let mut mdia = Vec::new();
        mdia.extend_from_slice(&make_full_box(b"mdhd", 0, 0, &mdhd));
        mdia.extend_from_slice(&make_full_box(b"hdlr", 0, 0, &hdlr));
        let mut trak = Vec::new();
        trak.extend_from_slice(&make_full_box(b"tkhd", 0, 3, &tkhd));
        trak.extend_from_slice(&make_box(b"mdia", &mdia));
        let mut init_mp4 = make_box(b"ftyp", b"iso5\x00\x00\x00\x01iso5cmfc");
        init_mp4.extend_from_slice(&make_box(b"moov", &make_box(b"trak", &trak)));

        // Build synthetic 2-part CMAF segment (each part 6 frames × 1500 / 90000 = 0.100s)
        let build_part = |keyframe: bool, fill: u8| -> Vec<u8> {
            let tfhd = make_full_box(b"tfhd", 0, 0x020000, &1u32.to_be_bytes());
            let mut trun_body = Vec::new();
            trun_body.extend_from_slice(&6u32.to_be_bytes());
            let fsf: u32 = if keyframe { 0x0200_0000 } else { 0x0101_0000 };
            trun_body.extend_from_slice(&fsf.to_be_bytes());
            for _ in 0..6 {
                trun_body.extend_from_slice(&1500u32.to_be_bytes());
            }
            let trun = make_full_box(b"trun", 0, 0x000104, &trun_body);
            let mut traf = Vec::new();
            traf.extend_from_slice(&tfhd);
            traf.extend_from_slice(&trun);
            let mut out = make_box(b"moof", &make_box(b"traf", &traf));
            out.extend_from_slice(&make_box(b"mdat", &vec![fill; 64]));
            out
        };
        let p0 = build_part(true, 0x11);
        let p1 = build_part(false, 0x22);
        let mut seg102 = Vec::new();
        seg102.extend_from_slice(&p0);
        seg102.extend_from_slice(&p1);

        // Start mock loopback CMAF + MPEG-TS upstream server
        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_port = mock_listener.local_addr().unwrap().port();
        let mock_base = format!("http://127.0.0.1:{}", mock_port);

        let cmaf_playlist = format!(
            "#EXTM3U\n\
             #EXT-X-VERSION:7\n\
             #EXT-X-TARGETDURATION:6\n\
             #EXT-X-MEDIA-SEQUENCE:100\n\
             #EXT-X-MAP:URI=\"{base}/init.mp4\"\n\
             #EXTINF:2.000,live\n\
             {base}/seg100.mp4\n\
             #EXTINF:2.000,live\n\
             {base}/seg101.mp4\n\
             #EXT-X-TWITCH-PREFETCH:{base}/seg102.mp4\n",
            base = mock_base
        );
        let ts_playlist = format!(
            "#EXTM3U\n\
             #EXT-X-VERSION:3\n\
             #EXT-X-TARGETDURATION:6\n\
             #EXT-X-MEDIA-SEQUENCE:200\n\
             #EXTINF:2.000,live\n\
             {base}/seg200.ts\n\
             #EXT-X-TWITCH-PREFETCH:{base}/seg201.ts\n",
            base = mock_base
        );

        let init_clone = init_mp4.clone();
        let seg102_clone = seg102.clone();
        let mock_router = Router::new()
            .route(
                "/cmaf.m3u8",
                get(move || {
                    let body = cmaf_playlist.clone();
                    async move { body }
                }),
            )
            .route(
                "/ts.m3u8",
                get(move || {
                    let body = ts_playlist.clone();
                    async move { body }
                }),
            )
            .route(
                "/init.mp4",
                get(move || {
                    let b = init_clone.clone();
                    async move { b }
                }),
            )
            .route(
                "/seg102.mp4",
                get(move || {
                    let b = seg102_clone.clone();
                    async move { b }
                }),
            );
        let mock_task = tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_router).await;
        });

        let dir = tempdir().unwrap();
        let storage = AppStorage::new(dir.path().to_path_buf()).unwrap();
        let state = AppState::initialize(storage).unwrap();
        *state.proxy_port.write().await = 14280;
        let app = build_api_router(state.clone(), None);

        // 1. CMAF stream activates LL-HLS Parts Origin on first request
        let cmaf_url = format!("{}/cmaf.m3u8", mock_base);
        let encoded_cmaf = URL_SAFE_NO_PAD.encode(cmaf_url.as_bytes());
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/hls/media?channel=lltest&quality=1080p60&u={}",
                        encoded_cmaf
                    ))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get("x-bento-ll-origin")
                .and_then(|v| v.to_str().ok()),
            Some("1")
        );
        let body_bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let playlist_text = String::from_utf8(body_bytes.to_vec()).unwrap();
        assert!(playlist_text.contains("#EXT-X-VERSION:9"));
        assert!(playlist_text.contains("CAN-BLOCK-RELOAD=YES"));
        assert!(playlist_text.contains("#EXT-X-PART:DURATION=0.10000"));
        assert!(playlist_text.contains("/part/102/0"));

        // 2. Fetch part 102/0 directly from memory ring buffer
        let key = crate::ll_origin::LlOriginManager::stream_key("lltest", &cmaf_url);
        let part_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/hls/ll/{}/part/102/0", key))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(part_resp.status(), StatusCode::OK);
        assert_eq!(
            part_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("video/mp4")
        );
        let part_bytes = axum::body::to_bytes(part_resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        assert_eq!(part_bytes.as_ref(), p0.as_slice());

        // 3. MPEG-TS channel automatically stays on standard clean HLS (no LL header)
        let ts_url = format!("{}/ts.m3u8", mock_base);
        let encoded_ts = URL_SAFE_NO_PAD.encode(ts_url.as_bytes());
        let ts_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/hls/media?channel=tschan&quality=720p&u={}",
                        encoded_ts
                    ))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ts_resp.status(), StatusCode::OK);
        assert!(ts_resp.headers().get("x-bento-ll-origin").is_none());

        // 4. DELETE /api/hls/ll/channel/lltest releases origin RAM immediately
        let del_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri("/api/hls/ll/channel/lltest")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(del_resp.status(), StatusCode::OK);
        assert_eq!(state.ll_origins.active_count().await, 0);

        // Subsequent part request returns 404 after release
        let gone_resp = app
            .oneshot(
                Request::builder()
                    .uri(format!("/api/hls/ll/{}/part/102/0", key))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(gone_resp.status(), StatusCode::NOT_FOUND);

        mock_task.abort();
    }
}
