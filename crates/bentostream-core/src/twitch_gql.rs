use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use rand::Rng;
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::models::{
    AdblockManifest, ChannelArchiveResponse, ChannelPointsAutomaticReward,
    ChannelPointsCustomReward, ChannelPointsInfo, ChannelStatus, ClientIntegrityRecord, ClipItem,
    ClipQuality, CommunityGoalItem, DropsLiveStreamItem, LiveStreamInfo, TokenProfile, VodItem,
};

/// Returns true when a Twitch GQL error message indicates a Kasada/KPSDK Client-Integrity gate.
pub fn is_integrity_error(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("failed integrity check")
        || lower.contains("integrity check")
        || lower.contains("integrity_error")
        || lower.contains("client-integrity")
}

#[derive(Debug, Clone)]
pub struct PlaybackToken {
    pub value: String,
    pub signature: String,
    pub hide_ads: Option<bool>,
    pub adblock: Option<bool>,
    pub is_forbidden: bool,
    pub forbidden_reason: Option<String>,
    pub restricted_bitrates: Vec<String>,
    pub profile_name: String,
}

#[derive(Debug, Clone)]
pub struct TwitchGqlClient {
    http: Client,
}

impl TwitchGqlClient {
    pub fn new() -> Result<Self> {
        let http = Client::builder()
            .timeout(Duration::from_secs(12))
            .user_agent(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            )
            .build()?;
        Ok(Self { http })
    }

    pub fn http(&self) -> &Client {
        &self.http
    }

    async fn post_gql(
        &self,
        endpoint: &str,
        client_id: &str,
        oauth_token: Option<&str>,
        body: &Value,
    ) -> Result<Value> {
        self.post_gql_with_integrity(endpoint, client_id, oauth_token, None, body)
            .await
    }

    pub async fn post_gql_with_integrity(
        &self,
        endpoint: &str,
        client_id: &str,
        oauth_token: Option<&str>,
        integrity: Option<&ClientIntegrityRecord>,
        body: &Value,
    ) -> Result<Value> {
        let mut req = self
            .http
            .post(endpoint)
            .header("Client-ID", client_id)
            .header("Content-Type", "application/json")
            .json(body);

        if let Some(tok) = oauth_token {
            if !tok.is_empty() {
                req = req.header("Authorization", format!("OAuth {}", tok));
            }
        }

        if let Some(rec) = integrity.filter(|r| r.is_fresh()) {
            req = req
                .header("Client-Integrity", &rec.token)
                .header("Device-Id", &rec.device_id)
                .header("X-Device-Id", &rec.device_id);
            if !rec.user_agent.trim().is_empty() {
                req = req.header("User-Agent", &rec.user_agent);
            }
        }

        let resp = req.send().await.context("failed to contact Twitch GQL")?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(anyhow!(
                "Twitch GQL HTTP {}: {}",
                status,
                &text[..text.len().min(300)]
            ));
        }
        serde_json::from_str(&text).context("failed to parse Twitch GQL response JSON")
    }

    pub async fn fetch_top_streams(
        &self,
        manifest: &AdblockManifest,
        limit: usize,
    ) -> Result<Vec<ChannelStatus>> {
        let clamped = limit.clamp(1, 50);
        let body = json!({
            "query": r#"query($first: Int!) {
                streams(first: $first) {
                    edges {
                        node {
                            id
                            title
                            viewersCount
                            createdAt
                            previewImageURL(width: 440, height: 248)
                            game { id displayName name }
                            broadcaster {
                                id
                                login
                                displayName
                                description
                                profileImageURL(width: 70)
                            }
                        }
                    }
                }
            }"#,
            "variables": { "first": clamped }
        });

        let data = self
            .post_gql(&manifest.gql.endpoint, &manifest.gql.client_id, None, &body)
            .await?;

        let mut results = Vec::new();
        if let Some(edges) = data.pointer("/data/streams/edges").and_then(|v| v.as_array()) {
            for edge in edges {
                let Some(node) = edge.get("node") else { continue };
                let Some(b) = node.get("broadcaster") else { continue };
                let login = b.get("login").and_then(|v| v.as_str()).unwrap_or_default();
                if login.is_empty() {
                    continue;
                }
                results.push(ChannelStatus {
                    id: b.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                    login: login.to_lowercase(),
                    display_name: b
                        .get("displayName")
                        .and_then(|v| v.as_str())
                        .unwrap_or(login)
                        .to_string(),
                    profile_image_url: b
                        .get("profileImageURL")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    description: b
                        .get("description")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    is_live: true,
                    stream: Some(LiveStreamInfo {
                        id: node.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                        title: node
                            .get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string(),
                        viewers_count: node
                            .get("viewersCount")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0),
                        started_at: node
                            .get("createdAt")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string(),
                        game_name: node
                            .pointer("/game/displayName")
                            .or_else(|| node.pointer("/game/name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("Just Chatting")
                            .to_string(),
                        game_id: node
                            .pointer("/game/id")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        preview_image_url: node
                            .get("previewImageURL")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                    }),
                });
            }
        }
        Ok(results)
    }

    /// Batches channel lookups in chunks of 50 using Twitch's native `users(logins: ...)`
    /// query so even large synced follow lists (100+ streamers) load avatars & live status cleanly.
    pub async fn fetch_channels_status(
        &self,
        manifest: &AdblockManifest,
        logins: &[String],
    ) -> Result<Vec<ChannelStatus>> {
        let mut results = Vec::new();
        for chunk in logins.chunks(50) {
            let cleaned: Vec<String> = chunk
                .iter()
                .map(|l| l.trim().to_lowercase())
                .filter(|l| !l.is_empty())
                .collect();
            if cleaned.is_empty() {
                continue;
            }

            let body = json!({
                "query": r#"query($logins: [String!]) {
                    users(logins: $logins) {
                        id
                        login
                        displayName
                        description
                        profileImageURL(width: 70)
                        stream {
                            id
                            title
                            viewersCount
                            createdAt
                            previewImageURL(width: 440, height: 248)
                            game { id displayName name }
                        }
                    }
                }"#,
                "variables": { "logins": cleaned }
            });

            let data = self
                .post_gql(&manifest.gql.endpoint, &manifest.gql.client_id, None, &body)
                .await?;

            let mut by_login = std::collections::HashMap::<String, ChannelStatus>::new();
            if let Some(users) = data.pointer("/data/users").and_then(|v| v.as_array()) {
                for u in users.iter().filter(|v| !v.is_null()) {
                    let parsed = parse_user_node(u);
                    if !parsed.login.is_empty() {
                        by_login.insert(parsed.login.clone(), parsed);
                    }
                }
            }

            for login in cleaned {
                if let Some(found) = by_login.remove(&login) {
                    results.push(found);
                } else {
                    results.push(ChannelStatus {
                        id: String::new(),
                        login: login.clone(),
                        display_name: login,
                        profile_image_url: None,
                        description: None,
                        is_live: false,
                        stream: None,
                    });
                }
            }
        }
        Ok(results)
    }

    pub async fn search_channels(
        &self,
        manifest: &AdblockManifest,
        query_text: &str,
    ) -> Result<Vec<ChannelStatus>> {
        let trimmed = query_text.trim();
        if trimmed.is_empty() {
            return Ok(vec![]);
        }

        // Query both direct login match and Twitch GQL searchFor in parallel
        let direct_login = trimmed.to_lowercase().replace(' ', "");
        let body = json!({
            "query": r#"query($term: String!, $direct: String!) {
                directUser: user(login: $direct) {
                    id
                    login
                    displayName
                    description
                    profileImageURL(width: 70)
                    stream {
                        id
                        title
                        viewersCount
                        createdAt
                        previewImageURL(width: 440, height: 248)
                        game { id displayName name }
                    }
                }
                searchFor(userQuery: $term, platform: "web") {
                    channels {
                        items {
                            id
                            login
                            displayName
                            description
                            profileImageURL(width: 70)
                            stream {
                                id
                                title
                                viewersCount
                                createdAt
                                previewImageURL(width: 440, height: 248)
                                game { id displayName name }
                            }
                        }
                    }
                }
            }"#,
            "variables": {
                "term": trimmed,
                "direct": direct_login
            }
        });

        let data = self
            .post_gql(&manifest.gql.endpoint, &manifest.gql.client_id, None, &body)
            .await?;

        let mut seen = std::collections::HashSet::new();
        let mut results = Vec::new();

        if let Some(direct) = data.pointer("/data/directUser").filter(|v| !v.is_null()) {
            let parsed = parse_user_node(direct);
            if !parsed.login.is_empty() && seen.insert(parsed.login.clone()) {
                results.push(parsed);
            }
        }

        if let Some(items) = data
            .pointer("/data/searchFor/channels/items")
            .and_then(|v| v.as_array())
        {
            for item in items {
                let parsed = parse_user_node(item);
                if !parsed.login.is_empty() && seen.insert(parsed.login.clone()) {
                    results.push(parsed);
                }
            }
        }

        // Live channels first, then by viewers descending
        results.sort_by(|a, b| {
            b.is_live.cmp(&a.is_live).then_with(|| {
                let va = a.stream.as_ref().map(|s| s.viewers_count).unwrap_or(0);
                let vb = b.stream.as_ref().map(|s| s.viewers_count).unwrap_or(0);
                vb.cmp(&va)
            })
        });

        Ok(results)
    }

    pub async fn fetch_playback_access_token(
        &self,
        manifest: &AdblockManifest,
        channel: &str,
        profile: &TokenProfile,
        oauth_token: Option<&str>,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<PlaybackToken> {
        let client_id = profile
            .client_id
            .as_deref()
            .unwrap_or(&manifest.gql.client_id);

        let body = json!({
            "operationName": "PlaybackAccessToken",
            "query": r#"query PlaybackAccessToken($login: String!, $playerType: String!, $platform: String!) {
                streamPlaybackAccessToken(
                    channelName: $login,
                    params: {
                        platform: $platform,
                        playerBackend: "mediaplayer",
                        playerType: $playerType
                    }
                ) {
                    value
                    signature
                    authorization {
                        isForbidden
                        forbiddenReasonCode
                    }
                }
            }"#,
            "variables": {
                "login": channel.to_lowercase(),
                "playerType": profile.player_type,
                "platform": profile.platform,
            }
        });

        let data = self
            .post_gql_with_integrity(&manifest.gql.endpoint, client_id, oauth_token, integrity, &body)
            .await?;

        if let Some(errs) = data.get("errors").and_then(|v| v.as_array()) {
            if !errs.is_empty() && data.pointer("/data/streamPlaybackAccessToken").is_none() {
                let first_msg = errs[0]
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown GQL error");
                return Err(anyhow!(
                    "Twitch GQL PlaybackAccessToken error for '{}': {}",
                    channel,
                    first_msg
                ));
            }
        }

        let token_node = data
            .pointer("/data/streamPlaybackAccessToken")
            .filter(|v| !v.is_null())
            .ok_or_else(|| anyhow!("Twitch GQL returned no streamPlaybackAccessToken for '{}'", channel))?;

        let value = token_node
            .get("value")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("missing playback token value"))?
            .to_string();
        let signature = token_node
            .get("signature")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("missing playback token signature"))?
            .to_string();

        #[derive(Deserialize)]
        struct InnerChansub {
            #[serde(default)]
            restricted_bitrates: Vec<String>,
        }

        #[derive(Deserialize)]
        struct InnerTokenFlags {
            hide_ads: Option<bool>,
            adblock: Option<bool>,
            chansub: Option<InnerChansub>,
        }

        let inner: Option<InnerTokenFlags> = serde_json::from_str(&value).ok();
        let restricted_bitrates = inner
            .as_ref()
            .and_then(|f| f.chansub.as_ref())
            .map(|c| {
                c.restricted_bitrates
                    .iter()
                    .filter(|n| {
                        let lower = n.to_lowercase();
                        !lower.ends_with("archives") && lower != "live" && lower != "chunked"
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();

        let is_forbidden = token_node
            .pointer("/authorization/isForbidden")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let forbidden_reason = token_node
            .pointer("/authorization/forbiddenReasonCode")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        Ok(PlaybackToken {
            value,
            signature,
            hide_ads: inner.as_ref().and_then(|f| f.hide_ads),
            adblock: inner.as_ref().and_then(|f| f.adblock),
            is_forbidden,
            forbidden_reason,
            restricted_bitrates,
            profile_name: profile.name.clone(),
        })
    }

    pub async fn fetch_usher_master_playlist(
        &self,
        manifest: &AdblockManifest,
        channel: &str,
        token: &PlaybackToken,
        low_latency: bool,
        codecs_override: Option<&str>,
    ) -> Result<String> {
        let p_rand: u32 = rand::thread_rng().gen_range(1_000_000..9_999_999);
        let session_id = uuid::Uuid::new_v4().simple().to_string();
        let codecs = sanitize_codecs(codecs_override, &manifest.gql.supported_codecs);
        let base = format!(
            "{}/{}.m3u8",
            manifest.gql.usher_base.trim_end_matches('/'),
            channel.to_lowercase()
        );

        let build_usher_url = |base_url: &str| -> Result<url::Url> {
            let mut url = url::Url::parse(base_url)?;
            url.query_pairs_mut()
                .append_pair("acmb", "e30=")
                .append_pair("allow_source", "true")
                .append_pair("allow_audio_only", "true")
                .append_pair("fast_bread", if low_latency { "true" } else { "false" })
                .append_pair("multigroup_video", "true")
                .append_pair("p", &p_rand.to_string())
                .append_pair("platform", "web")
                .append_pair("play_session_id", &session_id)
                .append_pair("player_backend", "mediaplayer")
                .append_pair("playlist_include_framerate", "true")
                .append_pair("reassignments_supported", "true")
                .append_pair("sig", &token.signature)
                .append_pair("supported_codecs", &codecs)
                .append_pair("token", &token.value)
                .append_pair("cdm", "wv")
                .append_pair("player_version", &manifest.gql.player_version);
            Ok(url)
        };

        let url = build_usher_url(&base)?;
        let resp = self
            .http
            .get(url)
            .header("Accept", "application/x-mpegURL, application/vnd.apple.mpegurl, */*")
            .header("Referer", "https://player.twitch.tv")
            .header("Origin", "https://player.twitch.tv")
            .send()
            .await
            .context("failed to contact Twitch Usher HLS endpoint")?;

        let status = resp.status();
        let text = resp.text().await?;
        if status.is_success() {
            return Ok(text);
        }

        // If a v2 Usher URL ever returns 404/5xx transiently while channel may exist on v1, try v1 once
        if base.contains("/api/v2/channel/hls") && status.as_u16() == 404 {
            let v1_base = base.replace("/api/v2/channel/hls", "/api/channel/hls");
            if let Ok(v1_url) = build_usher_url(&v1_base) {
                if let Ok(v1_resp) = self
                    .http
                    .get(v1_url)
                    .header("Accept", "application/x-mpegURL, application/vnd.apple.mpegurl, */*")
                    .header("Referer", "https://player.twitch.tv")
                    .header("Origin", "https://player.twitch.tv")
                    .send()
                    .await
                {
                    if v1_resp.status().is_success() {
                        if let Ok(v1_text) = v1_resp.text().await {
                            return Ok(v1_text);
                        }
                    }
                }
            }
        }

        if let Some(detail) = parse_usher_error_detail(&text) {
            return Err(anyhow!(
                "Twitch stream '{}' unavailable: {}",
                channel,
                detail
            ));
        }

        Err(anyhow!(
            "Usher returned HTTP {} for '{}' (channel may be offline)",
            status,
            channel
        ))
    }

    pub async fn fetch_channel_points_info(
        &self,
        manifest: &AdblockManifest,
        login: &str,
    ) -> Result<ChannelPointsInfo> {
        let clean = login.trim().to_lowercase();
        if clean.is_empty() {
            return Err(anyhow!("channel login cannot be empty"));
        }

        let body_with_goals = json!({
            "query": r#"query($login: String!) {
                user(login: $login) {
                    id
                    login
                    channel {
                        id
                        communityPointsSettings {
                            name
                            isEnabled
                            image { url }
                            customRewards {
                                id
                                title
                                prompt
                                cost
                                isEnabled
                                isPaused
                                isInStock
                                isUserInputRequired
                                backgroundColor
                                cooldownExpiresAt
                                image { url }
                                defaultImage { url }
                            }
                            automaticRewards {
                                id
                                cost
                                defaultCost
                                isEnabled
                                type
                            }
                            goals {
                                id
                                title
                                description
                                isInStock
                                pointsContributed
                                amountNeeded
                                perStreamUserMaximumContribution
                                status
                                backgroundColor
                            }
                        }
                    }
                }
            }"#,
            "variables": { "login": clean }
        });

        let mut data = self
            .post_gql(&manifest.gql.endpoint, &manifest.gql.client_id, None, &body_with_goals)
            .await?;

        if data.pointer("/data/user").filter(|v| !v.is_null()).is_none() && data.get("errors").is_some() {
            let fallback_body = json!({
                "query": r#"query($login: String!) {
                    user(login: $login) {
                        id
                        login
                        channel {
                            id
                            communityPointsSettings {
                                name
                                isEnabled
                                image { url }
                                customRewards {
                                    id
                                    title
                                    prompt
                                    cost
                                    isEnabled
                                    isPaused
                                    isInStock
                                    isUserInputRequired
                                    backgroundColor
                                    cooldownExpiresAt
                                    image { url }
                                    defaultImage { url }
                                }
                                automaticRewards {
                                    id
                                    cost
                                    defaultCost
                                    isEnabled
                                    type
                                }
                            }
                        }
                    }
                }"#,
                "variables": { "login": clean }
            });
            data = self
                .post_gql(&manifest.gql.endpoint, &manifest.gql.client_id, None, &fallback_body)
                .await?;
        }

        let user = data
            .pointer("/data/user")
            .filter(|v| !v.is_null())
            .ok_or_else(|| anyhow!("Twitch channel '{}' not found", clean))?;

        let channel_id = user
            .pointer("/channel/id")
            .or_else(|| user.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();

        let resolved_login = user
            .get("login")
            .and_then(|v| v.as_str())
            .unwrap_or(&clean)
            .to_lowercase();

        let settings = user
            .pointer("/channel/communityPointsSettings")
            .filter(|v| !v.is_null());

        let Some(settings) = settings else {
            return Ok(ChannelPointsInfo {
                channel_id,
                login: resolved_login,
                points_name: "Channel Points".to_string(),
                is_enabled: false,
                image_url: None,
                custom_rewards: vec![],
                automatic_rewards: vec![],
                community_goals: vec![],
            });
        };

        let is_enabled = settings
            .get("isEnabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let points_name = settings
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Channel Points")
            .to_string();

        let image_url = settings
            .pointer("/image/url")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());

        let mut custom_rewards = Vec::new();
        if let Some(arr) = settings.get("customRewards").and_then(|v| v.as_array()) {
            for r in arr {
                let id = r.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                let title = r.get("title").and_then(|v| v.as_str()).unwrap_or_default();
                if id.is_empty() || title.is_empty() {
                    continue;
                }
                let r_img = r
                    .pointer("/image/url")
                    .or_else(|| r.pointer("/defaultImage/url"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());

                custom_rewards.push(ChannelPointsCustomReward {
                    id: id.to_string(),
                    title: title.to_string(),
                    prompt: r
                        .get("prompt")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    cost: r.get("cost").and_then(|v| v.as_u64()).unwrap_or(0),
                    is_enabled: r.get("isEnabled").and_then(|v| v.as_bool()).unwrap_or(true),
                    is_paused: r.get("isPaused").and_then(|v| v.as_bool()).unwrap_or(false),
                    is_in_stock: r.get("isInStock").and_then(|v| v.as_bool()).unwrap_or(true),
                    is_user_input_required: r
                        .get("isUserInputRequired")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    background_color: r
                        .get("backgroundColor")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string()),
                    cooldown_expires_at: r
                        .get("cooldownExpiresAt")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string()),
                    image_url: r_img,
                });
            }
        }

        // Surface redeemable active rewards first, ordered by cost ascending
        custom_rewards.sort_by(|a, b| {
            let a_avail = a.is_enabled && !a.is_paused && a.is_in_stock;
            let b_avail = b.is_enabled && !b.is_paused && b.is_in_stock;
            b_avail
                .cmp(&a_avail)
                .then_with(|| a.cost.cmp(&b.cost))
                .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
        });

        let mut automatic_rewards = Vec::new();
        if let Some(arr) = settings.get("automaticRewards").and_then(|v| v.as_array()) {
            for r in arr {
                let id = r.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                let reward_type = r.get("type").and_then(|v| v.as_str()).unwrap_or_default();
                if id.is_empty() || reward_type.is_empty() {
                    continue;
                }
                let default_cost = r.get("defaultCost").and_then(|v| v.as_u64()).unwrap_or(0);
                let cost = r
                    .get("cost")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(default_cost);
                automatic_rewards.push(ChannelPointsAutomaticReward {
                    id: id.to_string(),
                    reward_type: reward_type.to_string(),
                    cost,
                    default_cost,
                    is_enabled: r.get("isEnabled").and_then(|v| v.as_bool()).unwrap_or(true),
                });
            }
        }

        let mut community_goals = Vec::new();
        if let Some(arr) = settings.get("goals").and_then(|v| v.as_array()) {
            for g in arr {
                let id = g.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                let title = g.get("title").and_then(|v| v.as_str()).unwrap_or_default();
                if id.is_empty() || title.is_empty() {
                    continue;
                }
                let status = g
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("STARTED")
                    .to_uppercase();
                community_goals.push(CommunityGoalItem {
                    id: id.to_string(),
                    title: title.to_string(),
                    description: g
                        .get("description")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .map(|s| s.to_string()),
                    is_in_stock: g.get("isInStock").and_then(|v| v.as_bool()).unwrap_or(true),
                    points_contributed: g
                        .get("pointsContributed")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    amount_needed: g
                        .get("amountNeeded")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    per_stream_user_maximum_contribution: g
                        .get("perStreamUserMaximumContribution")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    status,
                    background_color: g
                        .get("backgroundColor")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string()),
                });
            }
        }

        Ok(ChannelPointsInfo {
            channel_id,
            login: resolved_login,
            points_name,
            is_enabled,
            image_url,
            custom_rewards,
            automatic_rewards,
            community_goals,
        })
    }

    /// Fetches a channel's recent past broadcasts (VODs) and Clips (with signed MP4 URLs).
    pub async fn fetch_channel_archive(
        &self,
        manifest: &AdblockManifest,
        login: &str,
        clip_period: &str,
    ) -> Result<ChannelArchiveResponse> {
        let clean = login.trim().to_lowercase();
        if clean.is_empty() {
            return Err(anyhow!("channel login cannot be empty"));
        }

        let period = match clip_period.trim().to_uppercase().as_str() {
            "LAST_DAY" => "LAST_DAY",
            "LAST_MONTH" => "LAST_MONTH",
            "ALL_TIME" => "ALL_TIME",
            _ => "LAST_WEEK",
        };

        let body = json!({
            "query": r#"query($login: String!, $period: ClipsPeriod!) {
                user(login: $login) {
                    id
                    login
                    videos(first: 16, type: ARCHIVE, sort: TIME) {
                        edges {
                            node {
                                id
                                title
                                lengthSeconds
                                viewCount
                                publishedAt
                                previewThumbnailURL(width: 440, height: 248)
                                game { displayName name }
                            }
                        }
                    }
                    clips(first: 16, criteria: { period: $period }) {
                        edges {
                            node {
                                id
                                slug
                                title
                                durationSeconds
                                viewCount
                                createdAt
                                thumbnailURL
                                curator { displayName login }
                                game { displayName name }
                                videoQualities { quality frameRate sourceURL }
                                playbackAccessToken(params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }) {
                                    signature
                                    value
                                }
                            }
                        }
                    }
                }
            }"#,
            "variables": {
                "login": clean,
                "period": period
            }
        });

        let data = self
            .post_gql(&manifest.gql.endpoint, &manifest.gql.client_id, None, &body)
            .await?;

        let user = data
            .pointer("/data/user")
            .filter(|v| !v.is_null())
            .ok_or_else(|| anyhow!("Twitch channel '{}' not found", clean))?;

        let mut vods = Vec::new();
        if let Some(edges) = user.pointer("/videos/edges").and_then(|v| v.as_array()) {
            for edge in edges {
                let Some(node) = edge.get("node") else { continue };
                let id = node.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                if id.is_empty() {
                    continue;
                }
                vods.push(VodItem {
                    id: id.to_string(),
                    title: node
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Past Broadcast")
                        .to_string(),
                    length_seconds: node
                        .get("lengthSeconds")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    view_count: node.get("viewCount").and_then(|v| v.as_u64()).unwrap_or(0),
                    published_at: node
                        .get("publishedAt")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    thumbnail_url: node
                        .get("previewThumbnailURL")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string()),
                    game_name: node
                        .pointer("/game/displayName")
                        .or_else(|| node.pointer("/game/name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Just Chatting")
                        .to_string(),
                });
            }
        }

        let mut clips = Vec::new();
        if let Some(edges) = user.pointer("/clips/edges").and_then(|v| v.as_array()) {
            for edge in edges {
                let Some(node) = edge.get("node") else { continue };
                let slug = node.get("slug").and_then(|v| v.as_str()).unwrap_or_default();
                if slug.is_empty() {
                    continue;
                }
                let sig = node
                    .pointer("/playbackAccessToken/signature")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                let val = node
                    .pointer("/playbackAccessToken/value")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();

                let mut qualities = Vec::new();
                if let Some(q_arr) = node.get("videoQualities").and_then(|v| v.as_array()) {
                    for q in q_arr {
                        let source_url = q
                            .get("sourceURL")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default();
                        if source_url.is_empty() {
                            continue;
                        }
                        let playback_url = if !sig.is_empty() && !val.is_empty() {
                            match url::Url::parse(source_url) {
                                Ok(mut u) => {
                                    u.query_pairs_mut()
                                        .append_pair("sig", sig)
                                        .append_pair("token", val);
                                    u.to_string()
                                }
                                Err(_) => source_url.to_string(),
                            }
                        } else {
                            source_url.to_string()
                        };
                        qualities.push(ClipQuality {
                            quality: q
                                .get("quality")
                                .and_then(|v| v.as_str())
                                .unwrap_or("source")
                                .to_string(),
                            frame_rate: q
                                .get("frameRate")
                                .and_then(|v| v.as_f64())
                                .unwrap_or(30.0),
                            playback_url,
                        });
                    }
                }

                if qualities.is_empty() {
                    continue;
                }

                clips.push(ClipItem {
                    id: node
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or(slug)
                        .to_string(),
                    slug: slug.to_string(),
                    title: node
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Untitled Clip")
                        .to_string(),
                    duration_seconds: node
                        .get("durationSeconds")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    view_count: node.get("viewCount").and_then(|v| v.as_u64()).unwrap_or(0),
                    created_at: node
                        .get("createdAt")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    thumbnail_url: node
                        .get("thumbnailURL")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string()),
                    curator_name: node
                        .pointer("/curator/displayName")
                        .or_else(|| node.pointer("/curator/login"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Viewer")
                        .to_string(),
                    game_name: node
                        .pointer("/game/displayName")
                        .or_else(|| node.pointer("/game/name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Just Chatting")
                        .to_string(),
                    qualities,
                });
            }
        }

        Ok(ChannelArchiveResponse {
            login: clean,
            vods,
            clips,
        })
    }

    /// Fetches a clean, ad-free CloudFront HLS master playlist for a Twitch VOD via Usher v2.
    /// When an optional first-party Twitch website `auth-token` (`web_auth_token`) is supplied,
    /// subscriber-only VODs unlock automatically; if the token is rejected on a public VOD,
    /// falls back cleanly to an anonymous token. Third-party Device Code OAuth tokens are never used.
    pub async fn fetch_vod_master_playlist(
        &self,
        manifest: &AdblockManifest,
        vod_id: &str,
        codecs_override: Option<&str>,
        web_auth_token: Option<&str>,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<String> {
        let clean_id = vod_id.trim();
        if clean_id.is_empty() || !clean_id.chars().all(|c| c.is_ascii_digit()) {
            return Err(anyhow!("invalid Twitch VOD id '{}'", vod_id));
        }

        let body = json!({
            "query": r#"query($id: ID!) {
                videoPlaybackAccessToken(
                    id: $id,
                    params: {
                        platform: "web",
                        playerBackend: "mediaplayer",
                        playerType: "site"
                    }
                ) {
                    value
                    signature
                }
            }"#,
            "variables": { "id": clean_id }
        });

        let data = match self
            .post_gql_with_integrity(
                &manifest.gql.endpoint,
                &manifest.gql.client_id,
                web_auth_token,
                integrity,
                &body,
            )
            .await
        {
            Ok(val) => val,
            Err(_) if web_auth_token.is_some() => {
                // Retry anonymously if the stored web auth-token expired so public VODs keep playing
                self.post_gql_with_integrity(
                    &manifest.gql.endpoint,
                    &manifest.gql.client_id,
                    None,
                    integrity,
                    &body,
                )
                .await?
            }
            Err(e) => return Err(e),
        };

        let tok = data
            .pointer("/data/videoPlaybackAccessToken")
            .filter(|v| !v.is_null())
            .ok_or_else(|| anyhow!("Twitch returned no VOD playback token for '{}'", clean_id))?;

        let value = tok
            .get("value")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("missing VOD playback token value"))?;
        let signature = tok
            .get("signature")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("missing VOD playback token signature"))?;

        let p_rand: u32 = rand::thread_rng().gen_range(1_000_000..9_999_999);
        let codecs = sanitize_codecs(codecs_override, &manifest.gql.supported_codecs);

        let build_vod_url = |base_url: &str| -> Result<url::Url> {
            let mut url = url::Url::parse(base_url)?;
            url.query_pairs_mut()
                .append_pair("allow_source", "true")
                .append_pair("allow_audio_only", "true")
                .append_pair("multigroup_video", "true")
                .append_pair("nauthsig", signature)
                .append_pair("nauth", value)
                .append_pair("p", &p_rand.to_string())
                .append_pair("platform", "web")
                .append_pair("player_backend", "mediaplayer")
                .append_pair("playlist_include_framerate", "true")
                .append_pair("supported_codecs", &codecs);
            Ok(url)
        };

        let v2_url = build_vod_url(&format!("https://usher.ttvnw.net/vod/v2/{}.m3u8", clean_id))?;
        let resp = self
            .http
            .get(v2_url)
            .header("Accept", "application/x-mpegURL, application/vnd.apple.mpegurl, */*")
            .send()
            .await
            .context("failed to contact Twitch Usher VOD endpoint")?;

        let status = resp.status();
        let text = resp.text().await?;
        if status.is_success() {
            return Ok(text);
        }

        // Fallback to v1 VOD endpoint if v2 ever returns 404
        if status.as_u16() == 404 {
            if let Ok(v1_url) = build_vod_url(&format!("https://usher.ttvnw.net/vod/{}.m3u8", clean_id)) {
                if let Ok(v1_resp) = self
                    .http
                    .get(v1_url)
                    .header("Accept", "application/x-mpegURL, application/vnd.apple.mpegurl, */*")
                    .send()
                    .await
                {
                    if v1_resp.status().is_success() {
                        if let Ok(v1_text) = v1_resp.text().await {
                            return Ok(v1_text);
                        }
                    }
                }
            }
        }

        if let Some(detail) = parse_usher_error_detail(&text) {
            return Err(anyhow!("Twitch VOD unavailable: {}", detail));
        }

        let hint = if web_auth_token.is_none() {
            "may be subscriber-only — add your optional Twitch Web auth-token in Account Settings to unlock sub-only VODs"
        } else {
            "may be subscriber-only or deleted"
        };
        Err(anyhow!(
            "Twitch VOD playlist unavailable (HTTP {} — {})",
            status,
            hint
        ))
    }

    /// Fetches top currently-live Twitch streams tagged with `DropsEnabled` anonymously.
    pub async fn fetch_live_drops_streams(
        &self,
        manifest: &AdblockManifest,
        limit: usize,
    ) -> Result<Vec<DropsLiveStreamItem>> {
        let clamped = limit.clamp(1, 40);
        let body = json!({
            "query": r#"query($first: Int!) {
                streams(first: $first, options: { freeformTags: ["DropsEnabled"] }) {
                    edges {
                        node {
                            title
                            viewersCount
                            broadcaster {
                                id
                                login
                                displayName
                                profileImageURL(width: 70)
                            }
                            game {
                                id
                                displayName
                                name
                                boxArtURL(width: 144, height: 192)
                            }
                        }
                    }
                }
            }"#,
            "variables": { "first": clamped }
        });

        let data = self
            .post_gql(&manifest.gql.endpoint, &manifest.gql.client_id, None, &body)
            .await?;

        let mut items = Vec::new();
        if let Some(edges) = data.pointer("/data/streams/edges").and_then(|v| v.as_array()) {
            for edge in edges {
                let Some(node) = edge.get("node") else { continue };
                let Some(b) = node.get("broadcaster") else { continue };
                let login = b
                    .get("login")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_lowercase();
                if login.is_empty() {
                    continue;
                }
                items.push(DropsLiveStreamItem {
                    channel_id: b
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    login: login.clone(),
                    display_name: b
                        .get("displayName")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&login)
                        .to_string(),
                    avatar_url: b
                        .get("profileImageURL")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    title: node
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    viewers_count: node
                        .get("viewersCount")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    game_id: node
                        .pointer("/game/id")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    game_name: node
                        .pointer("/game/displayName")
                        .or_else(|| node.pointer("/game/name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Just Chatting")
                        .to_string(),
                    game_box_art_url: node
                        .pointer("/game/boxArtURL")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                });
            }
        }
        Ok(items)
    }

    /// Fetches recent IRCv3 chat history from the public `recent-messages.robotty.de`
    /// mirror so joining any channel immediately populates recent conversation context.
    pub async fn fetch_recent_messages(&self, channel: &str, limit: usize) -> Vec<String> {
        let clean = channel.trim().to_lowercase();
        if clean.is_empty() {
            return vec![];
        }
        let clamped = limit.clamp(1, 100);
        let url = format!(
            "https://recent-messages.robotty.de/api/v2/recent-messages/{}?limit={}",
            clean, clamped
        );
        let Ok(resp) = self
            .http
            .get(&url)
            .timeout(Duration::from_secs(4))
            .send()
            .await
        else {
            return vec![];
        };
        if !resp.status().is_success() {
            return vec![];
        }
        let Ok(val) = resp.json::<Value>().await else {
            return vec![];
        };
        val.get("messages")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub async fn fetch_text_url(&self, url: &str) -> Result<String> {
        let resp = self
            .http
            .get(url)
            .header("Accept", "application/x-mpegURL, application/vnd.apple.mpegurl, */*")
            .send()
            .await
            .with_context(|| format!("failed to fetch upstream playlist {}", url))?;
        let status = resp.status();
        let body = resp.text().await?;
        if !status.is_success() {
            return Err(anyhow!("upstream HLS returned HTTP {}", status));
        }
        Ok(body)
    }
}

/// Filters a comma-separated codec preference list down to valid Twitch Usher codec tokens
/// (`h264`, `h265`, `av1`), preserving order and always ensuring `h264` fallback.
pub fn sanitize_codecs(override_raw: Option<&str>, fallback: &str) -> String {
    let source = override_raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback);
    let mut out: Vec<&'static str> = Vec::new();
    for part in source.split(',') {
        let token = match part.trim().to_lowercase().as_str() {
            "h264" | "avc" | "avc1" => Some("h264"),
            "h265" | "hevc" | "hev1" | "hvc1" => Some("h265"),
            "av1" | "av01" => Some("av1"),
            _ => None,
        };
        if let Some(c) = token {
            if !out.contains(&c) {
                out.push(c);
            }
        }
    }
    if !out.contains(&"h264") {
        out.push("h264");
    }
    out.join(",")
}

/// Parses Twitch Usher JSON error payloads such as `[{"type":"error","error":"..."}]`.
pub fn parse_usher_error_detail(body: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(body.trim()).ok()?;
    let arr = parsed.as_array()?;
    for item in arr {
        if item.get("type").and_then(|v| v.as_str()) == Some("error") {
            if let Some(msg) = item
                .get("error")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(msg.to_string());
            }
        }
    }
    None
}

fn parse_user_node(u: &Value) -> ChannelStatus {
    let login = u.get("login").and_then(|v| v.as_str()).unwrap_or_default();
    let stream_node = u.get("stream").filter(|v| !v.is_null());
    let stream = stream_node.map(|s| LiveStreamInfo {
        id: s.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        title: s.get("title").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        viewers_count: s.get("viewersCount").and_then(|v| v.as_u64()).unwrap_or(0),
        started_at: s.get("createdAt").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        game_name: s
            .pointer("/game/displayName")
            .or_else(|| s.pointer("/game/name"))
            .and_then(|v| v.as_str())
            .unwrap_or("Just Chatting")
            .to_string(),
        game_id: s
            .pointer("/game/id")
            .and_then(|v| v.as_str())
            .map(|x| x.to_string()),
        preview_image_url: s
            .get("previewImageURL")
            .and_then(|v| v.as_str())
            .map(|x| x.to_string()),
    });

    ChannelStatus {
        id: u.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        login: login.to_lowercase(),
        display_name: u
            .get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or(login)
            .to_string(),
        profile_image_url: u
            .get("profileImageURL")
            .and_then(|v| v.as_str())
            .map(|x| x.to_string()),
        description: u
            .get("description")
            .and_then(|v| v.as_str())
            .map(|x| x.to_string()),
        is_live: stream.is_some(),
        stream,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_codec_preferences_and_always_keeps_h264() {
        assert_eq!(sanitize_codecs(Some("av1, h265, invalid, h264"), "h264"), "av1,h265,h264");
        assert_eq!(sanitize_codecs(Some("hevc"), "h264"), "h265,h264");
        assert_eq!(sanitize_codecs(None, "h264"), "h264");
        assert_eq!(sanitize_codecs(Some("bogus"), "h264"), "h264");
    }

    #[test]
    fn parses_usher_json_error_responses() {
        let body = r#"[{"type":"error","error":"This channel is geo-blocked in your region"}]"#;
        assert_eq!(
            parse_usher_error_detail(body).as_deref(),
            Some("This channel is geo-blocked in your region")
        );
        assert_eq!(parse_usher_error_detail("not json"), None);
    }
}
