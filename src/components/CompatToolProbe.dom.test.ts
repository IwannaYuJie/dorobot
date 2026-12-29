// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import {
  compatProbeModels,
  compatToolProbeErrorText,
  describeCompatToolProbe,
  isCompatToolProbeResponse,
} from "@/lib/compat-tool-probe";
import { ApiError } from "@/state/api";
import type { InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  refreshInstances: vi.fn(),
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: fixture.api,
    useStore: () => ({
      state: { ...original.initialState, instances: [] },
      dispatch: fixture.dispatch,
      refreshInstances: fixture.refreshInstances,
      refreshModels: vi.fn(),
      flushBotPatches: vi.fn(),
    }),
  };
});

import { CompatToolProbeControl } from "./OpenAiCompatServers";

type CompatTestServer = InstanceInfo & { managedModels?: string[] };

const makeServer = (extra: Partial<CompatTestServer> = {}): CompatTestServer => ({
  instanceId: "openai-compat-1",
  driverKind: "openai-compat",
  displayName: "Zhipu",
  snapshot: { state: "available", authenticated: true },
  models: { default: "glm-5", options: [{ id: "glm-5", label: "glm-5" }, { id: "qwen3", label: "qwen3" }] },
  managedModels: ["glm-5", "qwen3"],
  ...extra,
} as unknown as InstanceInfo);

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("zh");
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
  fixture.refreshInstances.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync(() => {});
};

describe("compat tool probe helpers", () => {
  it("deduplicates saved models with default first", () => {
    expect(compatProbeModels(makeServer({
      models: { default: "qwen3", options: [{ id: "glm-5", label: "glm-5" }, { id: "qwen3", label: "qwen3" }] },
      managedModels: ["glm-5", "deepseek-chat"],
    }))).toEqual(["qwen3", "glm-5", "deepseek-chat"]);
  });

  it("validates and maps all three mutually exclusive statuses plus failed reasons", () => {
    setLocale("zh");
    expect(isCompatToolProbeResponse({ status: "tool" })).toBe(true);
    expect(isCompatToolProbeResponse({ status: "text" })).toBe(true);
    expect(isCompatToolProbeResponse({ status: "failed", reason: "incomplete" })).toBe(true);
    expect(isCompatToolProbeResponse({ status: "failed" })).toBe(false);
    expect(isCompatToolProbeResponse({ ok: true })).toBe(false);

    expect(describeCompatToolProbe({ status: "tool" })).toMatchObject({ tone: "success", title: "工具调用正常" });
    expect(describeCompatToolProbe({ status: "text" })).toMatchObject({ tone: "warning", title: "仅返回文本" });
    for (const [reason, snippet] of [
      ["configuration", "密钥"],
      ["timeout", "超时"],
      ["request", "拒绝"],
      ["incomplete", "截断"],
      ["invalid-call", "调用结构"],
    ] as const) {
      const summary = describeCompatToolProbe({ status: "failed", reason });
      expect(summary.tone).toBe("danger");
      expect(summary.title).toBe("请求未完成或失败");
      expect(summary.detail).toContain(snippet);
    }

    expect(compatToolProbeErrorText(new ApiError("unknown instance", 404, {}))).toContain("实例不存在");
    expect(compatToolProbeErrorText(new ApiError("read only", 403, {}))).toBe("read only");
  });
});

describe("CompatToolProbeControl", () => {
  it("never auto-runs on mount, shows light cost note, sends POST test-tools on click, and never mutates settings", async () => {
    fixture.api.mockResolvedValueOnce({ status: "tool" });
    flushSync(() => root.render(createElement(CompatToolProbeControl, { server: makeServer() })));
    await settle();

    // Never runs automatically on mount
    expect(fixture.api).not.toHaveBeenCalled();
    expect(host.textContent).toContain("轻量模型请求");
    expect(host.textContent).toContain("少量费用");

    const btn = host.querySelector<HTMLButtonElement>('[data-compat-tool-test="openai-compat-1"]')!;
    expect(btn.textContent).toContain("测试工具调用");
    flushSync(() => btn.click());
    await settle();

    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/instances/openai-compat-1/test-tools", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5" }),
    });
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(fixture.refreshInstances).not.toHaveBeenCalled();

    const result = host.querySelector('[data-compat-tool-test-result="tool"]')!;
    expect(result.textContent).toContain("工具调用正常");
  });

  it("renders text-only, failed/incomplete, and non-200 HTTP errors cleanly without disabling the model", async () => {
    fixture.api
      .mockResolvedValueOnce({ status: "text" })
      .mockResolvedValueOnce({ status: "failed", reason: "incomplete" })
      .mockRejectedValueOnce(new ApiError("unknown instance", 404, {}));

    flushSync(() => root.render(createElement(CompatToolProbeControl, { server: makeServer() })));
    const btn = () => host.querySelector<HTMLButtonElement>('[data-compat-tool-test="openai-compat-1"]')!;

    flushSync(() => btn().click());
    await settle();
    expect(host.querySelector('[data-compat-tool-test-result="text"]')!.textContent).toContain("仅返回文本");

    flushSync(() => btn().click());
    await settle();
    const failed = host.querySelector('[data-compat-tool-test-result="failed"]')!;
    expect(failed.getAttribute("data-compat-tool-test-reason")).toBe("incomplete");
    expect(failed.textContent).toContain("请求未完成或失败");
    expect(failed.textContent).toContain("截断");

    flushSync(() => btn().click());
    await settle();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("无法测试该已保存服务器");
    expect(btn().disabled).toBe(false);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("hides itself for non-openai-compat or readOnly instances, and allows typing a model when none are listed", async () => {
    flushSync(() => root.render(createElement(CompatToolProbeControl, { server: makeServer({ readOnly: true }) })));
    expect(host.querySelector("[data-compat-tool-probe]")).toBeNull();

    flushSync(() => root.render(createElement(CompatToolProbeControl, { server: makeServer({ driverKind: "codex" }) })));
    expect(host.querySelector("[data-compat-tool-probe]")).toBeNull();

    fixture.api.mockResolvedValueOnce({ status: "tool" });
    flushSync(() => root.render(createElement(CompatToolProbeControl, {
      server: makeServer({ models: { default: "", options: [] }, managedModels: [] }),
    })));
    const btn = () => host.querySelector<HTMLButtonElement>('[data-compat-tool-test="openai-compat-1"]')!;
    expect(btn().disabled).toBe(true);
    const input = host.querySelector<HTMLInputElement>("input")!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "custom-model-v1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(btn().disabled).toBe(false);
    flushSync(() => btn().click());
    await settle();
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/openai-compat-1/test-tools", {
      method: "POST",
      body: JSON.stringify({ model: "custom-model-v1" }),
    });
  });

  it("drops a late response from model A after a model-list refresh switches selection to model B", async () => {
    let resolveA!: (value: unknown) => void;
    let rejectA!: (cause: unknown) => void;
    let resolveB!: (value: unknown) => void;
    fixture.api
      .mockImplementationOnce(() => new Promise((resolve) => { resolveA = resolve; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectA = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveB = resolve; }));

    const serverA = makeServer({
      models: { default: "glm-5", options: [{ id: "glm-5", label: "glm-5" }, { id: "qwen3", label: "qwen3" }] },
      managedModels: ["glm-5", "qwen3"],
    });
    const serverB = makeServer({
      models: { default: "qwen3", options: [{ id: "qwen3", label: "qwen3" }] },
      managedModels: ["qwen3"],
    });

    flushSync(() => root.render(createElement(CompatToolProbeControl, { server: serverA })));
    const btn = () => host.querySelector<HTMLButtonElement>('[data-compat-tool-test="openai-compat-1"]')!;
    const select = () => host.querySelector<HTMLSelectElement>("select")!;

    // Start probing model A (glm-5)
    flushSync(() => btn().click());
    expect(btn().disabled).toBe(true);

    // Model list refreshes/edits and removes glm-5 -> selection switches to qwen3
    flushSync(() => root.render(createElement(CompatToolProbeControl, { server: serverB })));
    expect(select().value).toBe("qwen3");
    expect(btn().disabled).toBe(false);
    expect(host.querySelector("[data-compat-tool-test-result]")).toBeNull();

    // Late response for glm-5 arrives -> must NOT appear under qwen3
    resolveA({ status: "tool" });
    await settle();
    expect(host.querySelector("[data-compat-tool-test-result]")).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();

    // Start probing qwen3, switch to deepseek-chat, start probing deepseek-chat, then reject qwen3 late
    flushSync(() => btn().click());
    const serverC = makeServer({
      models: { default: "deepseek-chat", options: [{ id: "deepseek-chat", label: "deepseek-chat" }] },
      managedModels: ["deepseek-chat"],
    });
    flushSync(() => root.render(createElement(CompatToolProbeControl, { server: serverC })));
    expect(select().value).toBe("deepseek-chat");
    expect(btn().disabled).toBe(false);

    flushSync(() => btn().click());
    rejectA(new ApiError("stale failure", 500, {}));
    await settle();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(btn().disabled).toBe(true);

    resolveB({ status: "text" });
    await settle();
    expect(host.querySelector('[data-compat-tool-test-result="text"]')!.textContent).toContain("仅返回文本");
    expect(btn().disabled).toBe(false);
  });

  it("isolates late probe results when switching to another instance that shares the same model name", async () => {
    let resolveFirst!: (value: unknown) => void;
    fixture.api.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));

    const first = makeServer({
      instanceId: "openai-compat-1",
      models: { default: "gpt-4o", options: [{ id: "gpt-4o", label: "gpt-4o" }] },
      managedModels: ["gpt-4o"],
    });
    const second = makeServer({
      instanceId: "openai-compat-2",
      models: { default: "gpt-4o", options: [{ id: "gpt-4o", label: "gpt-4o" }] },
      managedModels: ["gpt-4o"],
    });

    flushSync(() => root.render(createElement(CompatToolProbeControl, { server: first })));
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-compat-tool-test="openai-compat-1"]')!.click());

    flushSync(() => root.render(createElement(CompatToolProbeControl, { server: second })));
    expect(host.querySelector<HTMLButtonElement>('[data-compat-tool-test="openai-compat-2"]')!.disabled).toBe(false);

    resolveFirst({ status: "tool" });
    await settle();
    expect(host.querySelector("[data-compat-tool-test-result]")).toBeNull();
  });
});
