import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, Message } from "@/state/store";
import { t } from "@/lib/i18n";
import { citationAttachment, createCitationTextSelector, serializeCitation } from "@/lib/citations";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return {
    dispatch: vi.fn(),
    advanced: true,
    state: null as Partial<AppState> | null,
  };
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, ...fixture.state }, dispatch: fixture.dispatch }) };
});
// The real useCaptionChrome rides along: it only asks this module for the window chrome.
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
// The thread controls read live model lists; they are not what this file tests.
vi.mock("./ModelPicker", () => ({ ModelPicker: () => createElement("span", { "data-test-model-control": true }) }));
vi.mock("./ApprovalModeSelector", () => ({ ApprovalModeSelector: () => createElement("span", { "data-test-approval-control": true }) }));

const { ChatView } = await import("./ChatView");
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  fixture.state = null;
  fixture.advanced = true;
  vi.clearAllMocks();
});

const bot: Bot = {
  id: "bot", threadId: "t1", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "profile-default" },
};
const chip = (id: string, summary: string, ok?: boolean): Message =>
  ({ id, at: 1, role: "bot", kind: "activity", tool: { name: "Bash", summary, ...(ok === undefined ? {} : { ok }) } });
const asked = (id: string, text: string): Message => ({ id, role: "user", kind: "text", at: 1, text });
const run: Message[] = [
  asked("u1", "verify the fixture"),
  chip("c1", "pnpm control:omb doctor --url http://127.0.0.1:8799", true),
  chip("c2", "node --experimental-strip-types scripts/control-omb.ts send --bot x --text hi", false),
  chip("c3", "git status", true),
  chip("c4", "cat scripts/control-omb.ts", true),
];
const agentsEngine = { instanceId: "test", driverKind: "claude", displayName: "Test", capabilities: { agentsMcp: true } } as unknown as InstanceInfo;
const saveable = (): void => {
  fixture.state = { instances: [agentsEngine], config: { features: { skillAuthoring: true } } as AppState["config"] };
};
const CARD = `aria-label="${t("chat.verify.aria")}"`;
const render = (messages: Message[]) => renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, messages } }));

describe("The chat pane", () => {
  it.each([true, false])("keeps the composer free of the run card with skill saving available (advanced=%s)", (advanced) => {
    saveable();
    fixture.advanced = advanced;
    const markup = render(run);
    expect(markup).not.toContain(CARD);
    expect(markup).not.toContain(`>${t("chat.verify.title")}<`);
    expect(markup).not.toContain(t("chat.verify.save"));
    expect(markup).toContain("chat-column-dock");
    expect(markup).toContain("<textarea");
  });

  it("keeps six commands without results in tool history without a floating checklist", () => {
    fixture.state = { config: { features: { showToolCalls: true } } as AppState["config"] };
    const commands = ["powershell Get-Date", "cmd /c echo OK", "powershell Get-Location", "cmd /c ver", "powershell Get-Host", "powershell Get-Date"];
    const markup = render([asked("u1", "check the environment"), ...commands.map((command, i) => chip(`c${i}`, command))]);
    expect(markup).not.toContain(CARD);
    expect(markup).not.toContain(`aria-label="${t("chat.verify.steps")}"`);
    expect(markup.match(/data-testid="tool-activity"/g)).toHaveLength(commands.length);
  });

  it("renders a sent citation as a badge and keeps raw metadata out of edit actions", () => {
    const citation = citationAttachment(
      { ownerType: "bot", ownerId: bot.id, threadId: bot.threadId, messageId: "source" },
      createCitationTextSelector("source quote", 0, 12)!,
      "note",
    );
    const markup = render([asked("cited", serializeCitation(citation))]);
    expect(markup).toContain("Open citation: source quote");
    expect(markup).not.toContain("omb-citation-v1");
    expect(markup).not.toContain(`aria-label="${t("chat.editMessage")}"`);
  });
});
