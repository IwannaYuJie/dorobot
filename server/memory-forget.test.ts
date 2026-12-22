import { describe, expect, it } from "vitest";

import { withoutMentionedLines } from "./about-me.ts";
import { passageMatcher } from "./memory-entries.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { botMemoryUpdate, isBotForgotten, isForgottenForBot, ownersOwnAsk, withoutMentions } from "./memory-forget.ts";
import { isForgotten } from "./profile-learned.ts";
import { ensureWorkspace, workspaceDir } from "./workspace.ts";

const mentions = (passage: string) => passageMatcher(passage)!;

describe("passageMatcher", () => {
  it("matches whole words however the note was typed, and refuses a passage too short to name anything", () => {
    expect(mentions("IST")("The person is in India (IST)")).toBe(true);
    expect(mentions("IST")("The person sees a dentist on Fridays")).toBe(false);
    expect(mentions("short answers")("The person prefers SHORT   answers.")).toBe(true);
    expect(mentions("I'm vegetarian")("I’m vegetarian")).toBe(true);
    expect(mentions("拿铁咖啡")("每天早上都喝冰拿铁咖啡")).toBe(true);
    expect(passageMatcher("ab")).toBeNull();
    expect(passageMatcher(" - ")).toBeNull();
  });
});

describe("withoutMentions", () => {
  it("drops a dated entry by its fact, never by the chat it came from", () => {
    const notes = [
      '- 2026-10-27 · from chat "Remember: short answers" (noticed) · The person is in India (IST)',
      '- 2026-10-27 · from chat "Remember: short answers" (noticed) · The person prefers short answers',
      "- 2026-10-01 · ~~The person likes long answers~~ · superseded 2026-10-27",
    ].join("\n");
    expect(withoutMentions(notes, mentions("short answers"))).toEqual({
      text: '- 2026-10-27 · from chat "Remember: short answers" (noticed) · The person is in India (IST)\n- 2026-10-01 · ~~The person likes long answers~~ · superseded 2026-10-27',
      removed: ["The person prefers short answers"],
    });
    expect(withoutMentions(notes, mentions("long answers")).removed).toEqual(["The person likes long answers"]);
  });

  it("keeps a topic's frontmatter and headings, and drops a hand-written line that mentions it", () => {
    const topic = "---\ntitle: work\naliases: [IST, hours]\n---\n# Hours\n- Works in IST, 10 to 7\n- Ships on Thursdays\n";
    expect(withoutMentions(topic, mentions("IST"))).toEqual({
      text: "---\ntitle: work\naliases: [IST, hours]\n---\n# Hours\n- Ships on Thursdays\n",
      removed: ["Works in IST, 10 to 7"],
    });
  });
});

describe("withoutMentionedLines", () => {
  it("drops About me lines, learned or written, by their fact and never by the bot that learned them", () => {
    const aboutMe = "I live in Pune.\nI like short answers.\n- 2026-10-27 · learned by Short Answers Bot · The person is in India (IST)\n- 2026-10-27 · learned by Scout · The person prefers short answers";
    expect(withoutMentionedLines(aboutMe, mentions("short answers"))).toEqual({
      text: "I live in Pune.\n- 2026-10-27 · learned by Short Answers Bot · The person is in India (IST)",
      removed: ["I like short answers.", "The person prefers short answers"],
    });
  });
});

describe("ownersOwnAsk", () => {
  it("is true only when the person's own words started the turn", () => {
    expect(ownersOwnAsk([{ role: "user", kind: "text" }, { role: "bot", kind: "text" }])).toBe(true);
    expect(ownersOwnAsk([{ role: "user", kind: "text", sender: { name: "Asha" } }])).toBe(false);
    expect(ownersOwnAsk([{ role: "user", kind: "text", peerAsk: true }])).toBe(false);
    expect(ownersOwnAsk([{ role: "bot", kind: "text" }])).toBe(false);
  });
});

describe("per-bot forgotten tombstones (D3)", () => {
  it("writes per-bot memory/.forgotten.json on non-owner forget without touching global profile-learned, and clears on re-remember", () => {
    const botA = `bot-d3-a-${Date.now()}`;
    const botB = `bot-d3-b-${Date.now()}`;
    ensureWorkspace(botA, "Bot A");
    ensureWorkspace(botB, "Bot B");

    // Store a note first, then forget from a non-owner context (aboutMe: null)
    expect(botMemoryUpdate(botA, { action: "append", text: "User drinks oolong tea every morning" }, { source: "room", aboutMe: null }).ok).toBe(true);
    const forgotten = botMemoryUpdate(botA, { action: "forget", oldText: "oolong tea" }, { source: "room", aboutMe: null });
    expect(forgotten).toEqual({ ok: true, forgotten: ["User drinks oolong tea every morning"], aboutMe: [] });

    // Global profile-learned must NOT be touched; per-bot tombstone MUST be written for botA only
    expect(isForgotten("User drinks oolong tea every morning")).toBe(false);
    expect(isBotForgotten(botA, "User drinks oolong tea every morning")).toBe(true);
    expect(isForgottenForBot(botA, "User drinks oolong tea every morning")).toBe(true);
    expect(isBotForgotten(botB, "User drinks oolong tea every morning")).toBe(false);

    const tombstonePath = join(workspaceDir(botA), "memory", ".forgotten.json");
    expect(existsSync(tombstonePath)).toBe(true);
    expect(JSON.parse(readFileSync(tombstonePath, "utf8")).forgotten).toContain("oolong tea");

    // Failed supersede with stale oldText must keep tombstone intact
    const badSupersede = botMemoryUpdate(botA, { action: "supersede", oldText: "nonexistent line", text: "User likes oolong tea again" }, { source: "chat", aboutMe: null });
    expect(badSupersede.ok).toBe(false);
    expect(isBotForgotten(botA, "User likes oolong tea again")).toBe(true);

    // Explicit append clears the per-bot tombstone
    const reRemembered = botMemoryUpdate(botA, { action: "append", text: "User likes oolong tea again" }, { source: "chat", aboutMe: null });
    expect(reRemembered.ok).toBe(true);
    expect(isBotForgotten(botA, "User likes oolong tea again")).toBe(false);
  });

  it("triggers onOwnerForget only when aboutMe (ownersAsk) is present", () => {
    const botId = `bot-d3-owner-${Date.now()}`;
    ensureWorkspace(botId, "Owner Bot");
    const calls: string[] = [];

    botMemoryUpdate(botId, { action: "forget", oldText: "matcha latte" }, {
      source: "room",
      aboutMe: null,
      onOwnerForget: (p) => calls.push(p),
    });
    expect(calls).toEqual([]);

    botMemoryUpdate(botId, { action: "forget", oldText: "matcha latte" }, {
      source: "chat",
      aboutMe: { forget: () => [] },
      onOwnerForget: (p) => calls.push(p),
    });
    expect(calls).toEqual(["matcha latte"]);
    expect(isForgotten("prefers matcha latte")).toBe(true);
    expect(isBotForgotten(botId, "prefers matcha latte")).toBe(true);
  });
});
