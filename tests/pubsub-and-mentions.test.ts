import { describe, expect, it } from "vitest";
import { TwitchChatHub, messageMentionsUser } from "../src/api/twitchChat";
import { parsePubSubFrame } from "../src/api/twitchPubSub";

function wrapPubSub(topic: string, messageObj: unknown): string {
  return JSON.stringify({
    type: "MESSAGE",
    data: {
      topic,
      message: JSON.stringify(messageObj),
    },
  });
}

describe("Unified Twitch PubSub frame parser", () => {
  it("parses community-points-user-v1 claim-available, points-earned, and points-spent", () => {
    const claimFrame = wrapPubSub("community-points-user-v1.9901", {
      type: "claim-available",
      data: {
        claim: {
          id: "claim-abc-123",
          channel_id: "445566",
          point_gain: { total_points: 50, baseline_points: 50, reason_code: "CLAIM" },
        },
      },
    });
    expect(parsePubSubFrame(claimFrame)).toEqual({
      kind: "claim-available",
      channelId: "445566",
      claimId: "claim-abc-123",
      points: 50,
    });

    const earnedFrame = wrapPubSub("community-points-user-v1.9901", {
      type: "points-earned",
      data: {
        timestamp: "2027-01-01T12:00:00Z",
        channel_id: "445566",
        point_gain: { total_points: 250, reason_code: "RAID" },
        balance: { channel_id: "445566", balance: 12750 },
      },
    });
    expect(parsePubSubFrame(earnedFrame)).toEqual({
      kind: "points-earned",
      channelId: "445566",
      pointsEarned: 250,
      reasonCode: "RAID",
      newBalance: 12750,
      timestamp: "2027-01-01T12:00:00Z",
    });

    const spentFrame = wrapPubSub("community-points-user-v1.9901", {
      type: "points-spent",
      data: {
        timestamp: "2027-01-01T12:05:00Z",
        balance: { channel_id: "445566", balance: 12250 },
      },
    });
    expect(parsePubSubFrame(spentFrame)).toEqual({
      kind: "points-spent",
      channelId: "445566",
      newBalance: 12250,
      timestamp: "2027-01-01T12:05:00Z",
    });
  });

  it("parses video-playback-by-id stream-up, stream-down, and viewcount", () => {
    const up = parsePubSubFrame(
      wrapPubSub("video-playback-by-id.778899", { type: "stream-up", server_time: 1735732800 })
    );
    expect(up).toEqual({ kind: "stream-up", channelId: "778899", serverTime: 1735732800 });

    const down = parsePubSubFrame(
      wrapPubSub("video-playback-by-id.778899", { type: "stream-down", server_time: 1735736400 })
    );
    expect(down).toEqual({ kind: "stream-down", channelId: "778899", serverTime: 1735736400 });

    const vc = parsePubSubFrame(
      wrapPubSub("video-playback-by-id.778899", { type: "viewcount", viewers: 14820 })
    );
    expect(vc).toEqual({ kind: "viewcount", channelId: "778899", viewers: 14820 });
  });

  it("parses raid_update_v2 (early JoinRaid) and raid_go_v2 (switch countdown)", () => {
    const payload = {
      id: "raid-999",
      source_id: "111",
      target_id: "222",
      target_login: "Caedrel",
      target_display_name: "Caedrel",
      viewer_count: 4200,
    };
    const upd = parsePubSubFrame(wrapPubSub("raid.111", { type: "raid_update_v2", raid: payload }));
    expect(upd?.kind).toBe("raid-update");
    if (upd?.kind === "raid-update") {
      expect(upd.raid.raidId).toBe("raid-999");
      expect(upd.raid.targetLogin).toBe("caedrel");
    }

    const go = parsePubSubFrame(wrapPubSub("raid.111", { type: "raid_go_v2", raid: payload }));
    expect(go?.kind).toBe("raid-go");
  });

  it("normalizes predictions-channel-v1 with odds and percentages, plus predictions-user-v1 results", () => {
    const predFrame = wrapPubSub("predictions-channel-v1.555", {
      type: "event-created",
      data: {
        event: {
          id: "evt-1",
          channel_id: "555",
          title: "Win next game?",
          status: "ACTIVE",
          created_at: "2027-01-01T12:00:00Z",
          prediction_window_seconds: 120,
          outcomes: [
            { id: "out-a", title: "YES", color: "BLUE", total_points: 7500, total_users: 30 },
            { id: "out-b", title: "NO", color: "PINK", total_points: 2500, total_users: 10 },
          ],
        },
      },
    });
    const parsed = parsePubSubFrame(predFrame);
    expect(parsed?.kind).toBe("prediction-event");
    if (parsed?.kind === "prediction-event") {
      expect(parsed.prediction.totalPoints).toBe(10000);
      expect(parsed.prediction.outcomes[0].percentage).toBe(75);
      expect(parsed.prediction.outcomes[0].odds).toBe(1.33);
      expect(parsed.prediction.outcomes[1].percentage).toBe(25);
      expect(parsed.prediction.outcomes[1].odds).toBe(4);
    }

    const resultFrame = wrapPubSub("predictions-user-v1.9901", {
      type: "prediction-result",
      data: {
        prediction: {
          event_id: "evt-1",
          channel_id: "555",
          outcome_id: "out-b",
          points: 500,
          result: { type: "WIN", points_won: 2000 },
        },
      },
    });
    expect(parsePubSubFrame(resultFrame)).toEqual({
      kind: "prediction-result",
      eventId: "evt-1",
      channelId: "555",
      outcomeId: "out-b",
      resultType: "WIN",
      pointsWon: 2000,
      pointsPlaced: 500,
    });
  });

  it("parses community-moments-channel-v1 and community-points-channel-v1 goals", () => {
    const moment = parsePubSubFrame(
      wrapPubSub("community-moments-channel-v1.888", {
        type: "active",
        data: { moment_id: "mom-42" },
      })
    );
    expect(moment).toEqual({ kind: "moment-active", channelId: "888", momentId: "mom-42" });

    const goal = parsePubSubFrame(
      wrapPubSub("community-points-channel-v1.888", {
        type: "community-goal-updated",
        data: {
          community_goal: {
            id: "goal-7",
            title: "24h Subathon",
            is_in_stock: true,
            points_contributed: 25000,
            goal_amount: 100000,
            per_stream_maximum_user_contribution: 5000,
            status: "STARTED",
          },
        },
      })
    );
    expect(goal?.kind).toBe("community-goal");
    if (goal?.kind === "community-goal") {
      expect(goal.action).toBe("updated");
      expect(goal.goal.points_contributed).toBe(25000);
      expect(goal.goal.amount_needed).toBe(100000);
    }
  });
});

describe("Background @mention detection in TwitchChatHub", () => {
  it("matches exact word-boundary mentions while ignoring self, substrings, and historical lines", () => {
    const base = {
      id: "m1",
      channel: "tarik",
      username: "viewer1",
      displayName: "Viewer1",
      color: "#fff",
      badges: [],
      text: "hey @miracle_whip check this clutch!",
      isAction: false,
      timestamp: Date.now(),
    };
    expect(messageMentionsUser(base, "miracle_whip")).toBe(true);
    expect(messageMentionsUser({ ...base, username: "miracle_whip" }, "miracle_whip")).toBe(false);
    expect(
      messageMentionsUser({ ...base, text: "miracle_whip2 is live" }, "miracle_whip")
    ).toBe(false);
    expect(messageMentionsUser({ ...base, isHistorical: true }, "miracle_whip")).toBe(false);
  });

  it("fires onBackgroundMention only for unfocused Bento channels", () => {
    const mentions: Array<{ channel: string; text: string }> = [];
    const hub = new TwitchChatHub({
      onFocusedMessages: () => {},
      onStateChange: () => {},
      onBackgroundMention: ({ channel, message }) => {
        mentions.push({ channel, text: message.text });
      },
    });
    hub.setMentionLogin("bento_user");
    hub.setChannels(["shroud", "tarik"]);
    hub.setFocusedChannel("shroud");

    // Mention in focused channel should NOT trigger background mention (when document isn't hidden)
    hub.ingestRawFrame(
      "@id=1;display-name=Alice :alice!alice@alice.tmi.twitch.tv PRIVMSG #shroud :hi @bento_user"
    );
    // Mention in unfocused Bento channel SHOULD trigger background mention
    hub.ingestRawFrame(
      "@id=2;display-name=Bob :bob!bob@bob.tmi.twitch.tv PRIVMSG #tarik :yo @bento_user nice play"
    );
    // Non-mention in unfocused channel should NOT trigger
    hub.ingestRawFrame(
      "@id=3;display-name=Carol :carol!carol@carol.tmi.twitch.tv PRIVMSG #tarik :gg everyone"
    );

    expect(mentions).toEqual([{ channel: "tarik", text: "yo @bento_user nice play" }]);
    hub.disconnect();
  });
});
