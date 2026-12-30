use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;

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
    pub total_segments: usize,
    pub markers_matched: Vec<String>,
}

/// Parses quality variants from a Twitch Usher master M3U8 playlist.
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
            let video = extract_attr(line, "VIDEO");
            let name = pending_name
                .take()
                .or(video)
                .or_else(|| resolution.clone())
                .unwrap_or_else(|| "Source".to_string());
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

/// Rewrites every variant media playlist URI in a master M3U8 so hls.js routes
/// all media playlist refreshes through BentoStream's local 127.0.0.1 proxy.
pub fn rewrite_master_playlist(
    master_m3u8: &str,
    channel: &str,
    proxy_base_url: &str,
) -> String {
    let mut out = Vec::new();
    let mut current_quality = String::from("source");

    for raw in master_m3u8.lines() {
        let line = raw.trim_end_matches('\r');
        if line.starts_with("#EXT-X-MEDIA:") {
            if let Some(name) = extract_attr(line, "NAME") {
                current_quality = name;
            }
            out.push(line.to_string());
        } else if line.starts_with("#EXT-X-STREAM-INF:") {
            if let Some(video) = extract_attr(line, "VIDEO") {
                if current_quality == "source" {
                    current_quality = video;
                }
            }
            out.push(line.to_string());
        } else if !line.is_empty() && !line.starts_with('#') && line.starts_with("http") {
            let encoded_url = URL_SAFE_NO_PAD.encode(line.as_bytes());
            let encoded_q = url::form_urlencoded::byte_serialize(current_quality.as_bytes())
                .collect::<String>();
            let proxied = format!(
                "{}/api/hls/media?channel={}&quality={}&u={}",
                proxy_base_url.trim_end_matches('/'),
                channel.to_lowercase(),
                encoded_q,
                encoded_url
            );
            out.push(proxied);
            current_quality = String::from("source");
        } else {
            out.push(line.to_string());
        }
    }

    out.join("\n")
}

/// Inspects a Twitch HLS media playlist for stitched ad breaks using rules from
/// the active hot-updatable manifest and optionally strips ad segments cleanly.
pub fn analyze_and_strip_media_playlist(
    media_m3u8: &str,
    rules: &AdDetectionRules,
    strip_ads: bool,
) -> MediaRewriteResult {
    let lines: Vec<&str> = media_m3u8.lines().map(|l| l.trim_end_matches('\r')).collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut markers_matched: Vec<String> = Vec::new();
    let mut ad_detected = false;
    let mut in_ad_daterange = false;
    let mut ad_segments_removed = 0usize;
    let mut total_segments = 0usize;

    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];

        if line.starts_with("#EXT-X-DATERANGE:") {
            let is_ad_range = rules
                .daterange_classes
                .iter()
                .any(|c| line.contains(&format!("CLASS=\"{}\"", c)))
                || rules
                    .daterange_markers
                    .iter()
                    .any(|m| line.to_uppercase().contains(&m.to_uppercase()));

            if is_ad_range {
                ad_detected = true;
                in_ad_daterange = true;
                push_unique(&mut markers_matched, "EXT-X-DATERANGE:stitched-ad");
                if strip_ads {
                    i += 1;
                    continue;
                }
            } else if line.contains("CLASS=\"twitch-stream-source\"")
                && line.contains("X-TV-TWITCH-STREAM-SOURCE=\"live\"")
            {
                in_ad_daterange = false;
            }
            out.push(line.to_string());
            i += 1;
            continue;
        }

        if line.starts_with("#EXTINF:") {
            total_segments += 1;
            let next_uri = lines.get(i + 1).copied().unwrap_or("");
            let has_uri = !next_uri.is_empty() && !next_uri.starts_with('#');

            let extinf_ad = rules
                .extinf_markers
                .iter()
                .any(|m| line.to_lowercase().contains(&m.to_lowercase()));
            let url_ad = has_uri
                && rules
                    .segment_url_markers
                    .iter()
                    .any(|m| next_uri.to_lowercase().contains(&m.to_lowercase()));

            if extinf_ad {
                push_unique(&mut markers_matched, "EXTINF:ad-tag");
            }
            if url_ad {
                push_unique(&mut markers_matched, "URI:ad-segment");
            }

            let is_ad_segment = in_ad_daterange || extinf_ad || url_ad;
            if is_ad_segment {
                ad_detected = true;
                if strip_ads {
                    ad_segments_removed += 1;
                    // Also remove immediately preceding PROGRAM-DATE-TIME belonging to this ad segment
                    if out
                        .last()
                        .map(|l| l.starts_with("#EXT-X-PROGRAM-DATE-TIME:"))
                        .unwrap_or(false)
                    {
                        out.pop();
                    }
                    i += if has_uri { 2 } else { 1 };
                    continue;
                }
            }

            out.push(line.to_string());
            if has_uri {
                out.push(next_uri.to_string());
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }

        if line.starts_with("#EXT-X-PREFETCH:") {
            let is_ad_prefetch = in_ad_daterange
                || rules
                    .segment_url_markers
                    .iter()
                    .any(|m| line.to_lowercase().contains(&m.to_lowercase()));
            if is_ad_prefetch {
                ad_detected = true;
                push_unique(&mut markers_matched, "EXT-X-PREFETCH:ad");
                if strip_ads {
                    ad_segments_removed += 1;
                    i += 1;
                    continue;
                }
            }
        }

        out.push(line.to_string());
        i += 1;
    }

    MediaRewriteResult {
        playlist: out.join("\n"),
        ad_detected,
        ad_segments_removed,
        total_segments,
        markers_matched,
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
    // Otherwise choose highest bandwidth stream
    variants
        .iter()
        .max_by_key(|v| v.option.bandwidth.unwrap_or(0))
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
    fn detects_and_strips_stitched_ad_segments_while_preserving_live_segments() {
        let media = "\
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-DATERANGE:ID=\"source-1\",CLASS=\"twitch-stream-source\",START-DATE=\"2026-12-30T21:10:00Z\",X-TV-TWITCH-STREAM-SOURCE=\"live\"
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:00Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/live1.ts
#EXT-X-DATERANGE:ID=\"stitched-ad-1\",CLASS=\"twitch-stitched-ad\",START-DATE=\"2026-12-30T21:10:02Z\",X-TV-TWITCH-AD-POD-LENGTH=\"15\"
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:02Z
#EXTINF:2.000,Amazon|999111
https://cdn.ttvnw.net/v1/segment/stitched_ad_1.ts
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:04Z
#EXTINF:2.000,Amazon|999112
https://cdn.ttvnw.net/v1/segment/stitched_ad_2.ts
#EXT-X-DATERANGE:ID=\"source-2\",CLASS=\"twitch-stream-source\",START-DATE=\"2026-12-30T21:10:06Z\",X-TV-TWITCH-STREAM-SOURCE=\"live\"
#EXT-X-PROGRAM-DATE-TIME:2026-12-30T21:10:06Z
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/live2.ts";

        let res = analyze_and_strip_media_playlist(media, &sample_rules(), true);
        assert!(res.ad_detected);
        assert_eq!(res.ad_segments_removed, 2);
        assert_eq!(res.total_segments, 4);
        assert!(res.playlist.contains("live1.ts"));
        assert!(res.playlist.contains("live2.ts"));
        assert!(!res.playlist.contains("stitched_ad_1.ts"));
        assert!(!res.playlist.contains("stitched_ad_2.ts"));
        assert!(!res.playlist.contains("twitch-stitched-ad"));
    }

    #[test]
    fn clean_live_playlist_is_untouched() {
        let media = "\
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA-SEQUENCE:50
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/clean1.ts
#EXTINF:2.000,live
https://cdn.ttvnw.net/v1/segment/clean2.ts";

        let res = analyze_and_strip_media_playlist(media, &sample_rules(), true);
        assert!(!res.ad_detected);
        assert_eq!(res.ad_segments_removed, 0);
        assert_eq!(res.total_segments, 2);
        assert!(res.playlist.contains("clean1.ts"));
        assert!(res.playlist.contains("clean2.ts"));
    }
}
