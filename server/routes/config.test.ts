import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { ConfigRouteDeps } from "./config.ts";

describe("PATCH /api/config memory.rag updates", () => {
  let tempDir = "";
  let createConfigRoutes: typeof import("./config.ts").createConfigRoutes;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "omb-config-route-"));
    vi.stubEnv("AGENT_DATA_DIR", tempDir);
    vi.resetModules();
    ({ createConfigRoutes } = await import("./config.ts"));
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const ownerAuth: RequestAuth = {
    kind: "session",
    session: { id: "owner", scopes: ["admin", "client"] } as never,
    via: "bearer",
    scopes: ["admin", "client"],
  };

  function makeDeps(ragConfigChanged: () => void) {
    const cfg: Record<string, unknown> = {};
    return {
      cfg,
      store: { bots: [], groups: [], threads: [] },
      registry: { forgetSnapshots: vi.fn() },
      sessions: { revalidateEmailSessions: vi.fn() },
      sharedComputers: { close: vi.fn() },
      sharedComputerControl: { close: vi.fn() },
      browserLive: { closeAll: vi.fn(), closeForSession: vi.fn() },
      browserRuntime: { heldBy: () => null },
      browserCleanup: { hasPendingProfile: () => false, prepare: vi.fn(), commit: vi.fn(), ensure: vi.fn(), abort: vi.fn() },
      usedBrowserSessions: new Map(),
      closeBrowser: async () => true,
      browserEngineSwitched: vi.fn(),
      decider: { testKey: vi.fn() },
      hostedModels: false,
      cloudHome: false,
      cloudTeam: false,
      sharedMembership: () => false,
      lendingEnabled: () => false,
      providerConfigs: () => ({}),
      localVmIdleMs: () => 60_000,
      localVmIdles: new Map(),
      localVmActiveThreads: { size: 0 },
      localVmLifecycleBusy: { size: 0 },
      localVmImageBusy: { get: () => false },
      localVmModeChangeBusy: { set: vi.fn() },
      localVmModeChanging: () => () => {},
      providerConfigBusy: { get: () => false, set: vi.fn() },
      computerProviderConfigTransitions: new Set(),
      managedBoatOwners: () => [],
      providerOperationConflict: () => null,
      perBotLocalVmCountForModeChange: async () => 0,
      checkedModelSelection: () => ({ ok: true }),
      policyModelRefusal: () => undefined,
      browserSessionSpec: () => ({ command: "", env: {} }),
      configStatus: () => ({ ok: true }),
      configForAccess: (status: unknown) => status,
      resyncOpenCodeProviderKeys: vi.fn(),
      revokeEngineCapabilities: vi.fn(),
      reloadProviders: async () => {},
      broadcast: vi.fn(),
      drainQueuedSends: vi.fn(),
      ragConfigChanged,
    } as unknown as ConfigRouteDeps;
  }

  it("triggers ragConfigChanged when memory.rag is patched and never echoes apiKey", async () => {
    const ragConfigChanged = vi.fn();
    const route = createConfigRoutes(makeDeps(ragConfigChanged));
    const replies: Array<{ status: number; body: unknown }> = [];

    await route({
      req: {}, res: {}, url: new URL("http://host/api/config"), path: "/api/config", method: "PATCH", auth: ownerAuth,
      json: (_res: unknown, status: number, body: unknown) => { replies.push({ status, body }); },
      readBody: async () => ({
        memory: {
          rag: {
            provider: "openai",
            baseUrl: "https://api.example.com/v1",
            apiKey: "sk-rag-secret-999",
            model: "BAAI/bge-m3",
          },
        },
      }),
    } as unknown as Parameters<typeof route>[0]);

    expect(replies).toHaveLength(1);
    expect(replies[0]!.status).toBe(200);
    expect(JSON.stringify(replies[0]!.body)).not.toContain("sk-rag-secret-999");
    expect(ragConfigChanged).toHaveBeenCalledTimes(1);
  });

  it("does not trigger ragConfigChanged for unrelated config patches", async () => {
    const ragConfigChanged = vi.fn();
    const route = createConfigRoutes(makeDeps(ragConfigChanged));
    const replies: Array<{ status: number; body: unknown }> = [];

    await route({
      req: {}, res: {}, url: new URL("http://host/api/config"), path: "/api/config", method: "PATCH", auth: ownerAuth,
      json: (_res: unknown, status: number, body: unknown) => { replies.push({ status, body }); },
      readBody: async () => ({ memory: { tidyHour: 4 } }),
    } as unknown as Parameters<typeof route>[0]);

    expect(replies).toHaveLength(1);
    expect(replies[0]!.status).toBe(200);
    expect(ragConfigChanged).not.toHaveBeenCalled();
  });
});
