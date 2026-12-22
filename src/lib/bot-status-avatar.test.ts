import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
  resolveBotStatusAvatar,
  resolveBotStatusKey,
  STATUS_AVATAR_AFK_AFTER_MS,
  STATUS_AVATAR_BORED_AFTER_MS,
} from "./bot-status-avatar";
import { BotAvatar } from "@/components/Avatar";

const URLS = {
  idle: "/api/attachments/00000000-0000-4000-8000-000000000001.gif",
  working: "/api/attachments/00000000-0000-4000-8000-000000000002.gif",
  busy: "/api/attachments/00000000-0000-4000-8000-000000000003.gif",
  handoff: "/api/attachments/00000000-0000-4000-8000-000000000004.gif",
  bored: "/api/attachments/00000000-0000-4000-8000-000000000005.gif",
  afk: "/api/attachments/00000000-0000-4000-8000-000000000006.gif",
  alerting: "/api/attachments/00000000-0000-4000-8000-000000000007.gif",
  primary: "/api/attachments/00000000-0000-4000-8000-000000000099.png",
};

describe("resolveBotStatusAvatar", () => {
  it("maps explicit states (sleeping, alerting, working, thinking/loading/searching, bored)", () => {
    const bot = { avatarUrl: URLS.primary, statusAvatars: URLS };
    expect(resolveBotStatusAvatar(bot, "sleeping")).toEqual({ statusKey: "afk", matchedKey: "afk", url: URLS.afk });
    expect(resolveBotStatusAvatar(bot, "alerting")).toEqual({ statusKey: "alerting", matchedKey: "alerting", url: URLS.alerting });
    expect(resolveBotStatusAvatar(bot, "working")).toEqual({ statusKey: "working", matchedKey: "working", url: URLS.working });
    expect(resolveBotStatusAvatar(bot, "thinking")).toEqual({ statusKey: "busy", matchedKey: "busy", url: URLS.busy });
    expect(resolveBotStatusAvatar(bot, "loading")).toEqual({ statusKey: "busy", matchedKey: "busy", url: URLS.busy });
    expect(resolveBotStatusAvatar(bot, "searching")).toEqual({ statusKey: "busy", matchedKey: "busy", url: URLS.busy });
    expect(resolveBotStatusAvatar(bot, "drowsy")).toEqual({ statusKey: "bored", matchedKey: "bored", url: URLS.bored });
  });

  it("prioritizes live runtime signals: handoff > working > busy > alerting", () => {
    expect(resolveBotStatusKey({ waitingForTeammates: true, activity: "working", busy: true })).toBe("handoff");
    expect(resolveBotStatusKey({ activity: "working", busy: true })).toBe("working");
    expect(resolveBotStatusKey({ busy: true })).toBe("busy");
    expect(resolveBotStatusKey({ activity: "waiting-on-you" })).toBe("alerting");
    expect(resolveBotStatusKey({ messages: [{ kind: "activity", tool: { ok: false } }] })).toBe("alerting");
  });

  it("transitions idle -> bored (10m) -> afk (45m) based on last active timestamp", () => {
    const now = 1_800_000_000_000;
    const recent = { tasks: [{ updatedAt: now - 5 * 60 * 1000 }], statusAvatars: URLS };
    const bored = { tasks: [{ updatedAt: now - STATUS_AVATAR_BORED_AFTER_MS - 1_000 }], statusAvatars: URLS };
    const afk = { tasks: [{ updatedAt: now - STATUS_AVATAR_AFK_AFTER_MS - 1_000 }], statusAvatars: URLS };

    expect(resolveBotStatusAvatar(recent, undefined, { now }).statusKey).toBe("idle");
    expect(resolveBotStatusAvatar(bored, undefined, { now }).statusKey).toBe("bored");
    expect(resolveBotStatusAvatar(afk, undefined, { now }).statusKey).toBe("afk");
  });

  it("follows strict fallback chain: statusAvatars[key] -> related -> idle -> avatarUrl -> null", () => {
    const withoutAlert = {
      avatarUrl: URLS.primary,
      statusAvatars: { idle: URLS.idle, busy: URLS.busy },
    };
    expect(resolveBotStatusAvatar(withoutAlert, "alerting")).toEqual({
      statusKey: "alerting",
      matchedKey: "busy",
      url: URLS.busy,
    });

    const onlyIdle = { avatarUrl: URLS.primary, statusAvatars: { idle: URLS.idle } };
    expect(resolveBotStatusAvatar(onlyIdle, "working")).toEqual({
      statusKey: "working",
      matchedKey: "idle",
      url: URLS.idle,
    });

    const legacyOnly = { avatarUrl: URLS.primary };
    expect(resolveBotStatusAvatar(legacyOnly, "working")).toEqual({
      statusKey: "working",
      matchedKey: "avatarUrl",
      url: URLS.primary,
    });

    const invalidOnly = { avatarUrl: "https://evil.example/a.gif", statusAvatars: { idle: "javascript:alert(1)" } };
    expect(resolveBotStatusAvatar(invalidOnly, "idle")).toEqual({
      statusKey: "idle",
      matchedKey: null,
      url: null,
    });
  });

  it("renders BotAvatar with dynamic status GIF src and data-status-avatar attribute", () => {
    const workingHtml = renderToStaticMarkup(
      createElement(BotAvatar, {
        bot: {
          name: "demo",
          color: "pink",
          avatarCrop: "circle",
          avatarUrl: URLS.idle,
          statusAvatars: URLS,
          activity: "working",
          busy: true,
        },
        deriveStatusFromBot: true,
        size: 40,
      }),
    );
    expect(workingHtml).toContain(`src="${URLS.working}"`);
    expect(workingHtml).toContain('data-status-avatar="working"');

    const handoffHtml = renderToStaticMarkup(
      createElement(BotAvatar, {
        bot: {
          name: "demo",
          color: "pink",
          avatarCrop: "circle",
          avatarUrl: URLS.idle,
          statusAvatars: URLS,
          waitingForTeammates: true,
        },
        deriveStatusFromBot: true,
        size: 40,
      }),
    );
    expect(handoffHtml).toContain(`src="${URLS.handoff}"`);
    expect(handoffHtml).toContain('data-status-avatar="handoff"');
  });
});
