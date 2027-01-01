import { describe, expect, it } from "vitest";
import { parseTwitchEmoteTag, tokenizeChatMessage } from "../src/api/emotes";
import { parseIrcLine, parseIrcNotice } from "../src/api/twitchChat";
import type { EmoteItem } from "../src/types";

describe("Twitch IRC parser", () => {
  it("parses PRIVMSG with badges, color, display-name, and emotes tag", () => {
    const raw =
      "@badge-info=;badges=moderator/1,subscriber/12;color=#3ECF8E;display-name=BentoMod;emotes=25:6-10;id=abc-123 :bentomod!bentomod@bentomod.tmi.twitch.tv PRIVMSG #jynxzi :hello Kappa world";
    const parsed = parseIrcLine(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.displayName).toBe("BentoMod");
    expect(parsed?.color).toBe("#3ECF8E");
    expect(parsed?.badges).toEqual(["moderator", "subscriber"]);
    expect(parsed?.emotesTag).toBe("25:6-10");
    expect(parsed?.text).toBe("hello Kappa world");
    expect(parsed?.isAction).toBe(false);
  });

  it("parses /me ACTION messages cleanly", () => {
    const raw =
      "@display-name=Viewer1;id=act-1 :viewer1!v@v.tmi.twitch.tv PRIVMSG #lirik :\x01ACTION grabs popcorn\x01";
    const parsed = parseIrcLine(raw);
    expect(parsed?.isAction).toBe(true);
    expect(parsed?.text).toBe("grabs popcorn");
  });

  it("detects Login authentication failed NOTICE and channel moderation NOTICE", () => {
    const authFail = parseIrcNotice(":tmi.twitch.tv NOTICE * :Login authentication failed");
    expect(authFail).not.toBeNull();
    expect(authFail?.isAuthFailure).toBe(true);

    const followersOnly = parseIrcNotice(
      "@msg-id=msg_followersonly :tmi.twitch.tv NOTICE #quin69 :This room is in followers-only mode."
    );
    expect(followersOnly).not.toBeNull();
    expect(followersOnly?.isAuthFailure).toBe(false);
    expect(followersOnly?.msgId).toBe("msg_followersonly");
    expect(followersOnly?.text).toBe("This room is in followers-only mode.");
  });
});

describe("Emote tokenizer", () => {
  it("combines Twitch native emotes and 7TV/BTTV third-party emotes accurately", () => {
    const ranges = parseTwitchEmoteTag("25:0-4");
    expect(ranges).toEqual([{ id: "25", start: 0, end: 4 }]);

    const thirdParty = new Map<string, EmoteItem>([
      [
        "KEKW",
        {
          code: "KEKW",
          url: "https://cdn.7tv.app/emote/test/2x.webp",
          provider: "7tv",
          animated: false,
          zero_width: false,
        },
      ],
    ]);

    const segs = tokenizeChatMessage("Kappa nice play KEKW !", "25:0-4", thirdParty);
    expect(segs).toHaveLength(4);
    expect(segs[0]).toMatchObject({ type: "emote", code: "Kappa", provider: "twitch" });
    expect(segs[1]).toEqual({ type: "text", text: " nice play " });
    expect(segs[2]).toMatchObject({ type: "emote", code: "KEKW", provider: "7tv" });
    expect(segs[3]).toEqual({ type: "text", text: " !" });
  });
});
