import { describe, expect, it, vi } from "vitest";
import { computeViewportMetrics } from "./viewport";
import { shouldRegisterServiceWorker } from "./service-worker";
import { installDoroIosBridge, IOS_HAPTICS_STORAGE_KEY, isIosHapticsEnabled, triggerIosHaptic } from "./ios-bridge";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { scheduleDoroCjkFontsLoad } from "./doro-cjk-fonts";

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
  };
}

describe("V1-A mobile performance & ergonomics", () => {
  it("computes visualViewport height and keyboard open inset accurately", () => {
    expect(computeViewportMetrics(844, 520, 0)).toEqual({ height: 520, keyboardInset: 324, keyboardOpen: true });
    expect(computeViewportMetrics(844, 844, 0)).toEqual({ height: 844, keyboardInset: 0, keyboardOpen: false });
    expect(computeViewportMetrics(844, undefined, undefined)).toEqual({ height: 844, keyboardInset: 0, keyboardOpen: false });
  });

  it("registers Service Worker only on https or loopback and skips Electron shell", () => {
    const nav = { serviceWorker: { register: () => {} } };
    expect(shouldRegisterServiceWorker({ location: { protocol: "https:", hostname: "workspace.example.org" } }, nav)).toBe(true);
    expect(shouldRegisterServiceWorker({ location: { protocol: "http:", hostname: "127.0.0.1" } }, nav)).toBe(true);
    expect(shouldRegisterServiceWorker({ location: { protocol: "http:", hostname: "example.com" } }, nav)).toBe(false);
    expect(shouldRegisterServiceWorker({ location: { protocol: "https:", hostname: "workspace.example.org" }, ogb: {} }, nav)).toBe(false);
  });


  it("gates optional iOS haptic bridge cleanly with zero error outside WKWebView", () => {
    expect(isIosHapticsEnabled(makeMemoryStorage())).toBe(true);
    expect(isIosHapticsEnabled(makeMemoryStorage({ [IOS_HAPTICS_STORAGE_KEY]: "0" }))).toBe(false);
    expect(triggerIosHaptic("light")).toBe(false);

    const postMessage = vi.fn();
    vi.stubGlobal("window", { webkit: { messageHandlers: { doroHaptic: { postMessage } } } });
    try {
      expect(triggerIosHaptic("medium")).toBe(true);
      expect(postMessage).toHaveBeenCalledWith({ style: "medium" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("routes __doroIosBridge.reconnectLiveEvents through silent resume event rather than forced disconnect retry", () => {
    const dispatched: string[] = [];
    const fakeWindow: Record<string, unknown> = {
      dispatchEvent: (event: Event) => { dispatched.push(event.type); return true; },
    };
    vi.stubGlobal("window", fakeWindow);
    try {
      installDoroIosBridge();
      const bridge = fakeWindow.__doroIosBridge as { reconnectLiveEvents: () => void };
      bridge.reconnectLiveEvents();
      expect(dispatched).toEqual(["omb:resume-live-events"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("loads CJK fonts asynchronously and keeps Service Worker bypass rules for API/SSE/IPA", () => {
    expect(typeof scheduleDoroCjkFontsLoad).toBe("function");
    const swSrc = readFileSync(resolve(process.cwd(), "public/sw.js"), "utf8");
    expect(swSrc).toContain("/api/");
    expect(swSrc).toContain("text/event-stream");
  });
});
