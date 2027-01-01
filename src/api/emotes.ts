import type { EmoteItem } from "../types";

export interface TwitchEmoteRange {
  id: string;
  start: number;
  end: number;
}

export interface EmoteOverlay {
  code: string;
  url: string;
  provider: string;
}

export type MessageSegment =
  | { type: "text"; text: string }
  | {
      type: "emote";
      code: string;
      url: string;
      provider: string;
      zeroWidth?: boolean;
      overlays?: EmoteOverlay[];
    };

/**
 * Parses Twitch IRC `emotes=` tag format: `25:0-4,12-16/1902:6-10`
 */
export function parseTwitchEmoteTag(tagValue: string | undefined): TwitchEmoteRange[] {
  if (!tagValue) return [];
  const ranges: TwitchEmoteRange[] = [];
  for (const part of tagValue.split("/")) {
    const [id, positions] = part.split(":");
    if (!id || !positions) continue;
    for (const span of positions.split(",")) {
      const [s, e] = span.split("-").map(Number);
      if (!Number.isNaN(s) && !Number.isNaN(e) && e >= s) {
        ranges.push({ id, start: s, end: e });
      }
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

/**
 * Tokenizes a chat message into text + native Twitch + 7TV/BTTV/FFZ emote segments,
 * stacking 7TV/BTTV zero-width modifiers directly onto their preceding emote.
 * Uses Unicode code point indexing to stay aligned with Twitch IRC emote offsets.
 */
export function tokenizeChatMessage(
  text: string,
  twitchEmotesTag: string | undefined,
  thirdPartyMap: Map<string, EmoteItem>
): MessageSegment[] {
  const chars = Array.from(text);
  const nativeRanges = parseTwitchEmoteTag(twitchEmotesTag);
  const segments: MessageSegment[] = [];

  const pushTextWithThirdParty = (chunk: string) => {
    if (!chunk) return;
    const words = chunk.split(/(\s+)/);
    let textAcc = "";
    for (const token of words) {
      if (!token) continue;
      const match = !/^\s+$/.test(token) ? thirdPartyMap.get(token) : undefined;
      if (match) {
        if (textAcc) {
          segments.push({ type: "text", text: textAcc });
          textAcc = "";
        }
        segments.push({
          type: "emote",
          code: match.code,
          url: match.url,
          provider: match.provider,
          zeroWidth: match.zero_width,
        });
      } else {
        textAcc += token;
      }
    }
    if (textAcc) {
      segments.push({ type: "text", text: textAcc });
    }
  };

  let cursor = 0;
  for (const range of nativeRanges) {
    if (range.start < cursor || range.end >= chars.length) continue;
    if (range.start > cursor) {
      pushTextWithThirdParty(chars.slice(cursor, range.start).join(""));
    }
    const code = chars.slice(range.start, range.end + 1).join("");
    segments.push({
      type: "emote",
      code,
      url: `https://static-cdn.jtvnw.net/emoticons/v2/${range.id}/default/dark/2.0`,
      provider: "twitch",
    });
    cursor = range.end + 1;
  }

  if (cursor < chars.length) {
    pushTextWithThirdParty(chars.slice(cursor).join(""));
  }

  // Coalesce zero-width emotes onto the immediately preceding emote (consuming separating spaces)
  const merged: MessageSegment[] = [];
  for (const seg of segments) {
    if (seg.type === "emote" && seg.zeroWidth) {
      const last = merged[merged.length - 1];
      const prev = merged[merged.length - 2];
      if (last && last.type === "emote") {
        last.overlays = [...(last.overlays ?? []), { code: seg.code, url: seg.url, provider: seg.provider }];
        continue;
      }
      if (last && last.type === "text" && /^\s+$/.test(last.text) && prev && prev.type === "emote") {
        merged.pop();
        prev.overlays = [...(prev.overlays ?? []), { code: seg.code, url: seg.url, provider: seg.provider }];
        continue;
      }
    }
    merged.push(seg);
  }

  return merged;
}
