// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "@/lib/i18n";
import { PluginsPanel } from "./PluginsPanel";
import { OllamaServer } from "./OllamaServer";
import { TeamLibraryPanel } from "./TeamLibraryPanel";
import { ShareTeamDialog } from "./ShareTeamDialog";
import { SharePresetDialog } from "./SharePresetDialog";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), api: vi.fn((_path: string) => new Promise(() => {})) }));
vi.mock("@/state/store", async (load) => {
  const store = await load<typeof import("@/state/store")>();
  return { ...store, api: fixture.api, useStore: () => ({ state: store.initialState, dispatch: fixture.dispatch }) };
});

const composing = [{ isComposing: true }, { keyCode: 229 }];
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  flushSync(() => target.dispatchEvent(event));
  return event;
}

it("keeps Plugins open during candidate cancellation", () => {
  flushSync(() => root.render(createElement(PluginsPanel)));
  const panel = document.querySelector('[role="dialog"]')!;
  for (const init of composing) expect(press(panel, "Escape", init).defaultPrevented).toBe(false);
  expect(fixture.dispatch).not.toHaveBeenCalledWith({ type: "togglePlugins", open: false });
  press(panel, "Escape");
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "togglePlugins", open: false });
});

it("checks the Ollama address only on a plain Enter", () => {
  flushSync(() => root.render(createElement(OllamaServer, { visible: false })));
  const address = host.querySelector("input")!;
  for (const init of composing) press(address, "Enter", init);
  expect(fixture.api).not.toHaveBeenCalled();
  press(address, "Enter");
  expect(fixture.api).toHaveBeenCalledWith("/api/instances/ollama");
});

it.each([
  ["templates.import", "templates.githubUrl", "https://github.com/example/team", "/api/team-library/github"],
  ["templates.fromFolder", "templates.projectFolder", "/tmp/project", "/api/teams/scout?cwd=%2Ftmp%2Fproject"],
] as const)("keeps candidate keys local to the library input on %s", (tab, label, value, path) => {
  const onClose = vi.fn();
  flushSync(() => root.render(createElement(TeamLibraryPanel, { onClose, onImported: vi.fn(), returnFocusRef: { current: null } })));
  flushSync(() => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(button => button.textContent === t(tab))!.click());
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${t(label)}"]`)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
  fixture.api.mockClear();
  for (const init of composing) {
    press(input, "Enter", init);
    press(input, "Escape", init);
  }
  expect(fixture.api).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  press(input, "Enter");
  expect(fixture.api.mock.calls[0]?.[0]).toBe(path);
  press(input, "Escape");
  expect(onClose).toHaveBeenCalledOnce();
});

it.each(["team", "preset"])("leaves the %s sharing form open on IME Escape", kind => {
  const onClose = vi.fn();
  flushSync(() => root.render(kind === "team" ? createElement(ShareTeamDialog, { team: "Example", onClose }) : createElement(SharePresetDialog, { onClose })));
  const dialog = document.querySelector('[role="dialog"]')!;
  for (const init of composing) press(dialog, "Escape", init);
  expect(onClose).not.toHaveBeenCalled();
  press(dialog, "Escape");
  expect(onClose).toHaveBeenCalledOnce();
});
