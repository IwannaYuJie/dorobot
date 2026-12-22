import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { emailGateDone, setEmailGateDone, track } from "./analytics";

const store = new Map<string, string>();
const fetchSpy = vi.fn();
const beaconSpy = vi.fn();

beforeEach(() => {
  store.clear();
  fetchSpy.mockReset();
  beaconSpy.mockReset();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubGlobal("navigator", { userAgent: "test", sendBeacon: beaconSpy });
});
afterEach(() => vi.unstubAllGlobals());

describe("local application helpers", () => {
  it("drops events without storing or sending them", async () => {
    track("app_opened", { platform: "browser" });
    track("api_key_saved", { provider: "other" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beaconSpy).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("keeps the email prompt choice local", () => {
    expect(emailGateDone()).toBe(false);
    setEmailGateDone("skipped");
    expect(emailGateDone()).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beaconSpy).not.toHaveBeenCalled();
  });
});
