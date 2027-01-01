use std::sync::Arc;

use bentostream_core::proxy::{start_local_server, AppState};
use bentostream_core::storage::AppStorage;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::RwLock;

struct DesktopRuntime {
    proxy_base_url: Arc<RwLock<String>>,
    core_state: AppState,
}

#[tauri::command]
async fn get_proxy_base_url(runtime: State<'_, DesktopRuntime>) -> Result<String, String> {
    Ok(runtime.proxy_base_url.read().await.clone())
}

#[tauri::command]
fn get_runtime_info() -> serde_json::Value {
    serde_json::json!({
        "desktop": true,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"),
    })
}

/// Phase 0 Feasibility Spike #1: Launches a clean native WebView2 window directly
/// to twitch.tv/login (optionally injecting the SHA-256-verified Route A hook script
/// at document_start) so users can test Twitch's login integrity gate on their machine.
#[tauri::command]
async fn open_route_a_spike(
    app: AppHandle,
    runtime: State<'_, DesktopRuntime>,
    inject_script: bool,
    target_url: Option<String>,
) -> Result<String, String> {
    let url_str = target_url
        .filter(|s| s.starts_with("https://www.twitch.tv") || s.starts_with("https://twitch.tv"))
        .unwrap_or_else(|| "https://www.twitch.tv/login".to_string());
    let parsed_url = url::Url::parse(&url_str).map_err(|e| e.to_string())?;

    // Close existing spike window if open
    if let Some(existing) = app.get_webview_window("route-a-spike") {
        let _ = existing.close();
    }

    let mut builder = WebviewWindowBuilder::new(
        &app,
        "route-a-spike",
        WebviewUrl::External(parsed_url),
    )
    .title("BentoStream — Phase 0 Route A WebView2 Spike")
    .inner_size(1280.0, 820.0)
    .resizable(true);

    let mut detail = String::from("Opened native WebView window without script injection.");
    if inject_script {
        let (script, sha, verified) = runtime
            .core_state
            .adblock
            .load_verified_route_a_script(&runtime.core_state.gql)
            .await
            .map_err(|e| e.to_string())?;
        if verified {
            builder = builder.initialization_script(&script);
            detail = format!(
                "Opened WebView with SHA-256 verified Route A hook ({}…).",
                &sha[..12]
            );
        } else {
            return Err("Refused to inject Route A script: SHA-256 verification failed.".to_string());
        }
    }

    builder.build().map_err(|e| e.to_string())?;
    Ok(detail)
}

/// Sanitizes a Twitch channel login so it can safely be interpolated into a popout URL.
fn sanitize_twitch_channel(raw: &str) -> Result<String, String> {
    let clean = raw
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("www.")
        .trim_start_matches("twitch.tv/")
        .split('/')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if clean.is_empty()
        || clean.len() > 40
        || !clean
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    {
        return Err(format!("Invalid Twitch channel name: '{}'", raw));
    }
    Ok(clean)
}

fn twitch_rewards_url(channel: &str) -> Result<url::Url, String> {
    let url_str = format!("https://www.twitch.tv/popout/{}/chat?darkpopout", channel);
    url::Url::parse(&url_str).map_err(|e| e.to_string())
}

/// Opens (or navigates and focuses) a compact first-party Twitch Rewards & Orbs companion
/// WebView docked beside the main BentoStream window. Because it runs directly on
/// `https://www.twitch.tv` as a top-level document, Twitch's native login session,
/// Client-Integrity token, +50 clickable bonus orbs, custom reward redemptions, predictions,
/// and Watch Streak share buttons all work natively with persistent cookies.
#[tauri::command]
async fn open_twitch_rewards_window(app: AppHandle, channel: String) -> Result<String, String> {
    let clean = sanitize_twitch_channel(&channel)?;
    let parsed_url = twitch_rewards_url(&clean)?;
    let title = format!("Twitch Rewards & Orbs — {}", clean);

    if let Some(existing) = app.get_webview_window("twitch-rewards") {
        existing.navigate(parsed_url).map_err(|e| e.to_string())?;
        let _ = existing.set_title(&title);
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(format!("Synced Twitch Rewards panel to {}", clean));
    }

    let panel_w = 390.0_f64;
    let mut panel_h = 820.0_f64;
    let mut dock_pos: Option<(f64, f64)> = None;

    if let Some(main_win) = app.get_webview_window("main") {
        let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
        if let (Ok(pos), Ok(size)) = (main_win.outer_position(), main_win.outer_size()) {
            let main_x = pos.x as f64 / scale;
            let main_y = pos.y as f64 / scale;
            let main_w = size.width as f64 / scale;
            let main_h = size.height as f64 / scale;
            panel_h = main_h.clamp(560.0, 960.0);

            let mut desired_x = main_x + main_w + 8.0;
            let mut desired_y = main_y;

            if let Ok(Some(mon)) = main_win.current_monitor() {
                let mon_scale = mon.scale_factor().max(0.5);
                let mon_x = mon.position().x as f64 / mon_scale;
                let mon_y = mon.position().y as f64 / mon_scale;
                let mon_right = mon_x + (mon.size().width as f64 / mon_scale);
                let mon_bottom = mon_y + (mon.size().height as f64 / mon_scale);

                if desired_x + panel_w > mon_right {
                    desired_x = (mon_right - panel_w - 12.0).max(mon_x);
                }
                if desired_y + panel_h > mon_bottom {
                    desired_y = (mon_bottom - panel_h - 12.0).max(mon_y);
                }
            }
            dock_pos = Some((desired_x, desired_y));
        }
    }

    let mut builder = WebviewWindowBuilder::new(
        &app,
        "twitch-rewards",
        WebviewUrl::External(parsed_url),
    )
    .title(&title)
    .inner_size(panel_w, panel_h)
    .min_inner_size(340.0, 480.0)
    .resizable(true);

    if let Some((x, y)) = dock_pos {
        builder = builder.position(x, y);
    }

    builder.build().map_err(|e| e.to_string())?;
    Ok(format!("Opened docked Twitch Rewards panel for {}", clean))
}

/// Silently navigates the docked first-party Twitch Rewards panel to match the currently
/// focused BentoStream channel if the panel is open. Returns `true` if synced.
#[tauri::command]
async fn sync_twitch_rewards_channel(app: AppHandle, channel: String) -> Result<bool, String> {
    let Some(existing) = app.get_webview_window("twitch-rewards") else {
        return Ok(false);
    };
    let clean = sanitize_twitch_channel(&channel)?;
    let parsed_url = twitch_rewards_url(&clean)?;
    existing.navigate(parsed_url).map_err(|e| e.to_string())?;
    let _ = existing.set_title(&format!("Twitch Rewards & Orbs — {}", clean));
    Ok(true)
}

#[tauri::command]
async fn close_twitch_rewards_window(app: AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("twitch-rewards") {
        existing.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn is_twitch_rewards_window_open(app: AppHandle) -> bool {
    app.get_webview_window("twitch-rewards").is_some()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let storage = AppStorage::new_default().expect("failed to initialize BentoStream data dir");
    let core_state = AppState::initialize(storage).expect("failed to initialize BentoStream core");
    let proxy_base_url = Arc::new(RwLock::new(String::new()));

    let state_for_setup = core_state.clone();
    let url_for_setup = proxy_base_url.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(DesktopRuntime {
            proxy_base_url,
            core_state,
        })
        .setup(move |_app| {
            tauri::async_runtime::block_on(async move {
                let running = start_local_server(state_for_setup, 0, None)
                    .await
                    .expect("failed to start local BentoStream HLS proxy");
                let base = format!("http://127.0.0.1:{}", running.addr.port());
                tracing::info!("BentoStream desktop local HLS proxy started at {}", base);
                *url_for_setup.write().await = base;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_proxy_base_url,
            get_runtime_info,
            open_route_a_spike,
            open_twitch_rewards_window,
            sync_twitch_rewards_channel,
            close_twitch_rewards_window,
            is_twitch_rewards_window_open,
        ])
        .run(tauri::generate_context!())
        .expect("error while running BentoStream desktop application");
}
