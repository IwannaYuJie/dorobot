import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLocale, setLocale } from "@/lib/i18n";
import type { MessageMenuItem } from "./MessageActions";
import { traceRootId } from "../../shared/usage-trace";

vi.mock("@/components/SpeakButton", () => ({
  useSpeakAction: () => ({ mine: false, ready: true, label: "Read aloud", toggle: vi.fn() }),
}));

const { turnTraceTarget, useBotMessageMenu, userMessageMenu } = await import("./message-menu");

function captureBotMenu(props: Parameters<typeof useBotMessageMenu>[0]): MessageMenuItem[] {
  let captured: MessageMenuItem[] = [];
  function Probe() {
    captured = useBotMessageMenu(props);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return captured;
}

describe("message-menu turn trace entry", () => {
  afterEach(() => {
    setLocale("en");
  });

  it("resolves a trace target only for bot messages carrying a turnId", () => {
    expect(turnTraceTarget("thread/1", { role: "bot", turnId: "turn-42", at: 1_700_000_000_000 }))
      .toEqual({ id: traceRootId("thread/1", "turn-42"), at: 1_700_000_000_000 });
    expect(turnTraceTarget("thread/1", { role: "bot", at: 1_700_000_000_000 })).toBeNull();
    expect(turnTraceTarget("thread/1", { role: "user", turnId: "turn-42", at: 1_700_000_000_000 })).toBeNull();
    expect(turnTraceTarget("thread/1", { role: "bot", turnId: "turn-42", at: 1_700_000_000_000 }, true)).toBeNull();
  });

  it("includes the turn trace menu item only when onViewTrace is provided and keeps existing actions", async () => {
    const onViewTrace = vi.fn();
    const base = {
      text: "Hello world",
      botId: "bot-1",
      messageId: "m-1",
      tts: undefined,
      localVoice: false,
      canSpeak: false,
      canDownload: true,
      viewRaw: false,
      onToggleRaw: vi.fn(),
      onRegenerate: vi.fn(),
    };

    const withTrace = captureBotMenu({ ...base, onViewTrace });
    const traceItem = withTrace.find((item) => item.key === "view-trace");
    expect(traceItem?.label).toBe("View turn timing & trace");
    expect(withTrace.map((item) => item.key)).toEqual(["raw", "download-markdown", "view-trace", "regenerate", "copy-id"]);
    traceItem?.onSelect();
    expect(onViewTrace).toHaveBeenCalledTimes(1);

    await loadLocale("zh");
    setLocale("zh");
    const zhItem = captureBotMenu({ ...base, onViewTrace }).find((item) => item.key === "view-trace");
    expect(zhItem?.label).toBe("查看本轮耗时与轨迹");

    const withoutTrace = captureBotMenu(base);
    expect(withoutTrace.some((item) => item.key === "view-trace")).toBe(false);
    expect(withoutTrace.map((item) => item.key)).toEqual(["raw", "download-markdown", "regenerate", "copy-id"]);
  });

  it("never shows a turn trace item in userMessageMenu", () => {
    const items = userMessageMenu({ messageId: "u-1", onEdit: vi.fn(), onDelete: vi.fn() });
    expect(items.some((item) => item.key === "view-trace")).toBe(false);
    expect(items.map((item) => item.key)).toEqual(["edit", "delete", "copy-id"]);
  });
});
