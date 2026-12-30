use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use rand::Rng;
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::models::{AdblockManifest, ChannelStatus, LiveStreamInfo, TokenProfile};

#[derive(Debug, Clone)]
pub struct PlaybackToken {
    pub value: String,
    pub signature: String,
    pub hide_ads: Option<bool>,
    pub adblock: Option<bool>,
    pub is_forbidden: bool,
    pub forbidden_reason: Option<String>,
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

        let resp = req.send().await.context("failed to contact Twitch GQL")?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(anyhow!("Twitch GQL HTTP {}: {}", status, &text[..text.len().min(300)]));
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
                            game { displayName name }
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

    /// Batches channel lookups in chunks of 25 using aliased GraphQL queries
    /// so refreshing a large sidebar takes only 1-2 round trips.
    pub async fn fetch_channels_status(
        &self,
        manifest: &AdblockManifest,
        logins: &[String],
    ) -> Result<Vec<ChannelStatus>> {
        let mut results = Vec::new();
        for chunk in logins.chunks(25) {
            let mut fields = String::new();
            let mut vars = serde_json::Map::new();
            let mut var_defs = Vec::new();

            for (i, login) in chunk.iter().enumerate() {
                let clean = login.trim().to_lowercase();
                if clean.is_empty() {
                    continue;
                }
                var_defs.push(format!("$u{}: String!", i));
                vars.insert(format!("u{}", i), Value::String(clean));
                fields.push_str(&format!(
                    r#"u{i}: user(login: $u{i}) {{
                        id
                        login
                        displayName
                        description
                        profileImageURL(width: 70)
                        stream {{
                            id
                            title
                            viewersCount
                            createdAt
                            previewImageURL(width: 440, height: 248)
                            game {{ displayName name }}
                        }}
                    }}
                    "#,
                    i = i
                ));
            }

            if var_defs.is_empty() {
                continue;
            }

            let query = format!("query({}) {{ {} }}", var_defs.join(", "), fields);
            let body = json!({ "query": query, "variables": vars });
            let data = self
                .post_gql(&manifest.gql.endpoint, &manifest.gql.client_id, None, &body)
                .await?;

            if let Some(obj) = data.get("data").and_then(|d| d.as_object()) {
                for (idx, orig_login) in chunk.iter().enumerate() {
                    let key = format!("u{}", idx);
                    if let Some(u) = obj.get(&key).filter(|v| !v.is_null()) {
                        results.push(parse_user_node(u));
                    } else {
                        results.push(ChannelStatus {
                            id: String::new(),
                            login: orig_login.to_lowercase(),
                            display_name: orig_login.clone(),
                            profile_image_url: None,
                            description: None,
                            is_live: false,
                            stream: None,
                        });
                    }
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
                        game { displayName name }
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
                                game { displayName name }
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
            .post_gql(&manifest.gql.endpoint, client_id, oauth_token, &body)
            .await?;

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
        struct InnerTokenFlags {
            hide_ads: Option<bool>,
            adblock: Option<bool>,
        }

        let inner: Option<InnerTokenFlags> = serde_json::from_str(&value).ok();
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
            profile_name: profile.name.clone(),
        })
    }

    pub async fn fetch_usher_master_playlist(
        &self,
        manifest: &AdblockManifest,
        channel: &str,
        token: &PlaybackToken,
        low_latency: bool,
    ) -> Result<String> {
        let p_rand: u32 = rand::thread_rng().gen_range(1_000_000..9_999_999);
        let session_id = uuid::Uuid::new_v4().simple().to_string();
        let base = format!(
            "{}/{}.m3u8",
            manifest.gql.usher_base.trim_end_matches('/'),
            channel.to_lowercase()
        );

        let mut url = url::Url::parse(&base)?;
        url.query_pairs_mut()
            .append_pair("acmb", "e30=")
            .append_pair("allow_source", "true")
            .append_pair("fast_bread", if low_latency { "true" } else { "false" })
            .append_pair("p", &p_rand.to_string())
            .append_pair("play_session_id", &session_id)
            .append_pair("player_backend", "mediaplayer")
            .append_pair("playlist_include_framerate", "true")
            .append_pair("reassignments_supported", "true")
            .append_pair("sig", &token.signature)
            .append_pair("supported_codecs", &manifest.gql.supported_codecs)
            .append_pair("token", &token.value)
            .append_pair("cdm", "wv")
            .append_pair("player_version", &manifest.gql.player_version);

        let resp = self
            .http
            .get(url)
            .header("Accept", "application/x-mpegURL, application/vnd.apple.mpegurl, */*")
            .send()
            .await
            .context("failed to contact Twitch Usher HLS endpoint")?;

        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(anyhow!(
                "Usher returned HTTP {} for '{}' (channel may be offline)",
                status,
                channel
            ));
        }
        Ok(text)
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
