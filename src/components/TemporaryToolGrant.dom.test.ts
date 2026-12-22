// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Task } from "@/state/store";
import { api } from "@/state/api";
import { TemporaryToolGrant } from "./TemporaryToolGrant";

vi.mock("@/state/api", () => ({ api: vi.fn() }));
let host: HTMLDivElement, root: Root, task: Task;
const draw = () => flushSync(() => root.render(createElement(TemporaryToolGrant, { botId: "bot", task })));
const buttons = () => host.querySelectorAll("button");
beforeEach(() => {
  setLocale("en");
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  task = { threadId: "work", openedBy: { name: "Lead" }, toolGrant: {
    allow: ["mcp:vps:host_info"], targets: ["sample-host"], expiresAt: Date.now() + 120_000,
  } } as Task;
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("restores the countdown from absolute expiry, expands details and expires on the minute", () => {
  draw();
  expect(host.textContent).toContain("VPS · 2 min left");
  flushSync(() => buttons()[0]!.click());
  expect(host.textContent).toContain("sample-host");
  expect(host.textContent).toContain("mcp:vps:host_info");
  expect(host.textContent).toContain("cannot undo");
  flushSync(() => root.render(null));
  vi.advanceTimersByTime(60_000);
  draw();
  expect(host.textContent).toContain("VPS · 1 min left");
  flushSync(() => vi.advanceTimersByTime(60_000));
  expect(host.textContent).toBe("");
});

it("suppresses duplicate revocation, reports failure and permits a retry", async () => {
  draw();
  vi.mocked(api).mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ ok: true });
  flushSync(() => { buttons()[1]!.click(); buttons()[1]!.click(); });
  expect(api).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  draw();
  expect(host.querySelector("[role=alert]")).toBeTruthy();
  flushSync(() => buttons()[1]!.click());
  await vi.advanceTimersByTimeAsync(0);
  draw();
  expect(api).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe("");
});

it("renders nothing for a legacy task or after a broadcast removes access", () => {
  draw();
  task = { ...task, toolGrant: undefined };
  draw();
  expect(host.childElementCount).toBe(0);
});
