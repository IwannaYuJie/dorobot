import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { StatusAvatarsSection } from "./StatusAvatarsSection";
import type { Bot } from "@/state/store";

const URL_IDLE = "/api/attachments/11111111-1111-4111-8111-111111111111.gif";
const URL_WORK = "/api/attachments/22222222-2222-4222-8222-222222222222.gif";

function sampleBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-1",
    threadId: "t-1",
    name: "demo",
    title: "Chief",
    description: "",
    notifications: true,
    color: "pink",
    unread: false,
    modelSelection: { instanceId: "default", model: "gemini" },
    messages: [],
    avatarCrop: "circle",
    avatarUrl: URL_IDLE,
    statusAvatars: { idle: URL_IDLE, working: URL_WORK },
    ...overrides,
  };
}

describe("StatusAvatarsSection", () => {
  it("renders all 7 status slots, live badge, configured previews, and preview banner", () => {
    const html = renderToStaticMarkup(
      createElement(StatusAvatarsSection, {
        bot: sampleBot(),
        liveStatusKey: "working",
        previewKey: "idle",
        busy: false,
        uploadingStatusKey: null,
        onSelectPreview: vi.fn(),
        onUpload: vi.fn(),
        onClear: vi.fn(),
        onClearAll: vi.fn(),
      }),
    );

    expect(html).toContain('data-testid="bot-live-status-badge"');
    expect(html).toContain('data-status-key="working"');
    expect(html).toContain('data-testid="status-avatar-preview-banner"');
    expect(html).toContain('data-testid="status-avatars-clear-all"');
    for (const key of ["idle", "working", "busy", "handoff", "bored", "afk", "alerting"]) {
      expect(html).toContain(`data-testid="status-avatar-slot-${key}"`);
    }
    expect(html).toContain(`src="${URL_IDLE}"`);
    expect(html).toContain(`src="${URL_WORK}"`);
  });

  it("hides clear-all button when no status avatars are configured", () => {
    const html = renderToStaticMarkup(
      createElement(StatusAvatarsSection, {
        bot: sampleBot({ statusAvatars: undefined }),
        liveStatusKey: "idle",
        busy: false,
        uploadingStatusKey: null,
        onUpload: vi.fn(),
        onClear: vi.fn(),
        onClearAll: vi.fn(),
      }),
    );
    expect(html).not.toContain('data-testid="status-avatars-clear-all"');
  });
});
