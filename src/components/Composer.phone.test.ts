// @vitest-environment happy-dom
// The phone composer: a direct round attach button beside one pill, in Simple and Advanced mode,
// without the removed toolbar actions (teach, goal, approval, place, sticker toggle).
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import { setCallMode } from "@/lib/call-mode";

const fixture = vi.hoisted(() => ({
  advanced: false,
  dispatch: vi.fn(),
  call: null as Record<string, unknown> | null,
  groupCall: null as Record<string, unknown> | null,
  liveCall: null as unknown,
}));
const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [bot, peer], liveCall: fixture.liveCall, instances: [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true },
    }] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("./CallView", () => ({ CallButton: (props: Record<string, unknown>) => {
  fixture.call = props;
  return null;
} }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: (props: Record<string, unknown>) => {
  fixture.groupCall = props;
  return null;
} }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "atlas", threadId: "atlas-thread", name: "Atlas", title: "", description: "",
  color: "purple", notifications: false, unread: false, busy: false, messages: [], approvalMode: "ask",
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const peer: Bot = { ...bot, id: "juniper", threadId: "juniper-thread", name: "Juniper", color: "teal" };
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch planning", memberIds: [bot.id, peer.id],
  defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false,
  createdAt: 1, setupCompletedAt: 1, messages: [],
};

let root: Root;
let container: HTMLDivElement;
const render = (props: Parameters<typeof Composer>[0]) => flushSync(() => root.render(createElement(Composer, props)));
const attachButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Attach a file"]');
const click = (element: Element | null) => {
  if (!element) throw new Error("nothing to click");
  flushSync(() => (element as HTMLElement).click());
};

beforeEach(() => {
  fixture.advanced = false;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width: 767.98px"), addEventListener() {}, removeEventListener() {} }));
  fixture.liveCall = null;
  setCallMode("turns");
  fixture.call = null;
  fixture.groupCall = null;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  for (const id of [`bot:${bot.id}:${bot.threadId}`, `group:${room.id}:${room.threadId}`]) restoreComposerDraft(id, { text: "", attachments: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function expectRemovedToolbarActionsAbsent() {
  expect(container.querySelector("[data-composer-plus]")).toBeNull();
  expect(container.querySelector('button[aria-label="Teach a task"]')).toBeNull();
  expect(container.querySelector("[data-goal-chip]")).toBeNull();
  expect(container.querySelector('[aria-label="Finish together"]')).toBeNull();
  expect(container.querySelector('[aria-label="Work until done"]')).toBeNull();
  expect(container.querySelector("[data-approval-chip]")).toBeNull();
  expect(container.querySelector('[aria-label^="Ask for approval for"]')).toBeNull();
  expect(container.querySelector('[data-testid="place-chip"]')).toBeNull();
  expect(container.querySelector('[data-testid="composer-sticker-toggle"]')).toBeNull();
}

describe("the phone composer", () => {
  it("shows only the direct attach button and the pill in Simple mode, with an inverse voice button", () => {
    const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    render({ bot });
    const attach = attachButton();
    expect(attach).not.toBeNull();
    expect(attach?.getAttribute("aria-haspopup")).toBeNull();
    click(attach);
    expect(picker).toHaveBeenCalledOnce();
    expectRemovedToolbarActionsAbsent();
    expect(fixture.call).toMatchObject({ placement: "composer", inverse: true });
    expect(fixture.call?.fill).toBeUndefined();
  });

  it("keeps only the direct attach button in Advanced mode on a phone without any + menu", () => {
    const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    fixture.advanced = true;
    render({ bot });
    const attach = attachButton();
    expect(attach).not.toBeNull();
    click(attach);
    expect(picker).toHaveBeenCalledOnce();
    expectRemovedToolbarActionsAbsent();
    expect(document.body.querySelector('[data-sidebar-popover-menu="anchored"]')).toBeNull();
    expect(fixture.call).toMatchObject({ inverse: true });
  });

  it("keeps only the direct attach button on a wider screen in Advanced mode", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: !query.includes("max-width"), addEventListener() {}, removeEventListener() {} }));
    fixture.advanced = true;
    render({ bot });
    expect(attachButton()).not.toBeNull();
    expectRemovedToolbarActionsAbsent();
    expect(fixture.call?.inverse).toBe(false);
  });
});
