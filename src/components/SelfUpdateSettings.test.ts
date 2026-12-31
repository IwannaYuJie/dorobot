import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", () => ({
  useStore: () => ({ state: {}, dispatch: vi.fn() }),
}));

import { appVersion, displayVersion } from "@/lib/app-links";
import { resetSelfUpdateStoreForTests } from "@/lib/self-update";
import { SelfUpdateSettings } from "./SelfUpdateSettings";
import { SidebarUpdateButton } from "./SidebarUpdateButton";

afterEach(() => {
  resetSelfUpdateStoreForTests();
});

describe("SelfUpdate UI components", () => {
  it.each([
    ["1.4.0", "1.4.5", "1.4.0 · Web 1.4.5"],
    ["1.4.5", "1.4.5", "1.4.5"],
    ["1.4.5", "1.4.4", "1.4.5 · Web 1.4.4"],
    ["1.4.0", "dev", "1.4.0"],
  ])("formats host %s and loaded Web %s", (host, web, expected) => {
    expect(displayVersion(host, web)).toBe(expected);
  });

  it.each(["disabled", "launcher"] as const)("shows both builds in %s mode", (mode) => {
    resetSelfUpdateStoreForTests({
      status: { currentVersion: "1.4.0", currentBuild: 100040000, mode, canApply: false, phase: "idle", available: false, busyBots: [] },
    });
    for (const view of [SidebarUpdateButton, SelfUpdateSettings]) {
      expect(renderToStaticMarkup(createElement(view))).toContain(`v1.4.0 · Web ${appVersion()}`);
    }
  });

  it("shows just the current version without update controls when disabled", () => {
    resetSelfUpdateStoreForTests({
      status: {
        currentVersion: "0.1.161-doro.110", currentBuild: 110, mode: "disabled",
        canApply: false, phase: "idle", available: false, busyBots: [],
      },
    });
    const settings = renderToStaticMarkup(createElement(SelfUpdateSettings));
    expect(settings).toContain("v0.1.161-doro.110");
    expect(settings).not.toContain("data-self-update");
    expect(settings).not.toContain('data-settings-block="updates"');
    const sidebar = renderToStaticMarkup(createElement(SidebarUpdateButton));
    expect(sidebar).toContain("v0.1.161-doro.110");
    expect(sidebar).not.toContain("data-sidebar-update");
    expect(renderToStaticMarkup(createElement(SidebarUpdateButton, { iconOnly: true }))).toBe("");
  });

  it("renders sidebar version quietly when up to date and lights red dot when update is available", () => {
    resetSelfUpdateStoreForTests({
      status: {
        currentVersion: "0.1.161-doro.45",
        currentBuild: 45,
        mode: "launcher",
        canApply: true,
        phase: "up-to-date",
        available: false,
        busyBots: [],
      },
    });
    const cleanHtml = renderToStaticMarkup(createElement(SidebarUpdateButton));
    expect(cleanHtml).toContain("v0.1.161-doro.45");
    expect(cleanHtml).not.toContain("data-sidebar-update-dot");

    resetSelfUpdateStoreForTests({
      status: {
        currentVersion: "0.1.161-doro.45",
        currentBuild: 45,
        mode: "launcher",
        canApply: true,
        phase: "available",
        available: true,
        latest: {
          version: "0.1.161-doro.46",
          build: 46,
          publishedAt: "2026-11-29T10:00:00Z",
          notes: "New release",
          size: 2048,
          minNodeVersion: "24.0.0",
          nodeCompatible: true,
        },
        busyBots: [],
      },
    });
    const availHtml = renderToStaticMarkup(createElement(SidebarUpdateButton));
    expect(availHtml).toContain("data-sidebar-update-dot");
    expect(availHtml).toContain("bg-danger");
  });

  it("shows Update now button only in launcher mode and hides it in systemd managed mode", () => {
    resetSelfUpdateStoreForTests({
      status: {
        currentVersion: "0.1.161-doro.45",
        currentBuild: 45,
        mode: "launcher",
        canApply: true,
        phase: "available",
        available: true,
        latest: {
          version: "0.1.161-doro.46",
          build: 46,
          publishedAt: "2026-11-29T10:00:00Z",
          notes: "- Fix issue",
          size: 4096,
          minNodeVersion: "24.0.0",
          nodeCompatible: true,
        },
        busyBots: [],
      },
    });
    const launcherHtml = renderToStaticMarkup(createElement(SelfUpdateSettings));
    expect(launcherHtml).toContain("data-self-update-check");
    expect(launcherHtml).toContain("data-self-update-apply");
    expect(launcherHtml).toContain("- Fix issue");

    resetSelfUpdateStoreForTests({
      status: {
        currentVersion: "0.1.161-doro.45",
        currentBuild: 45,
        mode: "managed",
        canApply: false,
        modeReason: "当前为服务端托管部署，仅支持版本检查，请由管理员使用发布脚本升级。",
        phase: "available",
        available: true,
        latest: {
          version: "0.1.161-doro.46",
          build: 46,
          publishedAt: "2026-11-29T10:00:00Z",
          notes: "- Fix issue",
          size: 4096,
          minNodeVersion: "24.0.0",
          nodeCompatible: true,
        },
        busyBots: [],
      },
    });
    const managedHtml = renderToStaticMarkup(createElement(SelfUpdateSettings));
    expect(managedHtml).toContain("data-self-update-check");
    expect(managedHtml).not.toContain("data-self-update-apply");
    expect(managedHtml).toContain("data-self-update-mode-note");
  });

  it("renders busy-bot confirmation choices and rollback status notice cleanly", () => {
    resetSelfUpdateStoreForTests({
      status: {
        currentVersion: "0.1.161-doro.45",
        currentBuild: 45,
        mode: "launcher",
        canApply: true,
        phase: "available",
        available: true,
        busyBots: [{ id: "b1", name: "示例助手" }],
        lastResult: {
          ok: false,
          action: "rolled-back",
          fromVersion: "0.1.161-doro.45",
          targetVersion: "0.1.161-doro.46",
          reason: "健康检查超时",
          at: "2026-11-29T10:00:00Z",
        },
      },
      busyPrompt: { count: 1, bots: [{ id: "b1", name: "示例助手" }] },
    });
    const html = renderToStaticMarkup(createElement(SelfUpdateSettings));
    expect(html).toContain("data-self-update-busy-prompt");
    expect(html).toContain("data-self-update-when-idle");
    expect(html).toContain("data-self-update-force");
    expect(html).toContain("data-self-update-last-result");
    expect(html).toContain("健康检查超时");
  });
});
