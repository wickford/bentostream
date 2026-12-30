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
        ])
        .run(tauri::generate_context!())
        .expect("error while running BentoStream desktop application");
}
