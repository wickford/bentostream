import { describe, expect, it } from "vitest";
import {
  TwitchChatHub,
  emptyRoomState,
  parseRoomStateLine,
  type RoomState,
} from "../src/api/twitchChat";
import { parsePubSubRaidMessage } from "../src/api/twitchRaids";
import {
  pickAutoSwitchCandidate,
  shouldNotifyForChannel,
} from "../src/utils/notifications";
import type { ChannelStatus, FolderStore } from "../src/types";

describe("IRC ROOMSTATE parsing & TwitchChatHub mode tracking", () => {
  it("parses full ROOMSTATE join frames and merges live single-tag deltas", () => {
    const full =
      "@emote-only=0;followers-only=10;r9k=1;room-id=12345;slow=30;subs-only=1 :tmi.twitch.tv ROOMSTATE #caedrel";
    const parsed = parseRoomStateLine(full);
    expect(parsed).toEqual({
      channel: "caedrel",
      patch: {
        emoteOnly: false,
        followersOnlyMinutes: 10,
        r9k: true,
        roomId: "12345",
        slowSeconds: 30,
        subsOnly: true,
      },
    });

    const delta = "@slow=0 :tmi.twitch.tv ROOMSTATE #caedrel";
    expect(parseRoomStateLine(delta)).toEqual({
      channel: "caedrel",
      patch: { slowSeconds: 0 },
    });

    const followersOff = "@followers-only=-1 :tmi.twitch.tv ROOMSTATE #caedrel";
    expect(parseRoomStateLine(followersOff)).toEqual({
      channel: "caedrel",
      patch: { followersOnlyMinutes: null },
    });
  });

  it("tracks independent room modes per channel in TwitchChatHub and emits on focus switch", () => {
    const events: Array<{ channel: string; state: RoomState }> = [];
    const hub = new TwitchChatHub({
      onFocusedMessages: () => {},
      onStateChange: () => {},
      onRoomStateChange: (channel, state) => {
        events.push({ channel, state });
      },
    });

    hub.setChannels(["caedrel", "shroud"]);
    hub.setFocusedChannel("caedrel");

    hub.ingestRawFrame(
      "@emote-only=0;followers-only=-1;r9k=0;slow=15;subs-only=1 :tmi.twitch.tv ROOMSTATE #caedrel"
    );
    expect(events[events.length - 1]).toEqual({
      channel: "caedrel",
      state: {
        ...emptyRoomState(),
        slowSeconds: 15,
        subsOnly: true,
      },
    });

    // Background channel receives emote-only mode while unfocused
    hub.ingestRawFrame(
      "@emote-only=1;followers-only=0;r9k=0;slow=0;subs-only=0 :tmi.twitch.tv ROOMSTATE #shroud"
    );
    // Focused channel state should not be overwritten by background channel
    expect(events[events.length - 1].channel).toBe("caedrel");

    // Partial delta clears slow mode on caedrel while preserving subsOnly
    hub.ingestRawFrame("@slow=0 :tmi.twitch.tv ROOMSTATE #caedrel");
    expect(events[events.length - 1].state.subsOnly).toBe(true);
    expect(events[events.length - 1].state.slowSeconds).toBe(0);

    // Switching focus to shroud immediately emits shroud's saved room state
    hub.setFocusedChannel("shroud");
    expect(events[events.length - 1]).toEqual({
      channel: "shroud",
      state: {
        ...emptyRoomState(),
        emoteOnly: true,
        followersOnlyMinutes: 0,
      },
    });

    hub.disconnect();
  });
});

describe("Outgoing Twitch PubSub raid detection", () => {
  it("parses raid_go_v2 events and upgrades 70px avatars to 300px", () => {
    const frame = JSON.stringify({
      type: "MESSAGE",
      data: {
        topic: "raid.111",
        message: JSON.stringify({
          type: "raid_go_v2",
          raid: {
            id: "raid-abc",
            source_id: "111",
            target_id: "222",
            target_login: "Lirik",
            target_display_name: "LIRIK",
            target_profile_image: "https://static-cdn.jtvnw.net/avatar-70x70.png",
            target_stream_name: "Sub Sunday!",
            viewer_count: 8420,
          },
        }),
      },
    });

    const parsed = parsePubSubRaidMessage(frame);
    expect(parsed).toEqual({
      raidId: "raid-abc",
      sourceChannelId: "111",
      targetChannelId: "222",
      targetLogin: "lirik",
      targetDisplayName: "LIRIK",
      targetAvatarUrl: "https://static-cdn.jtvnw.net/avatar-300x300.png",
      targetTitle: "Sub Sunday!",
      viewerCount: 8420,
    });
  });

  it("ignores raid_update_v2 countdown frames before the raid actually launches", () => {
    const frame = JSON.stringify({
      type: "MESSAGE",
      data: {
        topic: "raid.111",
        message: JSON.stringify({
          type: "raid_update_v2",
          raid: { id: "raid-abc", source_id: "111", target_login: "lirik" },
        }),
      },
    });
    expect(parsePubSubRaidMessage(frame)).toBeNull();
  });
});

describe("Live notification folder filtering & offline auto-switch selection", () => {
  const store: FolderStore = {
    version: 1,
    folders: [
      {
        id: "fps",
        name: "FPS",
        color: "vermilion",
        collapsed: false,
        order: 0,
        channels: ["shroud", "tarik", "tenz"],
      },
      {
        id: "variety",
        name: "Variety",
        color: "matcha",
        collapsed: false,
        order: 1,
        channels: ["lirik", "sodapoppin"],
      },
    ],
    unfiled_channels: ["caedrel"],
    pinned_channels: [],
    show_offline: true,
    updated_at: "2027-01-01T00:00:00Z",
  };

  const makeCh = (login: string, live: boolean, viewers: number): ChannelStatus => ({
    id: login,
    login,
    display_name: login,
    profile_image_url: null,
    description: null,
    is_live: live,
    stream: live
      ? {
          id: `s-${login}`,
          title: "Live",
          viewers_count: viewers,
          started_at: "2027-01-01T00:00:00Z",
          game_name: "Valorant",
          preview_image_url: null,
        }
      : null,
  });

  it("respects empty (all) and folder-scoped notification filters", () => {
    expect(shouldNotifyForChannel(store, [], "shroud")).toBe(true);
    expect(shouldNotifyForChannel(store, [], "caedrel")).toBe(true);
    expect(shouldNotifyForChannel(store, ["fps"], "tarik")).toBe(true);
    expect(shouldNotifyForChannel(store, ["fps"], "lirik")).toBe(false);
    expect(shouldNotifyForChannel(store, ["__unfiled__"], "caedrel")).toBe(true);
  });

  it("prefers highest-viewer live streamer in the same folder before global fallback, excluding open streams", () => {
    const channelMap: Record<string, ChannelStatus> = {
      shroud: makeCh("shroud", false, 0),
      tarik: makeCh("tarik", true, 22000),
      tenz: makeCh("tenz", true, 18000),
      lirik: makeCh("lirik", true, 35000),
      caedrel: makeCh("caedrel", true, 40000),
    };

    // Same folder (FPS) beats higher-viewer channel in another folder (lirik/caedrel)
    const first = pickAutoSwitchCandidate("shroud", store, channelMap, ["shroud"]);
    expect(first?.login).toBe("tarik");

    // If tarik is already open in Bento view, pick next live in FPS (tenz)
    const second = pickAutoSwitchCandidate("shroud", store, channelMap, ["shroud", "tarik"]);
    expect(second?.login).toBe("tenz");

    // If all other FPS channels are already open/offline, fall back to top tracked live (caedrel)
    const fallback = pickAutoSwitchCandidate("shroud", store, channelMap, [
      "shroud",
      "tarik",
      "tenz",
    ]);
    expect(fallback?.login).toBe("caedrel");
  });
});
