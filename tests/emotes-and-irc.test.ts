import { describe, expect, it, vi } from "vitest";
import { parseTwitchEmoteTag, tokenizeChatMessage } from "../src/api/emotes";
import { parseIrcLine, parseIrcNotice, TwitchChatHub, type ChatMessage } from "../src/api/twitchChat";
import type { EmoteItem } from "../src/types";

describe("Twitch IRC parser", () => {
  it("parses PRIVMSG with badges, color, display-name, channel, and emotes tag", () => {
    const raw =
      "@badge-info=;badges=moderator/1,subscriber/12;color=#3ECF8E;display-name=BentoMod;emotes=25:6-10;id=abc-123 :bentomod!bentomod@bentomod.tmi.twitch.tv PRIVMSG #jynxzi :hello Kappa world";
    const parsed = parseIrcLine(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.channel).toBe("jynxzi");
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

  it("parses Watch Streak USERNOTICE milestones and resubs", () => {
    const streakRaw =
      "@badges=subscriber/6;color=#E85D4A;display-name=StreakFan;id=ws-1;login=streakfan;msg-id=viewermilestone;msg-param-category=watch-streak;msg-param-copoReward=450;msg-param-value=5;system-msg=StreakFan\\swatched\\s5\\sconsecutive\\sstreams\\sand\\ssparked\\sa\\swatch\\sstreak! :tmi.twitch.tv USERNOTICE #caedrel :Let's gooo!";
    const parsed = parseIrcLine(streakRaw);
    expect(parsed).not.toBeNull();
    expect(parsed?.channel).toBe("caedrel");
    expect(parsed?.highlight).toBe("watch-streak");
    expect(parsed?.highlightLabel).toBe("5-Stream Watch Streak");
    expect(parsed?.systemSubtitle).toContain("5 consecutive streams");
    expect(parsed?.text).toBe("Let's gooo!");

    const resubRaw =
      "@display-name=SubFan;id=sub-1;login=subfan;msg-id=resub;system-msg=SubFan\\ssubscribed\\sat\\sTier\\s1. :tmi.twitch.tv USERNOTICE #caedrel :Love the stream";
    const resub = parseIrcLine(resubRaw);
    expect(resub?.highlight).toBe("sub");
    expect(resub?.highlightLabel).toBe("Resubscribed");
    expect(resub?.systemSubtitle).toBe("SubFan subscribed at Tier 1.");
  });

  it("parses Highlighted Messages and Channel Points Custom Reward redemptions", () => {
    const highlightedRaw =
      "@display-name=BigFan;id=hl-1;msg-id=highlighted-message :bigfan!b@b.tmi.twitch.tv PRIVMSG #lirik :Look at me!";
    const hl = parseIrcLine(highlightedRaw);
    expect(hl?.highlight).toBe("highlighted-message");
    expect(hl?.highlightLabel).toBe("Highlighted Message");

    const rewardRaw =
      "@custom-reward-id=reward-uuid-42;display-name=HydrateGuy;id=rw-1 :hydrateguy!h@h.tmi.twitch.tv PRIVMSG #lirik :Drink water!";
    const rw = parseIrcLine(rewardRaw);
    expect(rw?.highlight).toBe("reward");
    expect(rw?.customRewardId).toBe("reward-uuid-42");
    expect(rw?.text).toBe("Drink water!");
  });

  it("parses reply thread metadata and historical backfill tags", () => {
    const raw =
      "@display-name=Responder;historical=1;id=rep-99;reply-parent-display-name=OriginalUser;reply-parent-msg-body=what\\sgame\\sis\\sthis?;reply-parent-msg-id=orig-42;tmi-sent-ts=1767200000000 :responder!r@r.tmi.twitch.tv PRIVMSG #quin69 :@OriginalUser Path of Exile 2";
    const parsed = parseIrcLine(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.isHistorical).toBe(true);
    expect(parsed?.timestamp).toBe(1767200000000);
    expect(parsed?.replyParentMsgId).toBe("orig-42");
    expect(parsed?.replyParentDisplayName).toBe("OriginalUser");
    expect(parsed?.replyParentMsgBody).toBe("what game is this?");
    expect(parsed?.text).toBe("@OriginalUser Path of Exile 2");
  });
});

describe("TwitchChatHub multi-channel buffering", () => {
  it("captures background Bento channel messages silently without firing focused UI renders, and tracks catch-up dividers", () => {
    const deliveries: Array<{ channel: string; msgs: ChatMessage[]; dividerId: string | null }> =
      [];
    const onStateChange = vi.fn();

    const hub = new TwitchChatHub({
      maxMessagesPerChannel: 10,
      onFocusedMessages: (channel, msgs, dividerId) => {
        deliveries.push({ channel, msgs, dividerId });
      },
      onStateChange,
    });

    hub.setChannels(["lucygoose", "theburntpeanut"]);
    hub.setFocusedChannel("lucygoose");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].channel).toBe("lucygoose");

    // Messages arrive on focused channel #lucygoose
    hub.ingestRawFrame(
      "@display-name=Alice;id=lg-1 :alice!a@a.tmi.twitch.tv PRIVMSG #lucygoose :hi lucy"
    );
    expect(deliveries).toHaveLength(2);

    // Messages arrive on background channel #theburntpeanut — MUST NOT trigger UI flush
    hub.ingestRawFrame(
      "@display-name=Bob;id=bp-1 :bob!b@b.tmi.twitch.tv PRIVMSG #theburntpeanut :peanut clutch!"
    );
    hub.ingestRawFrame(
      "@display-name=Cara;id=bp-2 :cara!c@c.tmi.twitch.tv PRIVMSG #theburntpeanut :insane raid"
    );
    expect(deliveries).toHaveLength(2);
    expect(hub.getUnreadCount("theburntpeanut")).toBe(2);

    // Switch focus to #theburntpeanut — immediately delivers captured background messages
    hub.setFocusedChannel("theburntpeanut");
    expect(deliveries).toHaveLength(3);
    expect(deliveries[2].channel).toBe("theburntpeanut");
    expect(deliveries[2].msgs.map((m) => m.id)).toContain("bp-1");
    expect(deliveries[2].msgs.map((m) => m.id)).toContain("bp-2");
    expect(hub.getUnreadCount("theburntpeanut")).toBe(0);

    // While viewing #theburntpeanut, a new message arrives in #lucygoose
    hub.ingestRawFrame(
      "@display-name=Dan;id=lg-2 :dan!d@d.tmi.twitch.tv PRIVMSG #lucygoose :missed this while away"
    );
    expect(deliveries).toHaveLength(3);

    // Switching back to #lucygoose sets the catch-up divider right after lg-1
    hub.setFocusedChannel("lucygoose");
    expect(deliveries).toHaveLength(4);
    expect(deliveries[3].dividerId).toBe("lg-1");
    expect(deliveries[3].msgs.map((m) => m.id)).toContain("lg-2");

    // Closing #theburntpeanut frees its buffer and drops subsequent messages for it
    hub.setChannels(["lucygoose"]);
    expect(hub.getMessages("theburntpeanut")).toHaveLength(0);
    hub.ingestRawFrame(
      "@display-name=Eve;id=bp-3 :eve!e@e.tmi.twitch.tv PRIVMSG #theburntpeanut :ignored after close"
    );
    expect(hub.getMessages("theburntpeanut")).toHaveLength(0);

    hub.disconnect();
  });

  it("prepends historical backfill frames chronologically after join banner and deduplicates live IDs", () => {
    const deliveries: ChatMessage[][] = [];
    const hub = new TwitchChatHub({
      maxMessagesPerChannel: 20,
      onFocusedMessages: (_ch, msgs) => deliveries.push(msgs),
      onStateChange: () => {},
    });

    hub.setChannels(["quin69"]);
    hub.setFocusedChannel("quin69");

    // One live message arrives before backfill completes
    hub.ingestRawFrame(
      "@display-name=LiveViewer;id=live-1 :liveviewer!l@l.tmi.twitch.tv PRIVMSG #quin69 :just arrived"
    );

    const inserted = hub.prependHistoricalFrames("quin69", [
      "@display-name=Old1;historical=1;id=hist-1 :old1!o@o.tmi.twitch.tv PRIVMSG #quin69 :earlier 1",
      "@display-name=Old2;historical=1;id=hist-2 :old2!o@o.tmi.twitch.tv PRIVMSG #quin69 :earlier 2",
      "@display-name=DupLive;historical=1;id=live-1 :liveviewer!l@l.tmi.twitch.tv PRIVMSG #quin69 :duplicate",
    ]);

    expect(inserted).toBe(2);
    const msgs = hub.getMessages("quin69");
    expect(msgs[0].isSystem).toBe(true);
    expect(msgs.slice(1).map((m) => m.id)).toEqual(["hist-1", "hist-2", "live-1"]);
    expect(msgs[1].isHistorical).toBe(true);
    expect(msgs[3].isHistorical).toBeUndefined();
    expect(hub.getUnreadCount("quin69")).toBe(0);
    hub.disconnect();
  });

  it("caps per-channel buffers to bound memory under high chat volume", () => {
    const hub = new TwitchChatHub({
      maxMessagesPerChannel: 5,
      onFocusedMessages: () => {},
      onStateChange: () => {},
    });
    hub.setChannels(["caedrel"]);
    for (let i = 1; i <= 60; i++) {
      hub.ingestRawFrame(
        `@display-name=U${i};id=m-${i} :u${i}!u@u.tmi.twitch.tv PRIVMSG #caedrel :msg ${i}`
      );
    }
    const msgs = hub.getMessages("caedrel");
    expect(msgs).toHaveLength(5);
    expect(msgs[0].id).toBe("m-56");
    expect(msgs[4].id).toBe("m-60");
    hub.disconnect();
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

  it("stacks 7TV/BTTV zero-width emotes onto the preceding emote across spaces", () => {
    const thirdParty = new Map<string, EmoteItem>([
      [
        "catJAM",
        {
          code: "catJAM",
          url: "https://cdn.7tv.app/emote/catjam/2x.webp",
          provider: "7tv",
          animated: true,
          zero_width: false,
        },
      ],
      [
        "RainTime",
        {
          code: "RainTime",
          url: "https://cdn.7tv.app/emote/raintime/2x.webp",
          provider: "7tv",
          animated: true,
          zero_width: true,
        },
      ],
      [
        "cvHazmat",
        {
          code: "cvHazmat",
          url: "https://cdn.betterttv.net/emote/cvhazmat/2x",
          provider: "bttv",
          animated: false,
          zero_width: true,
        },
      ],
    ]);

    const segs = tokenizeChatMessage("catJAM RainTime cvHazmat vibe", undefined, thirdParty);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toMatchObject({
      type: "emote",
      code: "catJAM",
      overlays: [
        { code: "RainTime", provider: "7tv" },
        { code: "cvHazmat", provider: "bttv" },
      ],
    });
    expect(segs[1]).toEqual({ type: "text", text: " vibe" });

    // Leading zero-width emote with no base emote stays visible standalone
    const standalone = tokenizeChatMessage("RainTime solo", undefined, thirdParty);
    expect(standalone[0]).toMatchObject({ type: "emote", code: "RainTime", zeroWidth: true });
  });
});
