use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use reqwest::Client;
use serde::Deserialize;

use crate::models::{AuthSession, DeviceAuthStart};

const TWITCH_DEVICE_ENDPOINT: &str = "https://id.twitch.tv/oauth2/device";
const TWITCH_TOKEN_ENDPOINT: &str = "https://id.twitch.tv/oauth2/token";
const TWITCH_HELIX_USERS: &str = "https://api.twitch.tv/helix/users";
const TWITCH_HELIX_FOLLOWED: &str = "https://api.twitch.tv/helix/channels/followed";

const DEFAULT_SCOPES: &str = "user:read:follows chat:read chat:edit";

#[derive(Debug, Clone)]
pub struct TwitchOAuthClient {
    http: Client,
}

#[derive(Debug, Deserialize)]
struct DeviceStartResp {
    device_code: String,
    user_code: String,
    verification_uri: String,
    expires_in: u64,
    interval: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct TokenSuccessResp {
    access_token: String,
    scope: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct TokenErrorResp {
    message: Option<String>,
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HelixUsersResp {
    data: Vec<HelixUser>,
}

#[derive(Debug, Deserialize)]
struct HelixUser {
    id: String,
    login: String,
    display_name: String,
    profile_image_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HelixFollowedResp {
    data: Vec<HelixFollow>,
    pagination: Option<HelixPagination>,
}

#[derive(Debug, Deserialize)]
struct HelixFollow {
    broadcaster_login: String,
}

#[derive(Debug, Deserialize)]
struct HelixPagination {
    cursor: Option<String>,
}

pub enum PollOutcome {
    Pending,
    Expired,
    Authorized(AuthSession),
    Error(String),
}

impl TwitchOAuthClient {
    pub fn new(http: Client) -> Self {
        Self { http }
    }

    /// Starts RFC 8628 Twitch OAuth Device Code Flow (no client secret required).
    pub async fn start_device_flow(&self, client_id: &str) -> Result<DeviceAuthStart> {
        let trimmed = client_id.trim();
        if trimmed.is_empty() {
            return Err(anyhow!(
                "A Twitch Application Client ID is required to start OAuth Device Code login."
            ));
        }

        let resp = self
            .http
            .post(TWITCH_DEVICE_ENDPOINT)
            .form(&[("client_id", trimmed), ("scopes", DEFAULT_SCOPES)])
            .send()
            .await
            .context("failed to contact Twitch OAuth device endpoint")?;

        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(anyhow!(
                "Twitch OAuth device flow failed (HTTP {}): {}",
                status,
                text
            ));
        }

        let parsed: DeviceStartResp = serde_json::from_str(&text)
            .context("failed to parse Twitch device authorization response")?;

        Ok(DeviceAuthStart {
            device_code: parsed.device_code,
            user_code: parsed.user_code,
            verification_uri: parsed.verification_uri,
            expires_in: parsed.expires_in,
            interval: parsed.interval.unwrap_or(5),
        })
    }

    /// Polls Twitch OAuth token endpoint for device code authorization.
    pub async fn poll_device_flow(
        &self,
        client_id: &str,
        device_code: &str,
    ) -> Result<PollOutcome> {
        let resp = self
            .http
            .post(TWITCH_TOKEN_ENDPOINT)
            .form(&[
                ("client_id", client_id.trim()),
                ("scopes", DEFAULT_SCOPES),
                ("device_code", device_code.trim()),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ])
            .send()
            .await
            .context("failed to poll Twitch OAuth token endpoint")?;

        let status = resp.status();
        let text = resp.text().await?;

        if status.is_success() {
            let tok: TokenSuccessResp = serde_json::from_str(&text)?;
            let user = self
                .fetch_current_user(client_id.trim(), &tok.access_token)
                .await?;
            return Ok(PollOutcome::Authorized(AuthSession {
                access_token: tok.access_token,
                user_id: user.id,
                login: user.login.to_lowercase(),
                display_name: user.display_name,
                profile_image_url: user.profile_image_url,
                scopes: tok.scope.unwrap_or_else(|| {
                    DEFAULT_SCOPES.split_whitespace().map(|s| s.to_string()).collect()
                }),
                obtained_at: Utc::now(),
            }));
        }

        let err: TokenErrorResp = serde_json::from_str(&text).unwrap_or(TokenErrorResp {
            message: Some(text.clone()),
            error: None,
        });
        let msg = err.message.or(err.error).unwrap_or_default().to_lowercase();
        if msg.contains("authorization_pending") || msg.contains("slow_down") {
            Ok(PollOutcome::Pending)
        } else if msg.contains("expired") || msg.contains("invalid device code") {
            Ok(PollOutcome::Expired)
        } else {
            Ok(PollOutcome::Error(msg))
        }
    }

    async fn fetch_current_user(&self, client_id: &str, access_token: &str) -> Result<HelixUser> {
        let resp = self
            .http
            .get(TWITCH_HELIX_USERS)
            .header("Client-Id", client_id)
            .header("Authorization", format!("Bearer {}", access_token))
            .send()
            .await
            .context("failed to fetch Helix user profile")?;

        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(anyhow!("Twitch Helix /users HTTP {}: {}", status, text));
        }
        let parsed: HelixUsersResp = serde_json::from_str(&text)?;
        parsed
            .data
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("Twitch Helix /users returned empty data"))
    }

    /// Fetches all channels followed by the authenticated user via Helix API.
    pub async fn fetch_followed_logins(
        &self,
        client_id: &str,
        session: &AuthSession,
    ) -> Result<Vec<String>> {
        let mut logins = Vec::new();
        let mut cursor: Option<String> = None;

        for _ in 0..10 {
            let mut url = url::Url::parse(TWITCH_HELIX_FOLLOWED)?;
            url.query_pairs_mut()
                .append_pair("user_id", &session.user_id)
                .append_pair("first", "100");
            if let Some(ref c) = cursor {
                url.query_pairs_mut().append_pair("after", c);
            }

            let resp = self
                .http
                .get(url)
                .header("Client-Id", client_id.trim())
                .header("Authorization", format!("Bearer {}", session.access_token))
                .send()
                .await
                .context("failed to fetch followed channels from Twitch Helix")?;

            let status = resp.status();
            let text = resp.text().await?;
            if !status.is_success() {
                return Err(anyhow!(
                    "Twitch Helix /channels/followed HTTP {}: {}",
                    status,
                    text
                ));
            }

            let page: HelixFollowedResp = serde_json::from_str(&text)?;
            for follow in page.data {
                logins.push(follow.broadcaster_login.to_lowercase());
            }

            cursor = page.pagination.and_then(|p| p.cursor);
            if cursor.is_none() {
                break;
            }
        }

        Ok(logins)
    }
}
