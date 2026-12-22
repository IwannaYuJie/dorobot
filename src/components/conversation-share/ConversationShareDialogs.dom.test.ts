// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  const state = { ...original.initialState, config: { ...original.initialState.config, team: { id: "acme", name: "Acme" } },
    bots: [{ id: "scout", name: "Scout", threadId: "t1", tasks: [] }] };
  return { ...original, useStore: () => ({ state, dispatch: vi.fn() }) };
});

const { ConversationShareDialogs } = await import("./ConversationShareDialogs");
const { closeConversationDialog, openConversationDialog, shareChoices } = await import("./conversation-share");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let sent: Array<{ method: string; path: string; body: unknown }> = [];
let answer: (method: string, path: string) => Response;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  sent = [];
  answer = (method) => (method === "GET" ? reply(200, { shared: null, people: [{ email: "ana@acme.test", name: "Ana" }, { email: "marta@acme.test", name: "Marta" }] }) : reply(200, { shared: "team" }));
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(input, "http://x").pathname;
    sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return answer(method, path);
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => closeConversationDialog());
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((each) => each.textContent === label)!;
async function show(next: Parameters<typeof openConversationDialog>[0]) {
  await act(async () => root.render(createElement(ConversationShareDialogs)));
  await act(async () => openConversationDialog(next));
  await settle();
}

describe("which actions a conversation offers", () => {
  it("shares a private one either way, widens one shared with one person, and nothing else", () => {
    const bot = {};
    expect(shareChoices(bot, { private: true }, true)).toEqual({ team: true, person: true });
    expect(shareChoices(bot, { shared: true, sharedWith: { name: "Marta", byYou: true } }, true)).toEqual({ team: true, person: false });
    expect(shareChoices(bot, { shared: true, sharedWith: { name: "Rui" } }, true)).toEqual({ team: false, person: false });
    expect(shareChoices(bot, { shared: true }, true)).toEqual({ team: false, person: false });
    expect(shareChoices(bot, {}, true), "a team conversation").toEqual({ team: false, person: false });
    expect(shareChoices(bot, { private: true, sharedChat: true }, true)).toEqual({ team: false, person: false });
    expect(shareChoices({ defaultBot: { person: "rui@acme.test" } }, { private: true }, true), "their own MausBot").toEqual({ team: false, person: false });
    expect(shareChoices(bot, { private: true }, false), "off a team").toEqual({ team: false, person: false });
  });
});

describe("the confirm step", () => {
  it("says who will read the whole conversation when it goes to the team, and that it can't be made private again", async () => {
    await show({ kind: "team", botId: "scout", threadId: "t9" });
    expect(dialog()?.textContent).toContain("Share with the team?");
    expect(dialog()?.textContent).toContain("Everyone in Acme who can use Scout will be able to read this whole conversation, including everything already in it and its files, and write in it. It moves to the Team side. It can't be made private again.");
    expect(sent, "nothing is sent before the person confirms").toEqual([]);
    await act(async () => button("Share with the team").click());
    await settle();
    expect(sent).toEqual([{ method: "POST", path: "/api/bots/scout/tasks/t9/share", body: { with: "team" } }]);
    expect(dialog()).toBeNull();
  });

  it("names the one person who will read it, admins kept out, and shares with the one chosen", async () => {
    await show({ kind: "person", botId: "scout", threadId: "t9" });
    expect(sent).toEqual([{ method: "GET", path: "/api/bots/scout/tasks/t9/share", body: undefined }]);
    expect(dialog()?.textContent).toContain("Ana will be able to read this whole conversation, including everything already in it and its files, and carry it on with Scout. Nobody else can see it, admins included. It can't be made private again.");
    const select = dialog()!.querySelector("select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["Ana", "Marta"]);
    await act(async () => { select.value = "marta@acme.test"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(dialog()?.textContent).toContain("Marta will be able to read this whole conversation");
    await act(async () => button("Share with Marta").click());
    await settle();
    expect(sent.at(-1)).toEqual({ method: "POST", path: "/api/bots/scout/tasks/t9/share", body: { with: { email: "marta@acme.test" } } });
    expect(dialog()).toBeNull();
  });

  it("says so when nobody else can chat with the bot, and has nothing to confirm", async () => {
    answer = () => reply(200, { shared: null, people: [] });
    await show({ kind: "person", botId: "scout", threadId: "t9" });
    expect(dialog()?.textContent).toContain("Nobody else on the team can chat with Scout yet.");
    expect(button("Share with…").disabled).toBe(true);
  });

  it("keeps the dialog open with the server's words when it refuses", async () => {
    answer = (method) => (method === "GET" ? reply(200, { shared: null, people: [] }) : reply(409, { error: "Scout is still working here. Share it once it's done.", errorKey: "serverError.share.busy", errorParams: { bot: "Scout" } }));
    await show({ kind: "team", botId: "scout", threadId: "t9" });
    await act(async () => button("Share with the team").click());
    await settle();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("Scout is still working here. Share it once it's done.");
  });
});

it("keeps the conversation sharing step open on IME Escape", async () => {
  await show({ kind: "team", botId: "scout", threadId: "t9" });
  for (const init of [{ isComposing: true }, { keyCode: 229 }, {}]) {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, ...init });
    act(() => { dialog()!.dispatchEvent(event); });
    expect(Boolean(dialog())).toBe(Boolean(init.isComposing || init.keyCode));
  }
  expect(sent).toEqual([]);
});
