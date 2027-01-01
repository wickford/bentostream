use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use anyhow::{anyhow, Result};
use chrono::Utc;
use serde_json::{json, Value};
use tokio::sync::RwLock;

use crate::models::{
    AdblockManifest, AutoClaimOrbEvent, AutoClaimPointsResponse, ChannelAvailableDropItem,
    ChannelAvailableDropsResponse, ChannelPointsBalanceItem, ClaimDropResult, ClaimMomentResult,
    ClientIntegrityRecord, ContributeGoalResult, DropBenefitItem, DropCampaignItem,
    DropRewardProgress, DropsOverviewResponse, JoinRaidResult, MakePredictionResult,
    PointsLeaderboardResponse, WebAuthSession,
};
use crate::storage::normalize_login;
use crate::twitch_gql::TwitchGqlClient;

const INVENTORY_QUERY_HASH: &str =
    "d86775d0ef16a63a33ad52e80eaff963b2d5b72fada7c991504a57496e1d8e4b";
const CLAIM_DROP_REWARDS_HASH: &str =
    "a455deea71bdc9015b78eb49f4acfbce8baa7ccbedd28e549bb025bd0f751930";
const JOIN_RAID_HASH: &str =
    "c6a332a86d1087fbbb1a8623aa01bd1313d2386e7c63be60fdb2d1901f01a4ae";
const MAKE_PREDICTION_HASH: &str =
    "b44682ecc88358817009f20e69d75081b1e58825bb40aa53d5dbadcc17c881d8";
const CLAIM_MOMENT_HASH: &str =
    "e2d67415aead910f7f9ceb45a77b750a1e1d9622c936d832328a0689e054db62";
const CONTRIBUTE_COMMUNITY_GOAL_HASH: &str =
    "5774f0ea5d89587d73021a2e03c3c44777d903840c608754a1be519f51e37bb6";
const AVAILABLE_DROPS_HIGHLIGHT_HASH: &str =
    "9a62a09bce5b53e26e64a671e530bc599cb6aab1e5ba3cbd5d85966d3940716f";

fn random_transaction_id() -> String {
    let mut bytes = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut bytes);
    hex::encode(bytes)
}

/// Strips common cookie / header wrappers (`auth-token=`, `OAuth `, quotes, semicolons)
/// so users can paste either the raw cookie value or a copied header snippet.
pub fn sanitize_web_auth_token(raw: &str) -> String {
    let mut s = raw.trim();
    if let Some(rest) = s.strip_prefix("OAuth ").or_else(|| s.strip_prefix("oauth ")) {
        s = rest.trim();
    }
    if let Some(idx) = s.find("auth-token=") {
        s = &s[idx + "auth-token=".len()..];
    }
    s = s.split(';').next().unwrap_or("").trim();
    s = s.trim_matches('"').trim_matches('\'').trim();
    s.to_string()
}

/// Validates an optional first-party Twitch website `auth-token` cookie against `gql.twitch.tv`
/// and detects whether the signed-in account has Twitch Turbo or Prime.
pub async fn verify_web_auth_token(
    gql: &TwitchGqlClient,
    manifest: &AdblockManifest,
    raw_token: &str,
    integrity: Option<&ClientIntegrityRecord>,
) -> Result<WebAuthSession> {
    let token = sanitize_web_auth_token(raw_token);
    if token.len() < 16 || token.len() > 128 || !token.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(anyhow!(
            "Invalid auth-token format (expected Twitch's 30-character alphanumeric auth-token cookie)"
        ));
    }

    let body = json!({
        "query": r#"query BentoVerifyWebAuth {
            currentUser {
                id
                login
                displayName
                hasTurbo
                hasPrime
            }
        }"#
    });

    let data = gql
        .post_gql_with_integrity(
            &manifest.gql.endpoint,
            &manifest.gql.client_id,
            Some(&token),
            integrity,
            &body,
        )
        .await?;

    let user = data
        .pointer("/data/currentUser")
        .filter(|v| !v.is_null())
        .ok_or_else(|| {
            anyhow!("Twitch rejected this auth-token (expired, revoked, or signed out)")
        })?;

    let user_id = user
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let login = user
        .get("login")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_lowercase();
    if user_id.is_empty() || login.is_empty() {
        return Err(anyhow!("Twitch returned incomplete currentUser profile"));
    }

    let display_name = user
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or(&login)
        .to_string();
    let has_turbo = user
        .get("hasTurbo")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let has_prime = user
        .get("hasPrime")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    Ok(WebAuthSession {
        auth_token: token,
        user_id,
        login,
        display_name,
        has_turbo,
        has_prime,
        verified_at: Utc::now(),
    })
}

#[derive(Clone, Default)]
pub struct DropsPointsService {
    session_orbs_claimed: Arc<AtomicU32>,
    session_bonus_points: Arc<AtomicU64>,
    session_drops_claimed: Arc<AtomicU32>,
    balances_cache: Arc<RwLock<HashMap<String, ChannelPointsBalanceItem>>>,
}

impl DropsPointsService {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn session_orbs_claimed(&self) -> u32 {
        self.session_orbs_claimed.load(Ordering::Relaxed)
    }

    pub fn session_bonus_points(&self) -> u64 {
        self.session_bonus_points.load(Ordering::Relaxed)
    }

    pub fn session_drops_claimed(&self) -> u32 {
        self.session_drops_claimed.load(Ordering::Relaxed)
    }

    pub async fn clear_cache(&self) {
        self.balances_cache.write().await.clear();
    }

    /// Fetches real Channel Points balances and claimable bonus orbs across a batch of channels
    /// in minimal GraphQL round-trips using aliased `user(login: ...)` selections.
    async fn fetch_balances_batch(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        auth_token: &str,
        logins: &[String],
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<Vec<ChannelPointsBalanceItem>> {
        let mut clean_logins: Vec<String> = Vec::new();
        for raw in logins {
            let norm = normalize_login(raw);
            if !norm.is_empty()
                && norm.len() <= 40
                && norm
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
                && !clean_logins.contains(&norm)
            {
                clean_logins.push(norm);
            }
            if clean_logins.len() >= 60 {
                break;
            }
        }

        let mut results = Vec::new();
        let now = Utc::now();

        for chunk in clean_logins.chunks(20) {
            let mut fields = String::new();
            for (idx, login) in chunk.iter().enumerate() {
                fields.push_str(&format!(
                    r#"c{idx}: user(login: "{login}") {{
                        id
                        login
                        displayName
                        profileImageURL(width: 70)
                        channel {{
                            id
                            communityPointsSettings {{
                                name
                                isEnabled
                                image {{ url }}
                            }}
                            self {{
                                communityPoints {{
                                    balance
                                    availableClaim {{
                                        id
                                    }}
                                }}
                            }}
                        }}
                    }}
                    "#
                ));
            }

            let body = json!({
                "query": format!("query BentoPointsBatch {{ {} }}", fields)
            });

            let data = gql
                .post_gql_with_integrity(
                    &manifest.gql.endpoint,
                    &manifest.gql.client_id,
                    Some(auth_token),
                    integrity,
                    &body,
                )
                .await?;

            let Some(root) = data.get("data").and_then(|v| v.as_object()) else {
                continue;
            };

            for idx in 0..chunk.len() {
                let key = format!("c{}", idx);
                let Some(u) = root.get(&key).filter(|v| !v.is_null()) else {
                    continue;
                };
                if let Some(item) = parse_points_balance_user(u, now) {
                    results.push(item);
                }
            }
        }

        {
            let mut cache = self.balances_cache.write().await;
            for item in &results {
                cache.insert(item.login.clone(), item.clone());
            }
        }

        Ok(results)
    }

    /// Returns a cross-channel Channel Points Leaderboard sorted by balance descending.
    pub async fn fetch_points_leaderboard(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        logins: &[String],
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<PointsLeaderboardResponse> {
        let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) else {
            return Ok(PointsLeaderboardResponse {
                authenticated: false,
                total_balance: 0,
                session_orbs_claimed: self.session_orbs_claimed(),
                session_bonus_points: self.session_bonus_points(),
                channels: vec![],
            });
        };

        let mut items = self
            .fetch_balances_batch(gql, manifest, &wa.auth_token, logins, integrity)
            .await?;

        items.sort_by(|a, b| {
            b.balance
                .cmp(&a.balance)
                .then_with(|| b.has_available_claim.cmp(&a.has_available_claim))
                .then_with(|| a.login.cmp(&b.login))
        });

        let total_balance: u64 = items.iter().map(|i| i.balance).sum();

        Ok(PointsLeaderboardResponse {
            authenticated: true,
            total_balance,
            session_orbs_claimed: self.session_orbs_claimed(),
            session_bonus_points: self.session_bonus_points(),
            channels: items,
        })
    }

    /// Checks active watching channels for available `+50` Channel Points bonus orbs and
    /// claims them automatically via `ClaimCommunityPoints`.
    pub async fn auto_claim_bonus_orbs(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        logins: &[String],
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<AutoClaimPointsResponse> {
        let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) else {
            return Ok(AutoClaimPointsResponse {
                authenticated: false,
                checked: 0,
                claimed: vec![],
                session_orbs_claimed: self.session_orbs_claimed(),
                session_bonus_points: self.session_bonus_points(),
            });
        };

        let limited: Vec<String> = logins.iter().take(12).cloned().collect();
        let items = self
            .fetch_balances_batch(gql, manifest, &wa.auth_token, &limited, integrity)
            .await?;

        let mut claimed = Vec::new();
        for item in &items {
            let Some(ref claim_id) = item.available_claim_id else {
                continue;
            };
            if claim_id.is_empty() || item.channel_id.is_empty() {
                continue;
            }
            match self
                .claim_single_orb(
                    gql,
                    manifest,
                    &wa.auth_token,
                    &item.channel_id,
                    &item.login,
                    claim_id,
                    integrity,
                )
                .await
            {
                Ok(Some(ev)) => {
                    self.session_orbs_claimed.fetch_add(1, Ordering::Relaxed);
                    self.session_bonus_points
                        .fetch_add(ev.points_earned, Ordering::Relaxed);
                    let mut cache = self.balances_cache.write().await;
                    if let Some(cached) = cache.get_mut(&item.login) {
                        cached.balance = ev.new_balance;
                        cached.has_available_claim = false;
                        cached.available_claim_id = None;
                        cached.last_updated = ev.claimed_at;
                    }
                    claimed.push(ev);
                }
                Ok(None) => {}
                Err(e) => {
                    tracing::debug!("Channel points auto-claim skipped for {}: {}", item.login, e);
                }
            }
        }

        Ok(AutoClaimPointsResponse {
            authenticated: true,
            checked: items.len(),
            claimed,
            session_orbs_claimed: self.session_orbs_claimed(),
            session_bonus_points: self.session_bonus_points(),
        })
    }

    async fn claim_single_orb(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        auth_token: &str,
        channel_id: &str,
        login: &str,
        claim_id: &str,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<Option<AutoClaimOrbEvent>> {
        let mutation = r#"
        mutation ClaimCommunityPoints($input: ClaimCommunityPointsInput!) {
            claimCommunityPoints(input: $input) {
                claim {
                    pointsEarnedTotal
                    pointsEarnedBaseline
                }
                currentPoints
                error {
                    code
                }
            }
        }
        "#;

        let body = json!({
            "operationName": "ClaimCommunityPoints",
            "query": mutation,
            "variables": {
                "input": {
                    "channelID": channel_id,
                    "claimID": claim_id
                }
            }
        });

        let data = gql
            .post_gql_with_integrity(
                &manifest.gql.endpoint,
                &manifest.gql.client_id,
                Some(auth_token),
                integrity,
                &body,
            )
            .await?;

        let payload = data.pointer("/data/claimCommunityPoints");
        let Some(payload) = payload.filter(|v| !v.is_null()) else {
            return Ok(None);
        };
        if let Some(code) = payload.pointer("/error/code").and_then(|v| v.as_str()) {
            return Err(anyhow!("Twitch ClaimCommunityPoints error: {}", code));
        }

        let new_balance = payload
            .get("currentPoints")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let points_earned = payload
            .pointer("/claim/pointsEarnedTotal")
            .or_else(|| payload.pointer("/claim/pointsEarnedBaseline"))
            .and_then(|v| v.as_u64())
            .unwrap_or(50);

        Ok(Some(AutoClaimOrbEvent {
            channel_id: channel_id.to_string(),
            login: login.to_string(),
            points_earned,
            new_balance,
            claimed_at: Utc::now(),
        }))
    }

    /// Fetches Drops overview: live Drops-enabled streams (always available anonymously) plus
    /// official active Twitch Drops Campaigns and personal Inventory progress when a first-party
    /// web `auth-token` is connected.
    pub async fn fetch_drops_overview(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<DropsOverviewResponse> {
        let live_drops_streams = gql
            .fetch_live_drops_streams(manifest, 24)
            .await
            .unwrap_or_default();

        let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) else {
            return Ok(DropsOverviewResponse {
                web_auth_connected: false,
                active_campaigns: vec![],
                in_progress_campaigns: vec![],
                live_drops_streams,
                session_drops_claimed: self.session_drops_claimed(),
                fetched_at: Utc::now(),
            });
        };

        let (active_res, inv_res) = tokio::join!(
            fetch_active_drop_campaigns(gql, manifest, &wa.auth_token, integrity),
            fetch_drops_inventory(gql, manifest, &wa.auth_token, integrity),
        );

        let active_campaigns = active_res.unwrap_or_else(|e| {
            tracing::warn!("Drops active campaigns fetch failed: {}", e);
            vec![]
        });
        let mut in_progress_campaigns = inv_res.unwrap_or_else(|e| {
            tracing::warn!("Drops inventory fetch failed: {}", e);
            vec![]
        });

        // Fill accountLinkURL on inventory items from matching active campaigns (Twitch omits it on Inventory)
        let link_by_id: HashMap<&str, &str> = active_campaigns
            .iter()
            .filter_map(|c| {
                c.account_link_url
                    .as_deref()
                    .map(|url| (c.id.as_str(), url))
            })
            .collect();
        for inv in &mut in_progress_campaigns {
            if inv.account_link_url.is_none() {
                if let Some(url) = link_by_id.get(inv.id.as_str()) {
                    inv.account_link_url = Some((*url).to_string());
                }
            }
        }

        Ok(DropsOverviewResponse {
            web_auth_connected: true,
            active_campaigns,
            in_progress_campaigns,
            live_drops_streams,
            session_drops_claimed: self.session_drops_claimed(),
            fetched_at: Utc::now(),
        })
    }

    /// Claims a completed Twitch Drop reward instance via `DropsPage_ClaimDropRewards`.
    pub async fn claim_drop_reward(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        drop_instance_id: &str,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<ClaimDropResult> {
        let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) else {
            return Err(anyhow!(
                "Connect your optional Twitch Web auth-token to claim Drops directly."
            ));
        };
        let clean_id = drop_instance_id.trim();
        if clean_id.is_empty() {
            return Err(anyhow!("drop_instance_id cannot be empty"));
        }

        let body = json!({
            "operationName": "DropsPage_ClaimDropRewards",
            "variables": {
                "input": {
                    "dropInstanceID": clean_id
                }
            },
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": CLAIM_DROP_REWARDS_HASH
                }
            }
        });

        let data = gql
            .post_gql_with_integrity(
                &manifest.gql.endpoint,
                &manifest.gql.client_id,
                Some(&wa.auth_token),
                integrity,
                &body,
            )
            .await?;

        if let Some(errors) = data.get("errors") {
            return Err(anyhow!("Twitch GQL error claiming drop: {}", errors));
        }

        let status = data
            .pointer("/data/claimDropRewards/status")
            .and_then(|v| v.as_str())
            .unwrap_or("UNKNOWN")
            .to_string();

        let claimed = matches!(
            status.as_str(),
            "ELIGIBLE_FOR_ALL" | "DROP_INSTANCE_ALREADY_CLAIMED"
        );
        if status == "ELIGIBLE_FOR_ALL" {
            self.session_drops_claimed.fetch_add(1, Ordering::Relaxed);
        }

        let message = match status.as_str() {
            "ELIGIBLE_FOR_ALL" => "Drop claimed successfully!".to_string(),
            "DROP_INSTANCE_ALREADY_CLAIMED" => "Drop was already claimed.".to_string(),
            other => format!("Twitch returned status '{}'", other),
        };

        Ok(ClaimDropResult {
            drop_instance_id: clean_id.to_string(),
            status,
            claimed,
            message,
        })
    }

    /// Immediately claims a single `+50` Channel Points bonus orb when pushed via
    /// `community-points-user-v1.<user_id>` (`claim-available`), avoiding any polling delay.
    pub async fn claim_orb_by_id(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        channel_id: &str,
        login: &str,
        claim_id: &str,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<Option<AutoClaimOrbEvent>> {
        let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) else {
            return Err(anyhow!(
                "Connect your optional Twitch Web auth-token to claim Channel Points orbs."
            ));
        };
        let clean_channel_id = channel_id.trim();
        let clean_claim_id = claim_id.trim();
        if clean_channel_id.is_empty() || clean_claim_id.is_empty() {
            return Err(anyhow!("channel_id and claim_id are required"));
        }
        let norm_login = normalize_login(login);
        let label = if norm_login.is_empty() {
            clean_channel_id.to_string()
        } else {
            norm_login.clone()
        };

        let claimed = self
            .claim_single_orb(
                gql,
                manifest,
                &wa.auth_token,
                clean_channel_id,
                &label,
                clean_claim_id,
                integrity,
            )
            .await?;

        if let Some(ref ev) = claimed {
            self.session_orbs_claimed.fetch_add(1, Ordering::Relaxed);
            self.session_bonus_points
                .fetch_add(ev.points_earned, Ordering::Relaxed);
            if !norm_login.is_empty() {
                let mut cache = self.balances_cache.write().await;
                if let Some(cached) = cache.get_mut(&norm_login) {
                    cached.balance = ev.new_balance;
                    cached.has_available_claim = false;
                    cached.available_claim_id = None;
                    cached.last_updated = ev.claimed_at;
                }
            }
        }

        Ok(claimed)
    }

    /// Joins an outgoing Twitch raid party via `JoinRaid` so Twitch awards the `+250`
    /// Raid Channel Points bonus when the raid launches.
    pub async fn join_raid(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        raid_id: &str,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<JoinRaidResult> {
        let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) else {
            return Ok(JoinRaidResult {
                raid_id: raid_id.to_string(),
                joined: false,
                message: "First-party Web Session not connected (skipped +250 raid bonus join)."
                    .to_string(),
            });
        };

        let clean_id = raid_id.trim();
        if clean_id.is_empty() {
            return Err(anyhow!("raid_id cannot be empty"));
        }

        let body = json!({
            "operationName": "JoinRaid",
            "variables": {
                "input": {
                    "raidID": clean_id
                }
            },
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": JOIN_RAID_HASH
                }
            }
        });

        let data = gql
            .post_gql_with_integrity(
                &manifest.gql.endpoint,
                &manifest.gql.client_id,
                Some(&wa.auth_token),
                integrity,
                &body,
            )
            .await?;

        if let Some(errors) = data.get("errors").and_then(|v| v.as_array()) {
            if !errors.is_empty() {
                let msg = errors[0]
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("JoinRaid rejected");
                return Ok(JoinRaidResult {
                    raid_id: clean_id.to_string(),
                    joined: false,
                    message: format!("Twitch JoinRaid error: {}", msg),
                });
            }
        }

        Ok(JoinRaidResult {
            raid_id: clean_id.to_string(),
            joined: true,
            message: "Joined raid party (+250 Channel Points eligible)".to_string(),
        })
    }

    /// Places a manual user wager on an active Twitch Prediction via `MakePrediction`.
    pub async fn make_prediction(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        event_id: &str,
        outcome_id: &str,
        points: u64,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<MakePredictionResult> {
        let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) else {
            return Err(anyhow!(
                "Connect your optional First-Party Web Session to place Predictions natively."
            ));
        };

        let clean_event = event_id.trim();
        let clean_outcome = outcome_id.trim();
        if clean_event.is_empty() || clean_outcome.is_empty() {
            return Err(anyhow!("event_id and outcome_id are required"));
        }
        if points == 0 || points > 250_000 {
            return Err(anyhow!("Prediction wager must be between 1 and 250,000 points"));
        }

        let body = json!({
            "operationName": "MakePrediction",
            "variables": {
                "input": {
                    "eventID": clean_event,
                    "outcomeID": clean_outcome,
                    "points": points,
                    "transactionID": random_transaction_id(),
                }
            },
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": MAKE_PREDICTION_HASH
                }
            }
        });

        let data = gql
            .post_gql_with_integrity(
                &manifest.gql.endpoint,
                &manifest.gql.client_id,
                Some(&wa.auth_token),
                integrity,
                &body,
            )
            .await?;

        if let Some(code) = data
            .pointer("/data/makePrediction/error/code")
            .and_then(|v| v.as_str())
        {
            let friendly = match code {
                "NOT_ENOUGH_POINTS" => "Not enough Channel Points for that wager.".to_string(),
                "EVENT_LOCKED" | "PREDICTION_WINDOW_CLOSED" => {
                    "Prediction window has already locked.".to_string()
                }
                "ALREADY_PREDICTED" | "CANNOT_CHANGE_OUTCOME" => {
                    "You already predicted on a different outcome.".to_string()
                }
                other => format!("Prediction rejected ({})", other),
            };
            return Ok(MakePredictionResult {
                event_id: clean_event.to_string(),
                outcome_id: clean_outcome.to_string(),
                points,
                accepted: false,
                error_code: Some(code.to_string()),
                message: friendly,
            });
        }

        if let Some(errors) = data.get("errors").and_then(|v| v.as_array()) {
            if !errors.is_empty() {
                let msg = errors[0]
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("MakePrediction failed");
                return Err(anyhow!("Twitch GQL error: {}", msg));
            }
        }

        Ok(MakePredictionResult {
            event_id: clean_event.to_string(),
            outcome_id: clean_outcome.to_string(),
            points,
            accepted: true,
            error_code: None,
            message: format!("Placed {} pts prediction!", points),
        })
    }

    /// Claims an active Twitch Channel Moment badge via `CommunityMomentCallout_Claim`.
    pub async fn claim_moment(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        moment_id: &str,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<ClaimMomentResult> {
        let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) else {
            return Ok(ClaimMomentResult {
                moment_id: moment_id.to_string(),
                claimed: false,
                message: "First-party Web Session not connected.".to_string(),
            });
        };

        let clean_id = moment_id.trim();
        if clean_id.is_empty() {
            return Err(anyhow!("moment_id cannot be empty"));
        }

        let body = json!({
            "operationName": "CommunityMomentCallout_Claim",
            "variables": {
                "input": {
                    "momentID": clean_id
                }
            },
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": CLAIM_MOMENT_HASH
                }
            }
        });

        let data = gql
            .post_gql_with_integrity(
                &manifest.gql.endpoint,
                &manifest.gql.client_id,
                Some(&wa.auth_token),
                integrity,
                &body,
            )
            .await?;

        if let Some(errors) = data.get("errors").and_then(|v| v.as_array()) {
            if !errors.is_empty() {
                let msg = errors[0]
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Moment claim failed");
                return Ok(ClaimMomentResult {
                    moment_id: clean_id.to_string(),
                    claimed: false,
                    message: format!("Moment claim error: {}", msg),
                });
            }
        }

        Ok(ClaimMomentResult {
            moment_id: clean_id.to_string(),
            claimed: true,
            message: "Claimed Twitch Moment badge!".to_string(),
        })
    }

    /// Contributes Channel Points toward a streamer's active Community Goal via
    /// `ContributeCommunityPointsCommunityGoal`.
    pub async fn contribute_community_goal(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        channel_id: &str,
        goal_id: &str,
        amount: u64,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<ContributeGoalResult> {
        let Some(wa) = web_auth.filter(|w| !w.auth_token.is_empty()) else {
            return Err(anyhow!(
                "Connect your optional First-Party Web Session to contribute to Community Goals."
            ));
        };

        let clean_channel = channel_id.trim();
        let clean_goal = goal_id.trim();
        if clean_channel.is_empty() || clean_goal.is_empty() {
            return Err(anyhow!("channel_id and goal_id are required"));
        }
        if amount == 0 {
            return Err(anyhow!("Contribution amount must be greater than 0"));
        }

        let body = json!({
            "operationName": "ContributeCommunityPointsCommunityGoal",
            "variables": {
                "input": {
                    "amount": amount,
                    "channelID": clean_channel,
                    "goalID": clean_goal,
                    "transactionID": random_transaction_id(),
                }
            },
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": CONTRIBUTE_COMMUNITY_GOAL_HASH
                }
            }
        });

        let data = gql
            .post_gql_with_integrity(
                &manifest.gql.endpoint,
                &manifest.gql.client_id,
                Some(&wa.auth_token),
                integrity,
                &body,
            )
            .await?;

        if let Some(err) = data
            .pointer("/data/contributeCommunityPointsCommunityGoal/error")
            .filter(|v| !v.is_null())
        {
            let code = err
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("CONTRIBUTION_ERROR")
                .to_string();
            return Ok(ContributeGoalResult {
                channel_id: clean_channel.to_string(),
                goal_id: clean_goal.to_string(),
                amount,
                contributed: false,
                error_code: Some(code.clone()),
                message: format!("Goal contribution failed ({})", code),
            });
        }

        if let Some(errors) = data.get("errors").and_then(|v| v.as_array()) {
            if !errors.is_empty() {
                let msg = errors[0]
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Goal contribution rejected");
                return Err(anyhow!("Twitch GQL error: {}", msg));
            }
        }

        Ok(ContributeGoalResult {
            channel_id: clean_channel.to_string(),
            goal_id: clean_goal.to_string(),
            amount,
            contributed: true,
            error_code: None,
            message: format!("Contributed {} pts toward community goal!", amount),
        })
    }

    /// Queries `DropsHighlightService_AvailableDrops` to check whether the currently watched
    /// channel has active Twitch Drop campaigns enabled.
    pub async fn fetch_channel_available_drops(
        &self,
        gql: &TwitchGqlClient,
        manifest: &AdblockManifest,
        web_auth: Option<&WebAuthSession>,
        channel_id: &str,
        integrity: Option<&ClientIntegrityRecord>,
    ) -> Result<ChannelAvailableDropsResponse> {
        let clean_id = channel_id.trim();
        if clean_id.is_empty() {
            return Err(anyhow!("channel_id cannot be empty"));
        }

        let body = json!({
            "operationName": "DropsHighlightService_AvailableDrops",
            "variables": {
                "channelID": clean_id
            },
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": AVAILABLE_DROPS_HIGHLIGHT_HASH
                }
            }
        });

        let auth_tok = web_auth
            .map(|w| w.auth_token.as_str())
            .filter(|s| !s.is_empty());

        let data = gql
            .post_gql_with_integrity(
                &manifest.gql.endpoint,
                &manifest.gql.client_id,
                auth_tok,
                integrity,
                &body,
            )
            .await?;

        Ok(parse_channel_available_drops(clean_id, &data))
    }
}

pub fn parse_channel_available_drops(
    channel_id: &str,
    data: &Value,
) -> ChannelAvailableDropsResponse {
    let mut campaigns = Vec::new();
    if let Some(arr) = data
        .pointer("/data/channel/viewerDropCampaigns")
        .and_then(|v| v.as_array())
    {
        for raw in arr {
            let Some(id) = raw.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let name = raw
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("Drops Campaign")
                .to_string();
            let game_name = raw
                .pointer("/game/displayName")
                .or_else(|| raw.pointer("/game/name"))
                .and_then(|v| v.as_str())
                .unwrap_or("Twitch Drops")
                .to_string();
            let end_at = raw
                .get("endAt")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let details_url = raw
                .get("detailsURL")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            campaigns.push(ChannelAvailableDropItem {
                id: id.to_string(),
                name,
                game_name,
                end_at,
                details_url,
            });
        }
    }

    ChannelAvailableDropsResponse {
        channel_id: channel_id.to_string(),
        drops_active: !campaigns.is_empty(),
        campaigns,
    }
}

fn parse_points_balance_user(
    user: &Value,
    now: chrono::DateTime<Utc>,
) -> Option<ChannelPointsBalanceItem> {
    let login = user.get("login")?.as_str()?.to_lowercase();
    if login.is_empty() {
        return None;
    }
    let channel_id = user
        .pointer("/channel/id")
        .or_else(|| user.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let display_name = user
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or(&login)
        .to_string();
    let avatar_url = user
        .get("profileImageURL")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let settings = user.pointer("/channel/communityPointsSettings");
    let points_name = settings
        .and_then(|s| s.get("name"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Channel Points")
        .to_string();
    let points_icon_url = settings
        .and_then(|s| s.pointer("/image/url"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let cp = user.pointer("/channel/self/communityPoints")?;
    if cp.is_null() {
        return None;
    }
    let balance = cp.get("balance").and_then(|v| v.as_u64()).unwrap_or(0);
    let available_claim_id = cp
        .pointer("/availableClaim/id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let has_available_claim = available_claim_id.is_some();

    Some(ChannelPointsBalanceItem {
        channel_id,
        login,
        display_name,
        avatar_url,
        balance,
        points_name,
        points_icon_url,
        has_available_claim,
        available_claim_id,
        available_claim_points: if has_available_claim { 50 } else { 0 },
        last_updated: now,
    })
}

async fn fetch_active_drop_campaigns(
    gql: &TwitchGqlClient,
    manifest: &AdblockManifest,
    auth_token: &str,
    integrity: Option<&ClientIntegrityRecord>,
) -> Result<Vec<DropCampaignItem>> {
    let query = r#"
    query BentoDropCampaigns {
        currentUser {
            id
            dropCampaigns {
                id
                name
                status
                startAt
                endAt
                detailsURL
                accountLinkURL
                game {
                    id
                    displayName
                    boxArtURL(width: 144, height: 192)
                }
                self {
                    isAccountConnected
                }
                allow {
                    isEnabled
                    channels {
                        name
                    }
                }
                timeBasedDrops {
                    id
                    name
                    requiredMinutesWatched
                    benefitEdges {
                        benefit {
                            id
                            name
                            imageAssetURL
                        }
                    }
                    self {
                        currentMinutesWatched
                        isClaimed
                        dropInstanceID
                    }
                }
            }
        }
    }
    "#;

    let body = json!({
        "operationName": "BentoDropCampaigns",
        "query": query
    });

    let data = gql
        .post_gql_with_integrity(
            &manifest.gql.endpoint,
            &manifest.gql.client_id,
            Some(auth_token),
            integrity,
            &body,
        )
        .await?;

    let mut campaigns = Vec::new();
    if let Some(arr) = data
        .pointer("/data/currentUser/dropCampaigns")
        .and_then(|v| v.as_array())
    {
        for raw in arr {
            if let Some(item) = parse_drop_campaign(raw) {
                if item.status == "ACTIVE" || item.status == "UPCOMING" {
                    campaigns.push(item);
                }
            }
        }
    }

    // Active campaigns first, then alphabetical by game name
    campaigns.sort_by(|a, b| {
        let a_active = a.status == "ACTIVE";
        let b_active = b.status == "ACTIVE";
        b_active
            .cmp(&a_active)
            .then_with(|| a.game_name.to_lowercase().cmp(&b.game_name.to_lowercase()))
    });

    Ok(campaigns)
}

async fn fetch_drops_inventory(
    gql: &TwitchGqlClient,
    manifest: &AdblockManifest,
    auth_token: &str,
    integrity: Option<&ClientIntegrityRecord>,
) -> Result<Vec<DropCampaignItem>> {
    let body = json!({
        "operationName": "Inventory",
        "variables": {
            "fetchRewardCampaigns": false
        },
        "extensions": {
            "persistedQuery": {
                "version": 1,
                "sha256Hash": INVENTORY_QUERY_HASH
            }
        }
    });

    let data = gql
        .post_gql_with_integrity(
            &manifest.gql.endpoint,
            &manifest.gql.client_id,
            Some(auth_token),
            integrity,
            &body,
        )
        .await?;

    let mut campaigns = Vec::new();
    if let Some(arr) = data
        .pointer("/data/currentUser/inventory/dropCampaignsInProgress")
        .and_then(|v| v.as_array())
    {
        for raw in arr {
            if let Some(item) = parse_drop_campaign(raw) {
                campaigns.push(item);
            }
        }
    }

    // Claimable drops first, then highest progress
    campaigns.sort_by(|a, b| {
        let a_claimable = a.drops.iter().any(|d| d.can_claim);
        let b_claimable = b.drops.iter().any(|d| d.can_claim);
        b_claimable.cmp(&a_claimable).then_with(|| {
            let a_max = a
                .drops
                .iter()
                .map(|d| d.current_minutes)
                .max()
                .unwrap_or(0);
            let b_max = b
                .drops
                .iter()
                .map(|d| d.current_minutes)
                .max()
                .unwrap_or(0);
            b_max.cmp(&a_max)
        })
    });

    Ok(campaigns)
}

pub fn parse_drop_campaign(raw: &Value) -> Option<DropCampaignItem> {
    let id = raw.get("id")?.as_str()?.to_string();
    if id.is_empty() {
        return None;
    }
    let name = raw
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Drops Campaign")
        .to_string();
    let game_id = raw
        .pointer("/game/id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let game_name = raw
        .pointer("/game/displayName")
        .or_else(|| raw.pointer("/game/name"))
        .and_then(|v| v.as_str())
        .unwrap_or("Twitch Game")
        .to_string();
    let game_box_art_url = raw
        .pointer("/game/boxArtURL")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let status = raw
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("ACTIVE")
        .to_uppercase();
    let start_at = raw
        .get("startAt")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let end_at = raw
        .get("endAt")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let details_url = raw
        .get("detailsURL")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let account_link_url = raw
        .get("accountLinkURL")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let is_account_connected = raw
        .pointer("/self/isAccountConnected")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let allowed_channels = raw
        .pointer("/allow/channels")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|c| c.get("name").and_then(|v| v.as_str()))
                .map(|s| s.to_lowercase())
                .take(12)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let mut drops = Vec::new();
    if let Some(arr) = raw.get("timeBasedDrops").and_then(|v| v.as_array()) {
        for d in arr {
            let Some(did) = d.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let dname = d
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("Drop Reward")
                .to_string();
            let required_minutes = d
                .get("requiredMinutesWatched")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32;
            let current_minutes = d
                .pointer("/self/currentMinutesWatched")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32;
            let is_claimed = d
                .pointer("/self/isClaimed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let drop_instance_id = d
                .pointer("/self/dropInstanceID")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());

            let can_claim = !is_claimed
                && drop_instance_id.is_some()
                && required_minutes > 0
                && current_minutes >= required_minutes;

            let benefits = d
                .get("benefitEdges")
                .and_then(|v| v.as_array())
                .map(|edges| {
                    edges
                        .iter()
                        .filter_map(|edge| {
                            let b = edge.get("benefit")?;
                            let bid = b.get("id")?.as_str()?.to_string();
                            let bname = b
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Reward")
                                .to_string();
                            let image_url = b
                                .get("imageAssetURL")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .map(|s| s.to_string());
                            Some(DropBenefitItem {
                                id: bid,
                                name: bname,
                                image_url,
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();

            drops.push(DropRewardProgress {
                id: did.to_string(),
                name: dname,
                required_minutes,
                current_minutes,
                is_claimed,
                drop_instance_id,
                can_claim,
                benefits,
            });
        }
    }

    Some(DropCampaignItem {
        id,
        name,
        game_id,
        game_name,
        game_box_art_url,
        status,
        start_at,
        end_at,
        details_url,
        account_link_url,
        is_account_connected,
        allowed_channels,
        drops,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_auth_token_cookie_and_header_forms() {
        assert_eq!(
            sanitize_web_auth_token("  OAuth abc123def456ghi789jkl012mno345  "),
            "abc123def456ghi789jkl012mno345"
        );
        assert_eq!(
            sanitize_web_auth_token("unique_id=foo; auth-token=xyz9876543210abcdef1234567890; path=/"),
            "xyz9876543210abcdef1234567890"
        );
        assert_eq!(
            sanitize_web_auth_token("\"abc123def456ghi789jkl012mno345\""),
            "abc123def456ghi789jkl012mno345"
        );
    }

    #[test]
    fn parses_points_balance_and_available_claim() {
        let node = json!({
            "id": "12345",
            "login": "caedrel",
            "displayName": "Caedrel",
            "profileImageURL": "https://static-cdn.jtvnw.net/avatar.png",
            "channel": {
                "id": "12345",
                "communityPointsSettings": {
                    "name": "Rats",
                    "image": { "url": "https://static-cdn.jtvnw.net/rats.png" }
                },
                "self": {
                    "communityPoints": {
                        "balance": 42500,
                        "availableClaim": { "id": "claim-uuid-1" }
                    }
                }
            }
        });
        let parsed = parse_points_balance_user(&node, Utc::now()).unwrap();
        assert_eq!(parsed.login, "caedrel");
        assert_eq!(parsed.balance, 42500);
        assert_eq!(parsed.points_name, "Rats");
        assert!(parsed.has_available_claim);
        assert_eq!(parsed.available_claim_id.as_deref(), Some("claim-uuid-1"));
    }

    #[test]
    fn parses_drop_campaign_progress_and_claimability() {
        let raw = json!({
            "id": "camp-1",
            "name": "Season 2 Drops",
            "status": "ACTIVE",
            "startAt": "2027-01-01T00:00:00Z",
            "endAt": "2027-01-10T00:00:00Z",
            "game": {
                "id": "491931",
                "displayName": "Escape from Tarkov",
                "boxArtURL": "https://static-cdn.jtvnw.net/box.jpg"
            },
            "self": { "isAccountConnected": true },
            "timeBasedDrops": [
                {
                    "id": "drop-1",
                    "name": "2 Hour Crate",
                    "requiredMinutesWatched": 120,
                    "benefitEdges": [
                        { "benefit": { "id": "b1", "name": "Rare Crate", "imageAssetURL": "https://img/crate.png" } }
                    ],
                    "self": {
                        "currentMinutesWatched": 120,
                        "isClaimed": false,
                        "dropInstanceID": "inst-999"
                    }
                },
                {
                    "id": "drop-2",
                    "name": "4 Hour Crate",
                    "requiredMinutesWatched": 240,
                    "benefitEdges": [],
                    "self": {
                        "currentMinutesWatched": 80,
                        "isClaimed": false,
                        "dropInstanceID": null
                    }
                }
            ]
        });

        let camp = parse_drop_campaign(&raw).unwrap();
        assert_eq!(camp.game_name, "Escape from Tarkov");
        assert!(camp.is_account_connected);
        assert_eq!(camp.drops.len(), 2);
        assert!(camp.drops[0].can_claim);
        assert_eq!(camp.drops[0].drop_instance_id.as_deref(), Some("inst-999"));
        assert!(!camp.drops[1].can_claim);
    }

    #[test]
    fn parses_channel_available_drops_active_and_empty() {
        let active = json!({
            "data": {
                "channel": {
                    "viewerDropCampaigns": [
                        {
                            "id": "dc-1",
                            "name": "Winter Launch Drops",
                            "endAt": "2027-02-01T00:00:00Z",
                            "detailsURL": "https://example.com/drops",
                            "game": { "displayName": "Path of Exile 2" }
                        }
                    ]
                }
            }
        });
        let parsed = parse_channel_available_drops("991122", &active);
        assert!(parsed.drops_active);
        assert_eq!(parsed.campaigns.len(), 1);
        assert_eq!(parsed.campaigns[0].name, "Winter Launch Drops");
        assert_eq!(parsed.campaigns[0].game_name, "Path of Exile 2");

        let empty = json!({ "data": { "channel": { "viewerDropCampaigns": null } } });
        let parsed_empty = parse_channel_available_drops("991122", &empty);
        assert!(!parsed_empty.drops_active);
        assert!(parsed_empty.campaigns.is_empty());

        let tx1 = random_transaction_id();
        let tx2 = random_transaction_id();
        assert_eq!(tx1.len(), 32);
        assert_ne!(tx1, tx2);
    }
}
