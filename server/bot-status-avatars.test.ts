import { describe, expect, it } from "vitest";
import {
  botAvatarUrls,
  mergeBotStatusAvatars,
  sanitizeBotStatusAvatars,
} from "../shared/bot-avatar.ts";
import { missingStatusAvatarUrl, parseBotProfilePatch } from "./bot-profile.ts";
import { clientBotPatchViolation } from "./request-auth.ts";

const GIF_IDLE = "/api/attachments/11111111-1111-4111-8111-111111111111.gif";
const GIF_WORK = "/api/attachments/22222222-2222-4222-8222-222222222222.gif";
const GIF_AFK = "/api/attachments/33333333-3333-4333-8333-333333333333.gif";

describe("bot statusAvatars backend validation & persistence helpers", () => {
  it("parses valid statusAvatars patches in strict mode and supports single-key clear & full reset", () => {
    const setRes = parseBotProfilePatch({ statusAvatars: { idle: GIF_IDLE, working: GIF_WORK } }, true);
    expect(setRes).toEqual({ ok: true, patch: { statusAvatars: { idle: GIF_IDLE, working: GIF_WORK } } });

    const clearOne = parseBotProfilePatch({ statusAvatars: { working: "" } }, true);
    expect(clearOne).toEqual({ ok: true, patch: { statusAvatars: { working: null } } });

    const clearAll = parseBotProfilePatch({ statusAvatars: null }, true);
    expect(clearAll).toEqual({ ok: true, patch: { statusAvatars: null } });
  });

  it("rejects external URLs, SVGs, and unknown status keys", () => {
    expect(parseBotProfilePatch({ statusAvatars: { idle: "https://example.com/a.gif" } }, true).ok).toBe(false);
    expect(parseBotProfilePatch({ statusAvatars: { idle: "/api/attachments/evil.svg" } }, true).ok).toBe(false);
    const badKey = parseBotProfilePatch({ statusAvatars: { dancing: GIF_IDLE } as never }, true);
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.error).toContain("unsupported statusAvatars key");
  });

  it("merges partial updates, clears single keys, and removes empty maps cleanly", () => {
    const merged = mergeBotStatusAvatars({ idle: GIF_IDLE }, { working: GIF_WORK });
    expect(merged).toEqual({ idle: GIF_IDLE, working: GIF_WORK });

    const afterDeleteOne = mergeBotStatusAvatars(merged, { working: null });
    expect(afterDeleteOne).toEqual({ idle: GIF_IDLE });

    expect(mergeBotStatusAvatars(afterDeleteOne, { idle: "" })).toBeUndefined();
    expect(mergeBotStatusAvatars(merged, null)).toBeUndefined();
  });

  it("checks stored attachment existence and collects all avatar URLs for GC/visibility protection", () => {
    const existing = new Set([GIF_IDLE]);
    expect(missingStatusAvatarUrl({ idle: GIF_IDLE, working: null }, (u) => existing.has(u))).toBeNull();
    expect(missingStatusAvatarUrl({ idle: GIF_IDLE, afk: GIF_AFK }, (u) => existing.has(u))).toBe(GIF_AFK);

    expect(sanitizeBotStatusAvatars({ idle: GIF_IDLE, bad: "http://x" })).toEqual({ idle: GIF_IDLE });
    expect(botAvatarUrls({ avatarUrl: GIF_IDLE, statusAvatars: { idle: GIF_IDLE, working: GIF_WORK } }).sort()).toEqual(
      [GIF_IDLE, GIF_WORK].sort(),
    );
  });

  it("enforces paired-client and team-member look permissions for statusAvatars", () => {
    expect(clientBotPatchViolation({ statusAvatars: { idle: GIF_IDLE } })).toBeNull();
    expect(clientBotPatchViolation({ statusAvatars: { idle: GIF_IDLE } }, false, true)).toBe("statusAvatars");
    expect(clientBotPatchViolation({ statusAvatars: { idle: GIF_IDLE } }, true, true)).toBeNull();
  });
});
