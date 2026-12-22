import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  home: "",
  packaged: true,
  requireCalls: [],
  hostOptions: [],
  handlers: new Map(),
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return state.packaged;
    },
    getPath: () => state.home,
    getVersion: () => "0.1.161-doro.64",
    getName: () => "DoroBot",
    hide: vi.fn(),
  },
  clipboard: { writeText: vi.fn() },
  ipcMain: { handle: (name, handler) => state.handlers.set(name, handler) },
}));

vi.mock("node:module", async (original) => {
  const mod = await original();
  return {
    ...mod,
    createRequire: (url) => {
      const realRequire = mod.createRequire(url);
      return (specifier) => {
        state.requireCalls.push(specifier);
        if (specifier === "./vendor/electron-updater.cjs") {
          throw new Error("vendor/electron-updater.cjs must NOT be loaded in DoroBot build");
        }
        return realRequire(specifier);
      };
    },
  };
});

vi.mock("@trycua/cua-driver/embedded", () => ({
  EmbeddedCuaDriverHost: class {
    static withOptions(options) {
      state.hostOptions.push(options);
      return new this();
    }
    waitForExit() {
      return new Promise(() => {});
    }
    async start() {
      return { socketPath: "/tmp/doro-test.sock", generation: 1 };
    }
    stop = vi.fn(async () => {});
    uniffiDestroy = vi.fn();
  },
}));

vi.mock("@trycua/cua-driver/electron", () => ({
  requestMacOSPermissions: () => ({ accessibility: true, screenRecording: true }),
  hasRequiredMacOSPermissions: () => true,
}));

beforeEach(() => {
  state.packaged = true;
  state.home = mkdtempSync(join(tmpdir(), "doro-runtime-"));
  state.requireCalls = [];
  state.hostOptions = [];
  state.handlers.clear();
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(state.home, { recursive: true, force: true });
});

describe("DoroBot runtime auto-update kill switch & CUA bundle isolation", () => {
  it("startUpdater() returns idle without requiring electron-updater.cjs or starting timers", async () => {
    vi.stubEnv("DORO_DESKTOP_BUILD", "1");
    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const updater = await import("./updater.mjs");
    updater.registerUpdaterIpc({ pageAllowed: () => true });
    updater.startUpdater({ watch: vi.fn() });

    expect(state.requireCalls).not.toContain("./vendor/electron-updater.cjs");
    expect(intervalSpy).not.toHaveBeenCalled();
    expect(timeoutSpy).not.toHaveBeenCalled();

    const currentState = await state.handlers.get("update:get-state")({});
    expect(currentState.status).toBe("idle");
  });

  it("cua.mjs uses org.dorobot.desktop hostBundleId and injects CUA_DRIVER_RS_UPDATE_CHECK=false", async () => {
    state.packaged = false;
    const mockDriver = join(state.home, "cua-driver");
    writeFileSync(mockDriver, "mock");
    vi.stubEnv("DORO_DESKTOP_BUILD", "1");
    vi.stubEnv("OPENMAUSBOT_CUA_EMBEDDED", "1");
    vi.stubEnv("CUA_DRIVER_PATH", mockDriver);
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");

    try {
      const cua = await import("./cua.mjs");
      const conn = await cua.startCua();
      expect(conn.mode).toBe("embedded");
      expect(state.hostOptions).toHaveLength(1);
      expect(state.hostOptions[0].hostBundleId).toBe("org.dorobot.desktop");
      expect(state.hostOptions[0].environment).toEqual(
        expect.arrayContaining([
          { name: "CUA_DRIVER_RS_UPDATE_CHECK", value: "false" },
          { name: "CUA_DRIVER_RS_TELEMETRY_ENABLED", value: "0" },
        ]),
      );
      expect(conn.mcpEnv).toMatchObject({
        CUA_DRIVER_EMBEDDED: "1",
        CUA_DRIVER_HOST_BUNDLE_ID: "org.dorobot.desktop",
        CUA_DRIVER_RS_UPDATE_CHECK: "false",
      });
      await cua.stopCua();
    } finally {
      platformSpy.mockRestore();
    }
  });
});
