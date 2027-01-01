use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use reqwest::Client;
use serde_json::Value;
use tokio::sync::RwLock;

use crate::models::{EmoteBundle, EmoteCounts, EmoteItem};

const CACHE_TTL: Duration = Duration::from_secs(600);
const GLOBAL_CACHE_TTL: Duration = Duration::from_secs(1800);

#[derive(Debug, Clone)]
struct CachedBundle {
    bundle: EmoteBundle,
    fetched_at: Instant,
}

#[derive(Debug, Clone)]
struct CachedGlobals {
    ffz: Vec<EmoteItem>,
    bttv: Vec<EmoteItem>,
    seven_tv: Vec<EmoteItem>,
    fetched_at: Instant,
}

#[derive(Debug, Clone)]
pub struct EmoteService {
    http: Client,
    cache: Arc<RwLock<HashMap<String, CachedBundle>>>,
    global_cache: Arc<RwLock<Option<CachedGlobals>>>,
}

impl EmoteService {
    pub fn new(http: Client) -> Self {
        Self {
            http,
            cache: Arc::new(RwLock::new(HashMap::new())),
            global_cache: Arc::new(RwLock::new(None)),
        }
    }

    async fn fetch_global_sets(&self) -> (Vec<EmoteItem>, Vec<EmoteItem>, Vec<EmoteItem>) {
        {
            let guard = self.global_cache.read().await;
            if let Some(ref g) = *guard {
                if g.fetched_at.elapsed() < GLOBAL_CACHE_TTL {
                    return (g.ffz.clone(), g.bttv.clone(), g.seven_tv.clone());
                }
            }
        }

        let (st_global, bttv_global, ffz_global) = tokio::join!(
            self.fetch_7tv_global(),
            self.fetch_bttv_global(),
            self.fetch_ffz_global(),
        );

        let mut guard = self.global_cache.write().await;
        *guard = Some(CachedGlobals {
            ffz: ffz_global.clone(),
            bttv: bttv_global.clone(),
            seven_tv: st_global.clone(),
            fetched_at: Instant::now(),
        });

        (ffz_global, bttv_global, st_global)
    }

    /// Aggregates 7TV, BetterTTV, and FrankerFaceZ global + channel emotes with
    /// split global/channel in-memory caching so chat switches stay instant.
    pub async fn fetch_channel_emotes(&self, channel_id: &str) -> EmoteBundle {
        let key = channel_id.trim().to_string();
        {
            let guard = self.cache.read().await;
            if let Some(entry) = guard.get(&key) {
                if entry.fetched_at.elapsed() < CACHE_TTL {
                    return entry.bundle.clone();
                }
            }
        }

        let ((ffz_global, bttv_global, st_global), st_chan, bttv_chan, ffz_chan) = tokio::join!(
            self.fetch_global_sets(),
            self.fetch_7tv_channel(&key),
            self.fetch_bttv_channel(&key),
            self.fetch_ffz_channel(&key),
        );

        // Priority: channel emotes override global; 7TV > BTTV > FFZ on duplicate codes
        let mut by_code: HashMap<String, EmoteItem> = HashMap::new();
        for list in [ffz_global, bttv_global, st_global, ffz_chan, bttv_chan, st_chan] {
            for item in list {
                by_code.insert(item.code.clone(), item);
            }
        }

        let mut counts = EmoteCounts::default();
        let emotes: Vec<EmoteItem> = by_code.into_values().collect();
        for e in &emotes {
            match e.provider.as_str() {
                "7tv" => counts.seven_tv += 1,
                "bttv" => counts.bttv += 1,
                "ffz" => counts.ffz += 1,
                _ => {}
            }
        }

        let bundle = EmoteBundle {
            channel_id: key.clone(),
            emotes,
            counts,
        };

        let mut guard = self.cache.write().await;
        guard.insert(
            key,
            CachedBundle {
                bundle: bundle.clone(),
                fetched_at: Instant::now(),
            },
        );
        bundle
    }

    async fn get_json(&self, url: &str) -> Option<Value> {
        let resp = self
            .http
            .get(url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        resp.json::<Value>().await.ok()
    }

    async fn fetch_7tv_global(&self) -> Vec<EmoteItem> {
        let Some(v) = self.get_json("https://7tv.io/v3/emote-sets/global").await else {
            return vec![];
        };
        parse_7tv_emotes(v.get("emotes"))
    }

    async fn fetch_7tv_channel(&self, channel_id: &str) -> Vec<EmoteItem> {
        if channel_id.is_empty() {
            return vec![];
        }
        let url = format!("https://7tv.io/v3/users/twitch/{}", channel_id);
        let Some(v) = self.get_json(&url).await else {
            return vec![];
        };
        parse_7tv_emotes(v.pointer("/emote_set/emotes"))
    }

    async fn fetch_bttv_global(&self) -> Vec<EmoteItem> {
        let Some(v) = self
            .get_json("https://api.betterttv.net/3/cached/emotes/global")
            .await
        else {
            return vec![];
        };
        parse_bttv_list(v.as_array())
    }

    async fn fetch_bttv_channel(&self, channel_id: &str) -> Vec<EmoteItem> {
        if channel_id.is_empty() {
            return vec![];
        }
        let url = format!("https://api.betterttv.net/3/cached/users/twitch/{}", channel_id);
        let Some(v) = self.get_json(&url).await else {
            return vec![];
        };
        let mut out = parse_bttv_list(v.get("channelEmotes").and_then(|x| x.as_array()));
        out.extend(parse_bttv_list(
            v.get("sharedEmotes").and_then(|x| x.as_array()),
        ));
        out
    }

    async fn fetch_ffz_global(&self) -> Vec<EmoteItem> {
        let Some(v) = self
            .get_json("https://api.frankerfacez.com/v1/set/global")
            .await
        else {
            return vec![];
        };
        parse_ffz_sets(v.get("sets"))
    }

    async fn fetch_ffz_channel(&self, channel_id: &str) -> Vec<EmoteItem> {
        if channel_id.is_empty() {
            return vec![];
        }
        let url = format!("https://api.frankerfacez.com/v1/room/id/{}", channel_id);
        let Some(v) = self.get_json(&url).await else {
            return vec![];
        };
        parse_ffz_sets(v.get("sets"))
    }
}

fn parse_7tv_emotes(arr: Option<&Value>) -> Vec<EmoteItem> {
    let Some(items) = arr.and_then(|v| v.as_array()) else {
        return vec![];
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(code) = item.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let animated = item
            .pointer("/data/animated")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let flags = item.get("flags").and_then(|v| v.as_u64()).unwrap_or(0);
        let zero_width = (flags & 1) == 1;
        out.push(EmoteItem {
            code: code.to_string(),
            url: format!("https://cdn.7tv.app/emote/{}/2x.webp", id),
            provider: "7tv".to_string(),
            animated,
            zero_width,
        });
    }
    out
}

fn parse_bttv_list(items: Option<&Vec<Value>>) -> Vec<EmoteItem> {
    let Some(items) = items else {
        return vec![];
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(code) = item.get("code").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let animated = item
            .get("animated")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        out.push(EmoteItem {
            code: code.to_string(),
            url: format!("https://cdn.betterttv.net/emote/{}/2x.webp", id),
            provider: "bttv".to_string(),
            animated,
            zero_width: false,
        });
    }
    out
}

fn parse_ffz_sets(sets: Option<&Value>) -> Vec<EmoteItem> {
    let Some(obj) = sets.and_then(|v| v.as_object()) else {
        return vec![];
    };
    let mut out = Vec::new();
    for set in obj.values() {
        if let Some(emoticons) = set.get("emoticons").and_then(|v| v.as_array()) {
            for e in emoticons {
                let Some(code) = e.get("name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let url = e
                    .pointer("/urls/2")
                    .or_else(|| e.pointer("/urls/1"))
                    .and_then(|v| v.as_str());
                let Some(raw_url) = url else {
                    continue;
                };
                let full_url = if raw_url.starts_with("//") {
                    format!("https:{}", raw_url)
                } else {
                    raw_url.to_string()
                };
                out.push(EmoteItem {
                    code: code.to_string(),
                    url: full_url,
                    provider: "ffz".to_string(),
                    animated: false,
                    zero_width: false,
                });
            }
        }
    }
    out
}
