import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", () => ({
  api: vi.fn(),
  useStore: () => ({ dispatch: vi.fn(), state: {} }),
}));
vi.mock("@/lib/interface-mode", () => ({
  useAdvancedMode: () => false,
}));

import { EmptyChat } from "./ChatEmptyState";
import type { Bot } from "@/state/store";

describe("EmptyChat", () => {
  it("renders bot status GIF avatar using live runtime state", () => {
    const handoffUrl = "/api/attachments/44444444-4444-4444-8444-444444444444.gif";
    const bot: Bot = {
      id: "bot-1",
      threadId: "t-1",
      name: "demo",
      title: "Chief",
      description: "Ready",
      notifications: true,
      color: "pink",
      unread: false,
      modelSelection: { instanceId: "default", model: "gemini" },
      messages: [],
      avatarCrop: "circle",
      waitingForTeammates: true,
      statusAvatars: { handoff: handoffUrl },
    };
    const html = renderToStaticMarkup(createElement(EmptyChat, { bot }));
    expect(html).toContain(`src="${handoffUrl}"`);
    expect(html).toContain('data-status-avatar="handoff"');
  });
});
