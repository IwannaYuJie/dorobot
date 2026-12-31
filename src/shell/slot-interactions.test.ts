// @vitest-environment happy-dom
import { act, createElement as h, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as chatBody from "../../extensions/chat-body/index";
import { ActivityPanel } from "@/components/ActivityPanel";
import { ChatView } from "@/components/ChatView";
import { Composer } from "@/components/Composer";
import * as mode from "@/lib/interface-mode";
import * as live from "@/lib/live-events";
import { initialState, reducer, type Action, type AppState, type Bot, type InstanceInfo } from "@/state/store";
import { StoreContext } from "@/state/store-context";
import { defaultUiCatalogStore as catalog } from "./catalog";
import { UiCatalogProvider } from "./slots";

vi.mock("react-dom", async (importOriginal) => {
  const dom = await importOriginal<typeof import("react-dom")>();
  return { ...dom, createPortal: vi.fn(dom.createPortal) };
});

const bot: Bot = {
  id: "alpha", name: "Alpha", threadId: "main", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "fake", model: "m" },
};
const entry = (slot: "message" | "composer") => ({
  id: "chat-body", version: "1.0.3", kind: "ui" as const, slot, hostApi: { min: 1, max: 1 },
  entry: "/assets/extensions/chat-body/1.0.3/index.js",
});
const loader = { verifyMime: false, importModule: async () => chatBody };
const dispatch = vi.fn((action: Action) => { state = reducer(state, action); });
let state: AppState;
let root: Root;
let host: HTMLDivElement;

async function render(child: ReactNode) {
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => root.render(h(StoreContext, { value }, h(UiCatalogProvider, { autoLoad: false, loader }, child))));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ rows: [] })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  dispatch.mockClear();
  state = { ...initialState, bots: [bot], selectedId: bot.id, connected: true };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  catalog.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps Inspector open and Activity inactive while the catalog loads and resolves empty", async () => {
  const listen = vi.spyOn(live, "listenLiveFrames");
  const pending = Promise.withResolvers<Response>();
  const loaded = catalog.load({ fetchImpl: () => pending.promise });
  state = { ...state, inspectorOpen: true };
  dispatch({ type: "toggleActivity", open: true });
  await render(state.activityOpen && h(ActivityPanel, { bot }));
  expect(catalog.getSnapshot().status).toBe("loading");
  const during = { inspector: state.inspectorOpen, activity: state.activityOpen };
  await act(async () => {
    pending.resolve(Response.json({ extensions: [] }));
    await loaded;
  });
  expect(catalog.getSnapshot().status).toBe("ready");
  expect({
    during, inspector: state.inspectorOpen, activity: state.activityOpen,
    requests: vi.mocked(fetch).mock.calls.length, subscriptions: listen.mock.calls.length,
  }).toEqual({ during: { inspector: true, activity: false }, inspector: true, activity: false, requests: 0, subscriptions: 0 });
});

it("clears a stale open Activity flag without starting the controller when the catalog is empty", async () => {
  catalog.setEntries([]);
  state = { ...state, activityOpen: true };
  await render(h(ActivityPanel, { bot }));
  expect(state.activityOpen).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps a shared rich row connected to its host and renders the current attachment across a fork and back", async () => {
  catalog.setEntries([entry("message"), entry("composer")]);
  const portals = vi.mocked(createPortal);
  const show = async (threadId: string) => {
    portals.mockClear();
    const shown: Bot = { ...bot, threadId, messages: [{
      id: "shared", at: 1, role: "bot", kind: "text", text: `Voice note in ${threadId}`,
      attachments: [{ kind: "audio", path: "/attachments/123e4567-e89b-12d3-a456-426614174000.mp3", mime: "audio/mpeg", durationMs: 4200 }],
    }] };
    await render(h(ChatView, { bot: shown }));
    const slots = host.querySelectorAll(`[data-chat-body-thread="${threadId}"] [data-chat-body-rich-slot="shared"]`);
    expect(slots).toHaveLength(1);
    expect(portals.mock.calls.some(([, target, key]) => target === slots[0] && key === "shared"), threadId).toBe(true);
    expect(slots[0]!.querySelector("[data-test-voice-note]"), threadId).not.toBeNull();
    expect(slots[0]!.textContent).toContain(`Voice note in ${threadId}`);
  };
  await show("main");
  await show("fork");
  await show("main");
});

it.each(["chat-body", "basic"])("steers the newly queued message once on empty Enter in %s", async (mode) => {
  if (mode === "chat-body") catalog.setEntries([entry("composer")]);
  else catalog.setEntries([], [{ slot: "composer", reason: "unavailable" }]);
  const busy = { ...bot, busy: true };
  state = { ...state, instances: [{ instanceId: "fake", capabilities: { queueing: true } } as InstanceInfo] };
  const now = vi.spyOn(Date, "now").mockReturnValue(10000);
  await render(h(Composer, { bot: busy }));
  state = { ...state, pendingQueued: { main: [{ queueId: "q1", text: "follow up" }] } };
  await render(h(Composer, { bot: busy }));
  const input = host.querySelector(mode === "chat-body" ? "[data-chat-body-input]" : "[data-basic-chat-input]")!;
  const enter = () => act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  now.mockReturnValue(11499);
  enter();
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "steerQueued", queueId: "q1" }));
  enter();
  state = { ...state, pendingQueued: { main: [...state.pendingQueued.main!, { queueId: "q2", text: "later" }] } };
  await render(h(Composer, { bot: busy }));
  now.mockReturnValue(11499 + 1500);
  enter();
  expect(dispatch.mock.calls.map(([action]) => action).filter((a) => a.type === "steerQueued" || a.type === "send"))
    .toEqual([expect.objectContaining({ type: "steerQueued", threadId: "main", queueId: "q1" })]);
});

it.each([
  { busy: false, queueing: false, short: "Send", full: "Send message" },
  { busy: true, queueing: false, short: "Queue", full: "Sends when A very long assistant name is done" },
  { busy: true, queueing: true, short: "Steer now", full: "Add this to what A very long assistant name is doing" },
])("keeps the full $short action accessible across phone and desktop layouts", async ({ busy, queueing, short, full }) => {
  vi.spyOn(mode, "useAdvancedMode").mockReturnValue(false);
  let phone = true;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && query.includes("max-width: 767.98px"), addEventListener() {}, removeEventListener() {},
  }));
  catalog.setEntries([entry("composer")]);
  state = { ...state, instances: [{ instanceId: "fake", capabilities: { queueing } } as InstanceInfo] };
  const props = { bot: { ...bot, busy, name: "A very long assistant name" } };
  await render(h(Composer, props));
  const send = host.querySelector<HTMLButtonElement>("[data-chat-body-send]")!;
  expect(send.textContent).toBe(short);
  expect(send.getAttribute("aria-label")).toBe(full);
  expect(send.title).toBe(full);
  const input = host.querySelector<HTMLTextAreaElement>("[data-chat-body-input]")!;
  await act(() => {
    input.value = "Draft";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  phone = false;
  await render(h(Composer, props));
  const row = host.querySelector("[data-chat-body-composer] [data-composer-row]")!;
  expect(row.querySelector<HTMLTextAreaElement>(".mention-editor [data-chat-body-input]")?.value).toBe("Draft");
  expect(row.querySelector("[data-composer-actions] [data-chat-body-send]")?.getAttribute("aria-label")).toBe(full);
  expect(row.querySelector("[data-chat-body-attach] svg")).toBeTruthy();
  expect(row.querySelector("[data-testid=quick-phrases-trigger]")).toBeTruthy();
  expect(host.querySelectorAll("textarea")).toHaveLength(1);
  expect(host.querySelectorAll("[data-testid=quick-phrases-trigger]")).toHaveLength(1);
  await act(() => {
    const field = row.querySelector("textarea")!;
    field.value = "";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
});

it("keeps the classic send button and the attachment picker in the desktop toolbar", async () => {
  catalog.setEntries([entry("composer")]);
  vi.spyOn(mode, "useAdvancedMode").mockReturnValue(false);
  const fileInputRef = { current: null as HTMLInputElement | null };
  await render(h(Composer, { bot, fileInputRef }));
  const shell = host.querySelector('[data-qq-composer="desktop"] [data-chat-body-composer] [data-look="composer"]')!;
  const row = shell.querySelector(":scope > .contents > [data-composer-row]")!;
  expect(row.querySelector("input[type=file]")).toBe(fileInputRef.current);
  expect(row.querySelector(":scope > .mention-editor textarea")).toBe(document.activeElement);
  const send = row.querySelector<HTMLButtonElement>("[data-composer-actions] [data-qq-send]")!;
  expect(send.disabled).toBe(true);
  expect(send.textContent).toBe("Send");
  const choose = vi.spyOn(fileInputRef.current!, "click");
  await selectButton(row as HTMLElement, "[data-chat-body-attach]");
  expect(choose).toHaveBeenCalledOnce();
  await render(h(Composer, { bot: { ...bot, busy: true }, fileInputRef }));
  const queue = host.querySelector("[data-composer-actions] [data-qq-send]")!;
  expect(queue.textContent).toBe("Queue");
  expect(queue.getAttribute("aria-label")).toContain("Alpha");
});

const messageRow = (id: string) => host.querySelector<HTMLElement>(`[data-chat-body-rich-slot="${id}"]`)!;
const selectButton = (root: HTMLElement, selector: string) => act(() => root.querySelector<HTMLButtonElement>(selector)!.click());
async function showMessages(busy = false, requestId = "request") {
  vi.spyOn(mode, "useAdvancedMode").mockReturnValue(false);
  catalog.setEntries([entry("message"), entry("composer")]);
  const shown: Bot = { ...bot, busy, messages: [
    { id: requestId, role: "user", kind: "text", at: 1, text: "Give me an example" },
    { id: "answer", role: "bot", kind: "text", at: 2, text: "**Ready** with `code`\n\n- one\n- two\n\n[Docs](https://example.org)" },
  ] };
  state = { ...state, bots: [shown] };
  await render(h(ChatView, { bot: shown }));
}
const menuEntries = (row: HTMLElement) => [...row.querySelectorAll("[role=menuitem]")].map((el) => el.textContent);
const openActions = (row: HTMLElement) => selectButton(row, '[data-testid="message-actions"] button[aria-label="Message actions"]');

it("keeps ordinary replies in the Markdown renderer with the full message menu", async () => {
  await showMessages();
  const row = messageRow("answer");
  expect(row.querySelector("strong")?.textContent).toBe("Ready");
  expect(row.querySelector("code")?.textContent).toBe("code");
  expect(row.querySelectorAll("li")).toHaveLength(2);
  expect(row.querySelector("a")?.textContent).toBe("Docs");
  await openActions(row);
  expect(menuEntries(row)).toEqual(expect.arrayContaining([
    "Reply", "Copy message", "Show raw markdown", "Edit message", "Regenerate response",
    "Delete message", "Bookmark / Note", "Copy message ID",
  ]));
});

it.each(["answer", "request"])("edits a saved %s directly without sending a new turn", async (id) => {
  await showMessages();
  const row = messageRow(id);
  await openActions(row);
  await act(() => [...row.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].find((button) => button.textContent === "Edit message")!.click());
  expect(Boolean(row.querySelector("[data-save-resend]"))).toBe(id === "request");
  const editor = row.querySelector("textarea")!;
  expect(editor.value).toContain(id === "request" ? "Give me" : "**Ready**");
  await selectButton(row, "[data-save-direct]");
  expect(dispatch).toHaveBeenCalledWith({ type: "patchHistoryMessage", threadId: "main", messageId: id, text: editor.value });
  expect(row.querySelector("textarea")).toBeNull();
  expect(dispatch.mock.calls.some(([a]) => a.type === "editMessage" || a.type === "send")).toBe(false);
});

it("keeps edit and delete out of the busy menu while retaining copy, reply and bookmark", async () => {
  await showMessages(true);
  const row = messageRow("request");
  await openActions(row);
  expect(menuEntries(row)).toEqual(expect.arrayContaining(["Reply", "Copy message", "Bookmark / Note"]));
  expect(menuEntries(row)).not.toContain("Edit message");
  expect(menuEntries(row)).not.toContain("Delete message");
});

it("does not allow edits or deletion before a send is acknowledged", async () => {
  await showMessages(false, "optimistic-id");
  const row = messageRow("optimistic-id");
  await openActions(row);
  expect(menuEntries(row)).not.toContain("Edit message");
  expect(menuEntries(row)).not.toContain("Delete message");
  expect(menuEntries(row)).not.toContain("Bookmark / Note");
});

it("keeps IME candidate keys local and opens the last editable prompt with ArrowUp", async () => {
  await showMessages();
  const input = host.querySelector("[data-chat-body-input]")!;
  const up = (isComposing: boolean) => act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true, isComposing }));
  });
  await up(true);
  expect(host.querySelector("[data-message-inline-editor]")).toBeNull();
  await up(false);
  const row = messageRow("request");
  expect(row.querySelector("textarea")?.value).toBe("Give me an example");
  await selectButton(row, "[data-save-resend]");
  expect(dispatch).toHaveBeenCalledWith({ type: "editMessage", botId: "alpha", threadId: "main", messageId: "request", text: "Give me an example" });
});
