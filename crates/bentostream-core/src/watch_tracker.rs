use std::collections::HashMap;
use std::sync::Arc;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{DateTime, Duration, Utc};
use reqwest::Client;
use serde_json::{json, Map, Value};
use tokio::sync::RwLock;

use crate::models::{WatchHeartbeatChannelReq, WatchSessionStatus, WatchTrackerSnapshot};

/// Twitch's default Spade watch-time telemetry endpoint.
pub const DEFAULT_SPADE_URL: &str = "https://spade.twitch.tv/track";

/// Twitch credits Channel Points & Watch Streaks for at most 2 concurrent channels.
pub const MAX_CONCURRENT_CHANNELS: usize = 2;

/// Twitch requires watching a live broadcast for at least 10 minutes to credit a Watch Streak.
pub const WATCH_STREAK_MIN_MINUTES: u32 = 10;

/// Twitch spawns clickable +50 Channel Points bonus orbs roughly every 15 minutes of watching.
pub const BONUS_ORB_INTERVAL_MINUTES: u32 = 15;

/// Minimum spacing between two Spade pings for the same (channel, broadcast_id) to prevent
/// duplicate counts when the user rapidly switches focused streams.
const MIN_HEARTBEAT_SPACING_SECS: i64 = 50;

/// TTL for cached dynamic Spade endpoint discovery from twitch.tv settings JS.
const SPADE_DISCOVERY_TTL_HOURS: i64 = 6;

#[derive(Debug, Clone)]
struct SpadeCache {
    url: String,
    discovered_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
struct TrackedSession {
    login: String,
    channel_id: String,
    broadcast_id: String,
    minutes_watched: u32,
    last_orb_ack_minute: u32,
    last_heartbeat_at: Option<DateTime<Utc>>,
    last_http_status: Option<u16>,
    last_error: Option<String>,
}

impl TrackedSession {
    fn to_status(&self) -> WatchSessionStatus {
        let streak_eligible = self.minutes_watched >= WATCH_STREAK_MIN_MINUTES;
        let streak_minutes_remaining = WATCH_STREAK_MIN_MINUTES.saturating_sub(self.minutes_watched);
        let since_ack = self.minutes_watched.saturating_sub(self.last_orb_ack_minute);
        let orb_due = since_ack >= BONUS_ORB_INTERVAL_MINUTES;
        let next_orb_in_minutes = if orb_due {
            0
        } else {
            BONUS_ORB_INTERVAL_MINUTES.saturating_sub(since_ack)
        };

        WatchSessionStatus {
            login: self.login.clone(),
            channel_id: self.channel_id.clone(),
            broadcast_id: self.broadcast_id.clone(),
            minutes_watched: self.minutes_watched,
            streak_eligible,
            streak_minutes_remaining,
            next_orb_in_minutes,
            orb_due,
            last_heartbeat_at: self.last_heartbeat_at,
            last_http_status: self.last_http_status,
            last_error: self.last_error.clone(),
        }
    }
}

#[derive(Debug, Default)]
struct TrackerInner {
    sessions: HashMap<String, TrackedSession>,
    active_channels: Vec<String>,
    total_heartbeats_sent: u64,
}

#[derive(Clone)]
pub struct WatchTracker {
    http: Client,
    spade: Arc<RwLock<SpadeCache>>,
    inner: Arc<RwLock<TrackerInner>>,
}

impl WatchTracker {
    pub fn new(http: Client) -> Self {
        Self {
            http,
            spade: Arc::new(RwLock::new(SpadeCache {
                url: DEFAULT_SPADE_URL.to_string(),
                discovered_at: None,
            })),
            inner: Arc::new(RwLock::new(TrackerInner::default())),
        }
    }

    /// Resolves Twitch's current Spade endpoint from the live twitch.tv settings bundle
    /// (cached for 6 hours), falling back to `DEFAULT_SPADE_URL`.
    async fn resolve_spade_url(&self, sample_channel: &str) -> String {
        {
            let guard = self.spade.read().await;
            if let Some(ts) = guard.discovered_at {
                if Utc::now() - ts < Duration::hours(SPADE_DISCOVERY_TTL_HOURS) {
                    return guard.url.clone();
                }
            }
        }

        let discovered = self.discover_spade_url(sample_channel).await;
        let mut guard = self.spade.write().await;
        if let Some(url) = discovered {
            guard.url = url;
        }
        guard.discovered_at = Some(Utc::now());
        guard.url.clone()
    }

    async fn discover_spade_url(&self, sample_channel: &str) -> Option<String> {
        let slug = sample_channel.trim().to_lowercase();
        let page_url = if slug.is_empty() {
            "https://www.twitch.tv/".to_string()
        } else {
            format!("https://www.twitch.tv/{}", slug)
        };

        let html = self
            .http
            .get(&page_url)
            .header("Accept", "text/html,application/xhtml+xml")
            .send()
            .await
            .ok()?
            .text()
            .await
            .ok()?;

        let settings_url = extract_settings_js_url_from_html(&html)?;
        let js = self.http.get(&settings_url).send().await.ok()?.text().await.ok()?;
        let spade = extract_spade_url_from_settings_js(&js)?;
        if is_valid_spade_url(&spade) {
            tracing::info!("Discovered Twitch Spade endpoint: {}", spade);
            Some(spade)
        } else {
            None
        }
    }

    /// Sends Twitch `minute-watched` Spade heartbeats for up to `MAX_CONCURRENT_CHANNELS`
    /// live channels in priority order (focused stream first).
    pub async fn record_heartbeat(
        &self,
        user_id: &str,
        channels: &[WatchHeartbeatChannelReq],
        enabled: bool,
    ) -> WatchTrackerSnapshot {
        let selected = select_priority_channels(channels, MAX_CONCURRENT_CHANNELS);
        let active_logins: Vec<String> = selected.iter().map(|c| c.login.clone()).collect();

        if !enabled || user_id.trim().is_empty() || selected.is_empty() {
            let mut inner = self.inner.write().await;
            inner.active_channels = active_logins;
            drop(inner);
            return self.snapshot(enabled, !user_id.trim().is_empty()).await;
        }

        let spade_url = self.resolve_spade_url(&selected[0].login).await;
        let now = Utc::now();

        for ch in &selected {
            let should_send = {
                let mut inner = self.inner.write().await;
                let entry = inner
                    .sessions
                    .entry(ch.login.clone())
                    .or_insert_with(|| TrackedSession {
                        login: ch.login.clone(),
                        channel_id: ch.channel_id.clone(),
                        broadcast_id: ch.broadcast_id.clone(),
                        minutes_watched: 0,
                        last_orb_ack_minute: 0,
                        last_heartbeat_at: None,
                        last_http_status: None,
                        last_error: None,
                    });

                // Reset counters cleanly when a new broadcast starts on the same channel
                if entry.broadcast_id != ch.broadcast_id {
                    entry.channel_id = ch.channel_id.clone();
                    entry.broadcast_id = ch.broadcast_id.clone();
                    entry.minutes_watched = 0;
                    entry.last_orb_ack_minute = 0;
                    entry.last_heartbeat_at = None;
                    entry.last_http_status = None;
                    entry.last_error = None;
                }

                match entry.last_heartbeat_at {
                    Some(prev) if (now - prev).num_seconds() < MIN_HEARTBEAT_SPACING_SECS => false,
                    _ => true,
                }
            };

            if !should_send {
                continue;
            }

            let encoded = build_minute_watched_b64(user_id, ch);
            let referer = format!("https://www.twitch.tv/{}", ch.login);
            let resp = self
                .http
                .post(&spade_url)
                .header("Origin", "https://www.twitch.tv")
                .header("Referer", referer)
                .form(&[("data", encoded)])
                .send()
                .await;

            let mut inner = self.inner.write().await;
            let mut succeeded = false;
            if let Some(entry) = inner.sessions.get_mut(&ch.login) {
                match resp {
                    Ok(r) => {
                        let code = r.status().as_u16();
                        entry.last_http_status = Some(code);
                        if r.status().is_success() {
                            entry.minutes_watched = entry.minutes_watched.saturating_add(1);
                            entry.last_heartbeat_at = Some(now);
                            entry.last_error = None;
                            succeeded = true;
                        } else {
                            entry.last_error = Some(format!("Spade returned HTTP {}", code));
                        }
                    }
                    Err(e) => {
                        entry.last_http_status = None;
                        entry.last_error = Some(format!("Spade network error: {}", e));
                    }
                }
            }
            if succeeded {
                inner.total_heartbeats_sent = inner.total_heartbeats_sent.saturating_add(1);
            }
        }

        {
            let mut inner = self.inner.write().await;
            inner.active_channels = active_logins;
        }

        self.snapshot(enabled, true).await
    }

    /// Marks the current ~15m bonus orb as claimed/checked for a channel, resetting its
    /// orb-due indicator until the next 15 minutes of watch time elapses.
    pub async fn acknowledge_orb_claimed(&self, login: &str) {
        let clean = login.trim().to_lowercase();
        if clean.is_empty() {
            return;
        }
        let mut inner = self.inner.write().await;
        if let Some(entry) = inner.sessions.get_mut(&clean) {
            entry.last_orb_ack_minute = entry.minutes_watched;
        }
    }

    pub async fn snapshot(&self, enabled: bool, authenticated: bool) -> WatchTrackerSnapshot {
        let spade_url = self.spade.read().await.url.clone();
        let inner = self.inner.read().await;
        let mut sessions: Vec<WatchSessionStatus> =
            inner.sessions.values().map(TrackedSession::to_status).collect();

        // Keep actively tracked channels at the top, followed by most recently watched
        sessions.sort_by(|a, b| {
            let a_active = inner.active_channels.contains(&a.login);
            let b_active = inner.active_channels.contains(&b.login);
            b_active
                .cmp(&a_active)
                .then_with(|| b.last_heartbeat_at.cmp(&a.last_heartbeat_at))
                .then_with(|| a.login.cmp(&b.login))
        });

        WatchTrackerSnapshot {
            enabled,
            authenticated,
            spade_url,
            max_concurrent_channels: MAX_CONCURRENT_CHANNELS,
            active_channels: inner.active_channels.clone(),
            total_heartbeats_sent: inner.total_heartbeats_sent,
            sessions,
        }
    }
}

/// Deduplicates and caps requested channels to Twitch's concurrency limit (2 streams).
pub fn select_priority_channels(
    channels: &[WatchHeartbeatChannelReq],
    limit: usize,
) -> Vec<WatchHeartbeatChannelReq> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for ch in channels {
        let login = ch.login.trim().to_lowercase();
        if login.is_empty() || ch.channel_id.trim().is_empty() || ch.broadcast_id.trim().is_empty()
        {
            continue;
        }
        if seen.insert(login.clone()) {
            let mut normalized = ch.clone();
            normalized.login = login;
            out.push(normalized);
            if out.len() >= limit {
                break;
            }
        }
    }
    out
}

/// Builds the Base64-encoded JSON array expected by Twitch's Spade `/track` endpoint.
pub fn build_minute_watched_b64(user_id: &str, ch: &WatchHeartbeatChannelReq) -> String {
    let mut props = Map::new();
    props.insert("broadcast_id".to_string(), json!(ch.broadcast_id));
    props.insert("channel_id".to_string(), json!(ch.channel_id));
    props.insert("channel".to_string(), json!(ch.login.to_lowercase()));
    props.insert("hidden".to_string(), json!(ch.hidden));
    props.insert("live".to_string(), json!(true));
    props.insert("location".to_string(), json!("channel"));
    props.insert("logged_in".to_string(), json!(true));
    props.insert("muted".to_string(), json!(ch.muted));
    props.insert("player".to_string(), json!("site"));

    if let Ok(uid_num) = user_id.trim().parse::<u64>() {
        props.insert("user_id".to_string(), json!(uid_num));
    } else {
        props.insert("user_id".to_string(), json!(user_id.trim()));
    }

    if let Some(game) = ch.game_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        props.insert("game".to_string(), json!(game));
    }
    if let Some(gid) = ch.game_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        props.insert("game_id".to_string(), json!(gid));
    }

    let payload = Value::Array(vec![json!({
        "event": "minute-watched",
        "properties": Value::Object(props),
    })]);
    STANDARD.encode(payload.to_string().as_bytes())
}

pub fn extract_settings_js_url_from_html(html: &str) -> Option<String> {
    let marker = "https://assets.twitch.tv/config/settings.";
    let start = html.find(marker)?;
    let rest = &html[start..];
    let end = rest.find(|c: char| c == '"' || c == '\'' || c.is_whitespace())?;
    let candidate = &rest[..end];
    if candidate.ends_with(".js") {
        Some(candidate.to_string())
    } else {
        None
    }
}

pub fn extract_spade_url_from_settings_js(js: &str) -> Option<String> {
    let key = "\"spade_url\"";
    let key_idx = js.find(key)?;
    let after_key = &js[key_idx + key.len()..];
    let colon_idx = after_key.find(':')?;
    let after_colon = after_key[colon_idx + 1..].trim_start();
    let quote = after_colon.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let inner = &after_colon[1..];
    let end = inner.find(quote)?;
    Some(inner[..end].to_string())
}

fn is_valid_spade_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    parsed
        .host_str()
        .map(|h| h.eq_ignore_ascii_case("twitch.tv") || h.to_lowercase().ends_with(".twitch.tv"))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_channel(login: &str, channel_id: &str, broadcast_id: &str) -> WatchHeartbeatChannelReq {
        WatchHeartbeatChannelReq {
            login: login.to_string(),
            channel_id: channel_id.to_string(),
            broadcast_id: broadcast_id.to_string(),
            game_name: Some("Just Chatting".to_string()),
            game_id: Some("509658".to_string()),
            muted: false,
            hidden: false,
        }
    }

    #[test]
    fn encodes_valid_spade_minute_watched_payload() {
        let ch = sample_channel("Caedrel", "92038375", "317012345678");
        let b64 = build_minute_watched_b64("424242", &ch);
        let decoded = STANDARD.decode(&b64).unwrap();
        let val: Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(val[0]["event"], "minute-watched");
        assert_eq!(val[0]["properties"]["channel"], "caedrel");
        assert_eq!(val[0]["properties"]["channel_id"], "92038375");
        assert_eq!(val[0]["properties"]["broadcast_id"], "317012345678");
        assert_eq!(val[0]["properties"]["user_id"], 424242);
        assert_eq!(val[0]["properties"]["game_id"], "509658");
        assert_eq!(val[0]["properties"]["live"], true);
        assert_eq!(val[0]["properties"]["logged_in"], true);
    }

    #[test]
    fn enforces_two_channel_concurrency_cap_and_deduplicates() {
        let reqs = vec![
            sample_channel("Shroud", "1", "101"),
            sample_channel("shroud", "1", "101"),
            sample_channel("Tarik", "2", "102"),
            sample_channel("Lirik", "3", "103"),
        ];
        let selected = select_priority_channels(&reqs, MAX_CONCURRENT_CHANNELS);
        assert_eq!(selected.len(), 2);
        assert_eq!(selected[0].login, "shroud");
        assert_eq!(selected[1].login, "tarik");
    }

    #[test]
    fn extracts_dynamic_spade_url_from_twitch_html_and_settings_js() {
        let html = r#"<head><script src="https://assets.twitch.tv/config/settings.ab12cd34.js"></script></head>"#;
        let js_url = extract_settings_js_url_from_html(html).unwrap();
        assert_eq!(js_url, "https://assets.twitch.tv/config/settings.ab12cd34.js");

        let js = r#"window.__twilightSettings={"spade_url":"https://spade.twitch.tv/track","env":"production"};"#;
        let spade = extract_spade_url_from_settings_js(js).unwrap();
        assert_eq!(spade, "https://spade.twitch.tv/track");
        assert!(is_valid_spade_url(&spade));
        assert!(!is_valid_spade_url("http://evil.example/track"));
    }

    #[test]
    fn computes_streak_eligibility_and_orb_countdown_accurately() {
        let mut s = TrackedSession {
            login: "quin69".to_string(),
            channel_id: "56648155".to_string(),
            broadcast_id: "999".to_string(),
            minutes_watched: 9,
            last_orb_ack_minute: 0,
            last_heartbeat_at: None,
            last_http_status: Some(204),
            last_error: None,
        };
        let st9 = s.to_status();
        assert!(!st9.streak_eligible);
        assert_eq!(st9.streak_minutes_remaining, 1);
        assert!(!st9.orb_due);
        assert_eq!(st9.next_orb_in_minutes, 6);

        s.minutes_watched = 10;
        let st10 = s.to_status();
        assert!(st10.streak_eligible);
        assert_eq!(st10.streak_minutes_remaining, 0);
        assert!(!st10.orb_due);
        assert_eq!(st10.next_orb_in_minutes, 5);

        s.minutes_watched = 15;
        let st15 = s.to_status();
        assert!(st15.orb_due);
        assert_eq!(st15.next_orb_in_minutes, 0);

        // After user acknowledges / opens panel to claim orb
        s.last_orb_ack_minute = 15;
        let st15_ack = s.to_status();
        assert!(!st15_ack.orb_due);
        assert_eq!(st15_ack.next_orb_in_minutes, 15);
    }
}
