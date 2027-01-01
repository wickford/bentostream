use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{DateTime, Duration, Utc};

use crate::models::{AdDetectionRules, QualityOption};

#[derive(Debug, Clone)]
pub struct MasterVariant {
    pub option: QualityOption,
    pub url: String,
}

#[derive(Debug, Clone)]
pub struct MediaRewriteResult {
    pub playlist: String,
    pub ad_detected: bool,
    pub ad_segments_removed: usize,
    pub live_segments_remaining: usize,
    pub total_segments: usize,
    pub ad_break_duration_secs: Option<u32>,
    pub markers_matched: Vec<String>,
}

#[derive(Debug, Clone)]
struct AdDateRange {
    start: DateTime<Utc>,
    end: Option<DateTime<Utc>>,
    pod_duration_secs: Option<u32>,
}

/// Parses quality variants from a Twitch Usher v1 or v2 master M3U8 playlist,
/// supporting `IVS-NAME`, `STABLE-VARIANT-ID`, `IVS-GROUPS="portrait"`, and legacy `#EXT-X-MEDIA`.
pub fn parse_master_variants(master_m3u8: &str) -> Vec<MasterVariant> {
    let lines: Vec<&str> = master_m3u8.lines().collect();
    let mut variants = Vec::new();
    let mut pending_name: Option<String> = None;
    let mut pending_info: Option<QualityOption> = None;

    for raw in lines {
        let line = raw.trim();
        if line.starts_with("#EXT-X-MEDIA:") {
            pending_name = extract_attr(line, "NAME");
        } else if line.starts_with("#EXT-X-STREAM-INF:") {
            let resolution = extract_unquoted_attr(line, "RESOLUTION");
            let bandwidth = extract_unquoted_attr(line, "BANDWIDTH").and_then(|s| s.parse().ok());
            let frame_rate = extract_unquoted_attr(line, "FRAME-RATE").and_then(|s| s.parse().ok());
            let codecs = extract_attr(line, "CODECS");
            let ivs_name = extract_attr(line, "IVS-NAME");
            let stable_id = extract_attr(line, "STABLE-VARIANT-ID");
            let ivs_groups = extract_attr(line, "IVS-GROUPS");
            let video = extract_attr(line, "VIDEO");

            let mut name = ivs_name
                .or(stable_id)
                .or_else(|| pending_name.take())
                .or(video)
                .or_else(|| resolution.clone())
                .unwrap_or_else(|| "Source".to_string());

            if ivs_groups
                .as_deref()
                .map(|g| g.to_lowercase().contains("portrait"))
                .unwrap_or(false)
                && !name.to_lowercase().contains("portrait")
            {
                name = format!("{} (portrait)", name);
            }

            pending_info = Some(QualityOption {
                name,
                resolution,
                bandwidth,
                codecs,
                frame_rate,
            });
        } else if !line.is_empty() && !line.starts_with('#') {
            if let Some(option) = pending_info.take() {
                variants.push(MasterVariant {
                    option,
                    url: line.to_string(),
                });
            }
        }
    }

    variants
}

/// Rewrites every variant media playlist URI in an Usher v1/v2 master M3U8 so hls.js routes
/// all media playlist refreshes through BentoStream's local 127.0.0.1 proxy.
pub fn rewrite_master_playlist(
    master_m3u8: &str,
    channel: &str,
    proxy_base_url: &str,
) -> String {
    let mut out = Vec::new();
    let mut current_quality = String::from("source");
    let clean_base = proxy_base_url.trim_end_matches('/');
    let clean_channel = channel.to_lowercase();

    for raw in master_m3u8.lines() {
        let line = raw.trim_end_matches('\r');
        if line.starts_with("#EXT-X-MEDIA:") {
            if let Some(name) = extract_attr(line, "NAME") {
                current_quality = name;
            }
            // Rewrite external audio/media rendition URIs if present
            if let Some(media_uri) = extract_attr(line, "URI") {
                if media_uri.starts_with("http") {
                    let encoded_url = URL_SAFE_NO_PAD.encode(media_uri.as_bytes());
                    let encoded_q = url::form_urlencoded::byte_serialize(current_quality.as_bytes())
                        .collect::<String>();
                    let proxied = format!(
                        "{}/api/hls/media?channel={}&quality={}&u={}",
                        clean_base, clean_channel, encoded_q, encoded_url
                    );
                    out.push(line.replacen(
                        &format!("URI=\"{}\"", media_uri),
                        &format!("URI=\"{}\"", proxied),
                        1,
                    ));
                    continue;
                }
            }
            out.push(line.to_string());
        } else if line.starts_with("#EXT-X-STREAM-INF:") {
            if let Some(name) = extract_attr(line, "IVS-NAME")
                .or_else(|| extract_attr(line, "STABLE-VARIANT-ID"))
                .or_else(|| extract_attr(line, "VIDEO"))
            {
                let is_portrait = extract_attr(line, "IVS-GROUPS")
                    .map(|g| g.to_lowercase().contains("portrait"))
                    .unwrap_or(false);
                current_quality = if is_portrait && !name.to_lowercase().contains("portrait") {
                    format!("{} (portrait)", name)
                } else {
                    name
                };
            }
            out.push(line.to_string());
        } else if !line.is_empty() && !line.starts_with('#') && line.starts_with("http") {
            let encoded_url = URL_SAFE_NO_PAD.encode(line.as_bytes());
            let encoded_q = url::form_urlencoded::byte_serialize(current_quality.as_bytes())
                .collect::<String>();
            let proxied = format!(
                "{}/api/hls/media?channel={}&quality={}&u={}",
                clean_base, clean_channel, encoded_q, encoded_url
            );
            out.push(proxied);
            current_quality = String::from("source");
        } else {
            out.push(line.to_string());
        }
    }

    out.join("\n")
}

/// Inspects a Twitch HLS media playlist for stitched ad breaks using Streamlink-grade
/// `EXT-X-DATERANGE` timestamp intersection, `#EXT-X-TWITCH-LIVE-SEQUENCE`,
/// `#EXT-X-TWITCH-PREFETCH` extrapolation, fMP4 `#EXT-X-MAP` preservation, and manifest markers.
pub fn analyze_and_strip_media_playlist(
    media_m3u8: &str,
    rules: &AdDetectionRules,
    strip_ads: bool,
) -> MediaRewriteResult {
    let lines: Vec<&str> = media_m3u8.lines().map(|l| l.trim_end_matches('\r')).collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut markers_matched: Vec<String> = Vec::new();
    let mut ad_ranges: Vec<AdDateRange> = Vec::new();
    let mut ad_detected = false;
    let mut in_open_ad_daterange = false;
    let mut ad_segments_removed = 0usize;
    let mut live_segments_remaining = 0usize;
    let mut total_segments = 0usize;
    let mut ad_break_duration_secs: Option<u32> = None;

    // Pre-scan all EXT-X-DATERANGE ad windows so timestamp checks work regardless of tag ordering
    for &line in &lines {
        if line.starts_with("#EXT-X-DATERANGE:") && is_ad_daterange_line(line, rules) {
            if let Some(range) = parse_ad_daterange(line) {
                if let Some(d) = range.pod_duration_secs {
                    ad_break_duration_secs =
                        Some(ad_break_duration_secs.map_or(d, |cur| cur.max(d)));
                }
                ad_ranges.push(range);
            } else if let Some(pod_d) = parse_daterange_duration_secs(line) {
                ad_break_duration_secs =
                    Some(ad_break_duration_secs.map_or(pod_d, |cur| cur.max(pod_d)));
            }
        }
    }

    let mut current_date: Option<DateTime<Utc>> = None;
    let mut last_segment_date: Option<DateTime<Utc>> = None;
    let mut last_segment_duration: f64 = 2.0;
    let mut regular_dur_sum: f64 = 0.0;
    let mut regular_dur_count: usize = 0;
    let mut pending_discontinuity = false;
    let mut last_segment_was_ad = false;
    let mut had_any_live_segment = false;
    let mut current_map_line: Option<String> = None;
    let mut need_map_reemit = false;

    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];

        if line.starts_with("#EXT-X-MAP:") {
            current_map_line = Some(line.to_string());
            out.push(line.to_string());
            i += 1;
            continue;
        }

        if line.starts_with("#EXT-X-TWITCH-LIVE-SEQUENCE:") {
            // Match Streamlink: unset discontinuity state if previous segment wasn't an ad
            if !last_segment_was_ad {
                pending_discontinuity = false;
            }
            out.push(line.to_string());
            i += 1;
            continue;
        }

        if line == "#EXT-X-DISCONTINUITY" {
            pending_discontinuity = true;
            // Defer emission until we see whether the next segment is a real transition or a
            // false-positive live->live discontinuity (which Twitch inserts spuriously).
            i += 1;
            continue;
        }

        if let Some(ts_str) = line.strip_prefix("#EXT-X-PROGRAM-DATE-TIME:") {
            if let Ok(dt) = DateTime::parse_from_rfc3339(ts_str.trim()) {
                current_date = Some(dt.with_timezone(&Utc));
            }
            out.push(line.to_string());
            i += 1;
            continue;
        }

        if line.starts_with("#EXT-X-DATERANGE:") {
            if is_ad_daterange_line(line, rules) {
                ad_detected = true;
                // Only use open fallback flag when no explicit end date was provided
                let has_explicit_window = parse_ad_daterange(line)
                    .map(|r| r.end.is_some())
                    .unwrap_or(false);
                if !has_explicit_window {
                    in_open_ad_daterange = true;
                }
                push_unique(&mut markers_matched, "EXT-X-DATERANGE:stitched-ad");
                if strip_ads {
                    i += 1;
                    continue;
                }
            } else if line.contains("CLASS=\"twitch-stream-source\"")
                && line.contains("X-TV-TWITCH-STREAM-SOURCE=\"live\"")
            {
                in_open_ad_daterange = false;
            }
            out.push(line.to_string());
            i += 1;
            continue;
        }

        if line.starts_with("#EXTINF:") {
            total_segments += 1;
            let seg_dur = parse_extinf_duration(line).unwrap_or(2.0);
            let next_uri = lines.get(i + 1).copied().unwrap_or("");
            let has_uri = !next_uri.is_empty() && !next_uri.starts_with('#');

            let daterange_hit = current_date
                .map(|dt| is_date_in_ad_ranges(dt, &ad_ranges))
                .unwrap_or(false);
            let extinf_ad = rules
                .extinf_markers
                .iter()
                .any(|m| line.to_lowercase().contains(&m.to_lowercase()));
            let url_ad = has_uri
                && rules
                    .segment_url_markers
                    .iter()
                    .any(|m| next_uri.to_lowercase().contains(&m.to_lowercase()));

            if daterange_hit {
                push_unique(&mut markers_matched, "EXT-X-DATERANGE:time-window");
            }
            if extinf_ad {
                push_unique(&mut markers_matched, "EXTINF:ad-tag");
            }
            if url_ad {
                push_unique(&mut markers_matched, "URI:ad-segment");
            }

            let is_ad_segment = daterange_hit || in_open_ad_daterange || extinf_ad || url_ad;

            if let Some(dt) = current_date {
                last_segment_date = Some(dt);
            } else if let Some(prev_dt) = last_segment_date {
                let extrapolated = prev_dt + Duration::milliseconds((last_segment_duration * 1000.0) as i64);
                last_segment_date = Some(extrapolated);
            }
            last_segment_duration = seg_dur;
            regular_dur_sum += seg_dur;
            regular_dur_count += 1;

            if is_ad_segment {
                ad_detected = true;
                last_segment_was_ad = true;
                if strip_ads {
                    ad_segments_removed += 1;
                    need_map_reemit = true;
                    // Remove immediately preceding PROGRAM-DATE-TIME belonging to this ad segment,
                    // while preserving any EXT-X-MAP initialization segment line.
                    if out
                        .last()
                        .map(|l| l.starts_with("#EXT-X-PROGRAM-DATE-TIME:"))
                        .unwrap_or(false)
                    {
                        out.pop();
                    }
                    current_date = None;
                    i += if has_uri { 2 } else { 1 };
                    continue;
                }
            } else {
                // Live segment: emit discontinuity only if transitioning from an ad (or before first live),
                // suppressing Twitch's spurious live->live discontinuity tags.
                let real_discontinuity =
                    pending_discontinuity && (last_segment_was_ad || !had_any_live_segment);
                if real_discontinuity && had_any_live_segment {
                    // Insert discontinuity right before this segment's PROGRAM-DATE-TIME if present
                    let insert_pos = if out
                        .last()
                        .map(|l| l.starts_with("#EXT-X-PROGRAM-DATE-TIME:"))
                        .unwrap_or(false)
                    {
                        out.len() - 1
                    } else {
                        out.len()
                    };
                    out.insert(insert_pos, "#EXT-X-DISCONTINUITY".to_string());
                }
                if need_map_reemit {
                    if let Some(ref map_line) = current_map_line {
                        let insert_pos = if out
                            .last()
                            .map(|l| l.starts_with("#EXT-X-PROGRAM-DATE-TIME:"))
                            .unwrap_or(false)
                        {
                            out.len() - 1
                        } else {
                            out.len()
                        };
                        if out.get(insert_pos.saturating_sub(1)).map(String::as_str)
                            != Some(map_line.as_str())
                        {
                            out.insert(insert_pos, map_line.clone());
                        }
                    }
                    need_map_reemit = false;
                }
                pending_discontinuity = false;
                last_segment_was_ad = false;
                had_any_live_segment = true;
                live_segments_remaining += 1;
            }

            out.push(line.to_string());
            if has_uri {
                out.push(next_uri.to_string());
                i += 2;
            } else {
                i += 1;
            }
            current_date = None;
            continue;
        }

        if line.starts_with("#EXT-X-TWITCH-PREFETCH:") || line.starts_with("#EXT-X-PREFETCH:") {
            let avg_dur = if regular_dur_count > 0 {
                regular_dur_sum / (regular_dur_count as f64)
            } else {
                last_segment_duration
            };
            let prefetch_date = last_segment_date.map(|dt| {
                let next_dt = dt + Duration::milliseconds((last_segment_duration * 1000.0) as i64);
                last_segment_date = Some(next_dt);
                last_segment_duration = avg_dur;
                next_dt
            });

            let date_in_ad = prefetch_date
                .map(|dt| is_date_in_ad_ranges(dt, &ad_ranges))
                .unwrap_or(false);
            let url_ad = rules
                .segment_url_markers
                .iter()
                .any(|m| line.to_lowercase().contains(&m.to_lowercase()));

            // Match Streamlink: any prefetch segment following a discontinuity is treated as an ad
            let is_ad_prefetch =
                pending_discontinuity || date_in_ad || in_open_ad_daterange || url_ad;
            if is_ad_prefetch {
                ad_detected = true;
                push_unique(&mut markers_matched, "EXT-X-TWITCH-PREFETCH:ad");
                if strip_ads {
                    ad_segments_removed += 1;
                    i += 1;
                    continue;
                }
            }
            out.push(line.to_string());
            i += 1;
            continue;
        }

        out.push(line.to_string());
        i += 1;
    }

    MediaRewriteResult {
        playlist: out.join("\n"),
        ad_detected,
        ad_segments_removed,
        live_segments_remaining,
        total_segments,
        ad_break_duration_secs,
        markers_matched,
    }
}

/// Promotes clean Twitch `#EXT-X-TWITCH-PREFETCH:` (and `#EXT-X-PREFETCH:`) hints at the
/// live edge into playable `#EXTINF:` segments routed through BentoStream's local streaming
/// segment proxy (`/api/hls/segment?u=...`), shaving ~2-3.5s off live stream latency.
///
/// Only call this on clean, ad-free playlists (`!ad_detected`). Returns the rewritten playlist
/// and the ordered list of promoted upstream segment URLs.
pub fn promote_prefetch_segments(
    media_m3u8: &str,
    proxy_base_url: &str,
) -> (String, Vec<String>) {
    let clean_base = proxy_base_url.trim_end_matches('/');
    if clean_base.is_empty() {
        return (media_m3u8.to_string(), Vec::new());
    }

    let mut out: Vec<String> = Vec::new();
    let mut promoted_urls: Vec<String> = Vec::new();
    let mut last_segment_date: Option<DateTime<Utc>> = None;
    let mut last_segment_duration: f64 = 2.0;
    let mut regular_dur_sum: f64 = 0.0;
    let mut regular_dur_count: usize = 0;

    for raw in media_m3u8.lines() {
        let line = raw.trim_end_matches('\r');

        if let Some(ts_str) = line.strip_prefix("#EXT-X-PROGRAM-DATE-TIME:") {
            if let Ok(dt) = DateTime::parse_from_rfc3339(ts_str.trim()) {
                last_segment_date = Some(dt.with_timezone(&Utc));
            }
            out.push(line.to_string());
            continue;
        }

        if line.starts_with("#EXTINF:") {
            let dur = parse_extinf_duration(line).unwrap_or(2.0);
            last_segment_duration = dur;
            regular_dur_sum += dur;
            regular_dur_count += 1;
            out.push(line.to_string());
            continue;
        }

        let prefetch_uri = line
            .strip_prefix("#EXT-X-TWITCH-PREFETCH:")
            .or_else(|| line.strip_prefix("#EXT-X-PREFETCH:"))
            .map(str::trim);

        if let Some(uri) = prefetch_uri {
            if uri.starts_with("https://") || uri.starts_with("http://") {
                let avg_dur = if regular_dur_count > 0 {
                    (regular_dur_sum / (regular_dur_count as f64)).clamp(0.5, 4.0)
                } else {
                    last_segment_duration.clamp(0.5, 4.0)
                };
                if let Some(prev_dt) = last_segment_date {
                    let next_dt =
                        prev_dt + Duration::milliseconds((last_segment_duration * 1000.0) as i64);
                    out.push(format!(
                        "#EXT-X-PROGRAM-DATE-TIME:{}",
                        next_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                    ));
                    last_segment_date = Some(next_dt);
                }
                last_segment_duration = avg_dur;
                let encoded = URL_SAFE_NO_PAD.encode(uri.as_bytes());
                out.push(format!("#EXTINF:{:.3},live", avg_dur));
                out.push(format!("{}/api/hls/segment?u={}", clean_base, encoded));
                promoted_urls.push(uri.to_string());
                continue;
            }
        }

        out.push(line.to_string());
    }

    if promoted_urls.is_empty() {
        (media_m3u8.to_string(), Vec::new())
    } else {
        (out.join("\n"), promoted_urls)
    }
}

pub fn pick_matching_variant<'a>(
    variants: &'a [MasterVariant],
    desired_quality: &str,
) -> Option<&'a MasterVariant> {
    if variants.is_empty() {
        return None;
    }
    let target = desired_quality.to_lowercase();
    if let Some(exact) = variants
        .iter()
        .find(|v| v.option.name.to_lowercase() == target)
    {
        return Some(exact);
    }
    if let Some(partial) = variants
        .iter()
        .find(|v| v.option.name.to_lowercase().contains(&target))
    {
        return Some(partial);
    }
    // Avoid picking portrait variants as landscape fallback unless only portrait exists
    let landscape: Vec<&MasterVariant> = variants
        .iter()
        .filter(|v| !v.option.name.to_lowercase().contains("portrait"))
        .collect();
    let pool = if landscape.is_empty() {
        variants.iter().collect::<Vec<_>>()
    } else {
        landscape
    };
    pool.into_iter()
        .max_by_key(|v| v.option.bandwidth.unwrap_or(0))
}

fn is_ad_daterange_line(line: &str, rules: &AdDetectionRules) -> bool {
    let class_hit = rules
        .daterange_classes
        .iter()
        .any(|c| line.contains(&format!("CLASS=\"{}\"", c)));
    let id_hit = extract_attr(line, "ID")
        .map(|id| id.to_lowercase().starts_with("stitched-ad-"))
        .unwrap_or(false);
    let marker_hit = rules
        .daterange_markers
        .iter()
        .any(|m| line.to_uppercase().contains(&m.to_uppercase()));
    class_hit || id_hit || marker_hit
}

fn parse_daterange_duration_secs(line: &str) -> Option<u32> {
    let raw = extract_attr(line, "X-TV-TWITCH-AD-POD-FILLED-DURATION")
        .or_else(|| extract_unquoted_attr(line, "X-TV-TWITCH-AD-POD-FILLED-DURATION"))
        .or_else(|| extract_unquoted_attr(line, "DURATION"))
        .or_else(|| extract_unquoted_attr(line, "PLANNED-DURATION"))?;
    let secs = raw.parse::<f64>().ok()?;
    if secs > 0.0 && secs.is_finite() {
        Some(secs.ceil() as u32)
    } else {
        None
    }
}

fn parse_ad_daterange(line: &str) -> Option<AdDateRange> {
    let start_str = extract_attr(line, "START-DATE")?;
    let start = DateTime::parse_from_rfc3339(&start_str)
        .ok()?
        .with_timezone(&Utc);
    let end = if let Some(end_str) = extract_attr(line, "END-DATE") {
        DateTime::parse_from_rfc3339(&end_str)
            .ok()
            .map(|d| d.with_timezone(&Utc))
    } else {
        let dur_f64 = extract_unquoted_attr(line, "DURATION")
            .or_else(|| extract_unquoted_attr(line, "PLANNED-DURATION"))
            .or_else(|| extract_attr(line, "X-TV-TWITCH-AD-POD-FILLED-DURATION"))
            .and_then(|s| s.parse::<f64>().ok());
        dur_f64.map(|secs| start + Duration::milliseconds((secs * 1000.0) as i64))
    };
    let pod_duration_secs = parse_daterange_duration_secs(line);
    Some(AdDateRange {
        start,
        end,
        pod_duration_secs,
    })
}

fn is_date_in_ad_ranges(dt: DateTime<Utc>, ranges: &[AdDateRange]) -> bool {
    ranges.iter().any(|r| match r.end {
        Some(end) => dt >= r.start && dt < end,
        None => dt >= r.start,
    })
}

fn parse_extinf_duration(line: &str) -> Option<f64> {
    let rest = line.strip_prefix("#EXTINF:")?;
    let num_part = rest.split(',').next()?.trim();
    num_part.parse::<f64>().ok().filter(|d| d.is_finite() && *d >= 0.0)
}

fn push_unique(vec: &mut Vec<String>, item: &str) {
    if !vec.iter().any(|existing| existing == item) {
        vec.push(item.to_string());
    }
}

fn extract_attr(line: &str, key: &str) -> Option<String> {
    let needle = format!("{}=\"", key);
    let start = line.find(&needle)? + needle.len();
    let rest = &line[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

fn extract_unquoted_attr(line: &str, key: &str) -> Option<String> {
    let needle = format!("{}=", key);
    let start = line.find(&needle)? + needle.len();
    let rest = &line[start..];
    let end = rest.find(',').unwrap_or(rest.len());
    Some(rest[..end].trim_matches('"').to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adblock::manifest::BUNDLED_MANIFEST_JSON;
    use crate::models::AdblockManifest;

    fn sample_rules() -> AdDetectionRules {
        let m: AdblockManifest = serde_json::from_str(BUNDLED_MANIFEST_JSON).unwrap();
        m.ad_detection
    }

    #[test]
    fn rewrites_master_playlist_variants_to_local_proxy() {
        let master = "\
#EXTM3U
#EXT-X-TWITCH-INFO:NODE=\"video-edge\"
#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID=\"chunked\",NAME=\"1080p60 (source)\",AUTOSELECT=YES,DEFAULT=YES
#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080,CODECS=\"avc1.64002A,mp4a.40.2\",VIDEO=\"chunked\",FRAME-RATE=60.000
https://use23.playlist.ttvnw.net/v1/playlist/source_variant.m3u8
#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID=\"720p60\",NAME=\"720p60\",AUTOSELECT=YES,DEFAULT=NO
#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1280x720,CODECS=\"avc1.4D4020,mp4a.40.2\",VIDEO=\"720p60\",FRAME-RATE=60.000
https://use23.playlist.ttvnw.net/v1/playlist/720p_variant.m3u8";

        let variants = parse_master_variants(master);
        assert_eq!(variants.len(), 2);
        assert_eq!(variants[0].option.name, "1080p60 (source)");
        assert_eq!(variants[0].option.resolution.as_deref(), Some("1920x1080"));

        let rewritten = rewrite_master_playlist(master, "jynxzi", "http://127.0.0.1:14280");
        assert!(rewritten.contains("http://127.0.0.1:14280/api/hls/media?channel=jynxzi"));
        assert!(!rewritten.contains("https://use23.playlist.ttvnw.net"));
    }

    #[test]
    fn parses_usher_v2_stable_variant_and_portrait_groups() {
        let master = "\
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=8552496,CODECS=\"avc1.64002A,mp4a.40.2\",RESOLUTION=1920x1080,FRAME-RATE=60.000,STABLE-VARIANT-ID=\"1080p60\",IVS-NAME=\"1080p60\"
https://use23.playlist.ttvnw.net/v1/playlist/landscape.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4100000,CODECS=\"avc1.64002A,mp4a.40.2\",RESOLUTION=1080x1920,FRAME-RATE=60.000,STABLE-VARIANT-ID=\"1080p60\",IVS-NAME=\"1080p60\",IVS-GROUPS=\"portrait\"
https://use23.playlist.ttvnw.net/v1/playlist/portrait.m3u8";

        let variants = parse_master_variants(master);
        assert_eq!(variants.len(), 2);
        assert_eq!(variants[0].option.name, "1080p60");
        assert_eq!(variants[1].option.name, "1080p60 (portrait)");

        let picked = pick_matching_variant(&variants, "source").unwrap();
        assert_eq!(picked.option.name, "1080p60");
    }

    #[test]
    fn detects_and_strips_stitched_ad_segments_by_daterange_and_prefetch_while_preserving_fmp4_map() {
        let media = "\
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-TWITCH-LIVE-SEQUENCE:100
#EXT-X-MAP:URI=\"https://cdn.ttvnw.net/v1/segment/init.mp4\"
#EXT-X-DATERANGE:ID=\"source-1\",CLASS=\"twitch-stream-source\",START-DATE=\"2026-12-30T21:10:00Z\",X-TV-TWITCH-STREAM-SOURCE=\"live\"
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:00Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/live1.mp4
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:02Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/live2.mp4
#EXT-X-DATERANGE:ID=\"stitched-ad-1\",CLASS=\"twitch-stitched-ad\",START-DATE=\"2026-12-30T21:10:04Z\",DURATION=4.0,X-TV-TWITCH-AD-POD-FILLED-DURATION=\"30\"
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:04Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/masked_ad_1.mp4
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:06Z
#EXTINF:2.000,Amazon|999112
https://cdn.ttvnw.net/v1/segment/stitched_ad_2.mp4
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:08Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/live3.mp4
#EXT-X-DISCONTINUITY
#EXT-X-TWITCH-PREFETCH:https://cdn.ttvnw.net/v1/segment/ad_prefetch.mp4";

        let res = analyze_and_strip_media_playlist(media, &sample_rules(), true);
        assert!(res.ad_detected);
        assert_eq!(res.ad_segments_removed, 3); // 2 stitched segments + 1 post-discontinuity prefetch
        assert_eq!(res.live_segments_remaining, 3);
        assert_eq!(res.total_segments, 5);
        assert_eq!(res.ad_break_duration_secs, Some(30));
        assert!(res.playlist.contains("live1.mp4"));
        assert!(res.playlist.contains("live2.mp4"));
        assert!(res.playlist.contains("live3.mp4"));
        assert!(res.playlist.contains("#EXT-X-MAP:URI=\"https://cdn.ttvnw.net/v1/segment/init.mp4\""));
        assert!(!res.playlist.contains("masked_ad_1.mp4"));
        assert!(!res.playlist.contains("stitched_ad_2.mp4"));
        assert!(!res.playlist.contains("ad_prefetch.mp4"));
        assert!(!res.playlist.contains("twitch-stitched-ad"));
    }

    #[test]
    fn clean_live_playlist_is_untouched() {
        let media = "\
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA-SEQUENCE:50
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:00Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/clean1.ts
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:02Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/clean2.ts
#EXT-X-TWITCH-PREFETCH:https://cdn.ttvnw.net/v1/segment/clean_prefetch.ts";

        let res = analyze_and_strip_media_playlist(media, &sample_rules(), true);
        assert!(!res.ad_detected);
        assert_eq!(res.ad_segments_removed, 0);
        assert_eq!(res.live_segments_remaining, 2);
        assert_eq!(res.total_segments, 2);
        assert!(res.playlist.contains("clean1.ts"));
        assert!(res.playlist.contains("clean2.ts"));
        assert!(res.playlist.contains("clean_prefetch.ts"));
    }

    #[test]
    fn promotes_clean_twitch_prefetch_segments_preserving_sequence_alignment() {
        let media = "\
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA-SEQUENCE:200
#EXT-X-PROGRAM-DATE-TIME:2027-01-01T18:00:00.000Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/seg200.ts
#EXT-X-PROGRAM-DATE-TIME:2027-01-01T18:00:02.000Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/seg201.ts
#EXT-X-TWITCH-PREFETCH:https://cdn.ttvnw.net/v1/segment/seg202_prefetch.ts
#EXT-X-TWITCH-PREFETCH:https://cdn.ttvnw.net/v1/segment/seg203_prefetch.ts";

        let (promoted, urls) = promote_prefetch_segments(media, "http://127.0.0.1:14280");
        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0], "https://cdn.ttvnw.net/v1/segment/seg202_prefetch.ts");
        assert_eq!(urls[1], "https://cdn.ttvnw.net/v1/segment/seg203_prefetch.ts");
        assert!(!promoted.contains("#EXT-X-TWITCH-PREFETCH:"));
        assert!(promoted.contains("#EXT-X-PROGRAM-DATE-TIME:2027-01-01T18:00:04.000Z"));
        assert!(promoted.contains("#EXT-X-PROGRAM-DATE-TIME:2027-01-01T18:00:06.000Z"));
        assert_eq!(promoted.matches("#EXTINF:2.000,live").count(), 4);
        assert_eq!(promoted.matches("http://127.0.0.1:14280/api/hls/segment?u=").count(), 2);
    }
}
