//! Clean-room local LL-HLS CMAF Parts Origin for BentoStream.
//!
//! Twitch low-latency (`fast_bread=true`) CMAF channels deliver ~2s fMP4 segments progressively
//! over HTTP chunked transfer as ~19 `moof`+`mdat` pairs (~105ms each), hinted ahead of
//! finalization via `#EXT-X-TWITCH-PREFETCH`. Standard `hls.js` cannot consume `#EXT-X-TWITCH-PREFETCH`
//! directly (and promoting whole prefetch URLs as `#EXTINF` causes 404s, truncated fetches,
//! green frames, and ABR resets).
//!
//! This module streams the in-progress live-edge prefetch segment in the background, splits it
//! cleanly on ISO BMFF `moof`+`mdat` boundaries with real sample-table durations (`trun`/`tfhd`/
//! `trex` ÷ `mdhd` timescale), stores a strictly bounded ring buffer in RAM (~4–6 MB per stream,
//! 0 MB once idle/sleeping/closed), and serves standard RFC 8216bis LL-HLS playlists (`#EXT-X-PART`,
//! `CAN-BLOCK-RELOAD=YES`) over loopback `127.0.0.1` so `hls.js` plays at ~1.8–2.5s latency.
//!
//! Non-CMAF (MPEG-TS) channels, VODs, ad breaks, and stalled streams automatically fall back
//! to BentoStream's standard clean-HLS path without playback glitches.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use chrono::{DateTime, Utc};
use reqwest::Client;
use sha2::{Digest, Sha256};
use tokio::sync::{watch, Mutex, Notify, RwLock};
use url::Url;

use crate::adblock::hls_rewriter::analyze_and_strip_media_playlist;
use crate::models::AdDetectionRules;
use crate::proxy::is_allowed_hls_upstream;

/// Maximum sliding-window segments held in RAM for a single active stream (~5 × 1.5 MB).
pub const MAX_SEGMENTS_SOLO: usize = 5;
/// Tighter sliding window when multiple Bento tiles are active simultaneously.
pub const MAX_SEGMENTS_MULTI: usize = 4;
/// Number of already-finalized upstream segments seeded at startup so the playlist
/// always has >= 1 complete `#EXTINF` before trailing `#EXT-X-PART` entries.
pub const BACKFILL_SEGMENTS: usize = 2;
/// Minimum declared `#EXT-X-PART-INF:PART-TARGET` so hls.js's refresh timeout
/// (`max(PART-TARGET * 3, TARGETDURATION * 0.8)`) stays comfortably above `BLOCK_RELOAD_TIMEOUT`.
pub const PART_TARGET_MIN_SECS: f64 = 0.667;
/// Maximum time a blocking playlist reload (`_HLS_msn`/`_HLS_part`) will hold before
/// returning the current playlist snapshot cleanly.
pub const BLOCK_RELOAD_TIMEOUT: Duration = Duration::from_millis(1000);
/// Idle duration without any client playlist/part request before an origin tears itself down.
pub const IDLE_REAP_TIMEOUT: Duration = Duration::from_secs(25);
/// Timeout waiting for the first chunk of a live-edge prefetch segment.
pub const FIRST_CHUNK_TIMEOUT: Duration = Duration::from_secs(4);
/// Timeout waiting for subsequent chunks mid-segment before abandoning a stalled tail.
pub const MIDSTREAM_CHUNK_TIMEOUT: Duration = Duration::from_secs(2);
/// Hard cap for a single segment transfer.
pub const SEGMENT_FETCH_TIMEOUT: Duration = Duration::from_secs(10);
/// Upstream media playlist polling cadence.
pub const PLAYLIST_POLL_INTERVAL: Duration = Duration::from_millis(900);
/// Number of most-recent completed segments that retain `#EXT-X-PART` tags in the playlist.
pub const MAX_PARTS_KEEP_COMPLETED: usize = 2;
/// Hard per-box and per-segment safety caps to guarantee bounded RAM even on malformed data.
pub const MAX_CMAF_BOX_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_SEGMENT_BYTES: usize = 16 * 1024 * 1024;
/// Maximum origins cached per channel (prevents unbounded RAM on rapid quality switching).
const MAX_ORIGINS_PER_CHANNEL: usize = 2;
/// Global cap across all active Bento tiles.
const MAX_TOTAL_ORIGINS: usize = 8;
/// Fallback nominal duration (seconds) if a moof lacks timescale metadata.
const NOMINAL_PART_DURATION_SECS: f64 = 0.105;

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// ============================================================================
// ISO BMFF / CMAF Parser (Init Segment + Incremental moof/mdat Part Splitter)
// ============================================================================

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TrackMeta {
    pub track_id: u32,
    pub timescale: u32,
    pub default_sample_duration: u32,
    pub default_sample_flags: u32,
    pub is_video: bool,
}

#[derive(Debug, Clone, Default)]
pub struct InitSegmentInfo {
    pub tracks: HashMap<u32, TrackMeta>,
}

#[derive(Debug, Clone)]
pub struct CmafPart {
    pub data: Bytes,
    pub duration_secs: f64,
    pub independent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SplitError {
    MalformedBoxHeader,
    BoxTooLarge(usize),
}

impl std::fmt::Display for SplitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SplitError::MalformedBoxHeader => write!(f, "malformed ISO BMFF box header"),
            SplitError::BoxTooLarge(sz) => write!(f, "ISO BMFF box exceeds safety limit ({} bytes)", sz),
        }
    }
}

impl std::error::Error for SplitError {}

/// Reads an ISO BMFF box header `(total_box_size, header_len, fourcc)` at the start of `buf`.
/// Returns `Ok(None)` if more bytes are needed, or `Err` if malformed/oversized.
fn peek_box_header(buf: &[u8]) -> Result<Option<(usize, usize, [u8; 4])>, SplitError> {
    if buf.len() < 8 {
        return Ok(None);
    }
    let size32 = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]);
    let fourcc = [buf[4], buf[5], buf[6], buf[7]];

    let (total_size_u64, header_len) = if size32 == 1 {
        if buf.len() < 16 {
            return Ok(None);
        }
        let largesize = u64::from_be_bytes([
            buf[8], buf[9], buf[10], buf[11], buf[12], buf[13], buf[14], buf[15],
        ]);
        (largesize, 16usize)
    } else if size32 == 0 {
        // Open-ended EOF box does not appear in chunked live CMAF fragments.
        return Err(SplitError::MalformedBoxHeader);
    } else {
        (size32 as u64, 8usize)
    };

    if total_size_u64 < header_len as u64 {
        return Err(SplitError::MalformedBoxHeader);
    }
    if total_size_u64 > MAX_CMAF_BOX_BYTES as u64 {
        return Err(SplitError::BoxTooLarge(total_size_u64 as usize));
    }

    Ok(Some((total_size_u64 as usize, header_len, fourcc)))
}

/// Iterates immediate child boxes inside `payload`, invoking `f(fourcc, header_len, full_box_slice)`.
fn for_each_child_box<'a, F>(payload: &'a [u8], mut f: F)
where
    F: FnMut([u8; 4], usize, &'a [u8]),
{
    let mut offset = 0usize;
    while offset + 8 <= payload.len() {
        let Ok(Some((box_size, header_len, fourcc))) = peek_box_header(&payload[offset..]) else {
            break;
        };
        if offset + box_size > payload.len() {
            break;
        }
        f(fourcc, header_len, &payload[offset..offset + box_size]);
        offset += box_size;
    }
}

/// Parses an fMP4 / CMAF initialization segment (`#EXT-X-MAP`) to extract per-track
/// `timescale` (`moov -> trak -> mdia -> mdhd`), handler type (`hdlr`), and default sample
/// duration/flags (`moov -> mvex -> trex`).
pub fn parse_init_segment(data: &[u8]) -> InitSegmentInfo {
    let mut info = InitSegmentInfo::default();
    let mut trex_defaults: HashMap<u32, (u32, u32)> = HashMap::new();

    for_each_child_box(data, |fourcc, hdr, box_bytes| {
        if &fourcc != b"moov" {
            return;
        }
        let moov_body = &box_bytes[hdr..];
        for_each_child_box(moov_body, |child_cc, child_hdr, child_bytes| {
            let child_body = &child_bytes[child_hdr..];
            if &child_cc == b"trak" {
                let mut track_id: Option<u32> = None;
                let mut timescale: Option<u32> = None;
                let mut is_video = false;

                for_each_child_box(child_body, |tk_cc, tk_hdr, tk_bytes| {
                    let tk_body = &tk_bytes[tk_hdr..];
                    if &tk_cc == b"tkhd" {
                        if let Some(id) = parse_tkhd_track_id(tk_body) {
                            track_id = Some(id);
                        }
                    } else if &tk_cc == b"mdia" {
                        for_each_child_box(tk_body, |md_cc, md_hdr, md_bytes| {
                            let md_body = &md_bytes[md_hdr..];
                            if &md_cc == b"mdhd" {
                                if let Some(ts) = parse_mdhd_timescale(md_body) {
                                    timescale = Some(ts);
                                }
                            } else if &md_cc == b"hdlr" {
                                if let Some(handler) = parse_hdlr_type(md_body) {
                                    is_video = &handler == b"vide";
                                }
                            }
                        });
                    }
                });

                if let (Some(id), Some(ts)) = (track_id, timescale) {
                    if ts > 0 {
                        let entry = info.tracks.entry(id).or_insert_with(|| TrackMeta {
                            track_id: id,
                            ..Default::default()
                        });
                        entry.timescale = ts;
                        entry.is_video = is_video;
                    }
                }
            } else if &child_cc == b"mvex" {
                for_each_child_box(child_body, |mv_cc, mv_hdr, mv_bytes| {
                    if &mv_cc == b"trex" {
                        let body = &mv_bytes[mv_hdr..];
                        // FullBox(4) + track_id(4) + desc_idx(4) + def_dur(4) + def_size(4) + def_flags(4)
                        if body.len() >= 24 {
                            let tid = u32::from_be_bytes([body[4], body[5], body[6], body[7]]);
                            let def_dur =
                                u32::from_be_bytes([body[12], body[13], body[14], body[15]]);
                            let def_flags =
                                u32::from_be_bytes([body[20], body[21], body[22], body[23]]);
                            trex_defaults.insert(tid, (def_dur, def_flags));
                        }
                    }
                });
            }
        });
    });

    for (tid, (def_dur, def_flags)) in trex_defaults {
        if let Some(meta) = info.tracks.get_mut(&tid) {
            meta.default_sample_duration = def_dur;
            meta.default_sample_flags = def_flags;
        }
    }

    info
}

fn parse_tkhd_track_id(body: &[u8]) -> Option<u32> {
    if body.len() < 4 {
        return None;
    }
    let version = body[0];
    let offset = if version == 1 { 20 } else { 12 };
    if body.len() < offset + 4 {
        return None;
    }
    Some(u32::from_be_bytes([
        body[offset],
        body[offset + 1],
        body[offset + 2],
        body[offset + 3],
    ]))
}

fn parse_mdhd_timescale(body: &[u8]) -> Option<u32> {
    if body.len() < 4 {
        return None;
    }
    let version = body[0];
    let offset = if version == 1 { 20 } else { 12 };
    if body.len() < offset + 4 {
        return None;
    }
    Some(u32::from_be_bytes([
        body[offset],
        body[offset + 1],
        body[offset + 2],
        body[offset + 3],
    ]))
}

fn parse_hdlr_type(body: &[u8]) -> Option<[u8; 4]> {
    // FullBox(4) + pre_defined(4) + handler_type(4)
    if body.len() < 12 {
        return None;
    }
    Some([body[8], body[9], body[10], body[11]])
}

/// Evaluates ISO 14496-12 §8.8.3.1 sample_flags to check whether a video sample is an IDR/sync frame.
fn is_sync_sample_flags(flags: u32) -> bool {
    let sample_depends_on = (flags >> 24) & 0x03;
    let is_non_sync = (flags & 0x0001_0000) != 0;
    if sample_depends_on == 2 {
        return !is_non_sync;
    }
    flags != 0 && !is_non_sync
}

/// Parses a complete `moof` box to compute real part duration (in seconds) and whether the
/// fragment begins with an independent sync/keyframe.
pub fn inspect_moof(moof_bytes: &[u8], init: &InitSegmentInfo) -> (f64, bool) {
    let Ok(Some((_, hdr, fourcc))) = peek_box_header(moof_bytes) else {
        return (0.0, false);
    };
    if &fourcc != b"moof" || hdr > moof_bytes.len() {
        return (0.0, false);
    }

    let mut video_result: Option<(f64, bool)> = None;
    let mut fallback_result: Option<(f64, bool)> = None;

    for_each_child_box(&moof_bytes[hdr..], |cc, ch_hdr, ch_bytes| {
        if &cc != b"traf" {
            return;
        }
        let traf_body = &ch_bytes[ch_hdr..];
        let mut track_id: Option<u32> = None;
        let mut tfhd_def_dur: Option<u32> = None;
        let mut tfhd_def_flags: Option<u32> = None;
        let mut trun_boxes: Vec<&[u8]> = Vec::new();

        for_each_child_box(traf_body, |t_cc, t_hdr, t_bytes| {
            let t_body = &t_bytes[t_hdr..];
            if &t_cc == b"tfhd" {
                if t_body.len() >= 8 {
                    let flags = u32::from_be_bytes([0, t_body[1], t_body[2], t_body[3]]);
                    let tid = u32::from_be_bytes([t_body[4], t_body[5], t_body[6], t_body[7]]);
                    track_id = Some(tid);
                    let mut pos = 8usize;
                    if (flags & 0x000001) != 0 {
                        pos += 8; // base_data_offset
                    }
                    if (flags & 0x000002) != 0 {
                        pos += 4; // sample_description_index
                    }
                    if (flags & 0x000008) != 0 && pos + 4 <= t_body.len() {
                        tfhd_def_dur = Some(u32::from_be_bytes([
                            t_body[pos],
                            t_body[pos + 1],
                            t_body[pos + 2],
                            t_body[pos + 3],
                        ]));
                        pos += 4;
                    }
                    if (flags & 0x000010) != 0 {
                        pos += 4; // default_sample_size
                    }
                    if (flags & 0x000020) != 0 && pos + 4 <= t_body.len() {
                        tfhd_def_flags = Some(u32::from_be_bytes([
                            t_body[pos],
                            t_body[pos + 1],
                            t_body[pos + 2],
                            t_body[pos + 3],
                        ]));
                    }
                }
            } else if &t_cc == b"trun" {
                trun_boxes.push(t_body);
            }
        });

        let Some(tid) = track_id else { return };
        let meta = init.tracks.get(&tid);
        let timescale = meta.map(|m| m.timescale).unwrap_or(0);
        let eff_def_dur = tfhd_def_dur
            .or_else(|| meta.map(|m| m.default_sample_duration))
            .unwrap_or(0);
        let eff_def_flags = tfhd_def_flags
            .or_else(|| meta.map(|m| m.default_sample_flags))
            .unwrap_or(0);

        let mut total_ticks: u64 = 0;
        let mut first_sample_flags: Option<u32> = None;

        for trun in trun_boxes {
            if trun.len() < 8 {
                continue;
            }
            let flags = u32::from_be_bytes([0, trun[1], trun[2], trun[3]]);
            let sample_count = u32::from_be_bytes([trun[4], trun[5], trun[6], trun[7]]) as usize;
            let mut pos = 8usize;

            if (flags & 0x000001) != 0 {
                pos += 4; // data_offset
            }
            if (flags & 0x000004) != 0 && pos + 4 <= trun.len() {
                let fsf = u32::from_be_bytes([trun[pos], trun[pos + 1], trun[pos + 2], trun[pos + 3]]);
                if first_sample_flags.is_none() {
                    first_sample_flags = Some(fsf);
                }
                pos += 4;
            }

            let has_dur = (flags & 0x000100) != 0;
            let has_size = (flags & 0x000200) != 0;
            let has_flags = (flags & 0x000400) != 0;
            let has_cto = (flags & 0x000800) != 0;

            if !has_dur && !has_flags {
                total_ticks = total_ticks.saturating_add((sample_count as u64) * (eff_def_dur as u64));
                continue;
            }

            let entry_bytes = (if has_dur { 4 } else { 0 })
                + (if has_size { 4 } else { 0 })
                + (if has_flags { 4 } else { 0 })
                + (if has_cto { 4 } else { 0 });

            for idx in 0..sample_count {
                if pos + entry_bytes > trun.len() {
                    break;
                }
                let mut epos = pos;
                if has_dur {
                    let dur = u32::from_be_bytes([
                        trun[epos],
                        trun[epos + 1],
                        trun[epos + 2],
                        trun[epos + 3],
                    ]);
                    total_ticks = total_ticks.saturating_add(dur as u64);
                    epos += 4;
                } else {
                    total_ticks = total_ticks.saturating_add(eff_def_dur as u64);
                }
                if has_size {
                    epos += 4;
                }
                if has_flags {
                    if idx == 0 && first_sample_flags.is_none() {
                        first_sample_flags = Some(u32::from_be_bytes([
                            trun[epos],
                            trun[epos + 1],
                            trun[epos + 2],
                            trun[epos + 3],
                        ]));
                    }
                    epos += 4;
                }
                let _ = epos;
                pos += entry_bytes;
            }
        }

        let dur_secs = if timescale > 0 && total_ticks > 0 {
            total_ticks as f64 / timescale as f64
        } else {
            0.0
        };
        let sync_flag = is_sync_sample_flags(first_sample_flags.unwrap_or(eff_def_flags));

        let is_video = meta.map(|m| m.is_video).unwrap_or(false);
        if is_video {
            if dur_secs > 0.0 || video_result.is_none() {
                video_result = Some((dur_secs, sync_flag));
            }
        } else if dur_secs > 0.0 && fallback_result.is_none() {
            fallback_result = Some((dur_secs, sync_flag));
        }
    });

    video_result.or(fallback_result).unwrap_or((0.0, false))
}

/// Incremental streaming CMAF box splitter that emits one self-contained `CmafPart` per
/// completed `moof` + `mdat` pair (carrying along any leading `styp`/`prft`/`emsg` prefix boxes).
///
/// Guarantees that partial or truncated boxes are NEVER emitted downstream.
#[derive(Debug, Default)]
pub struct CmafChunkSplitter {
    buf: Vec<u8>,
    read_pos: usize,
    pending_prefix: Vec<u8>,
    pending_moof_meta: Option<(f64, bool)>,
}

impl CmafChunkSplitter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(
        &mut self,
        chunk: &[u8],
        init: &InitSegmentInfo,
    ) -> Result<Vec<CmafPart>, SplitError> {
        if !chunk.is_empty() {
            self.buf.extend_from_slice(chunk);
        }

        let mut emitted = Vec::new();

        loop {
            let unread = &self.buf[self.read_pos..];
            let Some((box_size, _header_len, fourcc)) = peek_box_header(unread)? else {
                break;
            };
            if unread.len() < box_size {
                break;
            }

            let box_slice = &unread[..box_size];
            if &fourcc == b"moof" {
                let meta = inspect_moof(box_slice, init);
                self.pending_prefix.extend_from_slice(box_slice);
                self.pending_moof_meta = Some(meta);
            } else if &fourcc == b"mdat" {
                self.pending_prefix.extend_from_slice(box_slice);
                if let Some((dur, independent)) = self.pending_moof_meta.take() {
                    let part_bytes = Bytes::from(std::mem::take(&mut self.pending_prefix));
                    emitted.push(CmafPart {
                        data: part_bytes,
                        duration_secs: dur,
                        independent,
                    });
                }
            } else {
                // Keep leading metadata boxes (styp, prft, emsg, sidx, free, etc.) attached
                // to the next moof+mdat pair so timing and segment identity stay intact.
                if self.pending_prefix.len() + box_slice.len() <= MAX_SEGMENT_BYTES {
                    self.pending_prefix.extend_from_slice(box_slice);
                }
            }

            self.read_pos += box_size;
        }

        // Compact consumed bytes without quadratic shifting
        if self.read_pos > 0 {
            if self.read_pos >= self.buf.len() {
                self.buf.clear();
                self.read_pos = 0;
            } else if self.read_pos >= 32 * 1024 {
                self.buf.drain(..self.read_pos);
                self.read_pos = 0;
            }
        }

        Ok(emitted)
    }

    pub fn has_unemitted_bytes(&self) -> bool {
        self.read_pos < self.buf.len() || !self.pending_prefix.is_empty()
    }
}

// ============================================================================
// Upstream Twitch Media Playlist Parser & Eligibility Check
// ============================================================================

#[derive(Debug, Clone)]
pub struct UpstreamSegment {
    pub msn: u64,
    pub duration: f64,
    pub pdt: Option<DateTime<Utc>>,
    pub uri: String,
    pub discontinuity: bool,
}

#[derive(Debug, Clone)]
pub struct ParsedUpstreamMedia {
    pub media_sequence: u64,
    pub target_duration: u32,
    pub independent_segments: bool,
    pub map_uri: Option<String>,
    pub endlist: bool,
    pub segments: Vec<UpstreamSegment>,
    pub prefetch_uris: Vec<String>,
}

fn resolve_uri(base_url: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return trimmed.to_string();
    }
    if let Ok(base) = Url::parse(base_url) {
        if let Ok(joined) = base.join(trimmed) {
            return joined.to_string();
        }
    }
    trimmed.to_string()
}

fn extract_quoted_attr(line: &str, key: &str) -> Option<String> {
    let needle = format!("{}=\"", key);
    let start = line.find(&needle)? + needle.len();
    let rest = &line[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

pub fn parse_upstream_media(media_m3u8: &str, playlist_url: &str) -> ParsedUpstreamMedia {
    let lines: Vec<&str> = media_m3u8.lines().map(|l| l.trim_end_matches('\r')).collect();
    let mut media_sequence: u64 = 0;
    let mut target_duration: u32 = 2;
    let mut independent_segments = false;
    let mut map_uri: Option<String> = None;
    let mut endlist = false;
    let mut segments: Vec<UpstreamSegment> = Vec::new();
    let mut prefetch_uris: Vec<String> = Vec::new();

    let mut pending_pdt: Option<DateTime<Utc>> = None;
    let mut pending_disc = false;
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i].trim();
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            if let Ok(v) = rest.trim().parse::<u64>() {
                media_sequence = v;
            }
        } else if let Some(rest) = line.strip_prefix("#EXT-X-TARGETDURATION:") {
            if let Ok(v) = rest.trim().parse::<u32>() {
                target_duration = v.max(1);
            }
        } else if line == "#EXT-X-INDEPENDENT-SEGMENTS" {
            independent_segments = true;
        } else if line == "#EXT-X-ENDLIST" {
            endlist = true;
        } else if line == "#EXT-X-DISCONTINUITY" {
            pending_disc = true;
        } else if line.starts_with("#EXT-X-MAP:") {
            if let Some(uri) = extract_quoted_attr(line, "URI") {
                map_uri = Some(resolve_uri(playlist_url, &uri));
            }
        } else if let Some(ts) = line.strip_prefix("#EXT-X-PROGRAM-DATE-TIME:") {
            if let Ok(dt) = DateTime::parse_from_rfc3339(ts.trim()) {
                pending_pdt = Some(dt.with_timezone(&Utc));
            }
        } else if line.starts_with("#EXTINF:") {
            let dur = line
                .strip_prefix("#EXTINF:")
                .and_then(|r| r.split(',').next())
                .and_then(|n| n.trim().parse::<f64>().ok())
                .filter(|d| d.is_finite() && *d > 0.0)
                .unwrap_or(2.0);
            let next_uri = lines.get(i + 1).map(|s| s.trim()).unwrap_or("");
            if !next_uri.is_empty() && !next_uri.starts_with('#') {
                let msn = media_sequence + (segments.len() as u64);
                segments.push(UpstreamSegment {
                    msn,
                    duration: dur,
                    pdt: pending_pdt.take(),
                    uri: resolve_uri(playlist_url, next_uri),
                    discontinuity: pending_disc,
                });
                pending_disc = false;
                i += 2;
                continue;
            }
        } else if let Some(uri) = line
            .strip_prefix("#EXT-X-TWITCH-PREFETCH:")
            .or_else(|| line.strip_prefix("#EXT-X-PREFETCH:"))
        {
            let resolved = resolve_uri(playlist_url, uri);
            if !resolved.is_empty() {
                prefetch_uris.push(resolved);
            }
        }
        i += 1;
    }

    ParsedUpstreamMedia {
        media_sequence,
        target_duration,
        independent_segments,
        map_uri,
        endlist,
        segments,
        prefetch_uris,
    }
}

/// Checks whether a live Twitch media playlist can be served by our local CMAF LL-HLS Parts Origin.
/// Rejects ad breaks, VODs/ended streams, MPEG-TS streams (no `#EXT-X-MAP`), missing prefetch hints,
/// and any host failing the Twitch CDN SSRF allowlist.
pub fn is_ll_origin_eligible(parsed: &ParsedUpstreamMedia, ad_detected: bool) -> bool {
    if ad_detected || parsed.endlist {
        return false;
    }
    let Some(ref map_uri) = parsed.map_uri else {
        return false;
    };
    if parsed.segments.is_empty() || parsed.prefetch_uris.is_empty() {
        return false;
    }
    if !is_allowed_hls_upstream(map_uri) {
        return false;
    }
    if !parsed.prefetch_uris.iter().all(|u| is_allowed_hls_upstream(u)) {
        return false;
    }
    parsed.segments.iter().all(|s| is_allowed_hls_upstream(&s.uri))
}

// ============================================================================
// Ring Buffer State & RFC 8216bis LL-HLS Playlist Renderer
// ============================================================================

#[derive(Debug, Clone)]
pub struct StoredPart {
    pub data: Bytes,
    pub duration: f64,
    pub independent: bool,
}

#[derive(Debug, Clone)]
pub struct StoredSegment {
    pub msn: u64,
    pub pdt: Option<DateTime<Utc>>,
    pub parts: Vec<StoredPart>,
    pub complete: bool,
    pub duration: f64,
    pub discontinuity: bool,
    /// Upstream HTTPS URL (used directly for initial backfilled segments without duplicating RAM).
    pub upstream_uri: String,
    pub total_bytes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OriginStatus {
    Warming,
    Active,
    AdBreak,
    Failed,
    Stopped,
}

#[derive(Debug, Clone)]
struct EdgeTarget {
    url: String,
    pdt: Option<DateTime<Utc>>,
    finalized_duration: Option<f64>,
}

#[derive(Debug)]
pub struct OriginInner {
    pub stream_key: String,
    pub channel: String,
    pub upstream_url: String,
    pub status: OriginStatus,
    pub map_uri: String,
    pub init_info: InitSegmentInfo,
    pub init_loaded: bool,
    pub independent_segments: bool,
    pub discontinuity_sequence: u64,
    pub endlist: bool,
    pub segments: VecDeque<StoredSegment>,
    pub max_segments: usize,
    pub last_access: Instant,
    known_targets: BTreeMap<u64, EdgeTarget>,
    latest_complete_msn: u64,
}

impl OriginInner {
    pub fn has_playable_ll_window(&self) -> bool {
        let has_complete = self.segments.iter().any(|s| s.complete);
        let has_parts = self.segments.iter().any(|s| !s.parts.is_empty());
        has_complete && has_parts
    }

    pub fn evict_overflow(&mut self) {
        while self.segments.len() > self.max_segments {
            if let Some(evicted) = self.segments.pop_front() {
                if evicted.discontinuity {
                    self.discontinuity_sequence += 1;
                }
            }
        }
    }

    /// Evaluates whether a client blocking reload (`_HLS_msn`, `_HLS_part`) is satisfied
    /// per RFC 8216bis §6.2.5.2.
    pub fn satisfies_blocking_request(&self, req_msn: u64, req_part: Option<usize>) -> bool {
        if self.endlist || !matches!(self.status, OriginStatus::Active | OriginStatus::Warming) {
            return true;
        }
        let Some(first) = self.segments.front() else {
            return false;
        };
        if req_msn < first.msn {
            return true;
        }
        // Satisfied if a newer segment already has data
        if self
            .segments
            .iter()
            .any(|s| s.msn > req_msn && (s.complete || !s.parts.is_empty()))
        {
            return true;
        }
        if let Some(seg) = self.segments.iter().find(|s| s.msn == req_msn) {
            match req_part {
                Some(part_idx) => seg.complete || seg.parts.len() > part_idx,
                None => seg.complete,
            }
        } else {
            false
        }
    }

    /// Renders an RFC 8216bis compliant LL-HLS media playlist from held in-memory state.
    ///
    /// Invariants strictly enforced:
    /// - Returns `None` unless >= 1 complete `#EXTINF` segment exists.
    /// - Only lists `#EXT-X-PART` entries whose bytes are already held in memory.
    /// - `#EXT-X-PART-INF:PART-TARGET` >= max emitted part duration and >= `PART_TARGET_MIN_SECS`.
    /// - `#EXT-X-TARGETDURATION` >= ceil(max complete segment duration).
    pub fn render_ll_playlist(&self, proxy_base_url: &str) -> Option<String> {
        let complete_count = self.segments.iter().filter(|s| s.complete).count();
        if complete_count == 0 {
            return None;
        }

        let first_msn = self.segments.front()?.msn;
        let clean_base = proxy_base_url.trim_end_matches('/');

        let max_seg_dur = self
            .segments
            .iter()
            .filter(|s| s.complete)
            .map(|s| s.duration)
            .fold(2.0_f64, f64::max);
        let target_duration = (max_seg_dur.ceil() as u32).max(2);

        // Emit #EXT-X-PART lines only for the last `MAX_PARTS_KEEP_COMPLETED` complete segments
        // plus any trailing in-progress segment (standard RFC 8216bis sliding part window).
        let keep_parts_from_complete_idx = complete_count.saturating_sub(MAX_PARTS_KEEP_COMPLETED);

        let mut max_part_dur = PART_TARGET_MIN_SECS;
        let mut seen_complete = 0usize;
        for seg in &self.segments {
            let emit_parts = if seg.complete {
                let yes = seen_complete >= keep_parts_from_complete_idx && !seg.parts.is_empty();
                seen_complete += 1;
                yes
            } else {
                !seg.parts.is_empty()
            };
            if emit_parts {
                for p in &seg.parts {
                    if p.duration > max_part_dur {
                        max_part_dur = p.duration;
                    }
                }
            }
        }

        let part_target = max_part_dur.max(PART_TARGET_MIN_SECS);
        let part_hold_back = (part_target * 3.0).max(1.8);

        let mut out: Vec<String> = Vec::with_capacity(64);
        out.push("#EXTM3U".to_string());
        out.push("#EXT-X-VERSION:9".to_string());
        out.push(format!("#EXT-X-TARGETDURATION:{}", target_duration));
        out.push(format!("#EXT-X-PART-INF:PART-TARGET={:.3}", part_target));
        out.push(format!(
            "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK={:.3}",
            part_hold_back
        ));
        if self.independent_segments {
            out.push("#EXT-X-INDEPENDENT-SEGMENTS".to_string());
        }
        out.push(format!("#EXT-X-MEDIA-SEQUENCE:{}", first_msn));
        if self.discontinuity_sequence > 0 {
            out.push(format!(
                "#EXT-X-DISCONTINUITY-SEQUENCE:{}",
                self.discontinuity_sequence
            ));
        }
        out.push(format!("#EXT-X-MAP:URI=\"{}\"", self.map_uri));

        let mut complete_idx = 0usize;
        for seg in &self.segments {
            if seg.complete {
                let emit_parts =
                    complete_idx >= keep_parts_from_complete_idx && !seg.parts.is_empty();
                complete_idx += 1;

                if seg.discontinuity {
                    out.push("#EXT-X-DISCONTINUITY".to_string());
                }
                if let Some(pdt) = seg.pdt {
                    out.push(format!(
                        "#EXT-X-PROGRAM-DATE-TIME:{}",
                        pdt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                    ));
                }
                if emit_parts {
                    for (p_idx, part) in seg.parts.iter().enumerate() {
                        let indep = if part.independent {
                            ",INDEPENDENT=YES"
                        } else {
                            ""
                        };
                        out.push(format!(
                            "#EXT-X-PART:DURATION={:.5},URI=\"{}/api/hls/ll/{}/part/{}/{}\"{}",
                            part.duration, clean_base, self.stream_key, seg.msn, p_idx, indep
                        ));
                    }
                }
                out.push(format!("#EXTINF:{:.5},", seg.duration));
                if seg.parts.is_empty() {
                    // Initial backfilled segment: reference Twitch's already-finalized CDN URL
                    out.push(seg.upstream_uri.clone());
                } else {
                    out.push(format!(
                        "{}/api/hls/ll/{}/seg/{}",
                        clean_base, self.stream_key, seg.msn
                    ));
                }
            } else if !seg.parts.is_empty() {
                if seg.discontinuity {
                    out.push("#EXT-X-DISCONTINUITY".to_string());
                }
                if let Some(pdt) = seg.pdt {
                    out.push(format!(
                        "#EXT-X-PROGRAM-DATE-TIME:{}",
                        pdt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                    ));
                }
                for (p_idx, part) in seg.parts.iter().enumerate() {
                    let indep = if part.independent {
                        ",INDEPENDENT=YES"
                    } else {
                        ""
                    };
                    out.push(format!(
                        "#EXT-X-PART:DURATION={:.5},URI=\"{}/api/hls/ll/{}/part/{}/{}\"{}",
                        part.duration, clean_base, self.stream_key, seg.msn, p_idx, indep
                    ));
                }
            }
        }

        if self.endlist {
            out.push("#EXT-X-ENDLIST".to_string());
        }

        Some(out.join("\n"))
    }
}

// ============================================================================
// Active Origin Handle & Manager
// ============================================================================

#[derive(Debug)]
pub enum ServePlaylistResult {
    Ready(String),
    Fallback,
}

pub struct LlOriginHandle {
    pub stream_key: String,
    pub channel: String,
    pub inner: Arc<Mutex<OriginInner>>,
    pub playlist_notify: Arc<Notify>,
    target_notify: Arc<Notify>,
    poll_now: Arc<Notify>,
    shutdown_tx: watch::Sender<bool>,
}

impl LlOriginHandle {
    pub async fn status(&self) -> OriginStatus {
        self.inner.lock().await.status
    }

    pub async fn touch(&self) {
        self.inner.lock().await.last_access = Instant::now();
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
        self.playlist_notify.notify_waiters();
        self.target_notify.notify_waiters();
        self.poll_now.notify_waiters();
    }

    /// Waits briefly on cold start until >= 1 complete segment AND >= 1 CMAF part are held.
    pub async fn wait_ready(&self, max_wait: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + max_wait;
        loop {
            let notified = self.playlist_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            {
                let guard = self.inner.lock().await;
                if matches!(
                    guard.status,
                    OriginStatus::AdBreak | OriginStatus::Failed | OriginStatus::Stopped
                ) {
                    return false;
                }
                if guard.has_playable_ll_window() {
                    return true;
                }
            }

            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                let guard = self.inner.lock().await;
                return guard.has_playable_ll_window();
            }
        }
    }

    /// Serves the LL-HLS playlist, honoring RFC 8216bis blocking reload (`_HLS_msn`/`_HLS_part`)
    /// up to `BLOCK_RELOAD_TIMEOUT` (1.0s) before returning the current valid playlist cleanly.
    pub async fn serve_playlist(
        &self,
        req_msn: Option<u64>,
        req_part: Option<usize>,
        proxy_base_url: &str,
    ) -> ServePlaylistResult {
        if let Some(target_msn) = req_msn {
            let deadline = tokio::time::Instant::now() + BLOCK_RELOAD_TIMEOUT;
            loop {
                let notified = self.playlist_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();

                {
                    let mut guard = self.inner.lock().await;
                    guard.last_access = Instant::now();
                    if matches!(
                        guard.status,
                        OriginStatus::AdBreak | OriginStatus::Failed | OriginStatus::Stopped
                    ) {
                        return ServePlaylistResult::Fallback;
                    }
                    if guard.satisfies_blocking_request(target_msn, req_part) {
                        break;
                    }
                }

                if tokio::time::timeout_at(deadline, notified).await.is_err() {
                    break;
                }
            }
        }

        let mut guard = self.inner.lock().await;
        guard.last_access = Instant::now();
        if matches!(
            guard.status,
            OriginStatus::AdBreak | OriginStatus::Failed | OriginStatus::Stopped
        ) {
            return ServePlaylistResult::Fallback;
        }
        if !guard.has_playable_ll_window() && !guard.endlist {
            return ServePlaylistResult::Fallback;
        }
        match guard.render_ll_playlist(proxy_base_url) {
            Some(m3u8) => ServePlaylistResult::Ready(m3u8),
            None => ServePlaylistResult::Fallback,
        }
    }

    pub async fn get_part_bytes(&self, msn: u64, idx: usize) -> Option<Bytes> {
        let mut guard = self.inner.lock().await;
        guard.last_access = Instant::now();
        guard
            .segments
            .iter()
            .find(|s| s.msn == msn)
            .and_then(|s| s.parts.get(idx))
            .map(|p| p.data.clone())
    }

    pub async fn get_segment_bytes(&self, msn: u64) -> Option<Bytes> {
        let mut guard = self.inner.lock().await;
        guard.last_access = Instant::now();
        let seg = guard.segments.iter().find(|s| s.msn == msn)?;
        if !seg.complete || seg.parts.is_empty() {
            return None;
        }
        let total: usize = seg.parts.iter().map(|p| p.data.len()).sum();
        let mut buf = Vec::with_capacity(total);
        for p in &seg.parts {
            buf.extend_from_slice(&p.data);
        }
        Some(Bytes::from(buf))
    }
}

#[derive(Clone)]
pub struct LlOriginManager {
    origins: Arc<RwLock<HashMap<String, Arc<LlOriginHandle>>>>,
    stream_http: Client,
    meta_http: Client,
}

impl LlOriginManager {
    pub fn new() -> anyhow::Result<Self> {
        // Dedicated streaming client: connect timeout only (NO global request timeout so
        // 2-3s progressive CMAF transfers are controlled strictly by per-chunk timeouts).
        let stream_http = Client::builder()
            .connect_timeout(Duration::from_secs(4))
            .pool_idle_timeout(Duration::from_secs(30))
            .user_agent(BROWSER_UA)
            .build()?;
        let meta_http = Client::builder()
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(6))
            .user_agent(BROWSER_UA)
            .build()?;

        Ok(Self {
            origins: Arc::new(RwLock::new(HashMap::new())),
            stream_http,
            meta_http,
        })
    }

    pub fn stream_key(channel: &str, upstream_url: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(channel.to_lowercase().as_bytes());
        hasher.update(b"|");
        hasher.update(upstream_url.as_bytes());
        let digest = hasher.finalize();
        hex::encode(&digest[..8])
    }

    /// Returns an existing healthy origin for `(channel, upstream_url)` without making any
    /// upstream network call. Evicts stale/fallen-back origins automatically.
    pub async fn get_active(&self, channel: &str, upstream_url: &str) -> Option<Arc<LlOriginHandle>> {
        let key = Self::stream_key(channel, upstream_url);
        let maybe = {
            let guard = self.origins.read().await;
            guard.get(&key).cloned()
        };
        if let Some(handle) = maybe {
            let status = handle.status().await;
            if matches!(status, OriginStatus::Active | OriginStatus::Warming) {
                handle.touch().await;
                return Some(handle);
            }
            // Evict dead / ad-paused origin so caller runs standard clean/adblock path
            let mut w = self.origins.write().await;
            if let Some(removed) = w.remove(&key) {
                removed.shutdown();
            }
        }
        None
    }

    pub async fn get_by_key(&self, stream_key: &str) -> Option<Arc<LlOriginHandle>> {
        self.origins.read().await.get(stream_key).cloned()
    }

    /// Spawns (or returns existing) LL-HLS origin seeded with an already-fetched clean upstream
    /// media playlist.
    pub async fn spawn_from_seed(
        &self,
        channel: &str,
        upstream_url: &str,
        parsed: ParsedUpstreamMedia,
        ad_rules: AdDetectionRules,
    ) -> Option<Arc<LlOriginHandle>> {
        let map_uri = parsed.map_uri.clone()?;
        let clean_channel = channel.to_lowercase();
        let key = Self::stream_key(&clean_channel, upstream_url);

        if let Some(existing) = self.get_active(&clean_channel, upstream_url).await {
            return Some(existing);
        }

        // Determine ring buffer size dynamically: smaller window when multi-tile Bento is active
        let active_channels_count = {
            let r = self.origins.read().await;
            r.len()
        };
        let max_segments = if active_channels_count >= 1 {
            MAX_SEGMENTS_MULTI
        } else {
            MAX_SEGMENTS_SOLO
        };

        // Seed backfill with the last `BACKFILL_SEGMENTS` finalized upstream segments
        let mut segments = VecDeque::with_capacity(max_segments + 1);
        let mut known_targets = BTreeMap::new();
        let backfill_start = parsed.segments.len().saturating_sub(BACKFILL_SEGMENTS);
        for (idx, seg) in parsed.segments.iter().enumerate() {
            known_targets.insert(
                seg.msn,
                EdgeTarget {
                    url: seg.uri.clone(),
                    pdt: seg.pdt,
                    finalized_duration: Some(seg.duration),
                },
            );
            if idx >= backfill_start {
                segments.push_back(StoredSegment {
                    msn: seg.msn,
                    pdt: seg.pdt,
                    parts: Vec::new(),
                    complete: true,
                    duration: seg.duration,
                    discontinuity: seg.discontinuity,
                    upstream_uri: seg.uri.clone(),
                    total_bytes: 0,
                });
            }
        }

        let latest_complete_msn = parsed.segments.last().map(|s| s.msn).unwrap_or(0);
        let avg_dur = {
            let sum: f64 = parsed.segments.iter().map(|s| s.duration).sum();
            if !parsed.segments.is_empty() {
                (sum / parsed.segments.len() as f64).clamp(0.5, 4.0)
            } else {
                2.0
            }
        };
        let last_pdt = parsed.segments.last().and_then(|s| s.pdt);
        let last_dur = parsed.segments.last().map(|s| s.duration).unwrap_or(avg_dur);

        for (offset, uri) in parsed.prefetch_uris.iter().enumerate() {
            let msn = latest_complete_msn + 1 + (offset as u64);
            let pdt = last_pdt.map(|dt| {
                let delta_ms = ((last_dur + (offset as f64) * avg_dur) * 1000.0) as i64;
                dt + chrono::Duration::milliseconds(delta_ms)
            });
            known_targets.entry(msn).or_insert(EdgeTarget {
                url: uri.clone(),
                pdt,
                finalized_duration: None,
            });
        }

        let inner = Arc::new(Mutex::new(OriginInner {
            stream_key: key.clone(),
            channel: clean_channel.clone(),
            upstream_url: upstream_url.to_string(),
            status: OriginStatus::Warming,
            map_uri,
            init_info: InitSegmentInfo::default(),
            init_loaded: false,
            independent_segments: parsed.independent_segments,
            discontinuity_sequence: 0,
            endlist: parsed.endlist,
            segments,
            max_segments,
            last_access: Instant::now(),
            known_targets,
            latest_complete_msn,
        }));

        let playlist_notify = Arc::new(Notify::new());
        let target_notify = Arc::new(Notify::new());
        let poll_now = Arc::new(Notify::new());
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let handle = Arc::new(LlOriginHandle {
            stream_key: key.clone(),
            channel: clean_channel.clone(),
            inner: inner.clone(),
            playlist_notify: playlist_notify.clone(),
            target_notify: target_notify.clone(),
            poll_now,
            shutdown_tx,
        });

        // Register in manager while enforcing per-channel & global bounds
        {
            let mut map = self.origins.write().await;

            // Enforce MAX_ORIGINS_PER_CHANNEL by evicting oldest origin for same channel
            let mut same_channel: Vec<(String, Instant)> = Vec::new();
            for (k, h) in map.iter() {
                if h.channel == clean_channel && k != &key {
                    let la = h.inner.lock().await.last_access;
                    same_channel.push((k.clone(), la));
                }
            }
            if same_channel.len() >= MAX_ORIGINS_PER_CHANNEL {
                same_channel.sort_by_key(|(_, la)| *la);
                let to_drop = same_channel.len() + 1 - MAX_ORIGINS_PER_CHANNEL;
                for (old_k, _) in same_channel.into_iter().take(to_drop) {
                    if let Some(old_h) = map.remove(&old_k) {
                        old_h.shutdown();
                    }
                }
            }

            // Enforce MAX_TOTAL_ORIGINS globally
            if map.len() >= MAX_TOTAL_ORIGINS {
                let mut all: Vec<(String, Instant)> = Vec::new();
                for (k, h) in map.iter() {
                    let la = h.inner.lock().await.last_access;
                    all.push((k.clone(), la));
                }
                all.sort_by_key(|(_, la)| *la);
                if let Some((oldest_k, _)) = all.first() {
                    if let Some(old_h) = map.remove(oldest_k) {
                        old_h.shutdown();
                    }
                }
            }

            // Tighten existing solo origins down to multi-tile window if we now have >1 stream
            if !map.is_empty() {
                for existing in map.values() {
                    let mut g = existing.inner.lock().await;
                    g.max_segments = MAX_SEGMENTS_MULTI;
                    g.evict_overflow();
                }
            }

            map.insert(key.clone(), handle.clone());
        }

        // Spawn cooperative upstream poller + progressive CMAF edge reader
        let poller_mgr = self.clone();
        let poller_handle = handle.clone();
        let poller_rx = shutdown_rx.clone();
        tokio::spawn(async move {
            run_upstream_poller(poller_mgr, poller_handle, ad_rules, poller_rx).await;
        });

        let reader_mgr = self.clone();
        let reader_handle = handle.clone();
        let start_msn = latest_complete_msn + 1;
        tokio::spawn(async move {
            run_edge_reader(reader_mgr, reader_handle, start_msn, shutdown_rx).await;
        });

        Some(handle)
    }

    /// Immediately shuts down and frees all LL-HLS origins belonging to `channel` (0 MB RAM).
    pub async fn release_channel(&self, channel: &str) -> usize {
        let clean = channel.to_lowercase();
        let mut map = self.origins.write().await;
        let keys: Vec<String> = map
            .iter()
            .filter(|(_, h)| h.channel == clean)
            .map(|(k, _)| k.clone())
            .collect();
        let count = keys.len();
        for k in keys {
            if let Some(h) = map.remove(&k) {
                h.shutdown();
            }
        }
        count
    }

    pub async fn active_count(&self) -> usize {
        self.origins.read().await.len()
    }

    async fn remove_self(&self, stream_key: &str) {
        let mut map = self.origins.write().await;
        if let Some(h) = map.remove(stream_key) {
            h.shutdown();
        }
    }
}

// ============================================================================
// Background Workers: Upstream Playlist Poller & Progressive Edge Reader
// ============================================================================

async fn fetch_init_segment(client: &Client, map_uri: &str) -> Option<InitSegmentInfo> {
    if !is_allowed_hls_upstream(map_uri) {
        return None;
    }
    let resp = client
        .get(map_uri)
        .header("Accept", "*/*")
        .header("Referer", "https://player.twitch.tv")
        .header("Origin", "https://player.twitch.tv")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() > 2 * 1024 * 1024 {
        return None;
    }
    Some(parse_init_segment(&bytes))
}

async fn run_upstream_poller(
    mgr: LlOriginManager,
    handle: Arc<LlOriginHandle>,
    ad_rules: AdDetectionRules,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    // Step 1: Fetch initial `#EXT-X-MAP` init segment once to extract exact `mdhd` timescales
    let initial_map_uri = { handle.inner.lock().await.map_uri.clone() };
    if let Some(info) = fetch_init_segment(&mgr.meta_http, &initial_map_uri).await {
        let mut g = handle.inner.lock().await;
        g.init_info = info;
        g.init_loaded = true;
    } else {
        let mut g = handle.inner.lock().await;
        g.init_loaded = true;
    }
    handle.target_notify.notify_waiters();

    let mut consecutive_poll_errors = 0u32;
    let mut last_poll_at = Instant::now();

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            _ = handle.poll_now.notified() => {
                let min_gap = Duration::from_millis(200);
                let elapsed = last_poll_at.elapsed();
                if elapsed < min_gap {
                    tokio::time::sleep(min_gap - elapsed).await;
                }
            }
            _ = tokio::time::sleep(PLAYLIST_POLL_INTERVAL) => {}
        }

        if *shutdown_rx.borrow() {
            break;
        }
        last_poll_at = Instant::now();

        // Idle reap check + snapshot upstream URL & map URI
        let (upstream_url, current_map_uri) = {
            let mut g = handle.inner.lock().await;
            if g.last_access.elapsed() >= IDLE_REAP_TIMEOUT {
                g.status = OriginStatus::Stopped;
                tracing::debug!(
                    channel = %g.channel,
                    key = %g.stream_key,
                    "LL-HLS origin idle timeout reached; releasing ring buffer"
                );
                drop(g);
                mgr.remove_self(&handle.stream_key).await;
                return;
            }
            if matches!(
                g.status,
                OriginStatus::AdBreak | OriginStatus::Failed | OriginStatus::Stopped
            ) {
                break;
            }
            (g.upstream_url.clone(), g.map_uri.clone())
        };

        let resp = mgr
            .meta_http
            .get(&upstream_url)
            .header("Accept", "application/x-mpegURL, application/vnd.apple.mpegurl, */*")
            .header("Referer", "https://player.twitch.tv")
            .header("Origin", "https://player.twitch.tv")
            .send()
            .await;

        let raw_media = match resp {
            Ok(r) if r.status().is_success() => match r.text().await {
                Ok(t) => t,
                Err(_) => {
                    consecutive_poll_errors += 1;
                    if consecutive_poll_errors >= 4 {
                        mark_origin_status(&handle, OriginStatus::Failed).await;
                        break;
                    }
                    continue;
                }
            },
            _ => {
                consecutive_poll_errors += 1;
                if consecutive_poll_errors >= 4 {
                    mark_origin_status(&handle, OriginStatus::Failed).await;
                    break;
                }
                continue;
            }
        };
        consecutive_poll_errors = 0;

        // Ad detection using the exact same AdblockEngine rules
        let analyzed = analyze_and_strip_media_playlist(&raw_media, &ad_rules, false);
        if analyzed.ad_detected {
            tracing::debug!(
                channel = %handle.channel,
                "Ad markers detected in LL-HLS poller; handing back to AdblockEngine"
            );
            mark_origin_status(&handle, OriginStatus::AdBreak).await;
            mgr.remove_self(&handle.stream_key).await;
            return;
        }

        let parsed = parse_upstream_media(&raw_media, &upstream_url);

        // If stream ended, propagate #EXT-X-ENDLIST cleanly so hls.js fires stream-ended
        if parsed.endlist {
            {
                let mut g = handle.inner.lock().await;
                g.endlist = true;
            }
            handle.playlist_notify.notify_waiters();
            break;
        }

        // If upstream switched init map URI, refresh init segment metadata
        if let Some(ref new_map) = parsed.map_uri {
            if new_map != &current_map_uri && is_allowed_hls_upstream(new_map) {
                if let Some(new_info) = fetch_init_segment(&mgr.meta_http, new_map).await {
                    let mut g = handle.inner.lock().await;
                    g.map_uri = new_map.clone();
                    g.init_info = new_info;
                }
            }
        }

        // Merge finalized segments + live prefetch hints into known_targets
        {
            let mut g = handle.inner.lock().await;
            let avg_dur = if !parsed.segments.is_empty() {
                let sum: f64 = parsed.segments.iter().map(|s| s.duration).sum();
                (sum / parsed.segments.len() as f64).clamp(0.5, 4.0)
            } else {
                2.0
            };

            for seg in &parsed.segments {
                if !is_allowed_hls_upstream(&seg.uri) {
                    continue;
                }
                g.known_targets.insert(
                    seg.msn,
                    EdgeTarget {
                        url: seg.uri.clone(),
                        pdt: seg.pdt,
                        finalized_duration: Some(seg.duration),
                    },
                );
                // Keep PDT of already-buffered segments synchronized with Twitch's clock
                if let Some(existing) = g.segments.iter_mut().find(|s| s.msn == seg.msn) {
                    if existing.pdt.is_none() {
                        existing.pdt = seg.pdt;
                    }
                }
            }

            if let Some(last) = parsed.segments.last() {
                g.latest_complete_msn = last.msn;
                let last_pdt = last.pdt;
                let last_dur = last.duration;
                for (offset, uri) in parsed.prefetch_uris.iter().enumerate() {
                    if !is_allowed_hls_upstream(uri) {
                        continue;
                    }
                    let msn = last.msn + 1 + (offset as u64);
                    let pdt = last_pdt.map(|dt| {
                        let delta_ms = ((last_dur + (offset as f64) * avg_dur) * 1000.0) as i64;
                        dt + chrono::Duration::milliseconds(delta_ms)
                    });
                    g.known_targets.entry(msn).or_insert(EdgeTarget {
                        url: uri.clone(),
                        pdt,
                        finalized_duration: None,
                    });
                }

                // Prune old target entries
                let min_keep = last.msn.saturating_sub(12);
                g.known_targets.retain(|&msn, _| msn >= min_keep);
            }
        }

        handle.target_notify.notify_waiters();
    }

    mgr.remove_self(&handle.stream_key).await;
}

struct PreopenedResponse {
    msn: u64,
    url: String,
    task: tokio::task::JoinHandle<Option<reqwest::Response>>,
}

async fn open_edge_request(
    client: &Client,
    url: &str,
    range_from: Option<usize>,
) -> Option<reqwest::Response> {
    if !is_allowed_hls_upstream(url) {
        return None;
    }
    let mut req = client
        .get(url)
        .header("Accept", "*/*")
        .header("Referer", "https://player.twitch.tv")
        .header("Origin", "https://player.twitch.tv");
    if let Some(offset) = range_from {
        req = req.header("Range", format!("bytes={}-", offset));
    }
    tokio::time::timeout(FIRST_CHUNK_TIMEOUT, req.send())
        .await
        .ok()?
        .ok()
}

async fn run_edge_reader(
    mgr: LlOriginManager,
    handle: Arc<LlOriginHandle>,
    mut next_msn: u64,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    // Wait briefly for init segment metadata (max 1.5s) so first parts get real timescales
    let init_deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
    loop {
        let notified = handle.target_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if handle.inner.lock().await.init_loaded || *shutdown_rx.borrow() {
            break;
        }
        if tokio::time::timeout_at(init_deadline, notified).await.is_err() {
            break;
        }
    }

    let mut consecutive_errors = 0u32;
    let mut preopen: Option<PreopenedResponse> = None;
    let mut mark_next_disc = false;

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        // Wait until known_targets has `next_msn` (or resync if we fell >3 segments behind)
        let target: EdgeTarget = loop {
            let notified = handle.target_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            {
                let g = handle.inner.lock().await;
                if matches!(
                    g.status,
                    OriginStatus::AdBreak | OriginStatus::Failed | OriginStatus::Stopped
                ) || g.endlist
                {
                    return;
                }
                if g.latest_complete_msn > next_msn + 3 {
                    // Resync cleanly to live edge if upstream jumped ahead
                    next_msn = g.latest_complete_msn + 1;
                    mark_next_disc = true;
                }
                if let Some(t) = g.known_targets.get(&next_msn).cloned() {
                    break t;
                }
            }

            // Wake upstream poller immediately on single-prefetch edges instead of waiting 900ms
            handle.poll_now.notify_one();

            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        return;
                    }
                }
                _ = tokio::time::timeout(Duration::from_millis(500), notified) => {}
            }
        };

        // Acquire HTTP response (consuming matching pre-opened connection if available)
        let mut response: Option<reqwest::Response> = None;
        if let Some(po) = preopen.take() {
            if po.msn == next_msn && po.url == target.url {
                if let Ok(Some(resp)) =
                    tokio::time::timeout(FIRST_CHUNK_TIMEOUT, po.task).await.ok().transpose()
                {
                    if let Some(r) = resp {
                        if r.status().is_success() {
                            response = Some(r);
                        }
                    }
                }
            } else {
                po.task.abort();
            }
        }

        if response.is_none() {
            for attempt in 0..5 {
                if *shutdown_rx.borrow() {
                    return;
                }
                if let Some(r) = open_edge_request(&mgr.stream_http, &target.url, None).await {
                    if r.status().is_success() {
                        response = Some(r);
                        break;
                    }
                    // 404 on a fresh prefetch hint means edge hasn't opened it yet — brief backoff
                    if r.status().as_u16() == 404 && attempt < 4 {
                        tokio::time::sleep(Duration::from_millis(180)).await;
                        continue;
                    }
                }
                if attempt < 4 {
                    tokio::time::sleep(Duration::from_millis(180)).await;
                }
            }
        }

        let Some(mut resp) = response else {
            consecutive_errors += 1;
            if consecutive_errors >= 3 {
                mark_origin_status(&handle, OriginStatus::Failed).await;
                return;
            }
            mark_next_disc = true;
            next_msn += 1;
            continue;
        };

        // Stream progressive chunks & split cleanly at CMAF moof+mdat boundaries
        let seg_started = Instant::now();
        let init_info = { handle.inner.lock().await.init_info.clone() };
        let mut splitter = CmafChunkSplitter::new();
        let mut bytes_read = 0usize;
        let mut emitted_parts = 0usize;
        let mut emitted_dur = 0.0_f64;
        let mut resumes_used = 0u8;
        let mut reached_eof = false;
        let mut split_failed = false;

        loop {
            if *shutdown_rx.borrow() {
                return;
            }
            if seg_started.elapsed() > SEGMENT_FETCH_TIMEOUT {
                break;
            }

            let chunk_timeout = if bytes_read == 0 {
                FIRST_CHUNK_TIMEOUT
            } else {
                MIDSTREAM_CHUNK_TIMEOUT
            };

            let chunk_res = tokio::time::timeout(chunk_timeout, resp.chunk()).await;
            match chunk_res {
                Ok(Ok(Some(chunk))) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    bytes_read = bytes_read.saturating_add(chunk.len());
                    if bytes_read > MAX_SEGMENT_BYTES {
                        split_failed = true;
                        break;
                    }

                    match splitter.push(&chunk, &init_info) {
                        Ok(parts) => {
                            if !parts.is_empty() {
                                let mut g = handle.inner.lock().await;
                                if matches!(
                                    g.status,
                                    OriginStatus::AdBreak
                                        | OriginStatus::Failed
                                        | OriginStatus::Stopped
                                ) {
                                    return;
                                }

                                // Ensure StoredSegment exists for `next_msn`
                                if !g.segments.iter().any(|s| s.msn == next_msn) {
                                    let disc = std::mem::take(&mut mark_next_disc);
                                    g.segments.push_back(StoredSegment {
                                        msn: next_msn,
                                        pdt: target.pdt,
                                        parts: Vec::new(),
                                        complete: false,
                                        duration: 0.0,
                                        discontinuity: disc,
                                        upstream_uri: target.url.clone(),
                                        total_bytes: 0,
                                    });
                                }

                                if let Some(seg) = g.segments.iter_mut().find(|s| s.msn == next_msn)
                                {
                                    for p in parts {
                                        let dur = if p.duration_secs > 0.005 {
                                            p.duration_secs.clamp(0.01, 4.0)
                                        } else {
                                            NOMINAL_PART_DURATION_SECS
                                        };
                                        let is_first = seg.parts.is_empty();
                                        seg.total_bytes =
                                            seg.total_bytes.saturating_add(p.data.len());
                                        seg.parts.push(StoredPart {
                                            data: p.data,
                                            duration: dur,
                                            independent: p.independent || is_first,
                                        });
                                        emitted_parts += 1;
                                        emitted_dur += dur;
                                    }
                                    seg.duration = emitted_dur;
                                }

                                if g.status == OriginStatus::Warming && g.has_playable_ll_window() {
                                    g.status = OriginStatus::Active;
                                }
                                drop(g);
                                handle.playlist_notify.notify_waiters();

                                // Pre-open the next segment near the end of this segment
                                if emitted_dur >= 1.55 && preopen.is_none() {
                                    let maybe_next_url = {
                                        let g = handle.inner.lock().await;
                                        g.known_targets
                                            .get(&(next_msn + 1))
                                            .map(|t| t.url.clone())
                                    };
                                    if let Some(next_url) = maybe_next_url {
                                        let http_clone = mgr.stream_http.clone();
                                        let url_clone = next_url.clone();
                                        let task = tokio::spawn(async move {
                                            open_edge_request(&http_clone, &url_clone, None).await
                                        });
                                        preopen = Some(PreopenedResponse {
                                            msn: next_msn + 1,
                                            url: next_url,
                                            task,
                                        });
                                    }
                                }
                            }
                        }
                        Err(_) => {
                            split_failed = true;
                            break;
                        }
                    }
                }
                Ok(Ok(None)) => {
                    reached_eof = true;
                    break;
                }
                Ok(Err(_)) | Err(_) => {
                    // Network hiccup or chunk timeout: try Range resume once if still early
                    if bytes_read > 0
                        && resumes_used < 1
                        && seg_started.elapsed() < Duration::from_millis(3500)
                    {
                        resumes_used += 1;
                        if let Some(resumed) =
                            open_edge_request(&mgr.stream_http, &target.url, Some(bytes_read)).await
                        {
                            if resumed.status().as_u16() == 206 {
                                resp = resumed;
                                continue;
                            }
                        }
                    }
                    break;
                }
            }
        }

        if split_failed {
            mark_origin_status(&handle, OriginStatus::Failed).await;
            return;
        }

        if emitted_parts > 0 && (reached_eof || emitted_dur >= 1.0) {
            // Finalize segment cleanly using only verified complete CMAF parts
            let mut g = handle.inner.lock().await;
            let official_dur = g
                .known_targets
                .get(&next_msn)
                .and_then(|t| t.finalized_duration);
            if let Some(seg) = g.segments.iter_mut().find(|s| s.msn == next_msn) {
                let sum_parts: f64 = seg.parts.iter().map(|p| p.duration).sum();
                seg.duration = if reached_eof {
                    official_dur.unwrap_or(sum_parts).max(0.1)
                } else {
                    sum_parts.max(0.1)
                };
                seg.complete = true;
            }
            g.evict_overflow();
            if g.status == OriginStatus::Warming && g.has_playable_ll_window() {
                g.status = OriginStatus::Active;
            }
            drop(g);
            handle.playlist_notify.notify_waiters();
            if !reached_eof {
                // Abandoned a stalled tail — mark discontinuity on the next segment for clean decode
                mark_next_disc = true;
            }
            consecutive_errors = 0;
            next_msn += 1;
        } else if emitted_parts > 0 {
            // Severely truncated after already publishing parts -> fail over cleanly to standard HLS
            mark_origin_status(&handle, OriginStatus::Failed).await;
            return;
        } else {
            // Segment produced no usable complete parts (e.g. non-CMAF or severe stall)
            consecutive_errors += 1;
            if consecutive_errors >= 2 {
                mark_origin_status(&handle, OriginStatus::Failed).await;
                return;
            }
            mark_next_disc = true;
            next_msn += 1;
        }
    }

    if let Some(po) = preopen {
        po.task.abort();
    }
}

async fn mark_origin_status(handle: &LlOriginHandle, status: OriginStatus) {
    {
        let mut g = handle.inner.lock().await;
        g.status = status;
    }
    handle.playlist_notify.notify_waiters();
    handle.target_notify.notify_waiters();
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn make_box(fourcc: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let size = (8 + payload.len()) as u32;
        let mut out = Vec::with_capacity(size as usize);
        out.extend_from_slice(&size.to_be_bytes());
        out.extend_from_slice(fourcc);
        out.extend_from_slice(payload);
        out
    }

    fn make_full_box(fourcc: &[u8; 4], version: u8, flags: u32, payload: &[u8]) -> Vec<u8> {
        let mut body = Vec::with_capacity(4 + payload.len());
        body.push(version);
        body.push(((flags >> 16) & 0xff) as u8);
        body.push(((flags >> 8) & 0xff) as u8);
        body.push((flags & 0xff) as u8);
        body.extend_from_slice(payload);
        make_box(fourcc, &body)
    }

    /// Synthesizes a valid CMAF init segment (`ftyp` + `moov` with video track 1 @ 90kHz and
    /// audio track 2 @ 48kHz, plus `mvex -> trex` default durations).
    fn build_synthetic_init_segment() -> Vec<u8> {
        // Video track (track_id = 1, timescale = 90000, handler = vide)
        let mut tkhd1 = vec![0u8; 20];
        tkhd1[8..12].copy_from_slice(&1u32.to_be_bytes());
        let tkhd1_box = make_full_box(b"tkhd", 0, 3, &tkhd1);

        let mut mdhd1 = vec![0u8; 16];
        mdhd1[8..12].copy_from_slice(&90_000u32.to_be_bytes());
        let mdhd1_box = make_full_box(b"mdhd", 0, 0, &mdhd1);

        let mut hdlr1 = vec![0u8; 12];
        hdlr1[4..8].copy_from_slice(b"vide");
        let hdlr1_box = make_full_box(b"hdlr", 0, 0, &hdlr1);

        let mut mdia1_body = Vec::new();
        mdia1_body.extend_from_slice(&mdhd1_box);
        mdia1_body.extend_from_slice(&hdlr1_box);
        let mdia1_box = make_box(b"mdia", &mdia1_body);

        let mut trak1_body = Vec::new();
        trak1_body.extend_from_slice(&tkhd1_box);
        trak1_body.extend_from_slice(&mdia1_box);
        let trak1_box = make_box(b"trak", &trak1_body);

        // Audio track (track_id = 2, timescale = 48000, handler = soun)
        let mut tkhd2 = vec![0u8; 20];
        tkhd2[8..12].copy_from_slice(&2u32.to_be_bytes());
        let tkhd2_box = make_full_box(b"tkhd", 0, 3, &tkhd2);

        let mut mdhd2 = vec![0u8; 16];
        mdhd2[8..12].copy_from_slice(&48_000u32.to_be_bytes());
        let mdhd2_box = make_full_box(b"mdhd", 0, 0, &mdhd2);

        let mut hdlr2 = vec![0u8; 12];
        hdlr2[4..8].copy_from_slice(b"soun");
        let hdlr2_box = make_full_box(b"hdlr", 0, 0, &hdlr2);

        let mut mdia2_body = Vec::new();
        mdia2_body.extend_from_slice(&mdhd2_box);
        mdia2_body.extend_from_slice(&hdlr2_box);
        let mdia2_box = make_box(b"mdia", &mdia2_body);

        let mut trak2_body = Vec::new();
        trak2_body.extend_from_slice(&tkhd2_box);
        trak2_body.extend_from_slice(&mdia2_box);
        let trak2_box = make_box(b"trak", &trak2_body);

        // mvex -> trex for track 1 (default_sample_duration = 1500 @ 90kHz = 60fps frame)
        let mut trex1 = Vec::new();
        trex1.extend_from_slice(&1u32.to_be_bytes()); // track_id
        trex1.extend_from_slice(&1u32.to_be_bytes()); // desc_idx
        trex1.extend_from_slice(&1500u32.to_be_bytes()); // default_sample_duration
        trex1.extend_from_slice(&0u32.to_be_bytes()); // default_sample_size
        trex1.extend_from_slice(&0x0101_0000u32.to_be_bytes()); // default non-sync
        let trex1_box = make_full_box(b"trex", 0, 0, &trex1);
        let mvex_box = make_box(b"mvex", &trex1_box);

        let mut moov_body = Vec::new();
        moov_body.extend_from_slice(&trak1_box);
        moov_body.extend_from_slice(&trak2_box);
        moov_body.extend_from_slice(&mvex_box);
        let moov_box = make_box(b"moov", &moov_body);

        let ftyp_box = make_box(b"ftyp", b"iso5\x00\x00\x00\x01iso5cmfc");
        let mut init = Vec::new();
        init.extend_from_slice(&ftyp_box);
        init.extend_from_slice(&moov_box);
        init
    }

    fn build_synthetic_moof_mdat(
        track_id: u32,
        sample_durations: &[u32],
        use_trex_default: bool,
        first_is_keyframe: bool,
        mdat_payload_len: usize,
    ) -> Vec<u8> {
        // tfhd
        let tfhd_flags = 0x020000u32; // default-base-is-moof
        let tfhd_box = make_full_box(b"tfhd", 0, tfhd_flags, &track_id.to_be_bytes());

        // trun
        let mut trun_flags = 0x000004u32; // first_sample_flags_present
        if !use_trex_default {
            trun_flags |= 0x000100; // sample_duration_present
        }
        let mut trun_body = Vec::new();
        trun_body.extend_from_slice(&(sample_durations.len() as u32).to_be_bytes());
        // first_sample_flags: IDR keyframe = 0x0200_0000 (depends_on=2, non_sync=0)
        // non-keyframe = 0x0101_0000 (depends_on=1, non_sync=1)
        let fsf: u32 = if first_is_keyframe {
            0x0200_0000
        } else {
            0x0101_0000
        };
        trun_body.extend_from_slice(&fsf.to_be_bytes());
        if !use_trex_default {
            for &d in sample_durations {
                trun_body.extend_from_slice(&d.to_be_bytes());
            }
        }
        let trun_box = make_full_box(b"trun", 0, trun_flags, &trun_body);

        let mut traf_body = Vec::new();
        traf_body.extend_from_slice(&tfhd_box);
        traf_body.extend_from_slice(&trun_box);
        let traf_box = make_box(b"traf", &traf_body);
        let moof_box = make_box(b"moof", &traf_box);

        let mdat_box = make_box(b"mdat", &vec![0xAAu8; mdat_payload_len]);
        let mut out = Vec::new();
        out.extend_from_slice(&moof_box);
        out.extend_from_slice(&mdat_box);
        out
    }

    #[test]
    fn parses_init_segment_tracks_timescales_and_trex_defaults() {
        let init_bytes = build_synthetic_init_segment();
        let info = parse_init_segment(&init_bytes);
        assert_eq!(info.tracks.len(), 2);

        let vid = info.tracks.get(&1).expect("video track");
        assert!(vid.is_video);
        assert_eq!(vid.timescale, 90_000);
        assert_eq!(vid.default_sample_duration, 1500);

        let aud = info.tracks.get(&2).expect("audio track");
        assert!(!aud.is_video);
        assert_eq!(aud.timescale, 48_000);
    }

    #[test]
    fn splits_cmaf_parts_across_arbitrary_chunk_boundaries_with_real_trun_durations() {
        let init = parse_init_segment(&build_synthetic_init_segment());
        let styp = make_box(b"styp", b"cmfc\x00\x00\x00\x00msdhmsix");
        // Part 0: 6 frames × 1500 ticks / 90000 = 0.100s, IDR keyframe
        let part0 = build_synthetic_moof_mdat(1, &[1500; 6], false, true, 64);
        // Part 1: 7 frames using trex default (1500) -> 10500 / 90000 = 0.116667s, non-keyframe
        let part1 = build_synthetic_moof_mdat(1, &[0; 7], true, false, 48);

        let mut stream = Vec::new();
        stream.extend_from_slice(&styp);
        stream.extend_from_slice(&part0);
        stream.extend_from_slice(&part1);

        // Feed in awkward 13-byte slices to test arbitrary chunk splits
        let mut splitter = CmafChunkSplitter::new();
        let mut parts = Vec::new();
        for chunk in stream.chunks(13) {
            let mut got = splitter.push(chunk, &init).unwrap();
            parts.append(&mut got);
        }

        assert_eq!(parts.len(), 2);
        assert!(!splitter.has_unemitted_bytes());

        // Part 0 carries the leading styp box + moof + mdat
        assert_eq!(parts[0].data.len(), styp.len() + part0.len());
        assert!((parts[0].duration_secs - 0.100).abs() < 1e-6);
        assert!(parts[0].independent);

        // Part 1 uses trex default_sample_duration and is non-independent
        assert_eq!(parts[1].data.len(), part1.len());
        assert!((parts[1].duration_secs - (10_500.0 / 90_000.0)).abs() < 1e-6);
        assert!(!parts[1].independent);

        // Concatenation of emitted parts equals exact original segment bytes
        let mut rejoined = Vec::new();
        for p in &parts {
            rejoined.extend_from_slice(&p.data);
        }
        assert_eq!(rejoined, stream);
    }

    #[test]
    fn never_emits_truncated_tail_and_rejects_corrupt_box_headers() {
        let init = parse_init_segment(&build_synthetic_init_segment());
        let part0 = build_synthetic_moof_mdat(1, &[1500; 6], false, true, 128);
        // Truncate the last 20 bytes of mdat
        let truncated = &part0[..part0.len() - 20];

        let mut splitter = CmafChunkSplitter::new();
        let got = splitter.push(truncated, &init).unwrap();
        assert!(got.is_empty(), "must never emit incomplete mdat");
        assert!(splitter.has_unemitted_bytes());

        // Oversized bogus box length rejected safely
        let mut bad = CmafChunkSplitter::new();
        let bogus = [0x7F, 0xFF, 0xFF, 0xFF, b'm', b'o', b'o', b'f'];
        assert!(matches!(
            bad.push(&bogus, &init),
            Err(SplitError::BoxTooLarge(_))
        ));
    }

    #[test]
    fn eligibility_accepts_clean_cmaf_and_rejects_mpegts_ads_and_endlist() {
        let base_url = "https://video-weaver.sjc05.hls.ttvnw.net/v1/playlist/abc.m3u8";
        let cmaf = "\
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:500
#EXT-X-MAP:URI=\"https://video-edge-abc.ttvnw.net/v1/segment/init.mp4\"
#EXT-X-PROGRAM-DATE-TIME:2027-01-01T20:00:00.000Z
#EXTINF:2.000,live
https://video-edge-abc.ttvnw.net/v1/segment/500.mp4
#EXT-X-TWITCH-PREFETCH:https://video-edge-abc.ttvnw.net/v1/segment/501.mp4";

        let parsed = parse_upstream_media(cmaf, base_url);
        assert!(is_ll_origin_eligible(&parsed, false));
        assert!(!is_ll_origin_eligible(&parsed, true), "must reject when ads detected");

        // MPEG-TS (no EXT-X-MAP) -> ineligible
        let ts_playlist = cmaf.replace(
            "#EXT-X-MAP:URI=\"https://video-edge-abc.ttvnw.net/v1/segment/init.mp4\"\n",
            "",
        );
        let parsed_ts = parse_upstream_media(&ts_playlist, base_url);
        assert!(!is_ll_origin_eligible(&parsed_ts, false));

        // Ended stream (#EXT-X-ENDLIST) -> ineligible
        let ended = format!("{}\n#EXT-X-ENDLIST", cmaf);
        let parsed_ended = parse_upstream_media(&ended, base_url);
        assert!(!is_ll_origin_eligible(&parsed_ended, false));

        // SSRF bad host in prefetch -> ineligible
        let ssrf = cmaf.replace(
            "https://video-edge-abc.ttvnw.net/v1/segment/501.mp4",
            "http://169.254.169.254/latest/meta-data",
        );
        let parsed_ssrf = parse_upstream_media(&ssrf, base_url);
        assert!(!is_ll_origin_eligible(&parsed_ssrf, false));
    }

    #[test]
    fn renders_valid_ll_hls_playlist_with_held_parts_only_and_blocking_invariants() {
        let mut inner = OriginInner {
            stream_key: "deadbeef12345678".to_string(),
            channel: "testchan".to_string(),
            upstream_url: "https://video-weaver.hls.ttvnw.net/v1/playlist/x.m3u8".to_string(),
            status: OriginStatus::Active,
            map_uri: "https://video-edge.ttvnw.net/v1/segment/init.mp4".to_string(),
            init_info: InitSegmentInfo::default(),
            init_loaded: true,
            independent_segments: true,
            discontinuity_sequence: 0,
            endlist: false,
            segments: VecDeque::new(),
            max_segments: 5,
            last_access: Instant::now(),
            known_targets: BTreeMap::new(),
            latest_complete_msn: 101,
        };

        // 0 complete segments -> must return None
        assert!(inner.render_ll_playlist("http://127.0.0.1:14280").is_none());

        // Add 1 complete backfilled segment (MSN 101) + 1 in-progress segment (MSN 102, 2 parts)
        inner.segments.push_back(StoredSegment {
            msn: 101,
            pdt: None,
            parts: Vec::new(),
            complete: true,
            duration: 2.0,
            discontinuity: false,
            upstream_uri: "https://video-edge.ttvnw.net/v1/segment/101.mp4".to_string(),
            total_bytes: 0,
        });
        inner.segments.push_back(StoredSegment {
            msn: 102,
            pdt: None,
            parts: vec![
                StoredPart {
                    data: Bytes::from_static(b"part0"),
                    duration: 0.105,
                    independent: true,
                },
                StoredPart {
                    data: Bytes::from_static(b"part1"),
                    duration: 0.105,
                    independent: false,
                },
            ],
            complete: false,
            duration: 0.210,
            discontinuity: false,
            upstream_uri: "https://video-edge.ttvnw.net/v1/segment/102.mp4".to_string(),
            total_bytes: 10,
        });

        let m3u8 = inner
            .render_ll_playlist("http://127.0.0.1:14280")
            .expect("valid LL playlist");

        assert!(m3u8.contains("#EXT-X-VERSION:9"));
        assert!(m3u8.contains("#EXT-X-TARGETDURATION:2"));
        assert!(m3u8.contains("#EXT-X-PART-INF:PART-TARGET=0.667"));
        assert!(m3u8.contains("#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=2.001"));
        assert!(m3u8.contains("#EXT-X-MEDIA-SEQUENCE:101"));
        assert!(m3u8.contains("#EXT-X-MAP:URI=\"https://video-edge.ttvnw.net/v1/segment/init.mp4\""));
        assert!(m3u8.contains("https://video-edge.ttvnw.net/v1/segment/101.mp4"));
        assert!(m3u8.contains(
            "#EXT-X-PART:DURATION=0.10500,URI=\"http://127.0.0.1:14280/api/hls/ll/deadbeef12345678/part/102/0\",INDEPENDENT=YES"
        ));
        assert!(m3u8.contains(
            "#EXT-X-PART:DURATION=0.10500,URI=\"http://127.0.0.1:14280/api/hls/ll/deadbeef12345678/part/102/1\""
        ));
        assert!(!m3u8.contains("part/102/2"), "must never advertise unheld parts");
        assert!(!m3u8.contains("/seg/102"), "must never emit EXTINF for incomplete segment");

        // Blocking reload checks (RFC 8216bis §6.2.5.2)
        assert!(inner.satisfies_blocking_request(102, Some(1)));
        assert!(!inner.satisfies_blocking_request(102, Some(2)));
        assert!(!inner.satisfies_blocking_request(103, Some(0)));

        // Finalizing MSN 102 immediately satisfies waiters asking for part 2 of MSN 102!
        inner.segments.back_mut().unwrap().complete = true;
        assert!(inner.satisfies_blocking_request(102, Some(2)));
        assert!(!inner.satisfies_blocking_request(103, Some(0)));
    }
}
