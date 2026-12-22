// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import { CHIEF_STOPPED_TURN_NAME, PERSON_STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { CancelledTurnRow, stoppedWords } from "./CancelledTurnRow";
import { BotExchangeStatus } from "./BotExchangeLine";
import { BotExchangesContext } from "@/lib/use-bot-exchanges";
import { assigneeDotClass } from "./TaskBoardCard";
import type { BotExchangeEntry } from "@/lib/bot-exchanges";

describe("Chief interrupt UI distinctions", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setLocale("zh-CN");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  it("renders Chief stop and Chief intervene pills distinctly from user manual Stop", () => {
    // 1. User manual Stop
    flushSync(() => root.render(createElement(CancelledTurnRow, { name: PERSON_STOPPED_TURN_NAME })));
    const userRow = host.querySelector('[role="status"]');
    expect(userRow?.getAttribute("data-chief-interrupt")).toBeNull();
    expect(userRow?.textContent).toBe("已由你停止。");

    // 2. Chief stop with reason
    flushSync(() => root.render(createElement(CancelledTurnRow, {
      name: CHIEF_STOPPED_TURN_NAME,
      chiefInterrupt: { botId: "chief", botName: "示例总管", reason: "模型成本过高，切换后再执行", intervened: false },
    })));
    const chiefStopRow = host.querySelector('[data-chief-interrupt="stop"]');
    expect(chiefStopRow).not.toBeNull();
    expect(chiefStopRow?.textContent).toContain("示例总管");
    expect(chiefStopRow?.textContent).toContain("模型成本过高");
    expect(chiefStopRow?.textContent).not.toContain("已由你停止");

    // 3. Chief intervene with reason
    flushSync(() => root.render(createElement(CancelledTurnRow, {
      name: CHIEF_STOPPED_TURN_NAME,
      chiefInterrupt: { botId: "chief", botName: "示例总管", reason: "改用更轻量方案", intervened: true },
    })));
    const chiefInterveneRow = host.querySelector('[data-chief-interrupt="intervene"]');
    expect(chiefInterveneRow).not.toBeNull();
    expect(chiefInterveneRow?.textContent).toContain("打断并干预");
    expect(chiefInterveneRow?.textContent).toContain("改用更轻量方案");

    // 4. English locale wording
    setLocale("en");
    expect(stoppedWords(CHIEF_STOPPED_TURN_NAME, undefined, "u1", {
      botId: "chief", botName: "Chief", reason: "Switch model", intervened: false,
    })).toBe("Interrupted by Chief: Switch model");
    expect(stoppedWords(CHIEF_STOPPED_TURN_NAME, undefined, "u1", {
      botId: "chief", botName: "Chief", reason: "New direction", intervened: true,
    })).toBe("Interrupted and redirected by Chief: New direction");
  });

  it("renders BotExchangeStatus with data-stopped-by=chief instead of user Stopped", () => {
    const baseEntry: BotExchangeEntry = {
      id: "asg-1",
      threadId: "th-spec",
      asker: { botId: "chief-1", name: "示例总管" },
      helper: { botId: "spec-1", name: "示例助手" },
      state: "stopped",
      createdAt: 1_000,
      finishedAt: 5_000,
      stoppedBy: {
        kind: "chief",
        botId: "chief-1",
        botName: "示例总管",
        reason: "切换便宜模型",
        intervened: false,
      },
    };
    const renderEntry = (entry: BotExchangeEntry) => flushSync(() => root.render(
      createElement(BotExchangesContext.Provider, {
        value: {
          exchanges: [entry],
          stop: async () => {},
        },
      }, createElement(BotExchangeStatus, { id: entry.id })),
    ));

    renderEntry(baseEntry);
    const status = host.querySelector('[data-stopped-by="chief"]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toContain("示例总管");
    expect(status?.textContent).toContain("打断");
    expect(status?.textContent).toContain("切换便宜模型");

    // Chief intervened
    renderEntry({ ...baseEntry, stoppedBy: { ...baseEntry.stoppedBy!, intervened: true } });
    expect(host.querySelector('[data-stopped-by="chief"]')?.textContent).toContain("打断并干预");

    // User-stopped handoff keeps data-stopped-by="user"
    renderEntry({ ...baseEntry, stoppedBy: { kind: "user" } });
    const userStatus = host.querySelector('[data-stopped-by="user"]');
    expect(userStatus).not.toBeNull();
    expect(userStatus?.textContent).toContain("已停止");
    expect(userStatus?.textContent).not.toContain("打断");
  });

  it("uses warning dot (not danger) on TaskBoard assignee chips interrupted by Chief", () => {
    expect(assigneeDotClass("cancelled", false)).toBe("bg-danger");
    expect(assigneeDotClass("cancelled", true)).toBe("bg-warning");
    expect(assigneeDotClass("running", false)).toBe("bg-accent animate-pulse");
  });
});
