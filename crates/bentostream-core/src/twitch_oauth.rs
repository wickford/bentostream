use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use reqwest::Client;
use serde::Deserialize;

use crate::models::{AuthSession, DeviceAuthStart};

const TWITCH_DEVICE_ENDPOINT: &str = "https://id.twitch.tv/oauth2/device";
const TWITCH_TOKEN_ENDPOINT: &str = "https://id.twitch.tv/oauth2/token";
const TWITCH_VALIDATE_ENDPOINT: &str = "https://id.twitch.tv/oauth2/validate";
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
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    scope: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct ValidateSuccessResp {
    #[serde(default)]
    expires_in: i64,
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

/// Resolves a built-in default Public Twitch Client ID (no secret — RFC 8628 Device Flow).
/// Checks runtime `BENTOSTREAM_TWITCH_CLIENT_ID` first, then the compile-time env baked in
/// during CI/release builds (`option_env!("BENTOSTREAM_TWITCH_CLIENT_ID")`).
pub fn bundled_client_id() -> Option<String> {
    if let Ok(runtime_id) = std::env::var("BENTOSTREAM_TWITCH_CLIENT_ID") {
        let trimmed = runtime_id.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(compile_id) = option_env!("BENTOSTREAM_TWITCH_CLIENT_ID") {
        let trimmed = compile_id.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// Ensures Twitch's activation URI includes `?device-code=<code>` so opening it in the
/// user's browser pre-fills the activation code automatically.
pub fn prefill_activation_uri(uri: &str, user_code: &str) -> String {
    let trimmed_uri = uri.trim();
    let trimmed_code = user_code.trim();
    if trimmed_uri.is_empty()
        || trimmed_code.is_empty()
        || trimmed_uri.contains("device-code=")
    {
        return trimmed_uri.to_string();
    }
    let sep = if trimmed_uri.contains('?') { '&' } else { '?' };
    format!("{}{}device-code={}", trimmed_uri, sep, trimmed_code)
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
                "No Twitch Public Client ID configured. Set BENTOSTREAM_TWITCH_CLIENT_ID at build time or enter a custom Public Client ID under Advanced."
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

        let verification_uri = prefill_activation_uri(&parsed.verification_uri, &parsed.user_code);

        Ok(DeviceAuthStart {
            device_code: parsed.device_code,
            user_code: parsed.user_code,
            verification_uri,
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
            let now = Utc::now();
            let expires_at = tok
                .expires_in
                .filter(|&s| s > 0)
                .map(|secs| now + chrono::Duration::seconds(secs));
            let user = self
                .fetch_current_user(client_id.trim(), &tok.access_token)
                .await?;
            return Ok(PollOutcome::Authorized(AuthSession {
                access_token: tok.access_token,
                refresh_token: tok.refresh_token,
                expires_at,
                user_id: user.id,
                login: user.login.to_lowercase(),
                display_name: user.display_name,
                profile_image_url: user.profile_image_url,
                scopes: tok.scope.unwrap_or_else(|| {
                    DEFAULT_SCOPES.split_whitespace().map(|s| s.to_string()).collect()
                }),
                obtained_at: now,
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

    /// Validates an access token against Twitch's /oauth2/validate endpoint.
    /// Returns `Ok(Some(expires_in_secs))` when valid, or `Ok(None)` when expired/revoked (HTTP 401).
    pub async fn validate_token(&self, access_token: &str) -> Result<Option<i64>> {
        let resp = self
            .http
            .get(TWITCH_VALIDATE_ENDPOINT)
            .header("Authorization", format!("OAuth {}", access_token))
            .send()
            .await
            .context("failed to contact Twitch OAuth validate endpoint")?;

        if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(anyhow!(
                "Twitch OAuth validate returned HTTP {}",
                resp.status()
            ));
        }

        let body = resp.text().await?;
        let parsed: ValidateSuccessResp = serde_json::from_str(&body)
            .context("failed to parse Twitch validate response")?;
        Ok(Some(parsed.expires_in))
    }

    /// Exchanges a stored refresh_token for a fresh access_token + rotated refresh_token.
    /// Works with Public Twitch Device Code apps without a client secret.
    pub async fn refresh_session(
        &self,
        client_id: &str,
        session: &AuthSession,
    ) -> Result<AuthSession> {
        let refresh_tok = session
            .refresh_token
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow!("No refresh token available; please reconnect Twitch."))?;

        let trimmed_cid = client_id.trim();
        if trimmed_cid.is_empty() {
            return Err(anyhow!("Twitch Client ID is missing; cannot refresh session."));
        }

        let resp = self
            .http
            .post(TWITCH_TOKEN_ENDPOINT)
            .form(&[
                ("client_id", trimmed_cid),
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh_tok),
            ])
            .send()
            .await
            .context("failed to contact Twitch OAuth refresh endpoint")?;

        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(anyhow!(
                "Twitch OAuth refresh failed (HTTP {}): {}",
                status,
                text
            ));
        }

        let tok: TokenSuccessResp = serde_json::from_str(&text)
            .context("failed to parse Twitch refresh response")?;
        let now = Utc::now();
        let expires_at = tok
            .expires_in
            .filter(|&s| s > 0)
            .map(|secs| now + chrono::Duration::seconds(secs));

        Ok(AuthSession {
            access_token: tok.access_token,
            refresh_token: tok.refresh_token.or_else(|| session.refresh_token.clone()),
            expires_at,
            user_id: session.user_id.clone(),
            login: session.login.clone(),
            display_name: session.display_name.clone(),
            profile_image_url: session.profile_image_url.clone(),
            scopes: tok.scope.unwrap_or_else(|| session.scopes.clone()),
            obtained_at: now,
        })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefills_device_code_into_activation_uri_without_duplicating() {
        assert_eq!(
            prefill_activation_uri("https://www.twitch.tv/activate", "ABCD1234"),
            "https://www.twitch.tv/activate?device-code=ABCD1234"
        );
        assert_eq!(
            prefill_activation_uri(
                "https://www.twitch.tv/activate?device-code=ABCD1234",
                "ABCD1234"
            ),
            "https://www.twitch.tv/activate?device-code=ABCD1234"
        );
        assert_eq!(
            prefill_activation_uri("https://www.twitch.tv/activate?lang=en", "ABCD1234"),
            "https://www.twitch.tv/activate?lang=en&device-code=ABCD1234"
        );
    }
}
