// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetStops } from "@/lib/stop-turn";
import { setLocale } from "@/lib/i18n";
import { runtimeFrameAction, StoreContext, type Bot, type Message } from "@/state/store";
import { PERSON_STOPPED_TURN_NAME, STOPPED_TURN_NAME } from "../../shared/client-cancel";
import type { FirstReplyRescue } from "../../shared/first-reply-rescue";
import type { RuntimeEvent } from "../../shared/runtime-events";
import { CancelledTurnRow } from "./CancelledTurnRow";
import { StatusActivityRow } from "./StatusActivityRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AT = 1_700_000_000_000;
const rescue: FirstReplyRescue = {
  botId: "bot-1", threadId: "thread-1", turnId: "turn-1", requestMessageId: "req-1", instanceId: "opencodeGo", ai: "OpenCode",
};
const row = (fields: FirstReplyRescue = rescue, extraTool: Record<string, unknown> = {}): Message => ({
  id: "m-1", at: AT, role: "bot", kind: "activity", turnId: fields.turnId,
  tool: { name: "notice: Maus hasn't heard back from OpenCode yet.", ok: true, rescue: fields, ...extraTool },
} as Message);
const bot = (busy: boolean, turnStartedAt = AT - 1, messages: Message[] = []): Bot => ({
  id: "bot-1", name: "Maus", color: "green", threadId: "thread-1", busy,
  modelSelection: { instanceId: "opencodeGo", model: "free" },
  tasks: [{ threadId: "thread-1", title: "Main", createdAt: 1, busy, ...(busy ? { turnStartedAt } : {}) }],
  messages,
} as unknown as Bot);
const engine = { instanceId: "opencodeGo", driver: "opencodeGo", displayName: "OpenCode" };
const frame = (type: string, turnId: string): RuntimeEvent =>
  ({ type, threadId: "thread-1", turnId }) as unknown as RuntimeEvent;

let host: HTMLDivElement;
let root: Root;
let dispatch: ReturnType<typeof vi.fn>;

function render(message: Message, options: { busy?: boolean; turnStartedAt?: number; messages?: Message[]; groups?: unknown[] } = {}) {
  const value = { state: { bots: [bot(options.busy ?? true, options.turnStartedAt, options.messages ?? [])], instances: [engine], groups: options.groups ?? [] }, dispatch } as never;
  act(() => root.render(createElement(StoreContext.Provider, { value }, createElement(StatusActivityRow, { message }))));
}
const button = (label: string) => Array.from(host.querySelectorAll("button")).find((candidate) => candidate.textContent === label);

beforeEach(() => {
  dispatch = vi.fn();
  forgetStops();
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  setLocale("en");
});

describe("unified cute waiting hint row (first-reply & ACP quiet)", () => {
  it("renders a short cute waiting pill with zero Switch AI or Connect buttons", () => {
    render(row());
    expect(host.querySelector('[data-waiting-hint="cute"]')).not.toBeNull();
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("Still thinking carefully");
    expect(host.querySelectorAll("button")).toHaveLength(0);
    expect(button("Switch AI")).toBeUndefined();
    expect(button("Connect your subscription")).toBeUndefined();
  });

  it("renders localized Chinese cute hint when locale is zh, including absorbed ACP compressing copy", () => {
    setLocale("zh");
    render(row());
    expect(host.textContent).toBe("还在认真动脑筋思考中，稍等一下下哦～");
    expect(host.querySelectorAll("button")).toHaveLength(0);

    render(row(rescue, {
      name: "notice: Tidying up memory before replying (waited 3 min) — hang on a moment~",
      nameCode: "chat.notice.acpWaitingCompressing",
      nameParams: { quiet: "3 min" },
    }));
    expect(host.textContent).toBe("正在整理记忆再认真想回复（已等待 3 分钟），稍等一下下哦～");
  });

  it("goes away cleanly once the AI starts answering (settled)", () => {
    render(row({ ...rescue, settled: true }));
    expect(host.textContent).toBe("");
  });

  it("renders an ended turn notice quietly with no buttons and stops breathing", () => {
    render(row({ ...rescue, over: true }));
    expect(host.textContent).toBe("That reply didn't arrive in time.");
    expect(host.querySelector('[data-waiting-live="false"]')).not.toBeNull();
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });

  it.each([
    ["the chat is idle again", () => render(row(), { busy: false })],
    ["the live frames name another turn", () => { runtimeFrameAction(frame("turn.started", "turn-2")); render(row()); }],
    ["the running turn started after it", () => render(row(), { turnStartedAt: AT + 1 })],
  ])("stops breathing and keeps no buttons once %s", (_label, show) => {
    show();
    expect(host.querySelector('[data-waiting-live="false"]')).not.toBeNull();
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });

  it("renders standalone ACP quiet waiting notice as the same cute pill and auto-hides once answered or idle", () => {
    setLocale("zh");
    const noticeMsg: Message = {
      id: "m-quiet",
      at: AT,
      role: "bot",
      kind: "activity",
      turnId: "turn-1",
      tool: {
        name: "notice: Still thinking carefully (waited 3 min) — hang on a moment~",
        ok: true,
        nameCode: "chat.notice.acpWaitingModel",
        nameParams: { quiet: "3 min" },
      },
    } as Message;

    // Live while busy and no reply after it
    render(noticeMsg, { busy: true, messages: [noticeMsg] });
    expect(host.querySelector('[data-waiting-hint="cute"]')).not.toBeNull();
    expect(host.textContent).toBe("还在认真动脑筋思考中（已等待 3 分钟），稍等一下下哦～");
    expect(host.querySelectorAll("button")).toHaveLength(0);

    // Collapses once the bot replies in the same turn
    const replyMsg = { id: "m-reply", at: AT + 10, role: "bot", kind: "text", turnId: "turn-1", text: "好的！" } as Message;
    render(noticeMsg, { busy: true, messages: [noticeMsg, replyMsg] });
    expect(host.textContent).toBe("");

    // Collapses once the turn is idle
    render(noticeMsg, { busy: false, messages: [noticeMsg] });
    expect(host.textContent).toBe("");
  });
});

describe("stopped row", () => {
  it("tells the person they stopped it, in plain grey words", () => {
    act(() => root.render(createElement(CancelledTurnRow, { name: PERSON_STOPPED_TURN_NAME })));
    expect(host.textContent).toBe("You stopped this.");
    act(() => root.render(createElement(CancelledTurnRow, { name: STOPPED_TURN_NAME })));
    expect(host.textContent).toBe("Stopped");
  });
});

describe("a notice that signing in fixes", () => {
  const notice = (name: string, setup?: true): Message => ({ id: "m-2", at: AT, role: "bot", kind: "activity", tool: { name, ok: true, ...(setup ? { setup } : {}) } } as Message);

  it("offers Sign in, which opens the AI settings; other notices offer nothing", () => {
    render(notice("notice: Claude is signed out on the Cloud. Sign in again in Settings → AI to keep using it.", true));
    expect(host.textContent).toContain("Claude is signed out on the Cloud. Sign in again in Settings → AI to keep using it.");
    act(() => button("Sign in")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "engines" });
    render(notice("notice: continuing on Codex while Claude is signed out"));
    expect(button("Sign in")).toBeUndefined();
  });
});
