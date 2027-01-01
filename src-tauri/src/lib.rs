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

const TWITCH_WEB_CLIENT_ID: &str = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const KPSDK_SCRIPT_URL: &str =
    "https://k.twitchcdn.net/149e9513-01fa-4fb0-aad4-566afd725d1b/2d206a39-8ed7-437e-a3be-862e0f06eea3/p.js";

fn extract_fragment_param(url_str: &str, key: &str) -> Option<String> {
    let (_, fragment) = url_str.split_once('#')?;
    let prefix = format!("{}=", key);
    for pair in fragment.split('&') {
        if let Some(raw) = pair.strip_prefix(&prefix) {
            let decoded: String = url::form_urlencoded::parse(format!("v={}", raw).as_bytes())
                .next()
                .map(|(_, v)| v.into_owned())
                .unwrap_or_else(|| raw.to_string());
            return Some(decoded);
        }
    }
    None
}

fn kpsdk_mint_script() -> String {
    format!(
        r#"(function() {{
  if (location.hash !== '#BENTO_MINT') return;
  var done = false;
  function finish(key, val) {{
    if (done) return;
    done = true;
    location.hash = '#' + key + '=' + encodeURIComponent(val);
  }}
  function readCookie(name) {{
    var parts = (document.cookie || '').split('; ');
    for (var i = 0; i < parts.length; i++) {{
      if (parts[i].indexOf(name + '=') === 0) return parts[i].slice(name.length + 1);
    }}
    return '';
  }}
  function randomDeviceId() {{
    var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    var out = '';
    for (var i = 0; i < 32; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
  }}
  var deviceId = readCookie('unique_id') || randomDeviceId();
  var authToken = readCookie('auth-token');
  window.addEventListener('kpsdk-load', function() {{
    try {{
      window.KPSDK.configure([{{
        protocol: 'https:',
        method: 'POST',
        domain: 'gql.twitch.tv',
        path: '/integrity'
      }}]);
    }} catch (e) {{
      finish('BENTO_INT_ERR', 'KPSDK.configure failed: ' + String(e));
    }}
  }}, {{ once: true }});
  window.addEventListener('kpsdk-ready', function() {{
    var headers = {{
      'Client-Id': '{client_id}',
      'X-Device-Id': deviceId,
      'Device-Id': deviceId
    }};
    if (authToken) headers['Authorization'] = 'OAuth ' + authToken;
    window.fetch('https://gql.twitch.tv/integrity', {{
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      headers: headers
    }}).then(function(r) {{
      return r.text().then(function(t) {{
        if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + t.slice(0, 160));
        var d = JSON.parse(t);
        if (!d || !d.token) throw new Error('empty integrity token');
        finish('BENTO_INT', JSON.stringify({{
          token: d.token,
          expiration: Number(d.expiration || 0),
          device_id: deviceId,
          user_agent: navigator.userAgent || ''
        }}));
      }});
    }}).catch(function(e) {{
      finish('BENTO_INT_ERR', String(e && e.message ? e.message : e));
    }});
  }}, {{ once: true }});
  function boot() {{
    var s = document.createElement('script');
    s.src = '{script_url}';
    s.onerror = function() {{ finish('BENTO_INT_ERR', 'failed to load KPSDK p.js'); }};
    (document.head || document.documentElement).appendChild(s);
  }}
  if (document.readyState === 'loading') {{
    document.addEventListener('DOMContentLoaded', boot, {{ once: true }});
  }} else {{
    boot();
  }}
}})();"#,
        client_id = TWITCH_WEB_CLIENT_ID,
        script_url = KPSDK_SCRIPT_URL,
    )
}

fn cookie_capture_script() -> &'static str {
    r#"(function() {
  if (location.hash !== '#BENTO_COOKIE') return;
  function readCookie(name) {
    var parts = (document.cookie || '').split('; ');
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].indexOf(name + '=') === 0) return parts[i].slice(name.length + 1);
    }
    return '';
  }
  function run() {
    var tok = readCookie('auth-token');
    if (tok && tok.length >= 16) {
      location.hash = '#BENTO_TOK=' + encodeURIComponent(tok);
    } else {
      location.hash = '#BENTO_TOK_ERR=not_signed_in';
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', run, { once: true });
  } else {
    run();
  }
})();"#
}

#[derive(serde::Deserialize)]
struct MintedIntegrityPayload {
    token: String,
    #[serde(default)]
    expiration: i64,
    device_id: String,
    #[serde(default)]
    user_agent: String,
}

/// Mints a fresh Twitch Kasada/KPSDK `Client-Integrity` token inside a short-lived hidden
/// native WebView pointed at `https://www.twitch.tv/robots.txt#BENTO_MINT`, saves it to
/// BentoStream's local encrypted-permission cache, and returns its public validity metadata.
#[tauri::command]
async fn mint_client_integrity_token(
    app: AppHandle,
    runtime: State<'_, DesktopRuntime>,
) -> Result<bentostream_core::models::PublicClientIntegrityStatus, String> {
    let label = format!(
        "bento-integrity-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    let url = url::Url::parse("https://www.twitch.tv/robots.txt#BENTO_MINT")
        .map_err(|e| e.to_string())?;

    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(url))
        .title("BentoStream Security Check")
        .inner_size(420.0, 260.0)
        .visible(false)
        .skip_taskbar(true)
        .initialization_script(&kpsdk_mint_script())
        .build()
        .map_err(|e| format!("Failed to launch hidden KPSDK WebView: {}", e))?;

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(18);
    let mut outcome: Option<Result<MintedIntegrityPayload, String>> = None;

    while std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        if let Ok(cur_url) = window.url() {
            let s = cur_url.as_str();
            if let Some(json_str) = extract_fragment_param(s, "BENTO_INT") {
                outcome = Some(
                    serde_json::from_str::<MintedIntegrityPayload>(&json_str)
                        .map_err(|e| format!("Invalid KPSDK payload: {}", e)),
                );
                break;
            }
            if let Some(err_str) = extract_fragment_param(s, "BENTO_INT_ERR") {
                outcome = Some(Err(err_str));
                break;
            }
        }
    }

    let _ = window.close();

    let minted = match outcome {
        Some(Ok(m)) => m,
        Some(Err(e)) => return Err(format!("Client-Integrity check failed: {}", e)),
        None => {
            return Err(
                "Client-Integrity check timed out after 18s (Twitch KPSDK did not respond)"
                    .to_string(),
            )
        }
    };

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let expires_at_ms = if minted.expiration > now_ms + 60_000 {
        minted.expiration
    } else {
        now_ms + 6 * 3600 * 1000
    };

    let record = bentostream_core::models::ClientIntegrityRecord {
        token: minted.token,
        device_id: minted.device_id,
        user_agent: minted.user_agent,
        expires_at_ms,
        obtained_at: chrono::Utc::now(),
    };

    runtime
        .core_state
        .save_client_integrity(record)
        .await
        .map_err(|e| e.to_string())
}

/// Captures the user's existing first-party Twitch `auth-token` cookie from the shared
/// BentoStream WebView profile (populated whenever signed into the docked Twitch Rewards
/// panel or Route A window), verifies it directly in Rust, and stores it locally (0600).
/// The raw cookie never leaves the Rust backend.
#[tauri::command]
async fn capture_twitch_web_cookie(
    app: AppHandle,
    runtime: State<'_, DesktopRuntime>,
) -> Result<bentostream_core::models::PublicWebAuthSession, String> {
    let label = format!(
        "bento-cookie-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    let url = url::Url::parse("https://www.twitch.tv/robots.txt#BENTO_COOKIE")
        .map_err(|e| e.to_string())?;

    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(url))
        .title("BentoStream Session Capture")
        .inner_size(320.0, 200.0)
        .visible(false)
        .skip_taskbar(true)
        .initialization_script(cookie_capture_script())
        .build()
        .map_err(|e| format!("Failed to open hidden Twitch session reader: {}", e))?;

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut captured: Option<Result<String, String>> = None;

    while std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        if let Ok(cur_url) = window.url() {
            let s = cur_url.as_str();
            if let Some(tok) = extract_fragment_param(s, "BENTO_TOK") {
                captured = Some(Ok(tok));
                break;
            }
            if let Some(err) = extract_fragment_param(s, "BENTO_TOK_ERR") {
                captured = Some(Err(err));
                break;
            }
        }
    }

    let _ = window.close();

    let raw_token = match captured {
        Some(Ok(t)) => t,
        Some(Err(_)) => {
            return Err(
                "No signed-in Twitch web session found in BentoStream yet. Open the Rewards Panel (or Twitch Sign-In window), sign into twitch.tv once, and click Capture again."
                    .to_string(),
            )
        }
        None => {
            return Err("Timed out reading Twitch session cookie from WebView.".to_string())
        }
    };

    runtime
        .core_state
        .save_verified_web_auth(&raw_token)
        .await
        .map_err(|e| e.to_string())
}

/// Best-effort OS desktop notification helper (uses `notify-send` on Linux when available;
/// returns false when unsupported so the frontend falls back cleanly to Web Notifications).
#[tauri::command]
async fn send_desktop_notification(title: String, body: String) -> bool {
    #[cfg(target_os = "linux")]
    {
        let status = tokio::process::Command::new("notify-send")
            .arg("--app-name=BentoStream")
            .arg("--")
            .arg(&title)
            .arg(&body)
            .status()
            .await;
        return status.map(|s| s.success()).unwrap_or(false);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (title, body);
        false
    }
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
            mint_client_integrity_token,
            capture_twitch_web_cookie,
            send_desktop_notification,
        ])
        .run(tauri::generate_context!())
        .expect("error while running BentoStream desktop application");
}
