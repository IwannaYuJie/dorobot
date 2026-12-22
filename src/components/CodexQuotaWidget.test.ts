// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, setLocale } from "@/lib/i18n";
import { PHONE_LAYOUT } from "@/lib/use-media-query";
import { resetCodexQuotaCache } from "@/state/codex-quota";
import type { InstanceInfo } from "@/state/store";
import type { CodexQuotaSnapshot } from "../../shared/codex-quota";
import { SessionStatsBar } from "./SessionStatsBar";

const instance: InstanceInfo = {
  driverKind: "codex", instanceId: "codex", displayName: "Codex",
  snapshot: { state: "available", billing: "subscription", authenticated: true },
  models: { default: "gpt", options: [{ id: "gpt", label: "GPT" }, { id: "gpt+priority", label: "Fast" }, { id: "third", label: "Other", custom: true }] },
};
const meter = (remainingPercent: number | null) => ({
  available: remainingPercent != null, remainingPercent, usedPercent: remainingPercent == null ? null : 100 - remainingPercent, resetsAt: null,
});
function snapshot(five: number | null, weekly: number | null): CodexQuotaSnapshot {
  return {
    instanceId: "codex", status: "ok", stale: false, fetchedAt: new Date().toISOString(),
    nextRefreshAt: 0, expiresAt: Date.now() + 300_000,
    usage: { plan: "prolite", fiveHour: meter(five), weekly: meter(weekly), models: [], extra: [] },
  };
}

let host: HTMLDivElement, root: Root;
const request = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const pill = () => host.querySelector<HTMLButtonElement>('[data-stats-capsule="quota"]');
const panel = () => host.querySelector("[data-codex-quota-popover]");
const refresh = () => host.querySelector<HTMLButtonElement>("[data-codex-quota-refresh]");
const click = (button: HTMLButtonElement | null) => flushSync(() => button!.click());
const render = (info = instance, model = "gpt", speakerId = "a", busy = false) => flushSync(() =>
  root.render(createElement(SessionStatsBar, {
    groupId: "room", threadId: "thread", speakerId, instanceId: info.instanceId,
    instance: info, model, driverKind: info.driverKind, busy,
  })));
beforeEach(async () => {
  await loadLocale("zh");
  setLocale("zh");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  request.mockReset().mockImplementation(async () => Response.json(snapshot(null, 98)));
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
    path.includes("/api/codex/") ? request(path, init) : Promise.resolve(Response.json({}, { status: 404 })));
});
afterEach(() => {
  flushSync(() => root.unmount());
  resetCodexQuotaCache();
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("GPT quota capsule", () => {
  it("keeps excluded subscriptions and third-party selections silent while allowing Fast", async () => {
    for (const info of [
      { ...instance, codexEndpoint: {} as InstanceInfo["codexEndpoint"] },
      { ...instance, instanceId: "codex-endpoint-foo" },
      { ...instance, managed: { organizationId: "o", organizationName: "m" } },
      ...([{ chatgptPlan: true }, { authenticated: false }, { billing: "metered" }, { account: { method: "api-key" } }] as const)
        .map(patch => ({ ...instance, snapshot: { ...instance.snapshot, ...patch } })),
    ]) {
      render(info);
      expect(pill()).toBeNull();
    }
    render(instance, "third");
    expect(pill()).toBeNull();
    expect(request).not.toHaveBeenCalled();
    render(instance, "gpt+priority");
    await vi.waitFor(() => expect(pill()?.textContent).toBe("周 98%"));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("preserves weekly liquid during POST, shows cooldown and omits the empty 5h meter", async () => {
    render();
    await vi.waitFor(() => expect(pill()?.textContent).toBe("周 98%"));
    click(pill());
    expect(panel()?.textContent).toContain("prolite");
    expect(panel()?.querySelectorAll('[role="meter"]')).toHaveLength(1);
    const level = () => pill()?.querySelector(".quota-level")?.getAttribute("style");
    const before = level();
    expect(before).toContain("4.51px");
    let resolve!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    click(refresh());
    expect(panel()?.querySelector("[data-reset-credits]")).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    expect(level()).toBe(before);
    expect(request.mock.calls[1]).toMatchObject(["/api/codex/quota/refresh", { method: "POST", body: '{"instanceId":"codex"}' }]);
    resolve(Response.json({ ...snapshot(null, 0), nextRefreshAt: Date.now() + 30_000 }));
    await vi.waitFor(() => expect(pill()?.textContent).toBe("周 0%"));
    expect(refresh()?.disabled).toBe(true);
    expect(pill()?.querySelector('[data-quota-tone="critical"]')).toBeTruthy();
  });

  it("uses the tighter window for warnings and closes on group, model and instance changes", async () => {
    request.mockResolvedValueOnce(Response.json(snapshot(80, 32)));
    render();
    await vi.waitFor(() => expect(pill()?.textContent).toBe("5h 80% · 周 32%"));
    expect(pill()?.querySelector('[data-quota-tone="caution"]')).toBeTruthy();
    click(pill());
    expect(panel()?.querySelectorAll('[role="meter"]')).toHaveLength(2);
    render(instance, "gpt", "b");
    expect(panel()).toBeNull();
    click(pill());
    render(instance, "gpt+priority", "b");
    expect(panel()).toBeNull();
    click(pill());
    request.mockResolvedValueOnce(Response.json({ ...snapshot(80, null), instanceId: "chatgpt" }));
    render({ ...instance, instanceId: "chatgpt" }, "gpt+priority", "b");
    expect(panel()).toBeNull();
    expect(pill()?.textContent).not.toContain("32%");
    await vi.waitFor(() => expect(pill()?.textContent).toBe("5h 80%"));
  });

  it("separates model and extra meters in a scrollable phone popover without inventing a main window", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_LAYOUT, addEventListener() {}, removeEventListener() {} }));
    const data = snapshot(null, null);
    const extra = { label: "Daily", remainingPercent: 92, usedPercent: 8, resetsAt: null };
    data.usage!.extra = [extra];
    data.usage!.models = [{ name: "Code review", windows: [{ ...extra, label: "Weekly" }] }];
    request.mockResolvedValueOnce(Response.json(data));
    render();
    await vi.waitFor(() => expect(pill()?.textContent).toBe("GPT 配额"));
    click(pill());
    expect(panel()?.closest("[data-stats-popover]")).toBeTruthy();
    expect(panel()?.className).toContain("max-h-");
    expect(panel()?.querySelector(".overflow-y-auto")?.querySelectorAll("section")).toHaveLength(2);
    expect(panel()?.textContent).toContain("Code review");
    expect(panel()?.textContent).toContain("Daily");
  });

  it("distinguishes a missing reading from zero and clears an earlier login", async () => {
    render();
    await vi.waitFor(() => expect(pill()?.textContent).toBe("周 98%"));
    request.mockResolvedValueOnce(Response.json({ ...snapshot(null, null), usage: null, status: "unavailable" }));
    render({ ...instance, snapshot: { ...instance.snapshot, account: { email: "new@example.invalid" } } });
    expect(pill()?.textContent).not.toContain("98%");
    await vi.waitFor(() => expect(pill()?.textContent).toBe("—"));
    click(pill());
    expect(panel()?.textContent).toContain("暂时无法获取");
    expect(panel()?.querySelector('[role="meter"]')).toBeNull();
  });

  it("rechecks a reset once even if the same expired deadline comes back", async () => {
    vi.useFakeTimers();
    const data = snapshot(80, null);
    data.usage!.fiveHour.resetsAt = new Date(Date.now() + 2_000).toISOString();
    request.mockImplementation(async () => Response.json(data));
    render();
    await vi.advanceTimersByTimeAsync(500);
    click(pill());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

it("shows the expiring dot without fetching details until open, confirms the exact card and updates automation", async () => {
  const expiry = Date.now() + 3_600_000;
  const next = { creditId: "RateLimitResetCredit_543210", expiresAt: expiry };
  const account = "a".repeat(64);
  const card = { account, next, held: 2, applicable: 0, canRedeem: true, autoRedeemBeforeExpiry: false };
  const post = vi.fn();
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path.includes("/api/codex/quota")) return Response.json({ ...snapshot(80, 90), creditsAvailable: true, creditExpiresAt: expiry });
    if (!path.includes("reset-credits")) return Response.json({}, { status: 404 });
    post(path, init?.body && JSON.parse(String(init.body)));
    if (path.endsWith("/auto")) card.autoRedeemBeforeExpiry = true;
    return Response.json(card);
  });
  const button = (sel: string) => host.querySelector<HTMLButtonElement>(sel);
  render();
  await vi.waitFor(() => expect(pill()?.querySelector("[data-credit-expiring]")).toBeTruthy());
  expect(post).not.toHaveBeenCalled();
  click(pill());
  await vi.waitFor(() => expect(panel()?.textContent).toContain("持有 2 张 · 当前可用 0 张"));
  click(button("[data-reset-credits] [role=switch]"));
  await vi.waitFor(() => expect(button("[data-reset-credits] [role=switch]")?.getAttribute("aria-checked")).toBe("true"));
  click(button("[data-use-credit]"));
  expect(panel()?.textContent).toContain("543210");
  expect(panel()?.textContent).toContain("仍可尝试");
  expect(post).toHaveBeenCalledTimes(2);
  click(button("[data-confirm-credit]"));
  await vi.waitFor(() => expect(post).toHaveBeenLastCalledWith("/api/codex/reset-credits/use", { account, instanceId: "codex", ...next }));
});
